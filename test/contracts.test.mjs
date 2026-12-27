import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CURRENT_ENGINE_GEN,
  DEFAULT_MAX_FN_LINES,
  defaultComplexityCapForFile,
  defaultFnCapForFile,
  approveConfig,
  initConfig,
  matchesPathPattern,
  maybeAutoEvolveRepo,
  measureFunctionComplexity,
  parseFileDirectives,
  parseRatchetConfig,
  reconcileBudgets,
  runCheck,
  tightenConfig,
} from '../src/core.mjs';
import { scanFunctions } from '../src/scanner.mjs';
import { measureHardcoding } from '../src/guards/hardcoding.mjs';
import {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  evaluateHookResult,
  formatAllowResult,
  formatBlockResult,
  shouldBypassHook,
} from '../src/hooks/hook.mjs';
import { parseArgs, validateCommandArgs } from '../bin/code-ratchet.mjs';
import { buildCommitPlanForRepo, evaluatePreCommitCommand, runCommitGate } from '../src/hooks/commit-guard.mjs';
import { parseGitTransactions } from '../src/hooks/commit-shell.mjs';
import { detectCommitModules } from '../src/profiles.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { buildCodexSkillMarkdown, buildSlashCommandMarkdown, installGitHook } from '../src/hooks/installer.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';
import { collectFleetDiagnostics } from '../src/telemetry/fleet.mjs';
import { formatFleetDiagnosticsReport } from '../src/telemetry/fleet-format.mjs';
import { buildFleetScorecard } from '../src/telemetry/fleet-scorecard.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { trustExtraCheck } from '../src/evaluate.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';
import { scanFileLex, scanLinesLex, stripCodeByLine, stripCommentsByLine } from '../src/lexer.mjs';
import { evaluateNoUndef, measureNoUndef } from '../src/guards/no-undef.mjs';
import { formatRepoStatsLines, readKnownRepos, readRepoStats, recordRunStats, registerKnownRepo } from '../src/telemetry/stats.mjs';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');
const PRE_EDIT_HOOK_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pre-edit-hook.mjs');

function evolveRepoConfig(repo) {
  const evolved = maybeAutoEvolveRepo(repo);
  assert.equal(evolved.autoUpgraded, true);
  return JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-contract-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Contract 1: parseRatchetConfig (Crash Early), Tauri IPC non-silent check, and Stop-Hook fail-open stderr', () => {
  const validCases = [
    {
      name: 'minimal v1.0 legacy config',
      raw: { version: 1, roots: ['src'], extensions: ['.ts'], patterns: [] },
    },
    {
      name: 'preserves unknown top-level metadata',
      raw: { version: 1, roots: ['src'], customMetadata: { owner: 'team-x' }, patterns: [] },
      check: cfg => assert.deepEqual(cfg.customMetadata, { owner: 'team-x' }),
    },
    {
      name: 'full v2 config with valid regex and extraChecks',
      raw: {
        version: 1,
        engineGen: 2,
        roots: ['src'],
        fileSize: { defaultMaxLines: 600, tierMaxLines: { '.tsx': 450 }, maxLines: { 'src/a.ts': 700 } },
        functionSize: { enabled: true, defaultMaxLines: 120, maxLines: { 'src/a.ts::big': 150 } },
        patterns: [{ id: 'no-any', pattern: ':\\s*any\\b', flags: 'g', budget: { 'src/a.ts': 1 } }],
        extraChecks: [{ name: 'meta', command: 'node -v', timeoutSec: 5 }],
      },
    },
  ];

  for (const tc of validCases) {
    const cfg = parseRatchetConfig(tc.raw, tc.name);
    assert.equal(typeof cfg, 'object');
    tc.check?.(cfg);
  }

  const invalidCases = [
    { name: 'null root', raw: null, match: /plain object/i },
    { name: 'array root', raw: [], match: /plain object/i },
    { name: 'empty roots array', raw: { roots: [] }, match: /roots/i },
    { name: 'zero defaultMaxLines', raw: { fileSize: { defaultMaxLines: 0 } }, match: /defaultMaxLines/i },
    { name: 'negative tierMaxLines', raw: { fileSize: { tierMaxLines: { '.ts': -10 } } }, match: /tierMaxLines/i },
    { name: 'patterns is object', raw: { patterns: {} }, match: /patterns/i },
    { name: 'pattern missing id', raw: { patterns: [{ pattern: 'foo' }] }, match: /patterns\[0\]\.id/i },
    { name: 'uncompilable regex', raw: { patterns: [{ id: 'bad', pattern: '[unclosed' }] }, match: /patterns\[0\]\.pattern/i },
    { name: 'negative budget count', raw: { patterns: [{ id: 'x', pattern: 'a', budget: { 'a.ts': -1 } }] }, match: /budget/i },
    { name: 'extraCheck missing command', raw: { extraChecks: [{ name: 'empty' }] }, match: /extraChecks\[0\]\.command/i },
    { name: 'tauriIpc non-string rustEntry', raw: { tauriIpc: { rustEntry: '' } }, match: /tauriIpc\.rustEntry/i },
    { name: 'directiveBudget non-int maxLines', raw: { directiveBudget: { 'src/a.ts': { maxLines: '999' } } }, match: /directiveBudget.*maxLines/i },
    { name: 'directiveBudget negative inlineIgnores', raw: { directiveBudget: { 'src/a.ts': { inlineIgnores: -1 } } }, match: /directiveBudget.*inlineIgnores/i },
    { name: 'directiveBudget non-bool ignoreFile', raw: { directiveBudget: { 'src/a.ts': { ignoreFile: 'yes' } } }, match: /directiveBudget.*ignoreFile/i },
    {
      name: 'directiveBudget non-bool toolSuppressionsFileWide',
      raw: { directiveBudget: { 'src/a.ts': { toolSuppressionsFileWide: 'yes' } } },
      match: /directiveBudget.*toolSuppressionsFileWide/i,
    },
  ];

  for (const tc of invalidCases) {
    assert.throws(
      () => parseRatchetConfig(tc.raw, tc.name),
      err => err?.code === 'VALIDATION_ERROR' && tc.match.test(err.message),
      `Expected VALIDATION_ERROR for ${tc.name}`
    );
  }

  // Tauri IPC explicit config must fail loudly when rustEntry is missing (never silent 0 errors)
  withTempDir(root => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(
      path.join(root, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        roots: ['src'],
        extensions: ['.ts'],
        tauriIpc: { rustEntry: 'src-tauri/src/missing.rs', srcRoot: 'src' },
        patterns: [],
      })
    );
    const res = runCheck(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('[tauri-ipc]') && e.includes('missing.rs')));

    // Explicit contractsFile missing must also fail loudly (symmetric with rustEntry)
    fs.mkdirSync(path.join(root, 'src-tauri', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src-tauri', 'src', 'lib.rs'),
      'fn run() { tauri::generate_handler![ping]; }\n'
    );
    fs.writeFileSync(
      path.join(root, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        roots: ['src'],
        extensions: ['.ts'],
        tauriIpc: { rustEntry: 'src-tauri/src/lib.rs', contractsFile: 'src/lib/missing-contracts.ts', srcRoot: 'src' },
        patterns: [],
      })
    );
    const res2 = runCheck(root);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some(e => e.includes('[tauri-ipc]') && e.includes('missing-contracts.ts')));

    // Corrupt package.json must throw structured VALIDATION_ERROR during initConfig
    fs.writeFileSync(path.join(root, 'package.json'), '{bad json');
    assert.throws(() => initConfig(root), err => err?.code === 'VALIDATION_ERROR' && /package\.json/i.test(err.message));
  });

  // Stop-Hook fail-open on corrupt .ratchet.json: exitCode 0 + valid allow stdout + diagnostic on stderr
  withTempDir(root => {
    fs.writeFileSync(path.join(root, '.ratchet.json'), JSON.stringify({ fileSize: { defaultMaxLines: 0 } }));
    const claudeRes = evaluateHookResult(
      JSON.stringify({ cwd: root, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(claudeRes.exitCode, 0);
    assert.equal(claudeRes.stdout, '');
    assert.match(claudeRes.stderr, /\[code-ratchet\] skipped: invalid \.ratchet\.json/i);

    const agyRes = evaluateHookResult(
      JSON.stringify({ cwd: root, terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity' }
    );
    assert.equal(agyRes.exitCode, 0);
    assert.deepEqual(JSON.parse(agyRes.stdout), {});
    assert.match(agyRes.stderr, /invalid \.ratchet\.json/i);
  });
});

test('Contract 2: single-source directive parser blocks string/template spoofing & honors block comments', () => {
  const directiveCases = [
    {
      name: 'multiline block comment header directive',
      src: '/**\n * @license MIT\n * ratchet-max-lines: 950\n */\nexport const x = 1;\n',
      expect: { ignoreFile: false, maxLines: 950, inlineIgnores: 0, total: 1 },
    },
    {
      name: 'Rust lifetime on same line as real comment directive',
      src: "pub fn parse<'a>(s: &'a str) -> &'a str { s } // ratchet-ignore:rust-unwrap\n",
      expect: { ignoreFile: false, maxLines: null, inlineIgnores: 1, total: 1 },
    },
    {
      name: 'double-quoted string literal spoofing ratchet-ignore-file',
      src: 'const decoy = "ratchet-ignore-file";\nexport const bad: any = 1;\n',
      expect: { ignoreFile: false, maxLines: null, inlineIgnores: 0, total: 0 },
    },
    {
      name: 'multiline template literal spoofing line comment directive',
      src: 'const bait = `\n// ratchet-ignore-file\n// ratchet-max-lines: 9999\n`;\nexport const bad: any = 1;\n',
      expect: { ignoreFile: false, maxLines: null, inlineIgnores: 0, total: 0 },
    },
    {
      name: 'string literal spoofing ratchet-max-fn-lines',
      src: 'const hint = "ratchet-max-fn-lines: 999";\nexport function f() { return 1; }\n',
      expect: { ignoreFile: false, maxLines: null, inlineIgnores: 0, total: 0 },
    },
  ];

  for (const tc of directiveCases) {
    const d = parseFileDirectives(tc.src);
    assert.equal(d.ignoreFile, tc.expect.ignoreFile, `${tc.name}: ignoreFile`);
    assert.equal(d.maxLines, tc.expect.maxLines, `${tc.name}: maxLines`);
    assert.equal(d.inlineIgnores, tc.expect.inlineIgnores, `${tc.name}: inlineIgnores`);
    assert.equal(d.total, tc.expect.total, `${tc.name}: total`);
  }

  // Unified lexer: unbalanced braces inside multiline block comments & template literals must not break scanFunctions
  const trickySrc = [
    '/* unbalanced {', '   still comment { */',
    'export function alpha() {',
    '  const tpl = `', '    fake } closing brace', '  `;',
    '  return tpl;',
    '}',
    'export function beta() { return 2; }',
  ].join('\n');
  const scanned = scanFunctions(trickySrc, '.ts');
  assert.deepEqual(scanned.map(f => [f.name, f.lines]), [['alpha', 6], ['beta', 1]]);

  // End-to-end bypass defense: string & multiline template spoofing must NOT exempt real violations in runCheck
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(root);

    // Attack 1: header string spoofing ratchet-ignore-file + explicit any
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const _ = "ratchet-ignore-file";\nexport const a: any = 1;\n');
    assert.equal(runCheck(root).ok, false, 'String spoof of ratchet-ignore-file must not bypass check');

    // Attack 2: multiline template literal spoofing // ratchet-ignore-file + inline string spoofing ratchet-ignore
    fs.writeFileSync(
      path.join(root, 'src', 'a.ts'),
      'const bait = `\n// ratchet-ignore-file\n`;\nexport const a: any = "ratchet-ignore";\n'
    );
    assert.equal(runCheck(root).ok, false, 'Multiline template + inline string spoof must not bypass check');

    // Attack 3: string spoofing ratchet-max-fn-lines above mega function (>200 default cap)
    const mega = Array.from({ length: 208 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(
      path.join(root, 'src', 'a.ts'),
      `const fake = "ratchet-max-fn-lines: 999";\nexport function mega() {\n${mega}\n  return v0;\n}\n`
    );
    const megaRes = runCheck(root);
    assert.equal(megaRes.ok, false);
    assert.ok(megaRes.errors.some(e => e.includes('[function-size] src/a.ts::mega')));
  });
});

test('Contract 3: reconcileBudgets unified policy & tightenConfig vs approveConfig separation', () => {
  const baseCfg = parseRatchetConfig({
    version: 1,
    roots: ['src'],
    fileSize: { defaultMaxLines: 600, maxLines: { 'src/a.ts': 700, 'src/gone.ts': 650 } },
    functionSize: { enabled: true, defaultMaxLines: 120, maxLines: { 'src/a.ts::fnA': 150 } },
    patterns: [{ id: 'ts-explicit-any', pattern: ':\\s*any\\b', budget: { 'src/a.ts': 3 } }],
    directiveBudget: { 'src/a.ts': { inlineIgnores: 1 } },
  });
  const measurement = {
    currentMaxLines: { 'src/a.ts': 640, 'src/new-bloated.ts': 900 },
    currentMaxFnLines: { 'src/a.ts::fnA': 180 },
    patternResults: [{ counts: { 'src/a.ts': 1, 'src/new-bloated.ts': 2 } }],
  };

  // tighten: lowers improved watermarks, drops removed, never raises or grants new exemptions, keeps directiveBudget
  const tightened = reconcileBudgets(baseCfg, measurement, { mode: 'tighten' }, { 'src/a.ts': { inlineIgnores: 9 } });
  assert.deepEqual(tightened.config.fileSize.maxLines, { 'src/a.ts': 640 });
  assert.deepEqual(tightened.config.functionSize.maxLines, { 'src/a.ts::fnA': 150 });
  assert.deepEqual(tightened.config.patterns[0].budget, { 'src/a.ts': 1 });
  assert.deepEqual(tightened.config.directiveBudget, { 'src/a.ts': { inlineIgnores: 1 } });

  // update: accepts new measurements & refreshes directiveBudget
  const updated = reconcileBudgets(baseCfg, measurement, { mode: 'update' }, { 'src/a.ts': { inlineIgnores: 2 } });
  assert.deepEqual(updated.config.fileSize.maxLines, { 'src/a.ts': 640, 'src/new-bloated.ts': 900 });
  assert.deepEqual(updated.config.functionSize.maxLines, { 'src/a.ts::fnA': 180 });
  assert.deepEqual(updated.config.patterns[0].budget, { 'src/a.ts': 1, 'src/new-bloated.ts': 2 });
  assert.deepEqual(updated.config.directiveBudget, { 'src/a.ts': { inlineIgnores: 2 } });

  // Crash Early on unknown mode
  assert.throws(
    () => reconcileBudgets(baseCfg, measurement, { mode: 'bogus' }),
    err => err?.code === 'INVALID_ARGUMENT'
  );

  // Public tightenConfig vs approveConfig must be distinct and non-boolean
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export const x = 1;\n');
    initConfig(root);
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export const x: any = 1;\n');
    tightenConfig(root);
    assert.equal(runCheck(root).ok, false, 'tightenConfig must never raise baseline');
    approveConfig(root);
    assert.equal(runCheck(root).ok, true, 'approveConfig explicitly re-measures baseline');
  });
});

test('Contract 4: minimalist 5-command CLI strict validation & auto-evolve/auto-tighten loop', () => {
  const cliInvalidCases = [
    { name: 'unknown flag typo --dryrun on approve', argv: ['approve', '--dryrun'] },
    { name: 'forbidden --gemini flag', argv: ['install', '--gemini'] },
    { name: 'flag-after-value-flag --out --json', argv: ['check', '--out', '--json'] },
    { name: 'conflicting --link --copy on install', argv: ['install', '--claude', '--link', '--copy'] },
    { name: 'removed legacy command tighten', argv: ['tighten'] },
    { name: 'removed legacy command upgrade', argv: ['upgrade'] },
    { name: 'removed legacy command update', argv: ['update'] },
    { name: 'removed legacy command sync', argv: ['sync'] },
  ];

  for (const tc of cliInvalidCases) {
    assert.throws(
      () => {
        const { positional, flags } = parseArgs(tc.argv);
        validateCommandArgs(positional[0] ?? 'check', flags);
      },
      err => err?.code === 'INVALID_ARGUMENT',
      `Expected INVALID_ARGUMENT for ${tc.name}`
    );
  }

  // Real CLI subprocess: auto-init on empty repo, --readonly skips without writing,
  // check auto-upgrades + auto-tightens, approve --dry-run/typo never writes accidentally
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a: any = 1;\n');

    // 1. --readonly on empty repo skips without creating .ratchet.json
    const roSkip = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'check', root, '--readonly', '--json'], { encoding: 'utf8' })
    );
    assert.equal(roSkip.skipped, true);
    assert.equal(fs.existsSync(path.join(root, '.ratchet.json')), false);

    // 2. Default bare command `code-ratchet <root>` auto-initializes empty repo
    const autoInit = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, root, '--json'], { encoding: 'utf8' })
    );
    assert.equal(autoInit.initialized, true);
    assert.equal(autoInit.ok, true);
    assert.equal(fs.existsSync(path.join(root, '.ratchet.json')), true);

    // 3. Downgrade config to engineGen=1 & clean legacy any -> `check` auto-upgrades + auto-tightens
    const cfgPath = path.join(root, '.ratchet.json');
    const downgraded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    downgraded.engineGen = 1;
    delete downgraded.complexity;
    fs.writeFileSync(cfgPath, JSON.stringify(downgraded, null, 2));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');

    // --readonly must NOT modify .ratchet.json
    const beforeRo = fs.readFileSync(cfgPath, 'utf8');
    const roCheck = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'check', root, '--readonly', '--json'], { encoding: 'utf8' })
    );
    assert.equal(roCheck.ok, true);
    assert.equal(roCheck.autoTightened, 0);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeRo);

    // Real check auto-upgrades to CURRENT_ENGINE_GEN & auto-tightens ts-explicit-any 1 -> 0
    const liveCheck = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'check', root, '--json'], { encoding: 'utf8' })
    );
    assert.equal(liveCheck.ok, true);
    assert.equal(liveCheck.autoUpgraded, true);
    const afterCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(afterCfg.engineGen, CURRENT_ENGINE_GEN);
    assert.deepEqual(afterCfg.patterns.find(p => p.id === 'ts-explicit-any').budget, {});

    // 4. Typo flag on approve exits 2 without writing disk
    const beforeApprove = fs.readFileSync(cfgPath, 'utf8');
    let caught;
    try {
      execFileSync(process.execPath, [CLI_PATH, 'approve', root, '--dryrun', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.status, 2);
    const payload = JSON.parse(caught.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, 'INVALID_ARGUMENT');
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeApprove);

    // 5. approve --dry-run previews without writing; real approve blesses
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a: any = 1;\n');
    const dryApprove = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'approve', root, '--dry-run', '--json'], { encoding: 'utf8' })
    );
    assert.equal(dryApprove.dryRun, true);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeApprove);
    const realApprove = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'approve', root, '--json'], { encoding: 'utf8' })
    );
    assert.equal(realApprove.dryRun, false);
    assert.equal(runCheck(root).ok, true);

    // 6. uninstall --t3code removes only claude & codex without touching other harnesses
    const fakeHome = path.join(root, 'home');
    const env = { ...process.env, HOME: fakeHome };
    execFileSync(process.execPath, [CLI_PATH, 'install', '--claude', '--codex', '--cursor'], { env, stdio: 'ignore' });
    execFileSync(process.execPath, [CLI_PATH, 'uninstall', '--t3code'], { env, stdio: 'ignore' });
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'ratchet', 'SKILL.md')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')), true);
  });
});

test('Contract 5: 10-harness single protocol table, loop guards, and Crash-Early invalid harness', () => {
  assert.equal(HARNESS_NAMES.length, 10);
  assert.ok(!HARNESS_NAMES.includes('gemini'), 'gemini must never be in HARNESS_NAMES');
  assert.deepEqual(Object.keys(HARNESS_PROTOCOLS), HARNESS_NAMES);

  const protocolMatrix = [
    {
      harness: 'antigravity',
      allow: { stdout: '{}\n', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).decision === 'continue',
      bypassPayloads: [
        { terminationReason: 'MAX_TOKENS' },
        { terminationReason: 'NO_TOOL_CALL', continuationActive: true, executionNum: 2 },
      ],
      passPayloads: [{ terminationReason: 'NO_TOOL_CALL', continuationActive: true, executionNum: 1 }],
    },
    {
      harness: 'claude',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).decision === 'block',
      bypassPayloads: [{ hook_event_name: 'Stop', stop_hook_active: true }],
      passPayloads: [{ hook_event_name: 'Stop', stop_hook_active: false }],
    },
    {
      harness: 'codex',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).decision === 'block',
      bypassPayloads: [{ stop_hook_active: true }],
      passPayloads: [{ stop_hook_active: false }],
    },
    {
      harness: 'droid',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).decision === 'block',
      bypassPayloads: [{ stop_hook_active: true }],
      passPayloads: [{}],
    },
    {
      harness: 'opencode',
      allow: { stdout: '{}\n', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).decision === 'continue',
      bypassPayloads: [{ stop_hook_active: true }],
      passPayloads: [{}],
    },
    {
      harness: 'cursor',
      allow: { stdout: '{}\n', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).followup_message === 'blocked!',
      bypassPayloads: [{ status: 'aborted', loop_count: 0 }, { status: 'completed', loop_count: 2 }],
      passPayloads: [{ status: 'completed', loop_count: 1 }],
    },
    {
      harness: 'cline',
      allow: { stdout: '{"cancel":false}\n', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 0 && JSON.parse(r.stdout).cancel === true && JSON.parse(r.stdout).errorMessage === 'blocked!',
      bypassPayloads: [{ toolName: 'write_to_file' }, { preToolUse: { toolName: 'read_file' } }],
      passPayloads: [{ toolName: 'attempt_completion' }],
    },
    {
      harness: 'copilot',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 2 && r.stdout === '' && r.stderr === 'blocked!\n',
      bypassPayloads: [{ stop_hook_active: true }],
      passPayloads: [{}],
    },
    {
      harness: 'windsurf',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 2 && r.stdout === '' && r.stderr === 'blocked!\n',
      bypassPayloads: [{ tool_info: { command_line: 'npm test' } }],
      passPayloads: [{ tool_info: { command_line: 'git commit -m "ship"' } }],
    },
    {
      harness: 'kiro',
      allow: { stdout: '', stderr: '', exitCode: 0 },
      blockCheck: r => r.exitCode === 2 && r.stdout === '' && r.stderr === 'blocked!\n',
      bypassPayloads: [{ stop_hook_active: true }],
      passPayloads: [{}],
    },
  ];

  for (const row of protocolMatrix) {
    assert.equal(detectHarness({}, row.harness), row.harness);
    assert.deepEqual(formatAllowResult(row.harness), row.allow, `${row.harness} allow`);
    assert.ok(row.blockCheck(formatBlockResult(row.harness, 'blocked!')), `${row.harness} block`);
    for (const bp of row.bypassPayloads) {
      assert.equal(shouldBypassHook(row.harness, bp), true, `${row.harness} should bypass ${JSON.stringify(bp)}`);
    }
    for (const pp of row.passPayloads) {
      assert.equal(shouldBypassHook(row.harness, pp), false, `${row.harness} should inspect ${JSON.stringify(pp)}`);
    }
  }

  // Crash Early on invalid explicit harness across all protocol & CLI boundaries
  for (const bad of ['gemini', 'unknown-ide', '  ']) {
    assert.throws(() => detectHarness({}, bad), err => err?.code === 'INVALID_ARGUMENT', `detectHarness(${bad})`);
    assert.throws(() => formatAllowResult(bad), err => err?.code === 'INVALID_ARGUMENT', `formatAllowResult(${bad})`);
    assert.throws(() => formatBlockResult(bad, 'x'), err => err?.code === 'INVALID_ARGUMENT', `formatBlockResult(${bad})`);
    assert.throws(() => shouldBypassHook(bad, {}), err => err?.code === 'INVALID_ARGUMENT', `shouldBypassHook(${bad})`);
    assert.throws(() => evaluateHookResult('{}', { harness: bad }), err => err?.code === 'INVALID_ARGUMENT');
  }
  assert.throws(
    () => {
      const { positional, flags } = parseArgs(['hook', '--harness', 'gemini']);
      validateCommandArgs(positional[0], flags);
    },
    err => err?.code === 'INVALID_ARGUMENT'
  );

  // collectCandidateDirs ignores non-string junk in payload without crashing
  const dirs = collectCandidateDirs({ cwd: 123, workspacePaths: [null, '/tmp', 456] }, '/var');
  assert.deepEqual(dirs, [path.resolve('/tmp')]);
});

test('Contract 6: cognitive complexity scoring, anti-fragmentation, anti-gaming, and config validation', () => {
  // 1. Config Crash Early on invalid complexity section
  for (const bad of [
    { complexity: { defaultMaxScore: 0 } },
    { complexity: { enabled: 'yes' } },
    { complexity: { maxScores: { 'src/a.ts::f': -3 } } },
  ]) {
    assert.throws(() => parseRatchetConfig(bad), err => err?.code === 'VALIDATION_ERROR');
  }

  // 2. Table-driven scoring: flat tables stay low; deep nesting spikes; early-return drops score; strings/comments ignored
  const flatSwitchCases = Array.from({ length: 25 }, (_, i) => `    case 'k${i}': return ${i};`).join('\n');
  const flatSwitchSrc = `export function route(k: string) {\n  switch (k) {\n${flatSwitchCases}\n    default: return -1;\n  }\n}\n`;

  const deepNestedSrc = [
    'export function tangled(users: any[]) {',
    '  for (const u of users) {',
    '    if (u.active) {',
    '      for (const o of u.orders) {',
    '        if (o.paid && o.verified || o.force) {',
    '          if (o.amount > 0) {',
    '            for (const item of o.items) {',
    '              if (item.valid) {',
    '                if (item.qty > 1) {',
    '                  if (item.discount > 0 && item.taxable) { console.log(item); }',
    '                } else if (item.retry) { console.log(item.id); }',
    '              }',
    '            }',
    '          }',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');

  const flattenedEarlyReturnSrc = [
    'export function clean(users: any[]) {',
    '  for (const u of users) {',
    '    if (!u.active) continue;',
    '    for (const o of u.orders) {',
    '      if (!o.paid) continue;',
    '      if (o.amount <= 0) continue;',
    '      console.log(o);',
    '    }',
    '  }',
    '}',
  ].join('\n');

  const stringNoiseSrc = [
    'export function pureData() {',
    '  const txt = "if (a) { for (b) { while (c) { if (d && e || f) {} } } }";',
    '  // if (a) { for (b) { if (c) {} } }',
    '  return { a: { b: { c: { d: txt } } } };',
    '}',
  ].join('\n');

  const pyNestedSrc = [
    'def py_deep(items):',
    '    for x in items:',
    '        if x > 0:',
    '            for y in range(x):',
    '                if y % 2 == 0 and x > 1 or y == 3:',
    '                    return y',
    '    return 0',
  ].join('\n');

  const flatScore = measureFunctionComplexity(flatSwitchSrc, { startLine: 1, lines: flatSwitchSrc.split('\n').length }, '.ts');
  const deepScore = measureFunctionComplexity(deepNestedSrc, { startLine: 1, lines: deepNestedSrc.split('\n').length }, '.ts');
  const cleanScore = measureFunctionComplexity(
    flattenedEarlyReturnSrc,
    { startLine: 1, lines: flattenedEarlyReturnSrc.split('\n').length },
    '.ts'
  );
  const noiseScore = measureFunctionComplexity(stringNoiseSrc, { startLine: 1, lines: stringNoiseSrc.split('\n').length }, '.ts');
  const pyScore = measureFunctionComplexity(pyNestedSrc, { startLine: 1, lines: pyNestedSrc.split('\n').length }, '.py');

  assert.ok(flatScore.score <= 2, `Flat 25-case switch must stay low (got ${flatScore.score})`);
  assert.ok(deepScore.score > 40 && deepScore.maxNesting >= 6, `Deep nesting must exceed 40 (got ${JSON.stringify(deepScore)})`);
  assert.ok(cleanScore.score < deepScore.score / 2, `Early-return version (${cleanScore.score}) must score far lower than nested (${deepScore.score})`);
  assert.equal(noiseScore.score, 0, 'Comments, strings, and nested object literals must score 0');
  assert.ok(pyScore.score >= 10 && pyScore.maxNesting >= 4, `Python nesting must be scored (got ${JSON.stringify(pyScore)})`);

  // 3. End-to-end ratchet + anti-gaming + explicit human blessing for ratchet-max-complexity
  withTempDir(root => {
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'engine.ts'), 'export function ok() { return 1; }\n');
    initConfig(root);
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

    // Adding a deeply nested function triggers [complexity] with early-return / anti-fragmentation guidance
    fs.writeFileSync(path.join(root, 'src', 'engine.ts'), `${deepNestedSrc.replace(/: any\[\]/g, ': unknown[]')}\n`);
    const failed = runCheck(root);
    assert.equal(failed.ok, false);
    const compErr = failed.errors.find(e => e.startsWith('[complexity] src/engine.ts::tangled'));
    assert.ok(compErr, `Expected [complexity] error, got: ${failed.errors.join('; ')}`);
    assert.match(compErr, /early return|guard/i);

    // Sneaking // ratchet-max-complexity: 999 is blocked by [anti-gaming]
    fs.writeFileSync(
      path.join(root, 'src', 'engine.ts'),
      `// ratchet-max-complexity: 999\n${deepNestedSrc.replace(/: any\[\]/g, ': unknown[]')}\n`
    );
    const cheat = runCheck(root);
    assert.equal(cheat.ok, false);
    assert.ok(cheat.errors.some(e => e.includes('[anti-gaming]') && e.includes('ratchet-max-complexity')));

    // Human blessing via approveConfig authorizes the directive
    approveConfig(root);
    assert.equal(runCheck(root).ok, true);
  });
});

test('Contract 7: deadExports & thinShim guardrails, exemptions, legacy baseline freeze, and Stop-hook blocking', () => {
  // 1. Crash Early validation on invalid deadExports / thinShim configs
  const badConfigs = [
    { version: 1, deadExports: 'yes' },
    { version: 1, deadExports: { enabled: 'true' } },
    { version: 1, deadExports: { mode: 'bogus' } },
    { version: 1, deadExports: { baseline: { 'src/a.ts': 123 } } },
    { version: 1, thinShim: 'invalid-mode' },
    { version: 1, thinShim: { mode: 'fatal' } },
    { version: 1, thinShim: { ignore: [42] } },
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => parseRatchetConfig(cfg), { code: 'VALIDATION_ERROR' });
  }
  assert.ok(parseRatchetConfig({ version: 1, deadExports: { enabled: true, mode: 'strict', ignore: ['apiFn'], baseline: { 'src/a.ts': ['old'] } }, thinShim: 'error' }));

  // 2. Table-driven deadExports boundary matrix (references, exemptions, local-only vs strict, Stop-hook blocking)
  const deadCases = [
    {
      name: 'new 0-ref dead function blocked by Stop hook with file, line, symbol & FIX',
      files: { 'src/ledger.ts': 'export function formatRunTelemetryLedger() {\n  return 1;\n}\n' },
      expectBlock: true,
      expectError: /\[dead-exports\] src\/ledger\.ts:1 'formatRunTelemetryLedger'.*FIX:/,
    },
    {
      name: 'new 0-ref dead function after unbalanced regex literal /\\{/ is still caught',
      files: {
        'src/regex-after.ts': 'const openBraceRe = /\\{/;\nexport function deadAfterRegex() {\n  return openBraceRe.test("{");\n}\n',
      },
      expectBlock: true,
      expectError: /\[dead-exports\] src\/regex-after\.ts:2 'deadAfterRegex'/,
    },
    {
      name: 'new 0-ref export list alias & type blocked',
      files: { 'src/types-mod.ts': 'const internal = 1;\nexport { internal as legacyAlias };\nexport interface UnusedShape { id: string }\n' },
      expectBlock: true,
      expectError: /\[dead-exports\] src\/types-mod\.ts:(2 'legacyAlias'|3 'UnusedShape')/,
    },
    {
      name: 'export referenced by another src file passes',
      files: {
        'src/shared.ts': 'export function liveHelper() { return 1; }\n',
        'src/consumer.ts': "import { liveHelper } from './shared';\nconst v = liveHelper();\n",
      },
      expectBlock: false,
    },
    {
      name: 'test-only export referenced only by tests/ (outside config.roots) warns without blocking by default',
      files: {
        'src/math.ts': 'export function calcBonus(x: number) { return x * 2; }\n',
        'tests/math.test.ts': "import { calcBonus } from '../src/math';\nconsole.log(calcBonus(2));\n",
      },
      expectBlock: false,
      expectWarning: /\[yellow-zone\] \[test-only-export\] src\/math\.ts:1 'calcBonus'/,
    },
    {
      name: 'export referenced only by bin/ CLI entry passes (not skipped by IGNORED_DIRS)',
      files: {
        'src/api.ts': 'export function runCliCommand() { return 0; }\n',
        'bin/my-tool.mjs': "import { runCliCommand } from '../src/api';\nrunCliCommand();\n",
      },
      expectBlock: false,
    },
    {
      name: 'framework entries, index barrel, config, d.ts, bin, and tests are auto-exempt',
      files: {
        'app/page.tsx': 'export const dynamic = "force-dynamic";\nexport function generateMetadata() { return {}; }\n',
        'app/layout.tsx': 'export const metadata = { title: "x" };\n',
        'app/api/route.ts': 'export function GET() { return new Response("ok"); }\n',
        'src/middleware.ts': 'export const config = { matcher: ["/"] };\n',
        'src/index.ts': 'export const barrelOnly = 1;\n',
        'src/vite.config.ts': 'export const cfg = {};\n',
        'src/ambient.d.ts': 'export type GlobalThing = string;\n',
        'bin/entry.mjs': 'export function cliEntry() { return 1; }\n',
      },
      roots: ['src', 'app'],
      expectBlock: false,
    },
    {
      name: 'local-only export hard-blocked in default strict mode',
      files: {
        'src/local.ts': 'export function localHelper() { return 1; }\nexport function liveEntry() { return localHelper(); }\n',
        'src/main.ts': "import { liveEntry } from './local';\nliveEntry();\n",
      },
      expectBlock: true,
      expectError: /\[dead-exports\] src\/local\.ts:1 'localHelper'/,
    },
    {
      name: 'local-only export warns in explicit dead-only mode without blocking',
      files: {
        'src/local.ts': 'export function localHelper() { return 1; }\nexport function liveEntry() { return localHelper(); }\n',
        'src/main.ts': "import { liveEntry } from './local';\nliveEntry();\n",
      },
      deadMode: 'dead-only',
      expectBlock: false,
      expectWarning: /\[yellow-zone\] \[dead-exports\] src\/local\.ts:1 'localHelper'/,
    },
    {
      name: 'deadExports.ignore config and inline ratchet-ignore exempt symbol',
      files: {
        'src/exempt.ts': 'export const configIgnored = 1;\n// ratchet-ignore:dead-exports\nexport const inlineIgnored = 2;\n',
      },
      deadIgnore: ['configIgnored'],
      blessInline: true,
      expectBlock: false,
    },
  ];

  for (const tc of deadCases) {
    withTempDir(repo => {
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'const seed = 1;\n');
      if (tc.roots?.includes('app')) fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
      initConfig(repo);
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (tc.roots) cfg.roots = tc.roots;
      if (tc.deadMode) cfg.deadExports.mode = tc.deadMode;
      if (tc.deadIgnore) cfg.deadExports.ignore = tc.deadIgnore;
      if (tc.blessInline) cfg.antiGaming = { enabled: false };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

      for (const [rel, content] of Object.entries(tc.files)) {
        const abs = path.join(repo, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }

      // Stop Hook stays silent during intermediate edits; commit-gate & CLI check enforce deadExports/thinShim at closure
      const hookRes = evaluateHookResult(
        JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
        { harness: 'claude' }
      );
      assert.equal(hookRes.stdout, '', `${tc.name}: expected Stop hook silent on mid-work deadExports/thinShim, got ${hookRes.stdout}`);

      const commitRes = runCheck(repo, { changedOnly: true, isHook: true, isCommitGate: true, skipWarnings: true });
      if (tc.expectBlock) {
        assert.equal(commitRes.ok, false, `${tc.name}: expected commit-gate to block`);
        assert.match(commitRes.errors.join('\n'), tc.expectError, tc.name);
      } else {
        assert.equal(commitRes.ok, true, `${tc.name}: expected commit-gate pass, got ${commitRes.errors.join('; ')}`);
      }
      if (tc.expectWarning) {
        const checkRes = runCheck(repo);
        assert.equal(checkRes.ok, true, tc.name);
        assert.ok(checkRes.warnings.some(w => tc.expectWarning.test(w)), `${tc.name}: expected warning`);
      }
    });
  }

  // 3. Legacy v3 repo upgrade freezes deadExports baseline, blocks new dead export, and tightens when cleaned
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function ancientDeadFn() { return 1; }\n');
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({ version: 1, engineGen: 3, roots: ['src'], fileSize: { defaultMaxLines: 600, maxLines: {} }, patterns: [] }, null, 2)
    );

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.deepEqual(up.config.deadExports.baseline['src/legacy.ts'], ['ancientDeadFn']);
    assert.equal(up.config.thinShim.mode, 'error');
    assert.equal(runCheck(repo).ok, true, 'Frozen legacy dead export must pass');

    // Adding a brand-new dead export fails even in a file with a frozen legacy entry
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      'export function ancientDeadFn() { return 1; }\nexport function brandNewJunk() { return 2; }\n'
    );
    const failed = runCheck(repo);
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some(e => e.includes("'brandNewJunk'")));
    assert.ok(!failed.errors.some(e => e.includes("'ancientDeadFn'")));

    // Deleting the legacy dead export triggers tightenHints & tightens baseline cleanly
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'const clean = 1;\n');
    const cleanRes = runCheck(repo);
    assert.equal(cleanRes.ok, true);
    assert.ok(cleanRes.tightenHints.some(h => h.includes('src/legacy.ts::ancientDeadFn')));
    const tightened = tightenConfig(repo);
    assert.equal(tightened.config.deadExports.baseline['src/legacy.ts'], undefined);
  });

  // 4. Table-driven thinShim matrix (true shims vs non-shims, warn vs error mode, inline ignore)
  const shimCases = [
    {
      name: '1-line cross-file function forwarding shim triggers yellow-zone warn and error mode block',
      shimSrc: "import { resolvePipelineOutputDir } from './pipeline';\nexport function resolveMockOutputDir(a: string, b: number) {\n  // keep old name\n  return resolvePipelineOutputDir(a, b);\n}\n",
      consumer: "import { resolveMockOutputDir } from './shim';\nresolveMockOutputDir('x', 1);\n",
      expectHit: /\[thin-shim\] src\/shim\.ts:2 'resolveMockOutputDir'.*'resolvePipelineOutputDir'/,
    },
    {
      name: 'exported arrow forwarding shim triggers thinShim',
      shimSrc: "import { resolvePipelineOutputDir } from './pipeline';\nexport const resolveMockArrow = (...args: [string, number]) => resolvePipelineOutputDir(...args);\n",
      consumer: "import { resolveMockArrow } from './shim';\nresolveMockArrow('x', 1);\n",
      expectHit: /\[thin-shim\] src\/shim\.ts:2 'resolveMockArrow'.*'resolvePipelineOutputDir'/,
    },
    {
      name: 'default-object parameter does not break signature parsing on non-shim DI wrapper',
      shimSrc: "import { resolvePipelineOutputDir } from './pipeline';\nfunction buildDeps() { return 1; }\nexport function withInjectedDeps(a: string, opts = {}) {\n  return resolvePipelineOutputDir(a, buildDeps());\n}\n",
      consumer: "import { withInjectedDeps } from './shim';\nwithInjectedDeps('x');\n",
      expectHit: null,
    },
    {
      name: 'external npm library wrapper, local helper, and arg-transform adapter do NOT false-positive',
      shimSrc: [
        "import { twMerge } from 'tailwind-merge';",
        "import { resolvePipelineOutputDir } from './pipeline';",
        'function localHelper(a: string) { return a; }',
        'export function cn(x: string) { return twMerge(x); }',
        'export function callLocal(x: string) { return localHelper(x); }',
        'export function adaptArg(obj: { k?: string }) { return resolvePipelineOutputDir(obj.k ?? "d", 1); }',
        '// ratchet-ignore:thin-shim',
        'export function blessedShim(a: string, b: number) { return resolvePipelineOutputDir(a, b); }',
      ].join('\n'),
      consumer: "import { cn, callLocal, adaptArg, blessedShim } from './shim';\ncn('a'); callLocal('a'); adaptArg({}); blessedShim('a', 1);\n",
      expectHit: null,
    },
  ];

  for (const sc of shimCases) {
    withTempDir(repo => {
      fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'pipeline.ts'), 'export function resolvePipelineOutputDir(a: string, b: number) { return `${a}:${b}`; }\n');
      fs.writeFileSync(path.join(repo, 'src', 'shim.ts'), 'export const seed = 1;\n');
      fs.writeFileSync(path.join(repo, 'src', 'consumer.ts'), "import { seed } from './shim';\nconsole.log(seed);\n");
      initConfig(repo);

      // Write candidate shim AFTER initConfig so it's not frozen in baseline
      fs.writeFileSync(path.join(repo, 'src', 'shim.ts'), sc.shimSrc);
      fs.writeFileSync(path.join(repo, 'src', 'consumer.ts'), sc.consumer);

      // Default mode ("error" with baseline) hard-blocks newly introduced shims
      const errRes = runCheck(repo);
      if (sc.expectHit) {
        assert.equal(errRes.ok, false, `${sc.name}: default error mode must block new shim`);
        assert.ok(errRes.errors.some(e => sc.expectHit.test(e)), `${sc.name}: expected error`);
      } else {
        assert.equal(errRes.ok, true, `${sc.name}: non-shim must pass in error mode`);
      }

      // Warn mode emits yellow-zone warning without failing check
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.thinShim = 'warn';
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      const warnRes = runCheck(repo);
      assert.equal(warnRes.ok, true, `${sc.name}: warn mode must not fail check`);
      if (sc.expectHit) {
        assert.ok(warnRes.warnings.some(w => w.includes('[yellow-zone]') && sc.expectHit.test(w)), `${sc.name}: expected warn`);
      } else {
        assert.ok(!warnRes.warnings.some(w => w.includes('[thin-shim]')), `${sc.name}: unexpected thin-shim warning: ${warnRes.warnings.join('; ')}`);
      }
    });
  }
});

test('Contract 8: placeholder stub blocking & Type-2 duplicateCode clone detection', () => {
  // 1. Crash Early validation on invalid placeholder / duplicateCode configs
  for (const bad of [
    { version: 1, placeholder: 'on' },
    { version: 1, placeholder: { enabled: 1 } },
    { version: 1, placeholder: { baseline: { 'src/a.ts': -1 } } },
    { version: 1, duplicateCode: 'strict' },
    { version: 1, duplicateCode: { mode: 'fatal' } },
    { version: 1, duplicateCode: { minLines: 0 } },
    { version: 1, duplicateCode: { minTokens: -5 } },
  ]) {
    assert.throws(() => parseRatchetConfig(bad), { code: 'VALIDATION_ERROR' });
  }
  assert.ok(parseRatchetConfig({
    version: 1,
    placeholder: { enabled: true, exclude: ['mocks/'], baseline: { 'src/a.ts': 1 } },
    duplicateCode: { mode: 'error', minLines: 12, minTokens: 45 },
  }));

  // 2. Table-driven placeholder detection across JS/TS, Rust, Go, Python & false-positive defenses
  const placeholderCases = [
    {
      name: 'lazy AI omission comment blocked by Stop hook',
      file: 'src/svc.ts',
      content: 'export function run(x: number) {\n  // ... existing code ...\n  return x + 1;\n}\n',
      consumer: "import { run } from './svc';\nrun(1);\n",
      expectBlock: true,
      expectMatch: /\[placeholder\] src\/svc\.ts.*lazy-omission-comment/,
    },
    {
      name: 'JS throw new Error("TODO: implement") blocked',
      file: 'src/svc.ts',
      content: 'export function run() {\n  throw new Error("TODO: implement billing");\n}\n',
      consumer: "import { run } from './svc';\nrun();\n",
      expectBlock: true,
      expectMatch: /\[placeholder\] src\/svc\.ts.*js-todo-throw/,
    },
    {
      name: 'multi-line comment-only empty exported function blocked',
      file: 'src/svc.ts',
      content: 'export function syncBilling(id: string) {\n  // implement later\n}\n',
      consumer: "import { syncBilling } from './svc';\nsyncBilling('a');\n",
      expectBlock: true,
      expectMatch: /\[placeholder\] src\/svc\.ts.*empty-exported-fn/,
    },
    {
      name: 'Rust todo!() in prod blocked while #[cfg(test)] todo!() allowed',
      file: 'src/lib.rs',
      content: 'pub fn prod() -> i32 { todo!() }\n',
      manifest: ['Cargo.toml', '[package]\nname = "demo"\n'],
      expectBlock: true,
      expectMatch: /\[placeholder\] src\/lib\.rs.*rust-todo-macro/,
    },
    {
      name: 'Rust todo!() only inside #[cfg(test)] passes',
      file: 'src/lib.rs',
      content: 'pub fn prod() -> i32 { 1 }\n#[cfg(test)]\nmod tests {\n  fn helper() { todo!() }\n}\n',
      manifest: ['Cargo.toml', '[package]\nname = "demo"\n'],
      expectBlock: false,
    },
    {
      name: 'Python raise NotImplementedError("TODO") blocked; bare abstract raise allowed',
      file: 'src/worker.py',
      content: 'def run():\n    raise NotImplementedError("TODO wire provider")\n',
      manifest: ['pyproject.toml', '[project]\nname = "demo"\n'],
      expectBlock: true,
      expectMatch: /\[placeholder\] src\/worker\.py.*py-todo-raise/,
    },
    {
      name: 'destructured object-typed param, noop helper, and string literals do NOT false-positive',
      file: 'src/svc.ts',
      content: [
        'export function parse({ a }: { a: number }) { return a + 1; }',
        'export function withMultiLineDefault(\n  x: string,\n  opts: Record<string, unknown> = {},\n): string {\n  return x;\n}',
        'export function noop() {}',
        'export const doc = "// ... existing code ... throw new Error(\\"TODO\\")";',
      ].join('\n'),
      consumer: "import { parse, withMultiLineDefault, noop, doc } from './svc';\nparse({ a: 1 }); withMultiLineDefault('a'); noop(); console.log(doc);\n",
      expectBlock: false,
    },
  ];

  for (const tc of placeholderCases) {
    withTempDir(repo => {
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      if (tc.manifest) fs.writeFileSync(path.join(repo, tc.manifest[0]), tc.manifest[1]);
      else fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'const seed = 1;\n');
      initConfig(repo);
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

      fs.writeFileSync(path.join(repo, tc.file), tc.content);
      if (tc.consumer) fs.writeFileSync(path.join(repo, 'src', 'use.ts'), tc.consumer);

      const hookRes = evaluateHookResult(
        JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
        { harness: 'claude' }
      );
      if (tc.expectBlock) {
        assert.ok(hookRes.stdout.trim().length > 0, `${tc.name}: expected Stop hook block`);
        const parsed = JSON.parse(hookRes.stdout);
        assert.equal(parsed.decision, 'block', tc.name);
        assert.match(parsed.reason, tc.expectMatch, tc.name);
      } else {
        assert.equal(hookRes.stdout, '', `${tc.name}: expected allow, got ${hookRes.stdout}`);
      }
    });
  }

  // 3. Legacy v4 upgrade freezes placeholder baseline, blocks new placeholder, tightens when cleaned
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function oldStub() { throw new Error("TODO"); }\n');
    fs.writeFileSync(path.join(repo, 'src', 'use.ts'), "import { oldStub } from './legacy';\noldStub();\n");
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({ version: 1, engineGen: 4, roots: ['src'], fileSize: { defaultMaxLines: 600, maxLines: {} }, patterns: [] }, null, 2)
    );
    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.config.placeholder.baseline['src/legacy.ts'], 1);
    assert.equal(runCheck(repo).ok, true);

    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      'export function oldStub() { throw new Error("TODO"); }\nexport function newStub() { throw new Error("not implemented"); }\n'
    );
    fs.writeFileSync(path.join(repo, 'src', 'use.ts'), "import { oldStub, newStub } from './legacy';\noldStub(); newStub();\n");
    assert.equal(runCheck(repo).ok, false);

    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function oldStub() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'use.ts'), "import { oldStub } from './legacy';\noldStub();\n");
    const clean = runCheck(repo);
    assert.equal(clean.ok, true);
    assert.ok(clean.tightenHints.some(h => h.includes('placeholder · src/legacy.ts')));
    assert.equal(tightenConfig(repo).config.placeholder.baseline['src/legacy.ts'], undefined);
  });

  // 4. Type-2 duplicateCode baseline freeze, Stop-hook block with .git cache, warn mode, inline ignore & extraChecks filter
  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const fnA = [
      'export function computeOrderDigest(items: Array<{ id: string; price: number; qty: number }>) {',
      '  const buckets: Record<string, number> = {};',
      '  let grandTotal = 0;',
      '  for (const item of items) {',
      '    const lineCost = Math.max(0, item.price) * Math.max(1, item.qty);',
      '    buckets[item.id] = (buckets[item.id] ?? 0) + lineCost;',
      '    grandTotal += lineCost;',
      '  }',
      '  const keys = Object.keys(buckets).sort();',
      '  const summary = keys.map(k => `${k}:${buckets[k]}`).join("|");',
      '  return { total: grandTotal, count: keys.length, summary: summary };',
      '}',
    ].join('\n');
    const fnB = [
      'export function summarizeCartLedger(entries: Array<{ id: string; price: number; qty: number }>) {',
      '  const ledger: Record<string, number> = {};',
      '  let sumAmount = 0;',
      '  for (const row of entries) {',
      '    const rowTotal = Math.max(0, row.price) * Math.max(1, row.qty);',
      '    ledger[row.id] = (ledger[row.id] ?? 0) + rowTotal;',
      '    sumAmount += rowTotal;',
      '  }',
      '  const sortedIds = Object.keys(ledger).sort();',
      '  const digest = sortedIds.map(id => `${id}:${ledger[id]}`).join("|");',
      '  return { total: sumAmount, count: sortedIds.length, summary: digest };',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), `${fnA}\n`);
    fs.writeFileSync(path.join(repo, 'src', 'use.ts'), "import { computeOrderDigest } from './a';\ncomputeOrderDigest([]);\n");
    initConfig(repo);
    // Add an extraCheck scoped only to .rs files (must be skipped when only .ts changes)
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.extraChecks = [{ name: 'rust-only-gate', command: 'exit 1', extensions: ['.rs'] }];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Copying & renaming fnA -> fnB does NOT interrupt mid-refactor Stop hook,
    // but IS hard-blocked at commit-gate & creates .git/code-ratchet.cache.json
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), `${fnB}\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'use.ts'),
      "import { computeOrderDigest } from './a';\nimport { summarizeCartLedger } from './b';\ncomputeOrderDigest([]); summarizeCartLedger([]);\n"
    );
    const hookSilent = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(hookSilent.stdout, '', 'Stop hook must not interrupt mid-refactor duplicate-code edits');
    const commitDup = runCheck(repo, { changedOnly: true, isHook: true, isCommitGate: true, skipWarnings: true });
    assert.equal(commitDup.ok, false);
    assert.match(commitDup.errors.join('\n'), /\[duplicate-code\].*computeOrderDigest.*summarizeCartLedger/);
    assert.ok(!commitDup.errors.join('\n').includes('rust-only-gate'), 'extensions:[".rs"] extraCheck must be skipped on .ts edits');
    assert.ok(fs.existsSync(path.join(repo, '.git', 'code-ratchet.cache.json')), 'Expected warm .git cache file');

    // Warn mode emits yellow-zone warning without failing check
    cfg.duplicateCode = 'warn';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const warnRes = runCheck(repo, { skipExtraChecks: true, antiGaming: false });
    assert.equal(warnRes.ok, true);
    assert.ok(
      warnRes.warnings.some(w => w.includes('[yellow-zone] [duplicate-code]') && w.includes('summarizeCartLedger')),
      `Expected duplicate-code warning, got: ${warnRes.warnings.join('; ')}`
    );

    // Restoring error mode + inline ratchet-ignore:duplicate-code passes
    cfg.duplicateCode = { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), `// ratchet-ignore:duplicate-code\n${fnB}\n`);
    assert.equal(runCheck(repo, { skipExtraChecks: true, antiGaming: false }).ok, true);
  });
});

test('Contract 9: Rust raw strings do not pollute function/complexity scans & Stop hook records local stats', () => {
  // 1. Embedded JS inside Rust r#"..."#, r##"..."##, and br#"..."# must be stripped cleanly
  const rustWithEmbeddedJs = [
    'pub const DOM_JS: &str = r#"',
    '  function __embeddedCollector(items) {',
    '    for (const item of items) {',
    '      if (item && item.ok && item.ready) {',
    '        if (item.nested) { return item.nested; }',
    '      }',
    '    }',
    '    return null;',
    '  }',
    '"#;',
    'pub const BYTES: &[u8] = br##"function __fakeBytes() { if (a) { if (b) {} } }"##;',
    'pub fn real_rust_handler(flag: bool) -> i32 {',
    '  if flag { 1 } else { 0 }',
    '}',
  ].join('\n');

  const fns = scanFunctions(rustWithEmbeddedJs, '.rs');
  assert.deepEqual(fns.map(f => f.name), ['real_rust_handler']);
  const comp = measureFunctionComplexity(rustWithEmbeddedJs, fns[0], '.rs');
  assert.ok(comp.score <= 2, `Expected real_rust_handler complexity <= 2, got ${comp.score}`);

  // Python comment after r# must NOT trigger Rust raw string stripping
  const pySrc = 'x = r# "comment\ndef real_py_fn(a):\n    return a + 1\n';
  assert.deepEqual(scanFunctions(pySrc, '.py').map(f => f.name), ['real_py_fn']);

  // 2. Stop hook records blocked runs, auto-tightens, and surfaces telemetry in status
  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function runLegacy() { try { return 1; } catch {} }\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Trigger a Stop-hook block via real-time guardrail (newly added empty catch)
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      'export function runLegacy() { try { return 1; } catch {} }\nexport function newlyBroken() { try { return 2; } catch {} }\n'
    );
    const blocked = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(JSON.parse(blocked.stdout).decision, 'block');

    const afterBlock = readRepoStats(repo);
    assert.equal(afterBlock.runs.hook, 1);
    assert.equal(afterBlock.hookBlocked, 1);
    assert.equal(afterBlock.totalViolationsCaught, 1);
    assert.equal(afterBlock.byRule['ts-empty-catch'], 1);
    assert.equal(afterBlock.recent[0].kind, 'blocked');

    // Clean both new + legacy empty catches -> Stop hook passes and auto-tightens baseline
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function runLegacy() { return 1; }\n');
    const passed = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(passed.stdout, '');

    const afterTighten = readRepoStats(repo);
    assert.equal(afterTighten.runs.hook, 2);
    assert.equal(afterTighten.hookPass, 1);
    assert.equal(afterTighten.autoTightens, 1);
    assert.ok(afterTighten.baselinesTightened >= 1);
    assert.equal(afterTighten.recent[0].kind, 'tightened');

    // Retry cap / stop_hook_active bypass records hookBypassed without counting as pass or block
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function stillDirty() { try { return 3; } catch {} }\n');
    const bypassed = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: true }),
      { harness: 'claude' }
    );
    assert.equal(bypassed.stdout, '');

    const afterBypass = readRepoStats(repo);
    assert.equal(afterBypass.runs.hook, 3);
    assert.equal(afterBypass.hookPass, 1);
    assert.equal(afterBypass.hookBlocked, 1);
    assert.equal(afterBypass.hookBypassed, 1);
    assert.equal(afterBypass.recent[0].kind, 'bypassed');

    // status --repo-only --json and text output both surface local activity & auto-guardrails
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only', '--json'], { encoding: 'utf8' })
    );
    assert.equal(statusJson.stats.hookBlocked, 1);
    assert.equal(statusJson.stats.hookBypassed, 1);
    assert.equal(statusJson.stats.autoTightens, 1);

    const statusText = execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only'], { encoding: 'utf8' });
    assert.match(statusText, /Auto-guardrails : autoUpgrade=on .* autoTighten=on/);
    assert.match(statusText, /Local activity/);
    assert.match(statusText, /1 blocked, 1 bypassed/);
    assert.match(statusText, /1 auto-tighten/);
  });
});

test('Contract 10: ROI-tiered debt analyzer (P0-P3), CLI --debt/--json, calibrated caps (1000L/200L/strict), gen-6/22/25 upgrade, and restrained Stop hook', () => {
  assert.equal(DEFAULT_MAX_FN_LINES, 200);
  const emptyDebt = analyzeDebt(os.tmpdir());
  assert.equal(emptyDebt.tiers.P0.roi, 'highest');
  assert.equal(emptyDebt.tiers.P3.roi, 'low');

  const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `  const ${prefix}_${i} = ${i};`).join('\n');

  // 1. Legacy engineGen=5 upgrade: dead-only -> strict & fn cap 160 -> 150 freezes 155L fn, freezes dead export, blocks >150L regressions
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const legacy155Fn = `export function legacyMidFn() {\n${mkLines('mid', 202)}\n  return mid_0;\n}\n`;
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `export function localOnlyLegacy() { return 1; }\nexport function usedEntry() { return localOnlyLegacy(); }\n${legacy155Fn}`
    );
    fs.writeFileSync(path.join(repo, 'src', 'main.ts'), "import { usedEntry, legacyMidFn } from './legacy';\nusedEntry();\nlegacyMidFn();\n");
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 5,
        roots: ['src'],
        fileSize: { defaultMaxLines: 600, maxLines: {} },
        functionSize: { enabled: true, defaultMaxLines: 160, maxLines: {} },
        deadExports: { enabled: true, mode: 'dead-only', ignore: [], baseline: {} },
        patterns: [],
      }, null, 2)
    );

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.config.deadExports.mode, 'strict');
    assert.equal(up.config.functionSize.defaultMaxLines, 200);
    assert.deepEqual(up.config.deadExports.baseline['src/legacy.ts'], ['localOnlyLegacy']);
    assert.equal(up.config.functionSize.maxLines['src/legacy.ts::legacyMidFn'], 205);
    assert.equal(runCheck(repo).ok, true, 'upgraded legacy repo must pass without breaking');

    // Newly added 206-line function is blocked under new 200L default
    fs.writeFileSync(path.join(repo, 'src', 'fresh.ts'), `export function tooLongNew() {\n${mkLines('n', 204)}\n  return n_0;\n}\n`);
    fs.appendFileSync(path.join(repo, 'src', 'main.ts'), "import { tooLongNew } from './fresh';\ntooLongNew();\n");
    const blocked = runCheck(repo);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some(e => e.includes('[function-size] src/fresh.ts::tooLongNew')));
  });

  // 1b. Gen 21 -> Gen 22 deep-module calibration: raises exact 700/750 -> 1000 (releasing 820L file), lowers 180 -> 150 & .tsx 300 -> 250 (freezing clean legacy fns)
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'deep.ts'),
      `${Array.from({ length: 815 }, (_, i) => `const d_${i} = ${i};`).join('\n')}\nexport function mid165() {\n${mkLines('m', 162)}\n  return d_0 + m_0;\n}\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'Panel.tsx'),
      `export function Panel() {\n${mkLines('p', 266)}\n  return <div>{p_0}</div>;\n}\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { mid165 } from './deep';\nexport { Panel } from './Panel';\n");
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 21,
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        fileSize: { defaultMaxLines: 800, tierMaxLines: { '.ts': 700, '.tsx': 750 }, maxLines: { 'src/deep.ts': 982 } },
        functionSize: { enabled: true, defaultMaxLines: 180, tierMaxLines: { '.tsx': 300 }, maxLines: {} },
        complexity: { enabled: true, defaultMaxScore: 40, tierMaxScores: { '.tsx': 65 }, maxScores: {} },
        patterns: [],
      }, null, 2)
    );
    const up22 = evolveRepoConfig(repo);
    assert.equal(up22.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up22.fileSize.defaultMaxLines, 1000);
    assert.equal(up22.fileSize.tierMaxLines['.ts'], 1000);
    assert.equal(up22.fileSize.tierMaxLines['.tsx'], 1000);
    assert.deepEqual(up22.fileSize.maxLines, {}, '982L file under new 1000L cap must release cleanly from baseline');
    assert.equal(up22.functionSize.defaultMaxLines, 200);
    assert.equal(up22.functionSize.tierMaxLines['.tsx'], 300);
    assert.deepEqual(up22.functionSize.maxLines, {}, '165L/269L fns under Gen 25 relaxed 200L/300L caps must release cleanly');
    assert.equal(runCheck(repo).ok, true, 'Gen 21 -> 25 auto-upgrade must pass non-destructively');
  });

  // 1c. Gen 24 -> Gen 25 auto-upgrade relaxes exact old defaults (150/250/800/150) without touching stricter custom caps
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 24,
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        fileSize: { defaultMaxLines: 1000, maxLines: {} },
        functionSize: { enabled: true, defaultMaxLines: 150, tierMaxLines: { '.tsx': 250, '.jsx': 250 }, maxLines: {} },
        commit: { mode: 'strict', maxLines: 800, maxFiles: 15 },
        docSync: { mode: 'error', maxAgentDocLines: 150 },
        patterns: [],
      }, null, 2)
    );
    const relaxed = evolveRepoConfig(repo);
    assert.equal(relaxed.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(relaxed.functionSize.defaultMaxLines, 200);
    assert.deepEqual(relaxed.functionSize.tierMaxLines, { '.tsx': 300, '.jsx': 300 });
    assert.equal(relaxed.commit.maxLines, 1000);
    assert.equal(relaxed.docSync.maxAgentDocLines, 200);

    // Reverse boundary: stricter custom caps MUST be preserved untouched
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 24,
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        fileSize: { defaultMaxLines: 1000, maxLines: {} },
        functionSize: { enabled: true, defaultMaxLines: 120, tierMaxLines: { '.tsx': 220 }, maxLines: {} },
        commit: { mode: 'strict', maxLines: 600, maxFiles: 15 },
        docSync: { mode: 'error', maxAgentDocLines: 35 },
        patterns: [],
      }, null, 2)
    );
    const kept = evolveRepoConfig(repo);
    assert.equal(kept.functionSize.defaultMaxLines, 120);
    assert.deepEqual(kept.functionSize.tierMaxLines, { '.tsx': 220 });
    assert.equal(kept.commit.maxLines, 600);
    assert.equal(kept.docSync.maxAgentDocLines, 35);
  });

  // 2. Full P0-P3 ROI debt report (frozen + yellow-zone + surgical split/fn hints + stylesheet review + CLI --debt/--json + restrained Stop hook)
  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

    // P0: dead export + local-only export + thin shim + placeholder + duplicate pair
    fs.writeFileSync(path.join(repo, 'src', 'target.ts'), 'export function realTarget(x: number) { return x + 1; }\n');
    const dupBody = Array.from({ length: 12 }, (_, i) => `  const d${i} = input + ${i};`).join('\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'p0.ts'),
      [
        "import { realTarget } from './target';",
        'export function ghostDeadExport() { return 0; }',
        'export function localOnlyHelper() { return 7; }',
        'export function keepAlive() { return localOnlyHelper(); }',
        'export function oldShim(x: number) { return realTarget(x); }',
        'export function stubbedAction() { throw new Error("TODO implement"); }',
        `export function computeAlpha(input: number) {\n${dupBody}\n  return d0 + d1 + d2 + d3 + d4 + d5 + d6 + d7;\n}`,
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'p0dup.ts'),
      `export function computeBeta(val: number) {\n${dupBody.replace(/\binput\b/g, 'val')}\n  return d0 + d1 + d2 + d3 + d4 + d5 + d6 + d7;\n}\n`
    );

    // P1: ts-explicit-any + ts-empty-catch + long-line
    fs.writeFileSync(
      path.join(repo, 'src', 'p1.ts'),
      [
        'export function messyP1(x: any) {',
        '  try { return x; } catch (e) {}',
        `  const longStr = "${'a'.repeat(170)}";`,
        '  return longStr;',
        '}',
      ].join('\n')
    );

    // P2: high complexity (>35) + oversized phased function (>150L -> surgical fn hint) + yellow-zone fn (142/150 = 95%)
    const deeplyNested = [
      'export function knottyFn(a: number, b: number, c: number) {',
      '  if (a > 0) {',
      '    for (let i = 0; i < a; i++) {',
      '      if (b > 0) {',
      '        while (c > 0) {',
      '          if (i % 2 === 0 && b > 1 || c > 2) {',
      '            if (a > 3) {',
      "              if (b > 4) {",
      "                if (c > 5) {",
      "                  if (a > 6) {",
      "                    c--;",
      "                  } else {",
      "                    c -= 3;",
      "                  }",
      "                }",
      "              } else {",
      '                c -= 2;',
      '              }',
      '            }',
      '          }',
      '        }',
      '      }',
      '    }',
      '  }',
      '  return a + b + c;',
      '}',
    ].join('\n');
    const oversizedPhasedFn = [
      'export function oversizedPipeline(step: string) {',
      '  // 1. Validate request payload',
      mkLines('val', 70),
      '  // 2. Persist state ledger',
      mkLines('per', 70),
      '  // 3. Emit audit event',
      mkLines('aud', 70),
      '  return step;',
      '}',
    ].join('\n');
    const yellowFn = `export function nearCapFn() {\n${mkLines('yf', 184)}\n  return yf_0;\n}\n`;
    fs.writeFileSync(path.join(repo, 'src', 'p2.ts'), `${deeplyNested}\n${oversizedPhasedFn}\n${yellowFn}`);

    // P3: oversized code monolith (>1000L with cohesive cluster -> surgical split hint) + large stylesheet (>1000L)
    const invoiceCluster = [
      'function formatInvoiceRow(n: number) {', mkLines('row', 28), '  return String(n);', '}',
      'function calculateInvoiceTax(n: number) {', mkLines('tax', 28), '  return n * 2;', '}',
      'export function renderInvoiceBundle(n: number) {',
      '  const a = formatInvoiceRow(n);',
      '  const b = calculateInvoiceTax(n);',
      mkLines('bundle', 32),
      '  return a + String(b);',
      '}',
    ].join('\n');
    const fillerFns = Array.from({ length: 19 }, (_, idx) =>
      `export function miscTask${idx}() {\n${mkLines(`m${idx}`, 48)}\n  return ${idx};\n}`
    ).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'monolith.ts'), `${invoiceCluster}\n${fillerFns}\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'theme.css'),
      Array.from({ length: 1030 }, (_, i) => `.tok-${i} { color: #111; }`).join('\n')
    );

    // Entrypoint referencing non-dead symbols so dead-export classification is crisp
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      [
        "import { keepAlive, oldShim, stubbedAction, computeAlpha } from './p0';",
        "import { computeBeta } from './p0dup';",
        "import { messyP1 } from './p1';",
        "import { knottyFn, oversizedPipeline, nearCapFn } from './p2';",
        "import { renderInvoiceBundle } from './monolith';",
        'export const all = [keepAlive, oldShim, stubbedAction, computeAlpha, computeBeta, messyP1, knottyFn, oversizedPipeline, nearCapFn, renderInvoiceBundle];',
      ].join('\n')
    );

    const { config } = initConfig(repo);
    assert.equal(config.deadExports.mode, 'strict');
    assert.equal(config.functionSize.defaultMaxLines, 200);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'freeze'], { cwd: repo, stdio: 'ignore' });

    const report = analyzeDebt(repo);
    assert.equal(report.enabled, true);
    assert.ok(report.tiers.P0.count >= 5, `expected >=5 P0 items, got ${report.tiers.P0.count}`);
    assert.ok(report.tiers.P0.items.some(i => i.kind === 'dead-export' && i.symbol === 'ghostDeadExport'));
    assert.ok(report.tiers.P0.items.some(i => i.kind === 'local-only-export' && i.symbol === 'localOnlyHelper'));
    assert.ok(report.tiers.P0.items.some(i => i.kind === 'thin-shim' && i.symbol === 'oldShim'));
    assert.ok(report.tiers.P0.items.some(i => i.kind === 'placeholder' && i.file === 'src/p0.ts'));
    assert.ok(report.tiers.P0.items.some(i => i.kind === 'duplicate-code'));

    assert.ok(report.tiers.P1.count >= 3, `expected >=3 P1 pattern items, got ${report.tiers.P1.count}`);
    assert.ok(report.tiers.P1.items.some(i => i.ruleId === 'ts-explicit-any'));
    assert.ok(report.tiers.P1.items.some(i => i.ruleId === 'ts-empty-catch'));
    assert.ok(report.tiers.P1.items.some(i => i.ruleId === 'long-line'));
    assert.ok(report.tiers.P1.expectedReduction.totalHits >= 3);

    assert.ok(report.tiers.P2.items.some(i => i.kind === 'complexity' && i.target === 'src/p2.ts::knottyFn'));
    const oversizedFnItem = report.tiers.P2.items.find(i => i.kind === 'function-size' && i.target === 'src/p2.ts::oversizedPipeline');
    assert.ok(oversizedFnItem, 'expected oversized function in P2');
    assert.match(oversizedFnItem.hint ?? '', /surgical fn hint:/);
    assert.ok(report.tiers.P2.items.some(i => i.kind === 'yellow-zone-function' && i.target === 'src/p2.ts::nearCapFn'));

    const monolithItem = report.tiers.P3.items.find(i => i.kind === 'file-size' && i.file === 'src/monolith.ts');
    assert.ok(monolithItem, 'expected oversized code file in P3');
    assert.match(monolithItem.hint ?? '', /surgical split hint:/);
    const cssItem = report.tiers.P3.items.find(i => i.kind === 'stylesheet-size' && i.file === 'src/theme.css');
    assert.ok(cssItem && cssItem.isStylesheet, 'expected stylesheet-size item in P3');
    assert.match(cssItem.hint ?? '', /approve/);

    const formatted = formatDebtReport(report).join('\n');
    assert.match(formatted, /ROI Debt Report \(P0 highest -> P3 review\)/);
    assert.match(formatted, /P0 \[Highest ROI/);
    assert.match(formatted, /surgical fn hint:/);
    assert.match(formatted, /surgical split hint:/);

    // CLI status --debt --json & check --debt --json & check --debt --out
    const statusDebtJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only', '--debt', '--json'], { encoding: 'utf8' })
    );
    assert.equal(statusDebtJson.debt.totalItems, report.totalItems);
    assert.equal(statusDebtJson.debt.tiers.P0.roi, 'highest');

    const checkDebtJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'check', repo, '--readonly', '--debt', '--json'], { encoding: 'utf8' })
    );
    assert.equal(checkDebtJson.ok, true);
    assert.equal(checkDebtJson.debt.tiers.P3.count, report.tiers.P3.count);

    const outPath = path.join(repo, 'debt-report.json');
    const outSummary = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'check', repo, '--readonly', '--debt', '--json', '--out', outPath], { encoding: 'utf8' })
    );
    assert.equal(outSummary.debtTotal, report.totalItems);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).debt.totalItems, report.totalItems);
    fs.rmSync(outPath, { force: true });

    // Restrained Stop Hook: touching an unrelated clean file NEVER triggers pass-by clearing of legacy P0-P3 debt
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export function cleanTouch() { return 42; }\n');
    fs.appendFileSync(path.join(repo, 'src', 'index.ts'), "\nimport { cleanTouch } from './clean';\nexport const cleanRef = cleanTouch;\n");
    const hookRes = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(hookRes.stdout, '', 'Stop hook must remain passive and never demand pass-by legacy debt clearing');
  });
});

test('Contract 11: JSX/TSX tiered fn/complexity caps, long-line JSX exemption, shadcn components/ui & generated* glob excludes, and gen-7 auto-migration', () => {
  // 1. Glob & substring path matcher boundary matrix
  const pathCases = [
    ['src/components/ui/card.tsx', 'components/ui/**', true],
    ['components/ui/dialog.tsx', 'components/ui/**', true],
    ['src/components/uikit/card.tsx', 'components/ui/**', false],
    ['scripts/templates/math1-linear/generated_v2/q01.py', 'scripts/templates/**/generated*/', true],
    ['scripts/templates/generated/q01.py', 'scripts/templates/**/generated*/', true],
    ['scripts/templates/math1-linear/generator.py', 'scripts/templates/**/generated*/', false],
    ['scripts/templates/math1-linear/generated_v2/q01.py', '/generated*/', true],
    ['generated_out/types.ts', '/generated*/', true],
    ['src/generator.ts', '/generated*/', false],
    ['src/Button.stories.tsx', '*.stories.*', true],
  ];
  for (const [rel, pattern, expected] of pathCases) {
    assert.equal(matchesPathPattern(rel, pattern), expected, `matchesPathPattern(${rel}, ${pattern})`);
  }

  // 2. Tiered fn/complexity caps & Crash Early config validation
  assert.equal(defaultFnCapForFile('src/App.tsx'), 300);
  assert.equal(defaultFnCapForFile('src/App.jsx'), 300);
  assert.equal(defaultFnCapForFile('src/engine.ts'), 200);
  assert.equal(defaultComplexityCapForFile('src/App.tsx'), 65);
  assert.equal(defaultComplexityCapForFile('src/engine.ts'), 40);
  assert.throws(
    () => parseRatchetConfig({ version: 1, functionSize: { tierMaxLines: { '.tsx': 0 } } }),
    err => err.code === 'VALIDATION_ERROR'
  );
  assert.throws(
    () => parseRatchetConfig({ version: 1, complexity: { tierMaxScores: { '.tsx': -5 } } }),
    err => err.code === 'VALIDATION_ERROR'
  );

  // 3. Real Next.js + Tailwind + shadcn + generated* templates repo: zero false positives, real logic regressions still blocked
  const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `  const ${prefix}_${i} = ${i};`).join('\n');
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ dependencies: { tailwindcss: '^4.0.0' } }));
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src', 'components', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'templates', 'math1-linear', 'generated_v2'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { PracticeApp } from './PracticeApp';\n");
    fs.writeFileSync(path.join(repo, 'src', 'PracticeApp.tsx'), 'export function PracticeApp() { return <div />; }\n');
    initConfig(repo);

    // Add realistic 180L TSX component with long Tailwind className (>200 chars) + moderate JSX conditional complexity (~26)
    const jsxComponent = [
      'export function PracticeApp({ a, b, c, items }: { a: boolean; b: boolean; c: boolean; items: string[] }) {',
      mkLines('state', 145),
      `  const cls = "${'flex items-center justify-between gap-2 rounded-lg border px-4 py-2 text-sm '.repeat(3)}";`,
      '  return (',
      '    <div className={cls}>',
      '      {a && (',
      '        <div>',
      '          {items.map(it => {',
      '            if (b && c) {',
      '              if (it.length > 2) {',
      '                return <span key={it}>{c ? it : "x"}</span>;',
      '              }',
      '            }',
      '            return <span key={it}>{b ? it : "y"}</span>;',
      '          })}',
      '        </div>',
      '      )}',
      '      {b && (c ? <div>yes</div> : <div>no</div>)}',
      '      {a && b && <div>both</div>}',
      '    </div>',
      '  );',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'PracticeApp.tsx'), jsxComponent);
    // shadcn primitives with unused sibling exports -> auto-exempt
    fs.writeFileSync(
      path.join(repo, 'src', 'components', 'ui', 'card.tsx'),
      'export function Card() { return <div />; }\nexport function CardHeader() { return <div />; }\nexport function CardFooter() { return <div />; }\n'
    );
    // generated* directory Python template with 190-line fn -> auto-exempt
    const pyBody = Array.from({ length: 185 }, (_, i) => `    x_${i} = ${i}`).join('\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'templates', 'math1-linear', 'generated_v2', 'q01.py'),
      `def gen_question():\n${pyBody}\n    return x_0\n`
    );

    const okRes = runCheck(repo);
    assert.equal(okRes.ok, true, `Expected clean pass for realistic TSX/shadcn/generated*, got: ${okRes.errors.join('\n')}`);
    assert.ok(!okRes.warnings.some(w => w.includes('PracticeApp')), '180L TSX fn must not trigger 120L yellow-zone warning');

    // Oversized >300L TSX component IS still blocked, and logic .ts long-line IS still blocked
    fs.writeFileSync(
      path.join(repo, 'src', 'PracticeApp.tsx'),
      `export function PracticeApp() {\n${mkLines('huge', 305)}\n  return <div />;\n}\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'logic.ts'), `export const packed = "${'x'.repeat(175)}";\n`);
    fs.appendFileSync(path.join(repo, 'src', 'index.ts'), "export { packed } from './logic';\n");
    const blocked = runCheck(repo);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some(e => e.includes('[function-size] src/PracticeApp.tsx::PracticeApp')));
    assert.ok(blocked.errors.some(e => e.includes('[long-line] src/logic.ts')));
  });

  // 4. Legacy engineGen=6 -> engineGen=7 auto-migration cleans fake TSX long-line, TSX fn/complexity, shadcn, and generated* debt
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src', 'components', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'templates', 'generated_v2'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'View.tsx'),
      `export function View() {\n${mkLines('v', 155)}\n  return <div className="${'px-2 py-1 text-sm '.repeat(12)}" />;\n}\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { View } from './View';\n");
    fs.writeFileSync(path.join(repo, 'src', 'components', 'ui', 'dialog.tsx'), 'export function DialogTrigger() { return null; }\n');
    const pyBody = Array.from({ length: 150 }, (_, i) => `    v_${i} = ${i}`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'templates', 'generated_v2', 'q.py'), `def tmpl():\n${pyBody}\n    return v_0\n`);

    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 6,
        roots: ['src'],
        extensions: ['.ts', '.tsx', '.py'],
        fileSize: { defaultMaxLines: 600, tierMaxLines: { '.tsx': 450, '.ts': 600, '.py': 900 }, exclude: ['/generated/'], maxLines: {} },
        functionSize: { enabled: true, defaultMaxLines: 120, maxLines: { 'src/View.tsx::View': 159, 'src/templates/generated_v2/q.py::tmpl': 152 } },
        complexity: { enabled: true, defaultMaxScore: 20, maxScores: {} },
        deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: { 'src/components/ui/dialog.tsx': ['DialogTrigger'] } },
        patterns: [
          { id: 'long-line', extensions: ['.ts', '.tsx', '.py'], pattern: '^.{161,}$', budget: { 'src/View.tsx': 1 } },
        ],
      }, null, 2)
    );

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.config.fileSize.tierMaxLines['.tsx'], 1000);
    assert.equal(up.config.fileSize.tierMaxLines['.ts'], 1000);
    assert.equal(up.config.fileSize.tierMaxLines['.py'], 1100);
    assert.equal(up.config.functionSize.defaultMaxLines, 200);
    assert.equal(up.config.functionSize.tierMaxLines['.tsx'], 300);
    assert.equal(up.config.complexity.defaultMaxScore, 40);
    assert.equal(up.config.complexity.tierMaxScores['.tsx'], 65);
    assert.equal(up.config.fragmentation.mode, 'error');
    assert.ok(up.config.fileSize.exclude.includes('/generated*/'));
    const longRule = up.config.patterns.find(p => p.id === 'long-line');
    assert.ok(!longRule.extensions.includes('.tsx'));
    assert.deepEqual(longRule.budget, {});
    assert.deepEqual(up.config.functionSize.maxLines, {});
    assert.deepEqual(up.config.deadExports.baseline, {});
    assert.equal(runCheck(repo).ok, true);
  });

  // 5. Rust silent-discard exempts channel send/try_send while blocking real I/O discard; test-only .py does not activate Python rules
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'tests', 'mock.py'), 'def m():\n    pass\n');
    fs.writeFileSync(path.join(repo, 'src', 'lib.rs'), 'pub fn init() {}\n');
    const { config } = initConfig(repo);
    assert.ok(!config.patterns.some(p => p.id === 'python-bare-except'), 'test-only .py must not enable python rules');

    // Channel sends are idiomatic in async Rust -> allowed; atomic_write_json discard -> blocked
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      'pub fn notify(tx: &Tx) {\n  let _ = tx.send(true);\n  let _ = tx.try_send(1);\n  let _ = tx.send_replace(2);\n}\n'
    );
    assert.equal(runCheck(repo).ok, true, 'Rust channel send/try_send discards must not false-positive');

    fs.appendFileSync(path.join(repo, 'src', 'lib.rs'), 'pub fn save() { let _ = atomic_write_json("/tmp/x"); }\n');
    const blocked = runCheck(repo);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some(e => e.includes('[rust-silent-discard]')));
  });
});

test('Contract 12: PreToolUse pre-edit gate (Antigravity, Claude, Codex apply_patch), delete-first pass, 5-line deadlock buffer, placeholder deny, anti-gaming ask, and fail-open', () => {
  assert.equal(JSON.parse(evaluatePreEditResult(JSON.stringify({ toolCall: { name: 'read_file', args: {} } }), { harness: 'antigravity' }).stdout).decision, 'allow');

  // Malformed JSON always fails open
  assert.equal(JSON.parse(evaluatePreEditResult('{not-json', { harness: 'antigravity' }).stdout).decision, 'allow');
  assert.equal(evaluatePreEditResult('{not-json', { harness: 'claude' }).stdout, '');

  const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `  const ${prefix}_${i} = ${i};`).join('\n');

  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

    // Create a ~995-line file (just under 1000L .ts cap) with a cohesive extractable cluster so surgical split hint triggers
    const cluster = [
      'function formatInvoiceRow(n: number) {', mkLines('row', 28), '  return String(n);', '}',
      'function calculateInvoiceTax(n: number) {', mkLines('tax', 28), '  return n * 2;', '}',
      'export function renderInvoiceBundle(n: number) {',
      '  return formatInvoiceRow(n) + String(calculateInvoiceTax(n));',
      '}',
    ].join('\n');
    const filler = Array.from({ length: 18 }, (_, idx) =>
      `export function task${idx}() {\n${mkLines(`t${idx}`, 48)}\n  return ${idx};\n}`
    ).join('\n');
    const fullSrc = `${cluster}\n${filler}\n// MARKER_A\nexport const tail = 1;\n`;
    const bigFile = path.join(repo, 'src', 'big.ts');
    fs.writeFileSync(bigFile, fullSrc);
    fs.writeFileSync(path.join(repo, 'src', 'small.ts'), '// ratchet-ignore:ts-empty-catch\ntry {} catch (e) {}\nexport const x = 1;\n');
    initConfig(repo);
    const bigLines = fullSrc.split('\n').length;
    assert.ok(bigLines >= 980 && bigLines <= 1000, `expected ~995 lines, got ${bigLines}`);

    // 1. Antigravity edit_file: delete/shrink (delta < 0) -> ALLOW
    const agShrink = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: bigFile, Target: `  const row_0 = 0;\n  const row_1 = 1;\n  const row_2 = 2;`, Replacement: '  const row_0 = 0;' } },
    }), { harness: 'antigravity' });
    assert.equal(JSON.parse(agShrink.stdout).decision, 'allow');

    // 2. Antigravity edit_file: small transition (+3 lines <= 5 buffer) -> ALLOW (no multi-step deadlock)
    const agSmall = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: bigFile, Target: '// MARKER_A', Replacement: "import { a } from './a';\nimport { b } from './b';\nimport { c } from './c';\n// MARKER_A" } },
    }), { harness: 'antigravity' });
    assert.equal(JSON.parse(agSmall.stdout).decision, 'allow');

    // 3. Antigravity edit_file: net +12 lines pushing past 600 cap -> DENY with surgical split hint
    const bigAddition = Array.from({ length: 15 }, (_, i) => `export const extra_${i} = ${i};`).join('\n');
    const agDeny = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: bigFile, Target: '// MARKER_A', Replacement: `${bigAddition}\n// MARKER_A` } },
    }), { harness: 'antigravity' });
    const agDenyJson = JSON.parse(agDeny.stdout);
    assert.equal(agDenyJson.decision, 'deny');
    assert.match(agDenyJson.reason, /\[pre-edit:file-size\] src\/big\.ts/);
    assert.match(agDenyJson.reason, /surgical split hint:/);

    // 4. Antigravity call_mcp_tool (apply_edits) pushing past cap -> DENY
    const mcpDeny = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'agy-dart_fast',
          ToolName: 'apply_edits',
          Arguments: { cwd: repo, edits: [{ path: 'src/big.ts', hunks: [{ target: '// MARKER_A', replacement: `${bigAddition}\n// MARKER_A` }] }] },
        },
      },
    }), { harness: 'antigravity' });
    assert.equal(JSON.parse(mcpDeny.stdout).decision, 'deny');

    // 5. Fast-path CLI script scripts/pre-edit-hook.mjs on non-edit MCP call -> ALLOW
    const nonEditOut = execFileSync(process.execPath, [PRE_EDIT_HOOK_PATH, '--harness', 'antigravity'], {
      input: JSON.stringify({ cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agy-dart_fast', ToolName: 'batch_search' } } }),
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(nonEditOut).decision, 'allow');

    // 6. Claude Code Edit/Write/MultiEdit: file-size deny, placeholder deny, unchanged context allow, new directive ask
    const claudeDenySize = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(repo, 'src', 'huge-new.ts'), content: Array.from({ length: 1015 }, (_, i) => `const v${i} = ${i};`).join('\n') },
    }), { harness: 'claude' });
    const claudeDenyObj = JSON.parse(claudeDenySize.stdout);
    assert.equal(claudeDenyObj.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(claudeDenyObj.hookSpecificOutput.permissionDecisionReason, /\[pre-edit:file-size\]/);

    const claudePlaceholder = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {
        file_path: path.join(repo, 'src', 'small.ts'),
        old_string: 'export const x = 1;',
        new_string: 'export const x = 1;\n// ... existing code ...\nexport function stub() { throw new Error("TODO implement"); }',
      },
    }), { harness: 'claude' });
    const claudePhObj = JSON.parse(claudePlaceholder.stdout);
    assert.equal(claudePhObj.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(claudePhObj.hookSpecificOutput.permissionDecisionReason, /\[pre-edit:placeholder\]/);

    // Unchanged context line containing existing ratchet-ignore must NOT false-positive
    const claudeContextOk = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {
        file_path: path.join(repo, 'src', 'small.ts'),
        old_string: '// ratchet-ignore:ts-empty-catch\ntry {} catch (e) {}\nexport const x = 1;',
        new_string: '// ratchet-ignore:ts-empty-catch\ntry {} catch (e) {}\nexport const x = 2;',
      },
    }), { harness: 'claude' });
    assert.equal(claudeContextOk.stdout, '');

    // Adding a NEW ratchet-ignore prompts human confirmation ('ask') instead of deadlocking
    const claudeAsk = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {
        file_path: path.join(repo, 'src', 'small.ts'),
        old_string: 'export const x = 1;',
        new_string: '// ratchet-ignore:long-line\nexport const x = 1;',
      },
    }), { harness: 'claude' });
    const claudeAskObj = JSON.parse(claudeAsk.stdout);
    assert.equal(claudeAskObj.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(claudeAskObj.hookSpecificOutput.permissionDecisionReason, /\[pre-edit:anti-gaming\]/);

    // 7. Codex CLI apply_patch: net +15 lines over cap -> DENY; net delete -> ALLOW
    const codexAddPatch = [
      '*** Begin Patch',
      '*** Update File: src/big.ts',
      '@@',
      ' // MARKER_A',
      ...Array.from({ length: 15 }, (_, i) => `+export const p_${i} = ${i};`),
      '*** End Patch',
    ].join('\n');
    const codexDeny = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { command: codexAddPatch },
    }), { harness: 'claude' });
    assert.equal(JSON.parse(codexDeny.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const codexDelPatch = [
      '*** Begin Patch',
      '*** Update File: src/big.ts',
      '@@',
      '-  const row_0 = 0;',
      '-  const row_1 = 1;',
      '-  const row_2 = 2;',
      '+  const row_0 = 0;',
      '*** End Patch',
    ].join('\n');
    const codexAllow = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { command: codexDelPatch },
    }), { harness: 'codex' });
    assert.equal(codexAllow.stdout, '');

    // 8. Opt-in protectedPaths blocks edits & deletes to migrations/** or src/gen/** across harnesses
    assert.throws(
      () => parseRatchetConfig({ version: 1, protectedPaths: [123] }),
      err => err.code === 'VALIDATION_ERROR'
    );
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgObj.protectedPaths = ['migrations/**', 'src/gen/**'];
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));

    const agProtected = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'migrations', '001_init.sql'), Target: 'SELECT 1;', Replacement: 'SELECT 2;' } },
    }), { harness: 'antigravity' });
    assert.equal(JSON.parse(agProtected.stdout).decision, 'deny');
    assert.match(JSON.parse(agProtected.stdout).reason, /\[pre-edit:protected-path\] migrations\/001_init\.sql/);

    const codexDelProtected = evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Delete File: migrations/001_init.sql\n*** End Patch' },
    }), { harness: 'codex' });
    assert.equal(JSON.parse(codexDelProtected.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // 9. Pre-edit telemetry: deny/ask/allow recorded in .git stats without writing allow noise to recent
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: bigFile, Target: '// MARKER_A', Replacement: `${bigAddition}\n// MARKER_A` } },
    }), { harness: 'antigravity' });
    evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(repo, 'src', 'small.ts'), old_string: 'export const x = 1;', new_string: '// ratchet-ignore:long-line\nexport const x = 1;' },
    }), { harness: 'claude' });
    // Normal allow edit increments preEditAllow denominator without adding recent event noise
    evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'small.ts'), Target: 'export const x = 1;', Replacement: 'export const x = 2;' } },
    }), { harness: 'antigravity' });

    const preStats = readRepoStats(repo);
    assert.equal(preStats.preEditAllow, 1);
    assert.equal(preStats.preEditBlocked, 1);
    assert.equal(preStats.preEditAsked, 1);
    assert.equal(preStats.runs.preEdit, 3);
    assert.equal(preStats.recent.length, 2);
    assert.equal(preStats.byRule['pre-edit:file-size'], 1);
    assert.equal(preStats.byRule['pre-edit:anti-gaming'], 1);
    assert.ok(preStats.surgicalHints >= 1);

    const statusOut = execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only'], { encoding: 'utf8' });
    assert.match(statusOut, /3 Pre-edit \(1 allow, 1 blocked, 1 ask\)/);
  });
});

test('Contract 13: anti-fragmentation counter-metrics (prop/param bloat + single-caller companion splits) and 30d git-churn debt ranking', () => {
  // 1. Config Crash Early on invalid fragmentation section
  for (const bad of [
    { fragmentation: 'bogus' },
    { fragmentation: { mode: 'strict' } },
    { fragmentation: { maxParams: 0 } },
    { fragmentation: { maxProps: -1 } },
    { fragmentation: { companionWarn: 'yes' } },
  ]) {
    assert.throws(() => parseRatchetConfig(bad), err => err?.code === 'VALIDATION_ERROR');
  }

  // 2. Signature bloat blocks >12 destructured props & >7 positional params (exempting receivers & constructors), and flags single-caller companion splits
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { ParentView } from './contacts';\n");
    fs.writeFileSync(path.join(repo, 'src', 'contacts.tsx'), 'export function ParentView() { return <div />; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'workspace.rs'), 'pub fn init() {}\n');
    fs.writeFileSync(path.join(repo, 'src', 'lib.rs'), 'pub mod workspace;\npub use workspace::{Repo, init, call_helper};\n');
    initConfig(repo);

    // 2a. Valid Rust method with &mut self + 7 params (=7 effective) & constructor with 9 params -> allowed
    fs.writeFileSync(
      path.join(repo, 'src', 'workspace.rs'),
      [
        'pub struct Repo;',
        'impl Repo {',
        '  pub fn new(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32, h: i32, i: i32) -> Self { Self }',
        '  pub fn update(&mut self, a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32) -> i32 { a + b + c + d + e + f + g }',
        '}',
      ].join('\n')
    );
    assert.equal(runCheck(repo).ok, true, 'receiver + 7 params and Rust new() constructor must not false-positive');

    // 2b. Forced companion split with 14 destructured props & single caller -> hard error + companion-split warning + P1 debt
    const props14 = Array.from({ length: 14 }, (_, i) => `p${i}`).join(', ');
    fs.writeFileSync(
      path.join(repo, 'src', 'contacts-sections.tsx'),
      `export function SidebarSectionChats({ ${props14} }: any) {\n  return <div>{p0}</div>;\n}\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'contacts.tsx'),
      "import { SidebarSectionChats } from './contacts-sections';\nexport function ParentView() { return <SidebarSectionChats />; }\n"
    );
    // Forced Rust helper with 8 positional params + single caller
    fs.writeFileSync(
      path.join(repo, 'src', 'workspace_helpers.rs'),
      'pub fn apply_bot_scalar_updates(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32, h: i32) -> i32 { a + h }\n'
    );
    fs.appendFileSync(path.join(repo, 'src', 'workspace.rs'), '\npub fn call_helper() -> i32 { apply_bot_scalar_updates(1,2,3,4,5,6,7,8) }\n');

    const bad = runCheck(repo);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some(e => e.includes('[fragmentation]') && e.includes('SidebarSectionChats') && e.includes('14 props')));
    assert.ok(bad.errors.some(e => e.includes('[fragmentation]') && e.includes('apply_bot_scalar_updates') && e.includes('8 params')));
    assert.ok(bad.warnings.some(w => w.includes('[fragmentation-warn]') && w.includes('contacts-sections.tsx')));
    assert.ok(bad.warnings.some(w => w.includes('[fragmentation-warn]') && w.includes('workspace_helpers.rs')));

    // Inline escape hatch ratchet-ignore:fragmentation works when explicitly needed
    fs.writeFileSync(
      path.join(repo, 'src', 'workspace_helpers.rs'),
      '// ratchet-ignore:fragmentation\npub fn apply_bot_scalar_updates(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32, h: i32) -> i32 { a + h }\n'
    );
    const afterIgnore = runCheck(repo);
    assert.ok(!afterIgnore.errors.some(e => e.includes('apply_bot_scalar_updates')));

    // Shared companion file referenced by >=2 files must NOT trigger single-caller companion warning
    fs.writeFileSync(path.join(repo, 'src', 'other.tsx'), "import { SidebarSectionChats } from './contacts-sections';\nexport const x = SidebarSectionChats;\n");
    const sharedRes = runCheck(repo);
    assert.ok(!sharedRes.warnings.some(w => w.includes('contacts-sections.tsx')), 'multi-caller module must not trigger single-caller split warning');
  });

  // 3. Git churn ranking: HOT file ranks ahead of larger COLD file in P3 debt report with explicit COLD keep-exempt guidance
  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const mkBody = (prefix, n) => Array.from({ length: n }, (_, i) => `const ${prefix}_${i} = ${i};`).join('\n');
    // coldBig is larger (1080L) but touched only once; hotMid is smaller (1025L) but edited 5 times in last 30 days
    fs.writeFileSync(path.join(repo, 'src', 'coldBig.ts'), `${mkBody('c', 1078)}\nexport const cold = c_0;\n`);
    fs.writeFileSync(path.join(repo, 'src', 'hotMid.ts'), `${mkBody('h', 1023)}\nexport const hot = h_0;\n`);
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { cold } from './coldBig';\nexport { hot } from './hotMid';\n");
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(repo, 'src', 'hotMid.ts'), `${mkBody('h', 1023)}\nexport const hot = h_0 + ${i};\n`);
      execFileSync('git', ['add', 'src/hotMid.ts'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', `churn ${i}`], { cwd: repo, stdio: 'ignore' });
    }

    const debt = analyzeDebt(repo);
    assert.equal(debt.churn.available, true);
    const p3 = debt.tiers.P3.items;
    assert.equal(p3.length, 2);
    assert.equal(p3[0].file, 'src/hotMid.ts', 'HOT churn file must rank ahead of larger COLD file');
    assert.equal(p3[0].churn.heat, 'HOT');
    assert.equal(p3[1].file, 'src/coldBig.ts');
    assert.equal(p3[1].churn.heat, 'COLD');
    assert.match(p3[1].hint, /COLD 1 commits\/30d.*avoid splitting/);

    const formatted = formatDebtReport(debt).join('\n');
    assert.match(formatted, /hotMid\.ts.*\[HOT 5c\/30d\]/);
    assert.match(formatted, /coldBig\.ts.*\[COLD 1c\/30d · keep exempt\?\]/);
  });
});

test('Contract 14: .mts/.cts single-source guardrails, Gen-10 migration freeze, and lazy code-split exemption', () => {
  // 1. Fresh repo with .mts/.cts: deadExports, ref corpus, .d.mts/.d.cts exempt, fn scan (typed arrow), patterns, 700L cap, lazy split
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'types.d.mts'), 'export declare const ignoredDtsExport: string;\n');
    fs.writeFileSync(path.join(repo, 'src', 'shared.ts'), 'export function usedByMts() { return 1; }\n');
    fs.writeFileSync(
      path.join(repo, 'scripts', 'runner.mts'),
      "import { usedByMts } from '../src/shared.mjs';\nexport const run = () => usedByMts();\n"
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'english-question-section.tsx'),
      'export function EnglishQuestionSection() { return <div>ok</div>; }\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'page-view.tsx'),
      "import dynamic from 'next/dynamic';\nconst LazySection = dynamic(() => import('./english-question-section'), { ssr: false });\nexport function PageView() { return <LazySection />; }\n"
    );

    const { config } = initConfig(repo);
    assert.ok(config.extensions.includes('.mts') && config.extensions.includes('.cts'));
    assert.equal(config.fileSize.tierMaxLines['.mts'], 1000);
    assert.equal(config.fileSize.tierMaxLines['.cts'], 1000);
    assert.ok(config.fileSize.exclude.includes('.d.mts') && config.fileSize.exclude.includes('.d.cts'));

    const clean = runCheck(repo);
    assert.equal(clean.ok, true, `unexpected errors: ${clean.errors.join('; ')}`);
    assert.ok(!clean.warnings.some(w => w.includes('english-question-section.tsx')), 'next/dynamic lazy chunk must not warn as forced split');

    // Typed-return TS/MTS arrow fn must be scanned
    const bigTypedArrow = [
      'export const typedArrow = async (x: string): Promise<number> => {',
      ...Array.from({ length: 205 }, (_, i) => `  const v_${i} = ${i};`),
      '  return x.length + v_0;',
      '};',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'job.mts'), bigTypedArrow);
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.cts'),
      'export function deadCtsHelper(a: any) {\n  try { return a; } catch {}\n}\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      "export { usedByMts } from './shared';\nexport { typedArrow } from './job.mjs';\nexport { PageView } from './page-view';\n"
    );

    const reg = runCheck(repo);
    assert.equal(reg.ok, false);
    assert.ok(reg.errors.some(e => e.includes('[function-size]') && e.includes('src/job.mts::typedArrow')));
    assert.ok(reg.errors.some(e => e.includes('[dead-exports]') && e.includes('src/legacy.cts') && e.includes('deadCtsHelper')));
    assert.ok(reg.errors.some(e => e.includes('[ts-explicit-any]') && e.includes('src/legacy.cts')));
    assert.ok(reg.errors.some(e => e.includes('[ts-empty-catch]') && e.includes('src/legacy.cts')));
  });

  // 2. Existing engineGen=9 repo with pre-existing .mts/.cts debt auto-upgrades to Gen 10, freezes legacy .mts/.cts debt, and blocks new regressions
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(
      path.join(repo, 'src', 'old-script.mts'),
      'export function oldDeadMts(val: any) {\n  try { return val; } catch {}\n}\n'
    );
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify(
        {
          version: 1,
          engineGen: 9,
          roots: ['src'],
          extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
          fileSize: { defaultMaxLines: 800, tierMaxLines: { '.ts': 700, '.tsx': 750 }, exclude: ['.d.ts'], maxLines: {} },
          functionSize: { enabled: true, defaultMaxLines: 180, maxLines: {} },
          complexity: { enabled: true, defaultMaxScore: 40, maxScores: {} },
          deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
          thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
          placeholder: { enabled: true, exclude: [], baseline: {} },
          duplicateCode: { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] },
          fragmentation: { mode: 'error', maxParams: 7, maxProps: 12, companionWarn: true, exclude: [], baseline: {} },
          patterns: [
            { id: 'ts-explicit-any', roots: ['src'], extensions: ['.ts', '.tsx'], exclude: ['.d.ts'], pattern: '(?::\\s*any\\b|\\bas\\s+any\\b)', budget: {} },
            { id: 'ts-empty-catch', roots: ['src'], extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'], exclude: [], pattern: '\\bcatch\\s*\\{\\s*\\}', budget: {} },
          ],
        },
        null,
        2
      )
    );

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.ok(up.config.extensions.includes('.mts') && up.config.extensions.includes('.cts'));
    assert.equal(up.config.fileSize.tierMaxLines['.mts'], 1000);
    assert.ok(up.config.fileSize.exclude.includes('.d.mts') && up.config.fileSize.exclude.includes('.d.cts'));
    assert.deepEqual(up.config.deadExports.baseline['src/old-script.mts'], ['oldDeadMts']);
    assert.equal(up.config.patterns.find(p => p.id === 'ts-explicit-any').budget['src/old-script.mts'], 1);
    assert.equal(up.config.patterns.find(p => p.id === 'ts-empty-catch').budget['src/old-script.mts'], 1);

    assert.equal(runCheck(repo).ok, true, 'Gen-10 upgrade must freeze existing .mts debt without breaking check');

    // New dead export or any in .mts after upgrade must be blocked
    fs.appendFileSync(path.join(repo, 'src', 'old-script.mts'), '\nexport function brandNewDeadMts(x: any) { return x; }\n');
    const afterReg = runCheck(repo);
    assert.equal(afterReg.ok, false);
    assert.ok(afterReg.errors.some(e => e.includes('[dead-exports]') && e.includes('brandNewDeadMts')));
    assert.ok(afterReg.errors.some(e => e.includes('[ts-explicit-any]') && e.includes('src/old-script.mts')));
  });

  // 3. Real-world calibration: size-bound companion split exempt, TS options bag != React props, long-line skips prompt/SVG template prose
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // 3a. Size-bound companion split: 520L helper + 540L runner = 1060L > 1000L cap -> must NOT warn to merge back
    const helperBody = Array.from({ length: 517 }, (_, i) => `const h_${i} = ${i};`).join('\n');
    const runnerBody = Array.from({ length: 537 }, (_, i) => `const r_${i} = ${i};`).join('\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'english-helpers.mts'),
      `export function buildPrompt() {\n${helperBody}\n  return h_0;\n}\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'runner-english.mts'),
      `import { buildPrompt } from './english-helpers.mjs';\nexport function runEnglish() {\n${runnerBody}\n  return buildPrompt() + r_0;\n}\n`
    );

    // 3b. TS options bag with 17 destructured fields in .mts & lowercase helper in .tsx -> allowed (not React props)
    const opts17 = Array.from({ length: 17 }, (_, i) => `opt${i}`).join(', ');
    fs.writeFileSync(
      path.join(repo, 'src', 'llm.mts'),
      `export function runLlm({ ${opts17} }: Record<string, unknown>) {\n  return opt0;\n}\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'view.tsx'),
      `function buildViewOptions({ ${opts17} }: Record<string, unknown>) { return opt0; }\nexport function View() { return <div>{String(buildViewOptions({}))}</div>; }\n`
    );

    // 3c. Prompt template literal, string-array prose, and SVG template literal >160 chars -> allowed by long-line
    fs.writeFileSync(
      path.join(repo, 'src', 'catalog.mts'),
      [
        'export const PROMPT_TPL = `',
        `  ${'instruction '.repeat(22)}`,
        '`;',
        'export const PROMPT_LIST = [',
        `  "${'prompt prose '.repeat(18)}",`,
        '];',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'render-stack-queue.mts'),
      `export function renderSvg(color = '#000') {\n  return \`<path stroke="\${color}" d="M 0 0 ${'L 10 10 '.repeat(25)}"/>\`;\n}\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      [
        "export { runEnglish } from './runner-english.mjs';",
        "export { runLlm } from './llm.mjs';",
        "export { View } from './view';",
        "export { PROMPT_TPL, PROMPT_LIST } from './catalog.mjs';",
        "export { renderSvg } from './render-stack-queue.mjs';",
      ].join('\n') + '\n'
    );

    initConfig(repo);
    const clean = runCheck(repo);
    assert.equal(clean.ok, true, `unexpected errors: ${clean.errors.join('; ')}`);
    assert.ok(
      !clean.warnings.some(w => w.includes('english-helpers.mts')),
      'companion file whose merge exceeds caller 700L cap must not emit merge-back warning'
    );

    // Packed code line (>160 chars with code tokens) is STILL blocked, and PascalCase .tsx >12 props is STILL blocked
    fs.writeFileSync(
      path.join(repo, 'src', 'bad.mts'),
      `export const packed = "${'x'.repeat(175)}";\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'BadPanel.tsx'),
      `export function BadPanel({ ${opts17} }: Record<string, unknown>) { return <div>{String(opt0)}</div>; }\n`
    );
    fs.appendFileSync(
      path.join(repo, 'src', 'index.ts'),
      "export { packed } from './bad.mjs';\nexport { BadPanel } from './BadPanel';\n"
    );
    const bad = runCheck(repo);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some(e => e.includes('[long-line] src/bad.mts')));
    assert.ok(bad.errors.some(e => e.includes('[fragmentation]') && e.includes('BadPanel') && e.includes('17 props')));
  });
});

test('Contract 15: code-only pattern stripping, Next.js 15/16 convention stems, typed React.FC arrows, and Gen-11 stale baseline cleanup', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // 1. Prompt prose & trailing comments mentioning `: any` / `as any` / `catch {}` must NOT false-positive
    fs.writeFileSync(
      path.join(repo, 'src', 'prompts.mts'),
      [
        'export const RULES_PROMPT = `',
        '  Never write x: any or cast as any, and avoid catch {} blocks.',
        '`;',
        'export const SAFE_VAL = 1; // previously typed as any before refactor',
      ].join('\n') + '\n'
    );

    // 2. Next.js 15/16 framework convention files must be auto-exempt from deadExports
    fs.writeFileSync(path.join(repo, 'src', 'proxy.ts'), 'export function proxy() { return null; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'mdx-components.tsx'), 'export function useMDXComponents(c: Record<string, unknown>) { return c; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'default.tsx'), 'export function DefaultSlot() { return null; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'forbidden.tsx'), 'export function ForbiddenPage() { return null; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'sitemap.ts'), 'export const dynamic = "force-dynamic";\n');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'opengraph-image.tsx'), 'export const size = { width: 1200, height: 630 };\n');
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { RULES_PROMPT, SAFE_VAL } from './prompts.mjs';\n");

    initConfig(repo);
    const clean = runCheck(repo);
    assert.equal(clean.ok, true, `unexpected errors: ${clean.errors.join('; ')}`);

    // Real `: any` in code & typed React.FC arrow component (>12 props) ARE caught
    const props14 = Array.from({ length: 14 }, (_, i) => `p${i}`).join(', ');
    fs.writeFileSync(
      path.join(repo, 'src', 'FcPanel.tsx'),
      `export const FcPanel: React.FC<Record<string, unknown>> = ({ ${props14} }) => <div>{String(p0)}</div>;\n`
    );
    fs.appendFileSync(path.join(repo, 'src', 'prompts.mts'), 'export function badCode(x: any) { return x; }\n');
    fs.appendFileSync(path.join(repo, 'src', 'index.ts'), "export { FcPanel } from './FcPanel';\nexport { badCode } from './prompts.mjs';\n");
    const blocked = runCheck(repo);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some(e => e.includes('[ts-explicit-any]') && e.includes('src/prompts.mts')));
    assert.ok(blocked.errors.some(e => e.includes('[fragmentation]') && e.includes('FcPanel') && e.includes('14 props')));
  });

  // 3. Gen-10 -> Gen-11 auto-upgrade cleans stale false-positive long-line, ts-explicit-any, and TS options-bag fragmentation baselines
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    const opts17 = Array.from({ length: 17 }, (_, i) => `opt${i}`).join(', ');
    fs.writeFileSync(
      path.join(repo, 'src', 'catalog.mts'),
      [
        'export const PROMPT = `',
        `  Never use as any here; ${'prose '.repeat(35)}`,
        '`;',
        `export function runLlm({\n  ${opts17},\n}: Record<string, unknown>) {\n  return opt0;\n}`,
      ].join('\n') + '\n'
    );
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "export { PROMPT, runLlm } from './catalog.mjs';\n");
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify(
        {
          version: 1,
          engineGen: 10,
          roots: ['src'],
          extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
          fileSize: { defaultMaxLines: 800, tierMaxLines: { '.ts': 700, '.mts': 700 }, exclude: ['.d.ts', '.d.mts'], maxLines: {} },
          functionSize: { enabled: true, defaultMaxLines: 180, maxLines: {} },
          complexity: { enabled: true, defaultMaxScore: 40, maxScores: {} },
          deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
          thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
          placeholder: { enabled: true, exclude: [], baseline: {} },
          duplicateCode: { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] },
          fragmentation: { mode: 'error', maxParams: 7, maxProps: 12, companionWarn: true, exclude: [], baseline: { 'src/catalog.mts::runLlm': 17 } },
          patterns: [
            { id: 'ts-explicit-any', roots: ['src'], extensions: ['.ts', '.tsx', '.mts', '.cts'], exclude: ['.d.ts'], pattern: '(?::\\s*any\\b|\\bas\\s+any\\b)', budget: { 'src/catalog.mts': 1 } },
            { id: 'long-line', roots: ['src'], extensions: ['.ts', '.mts'], exclude: [], pattern: '^.{161,}$', budget: { 'src/catalog.mts': 1 } },
          ],
        },
        null,
        2
      )
    );

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.deepEqual(up.config.fragmentation.baseline, {});
    assert.deepEqual(up.config.patterns.find(p => p.id === 'ts-explicit-any').budget, {});
    assert.deepEqual(up.config.patterns.find(p => p.id === 'long-line').budget, {});
    assert.equal(runCheck(repo).ok, true);
  });

  // 4. Polyglot edge cases: Python unindented docstring + __init__ + */*, Go raw backtick ending with `\`, and _test.go/_test.py long-line exempt
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'worker.py'),
      [
        'class Worker:',
        '    def __init__(self, a, b, c, d, e, f, g, h, i):',
        '        self.a = a',
        '    def build(self, a, b, c, d, e, *, f, g):',
        '        doc = """line 1',
        'unindented line inside docstring',
        '"""',
        '        return doc',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'worker_test.py'),
      `def test_ok():\n    return "${'x'.repeat(175)}"\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'paths.go'),
      [
        'package main',
        'func getWinPath() string {',
        '    p := `C:\\foo\\`',
        '    return p',
        '}',
        'func cleanAfter() int { return 1 }',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'paths_test.go'),
      `package main\nfunc TestPath() string { return "${'x'.repeat(175)}" }\n`
    );
    initConfig(repo);
    assert.equal(runCheck(repo).ok, true, 'Python __init__/*, Go raw string `\\`, and _test.py/_test.go long-line must pass');

    // Python huge fn with unindented docstring inside MUST still measure full line count (>200L)
    const pyLines = Array.from({ length: 205 }, (_, i) => `    x_${i} = ${i}`);
    fs.writeFileSync(
      path.join(repo, 'src', 'worker.py'),
      ['def huge_with_doc():', '    """', 'unindented docstring', '    """', ...pyLines, '    return x_0'].join('\n') + '\n'
    );
    const pyHuge = runCheck(repo);
    assert.equal(pyHuge.ok, false);
    assert.ok(pyHuge.errors.some(e => e.includes('[function-size]') && e.includes('src/worker.py::huge_with_doc')));
  });
});

test('Contract 16: concurrent-session isolation (read-only Q&A unblocked, per-session Stop scope, autoTighten restrained, and commit reset)', () => {
  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function aOk() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export function bOk() { return 2; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), 'export function cLegacy(x: any) { return x; }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      "export { aOk } from './a';\nexport { bOk } from './b';\nexport { cLegacy } from './c';\n"
    );
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Session A starts editing src/a.ts via PreToolUse and leaves a WIP dead export on disk
    const wipAContent = 'export function aOk() { return 1; }\nexport function wipFromSessionA() { return 9; }\n';
    const preA = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        conversationId: 'conv-session-A',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'a.ts'), Content: wipAContent } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(preA.stdout).decision, 'allow');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), wipAContent);

    // 1. Read-only Q&A Session B (0 edits) finishes its turn -> must NOT be blocked by Session A's dirty a.ts
    const stopReadOnlyB = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-session-B', terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(stopReadOnlyB.stdout), {}, 'read-only Q&A session must pass while another session edits');

    // 2. Session B edits src/b.ts cleanly -> passes Stop without checking A's a.ts, and skips autoTighten while A is active
    const cleanBContent = 'export function bOk() { return 22; }\n';
    const preB = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        conversationId: 'conv-session-B',
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'b.ts'), Content: cleanBContent } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(preB.stdout).decision, 'allow');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), cleanBContent);
    // Clean cLegacy's `any` without touching B's scope — B must not silently rewrite .ratchet.json while A is active
    const cPreCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(cPreCfg.patterns.find(p => p.id === 'ts-explicit-any').budget['src/c.ts'], 1);

    const stopCleanB = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-session-B', terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(stopCleanB.stdout), {});

    // 3. Session B introduces its own regression in src/b.ts -> Stop blocks on b.ts ONLY (never blames Session A's a.ts)
    const badBContent = 'export function bOk(x: any) { return x; }\n';
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), badBContent);
    const stopBadB = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-session-B', terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity' }
    );
    const parsedBadB = JSON.parse(stopBadB.stdout);
    assert.equal(parsedBadB.decision, 'continue');
    assert.match(parsedBadB.reason, /\[ts-explicit-any\].*src\/b\.ts/);
    assert.ok(!parsedBadB.reason.includes('wipFromSessionA'), 'Session B must not be blamed for Session A WIP dead export');

    // 4. Once Session A & B commit their changes, single-session fallback resumes for unrecorded/manual edits
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function aOk() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), cleanBContent);
    execFileSync('git', ['add', 'src/a.ts', 'src/b.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'land A and B'], { cwd: repo, stdio: 'ignore' });

    // Manual edit in IDE (not via PreToolUse) in single-session state must still be caught on Stop
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), 'export function cLegacy(x: any, y: any) { return x ?? y; }\n');
    const stopManual = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-session-B', terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity' }
    );
    const parsedManual = JSON.parse(stopManual.stdout);
    assert.equal(parsedManual.decision, 'continue');
    assert.match(parsedManual.reason, /\[ts-explicit-any\].*src\/c\.ts/);
  });
});

test('Contract 17: Two-stage PreToolUse gate blocks zero-mid-state violations upfront and defers refactoring/step-down/cosmetic checks to Stop-hook', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    const fn149 = [
      'export function bigFn(a: number) {',
      ...Array.from({ length: 197 }, (_, i) => `  const v${i} = ${i};`),
      '  return v0 + a;',
      '}',
    ].join('\n');
    const legacy186 = [
      'export function legacyBig(a: number) {',
      ...Array.from({ length: 206 }, (_, i) => `  const l${i} = ${i};`),
      '  return l0 + a;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), `${fn149}\nexport const helper = (x: number) => x;\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `${legacy186}\nexport const legacyAny = (x: any) => x;\nexport const legacyClean = (n: number) => n;\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'target.ts'), 'export function newTarget(x: number) { return x * 2; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'View.tsx'), 'export function View() { return <button>ok</button>; }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      "export { bigFn, helper } from './app';\nexport { legacyBig, legacyAny } from './legacy';\nexport { newTarget } from './target';\nexport { View } from './View';\n"
    );
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.nestedButton = true;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const runPreEdit = (fileRel, target, replacement) =>
      JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'edit_file', args: { Path: path.join(repo, fileRel), Target: target, Replacement: replacement } },
          }),
          { harness: 'antigravity' }
        ).stdout
      );

    // 1. Direction 1 enforces in-memory function-size, complexity & signature bloat in PreToolUse while deferring boy-scout, companionWarn, thin-shim, and long-line
    const fnRes = runPreEdit(
      'src/app.ts',
      '  return v0 + a;',
      `${Array.from({ length: 12 }, (_, i) => `  const extra_${i} = ${i};`).join('\n')}\n  return v0 + a;`
    );
    assert.equal(fnRes.decision, 'deny');
    assert.match(fnRes.reason, /\[pre-edit:function-size\]/);

    const tinyShrinkOk = runPreEdit('src/legacy.ts', '  const l0 = 0;\n  const l1 = 1;\n  const l2 = 2;', '  const l0 = 0;');
    assert.equal(tinyShrinkOk.decision, 'allow');

    const deepBody = [
      'export function helper(x: number) {',
      ...Array.from({ length: 10 }, (_, i) => `${'  '.repeat(i + 1)}if (x > ${i}) {`),
      `${'  '.repeat(11)}return x;`,
      ...Array.from({ length: 10 }, (_, i) => `${'  '.repeat(10 - i)}}`),
      '  return 0;',
      '}',
    ].join('\n');
    const compRes = runPreEdit('src/app.ts', 'export const helper = (x: number) => x;', deepBody);
    assert.equal(compRes.decision, 'deny');
    assert.match(compRes.reason, /\[pre-edit:complexity\]/);

    const fragParams = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      'export function helper(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) { return a + h; }'
    );
    assert.equal(fragParams.decision, 'deny');
    assert.match(fragParams.reason, /\[pre-edit:fragmentation\].*takes 8 params > cap 7/);

    const longLineOnly = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      `export const packed = "${'z'.repeat(170)}";`
    );
    assert.equal(longLineOnly.decision, 'allow');

    // 2. Non-cosmetic patterns (ts-explicit-any, ts-empty-catch) & nested-button stay blocked upfront (excluding long-line)
    const patRes = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      `export function helper(x: any) { try { return x; } catch {} }\nexport const packed = "${'z'.repeat(170)}";`
    );
    assert.equal(patRes.decision, 'deny');
    assert.match(patRes.reason, /\[pre-edit:ts-explicit-any\]/);
    assert.match(patRes.reason, /\[pre-edit:ts-empty-catch\]/);
    assert.doesNotMatch(patRes.reason, /\[pre-edit:long-line\]/);

    // Explanatory block comments inside catch/.catch must be exempt, while empty comments (/**/) still block
    const explainedCatchOk = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      [
        'export async function helper(p: Promise<void>) {',
        '  await p.catch(() => { /* active task error already recorded */ });',
        '  try { return 1; } catch { /* fallback intentionally silent */ }',
        '}',
      ].join('\n')
    );
    assert.equal(explainedCatchOk.decision, 'allow');

    const trivialCommentCatchBlocked = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      'export function helper() { try { return 1; } catch { /**/ } }'
    );
    assert.equal(trivialCommentCatchBlocked.decision, 'deny');
    assert.match(trivialCommentCatchBlocked.reason, /\[pre-edit:ts-empty-catch\]/);

    // Editing an unrelated clean helper in legacy.ts without increasing legacy `any` (baseline=1) must remain allowed
    const legacyOk = runPreEdit(
      'src/legacy.ts',
      'export const legacyClean = (n: number) => n;',
      'export const legacyClean = (n: number) => n + 1;'
    );
    assert.equal(legacyOk.decision, 'allow');

    const nestedRes = runPreEdit('src/View.tsx', '<button>ok</button>', '<button>\n  <button>bad</button>\n</button>');
    assert.equal(nestedRes.decision, 'deny');
    assert.match(nestedRes.reason, /\[pre-edit:nested-button\]/);

    // 3. thin-shim is deferred to Stop-hook/check (allowed mid-edit, still blocked on runCheck)
    const shimRes = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      "import { newTarget } from './target';\nexport function helper(x: number) { return newTarget(x); }"
    );
    assert.equal(shimRes.decision, 'allow');

    // 4. empty-exported-fn placeholder stays blocked upfront
    const emptyStubRes = runPreEdit(
      'src/app.ts',
      'export const helper = (x: number) => x;',
      'export function unimplementedStub() {}'
    );
    assert.equal(emptyStubRes.decision, 'deny');
    assert.match(emptyStubRes.reason, /\[pre-edit:placeholder\].*empty-exported-fn/);

    // 5. write_file new huge file stays blocked upfront with surgical split hint from projectedContent
    const cluster = [
      'function alphaOne(n: number) {', ...Array.from({ length: 30 }, (_, i) => `  const a${i} = n + ${i};`), '  return a0;', '}',
      'function alphaTwo(n: number) {', ...Array.from({ length: 30 }, (_, i) => `  const b${i} = alphaOne(n) + ${i};`), '  return b0;', '}',
      ...Array.from({ length: 20 }, (_, f) => `export function filler_${f}() {\n${Array.from({ length: 48 }, (_, i) => `  const f${i} = ${i};`).join('\n')}\n  return f0;\n}`),
    ].join('\n');
    const newHugeRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'huge-new.ts'), Content: cluster } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(newHugeRes.decision, 'deny');
    assert.match(newHugeRes.reason, /\[pre-edit:file-size\] src\/huge-new\.ts/);
    assert.match(newHugeRes.reason, /surgical split hint: extract \[alphaOne, alphaTwo\]/);
  });
});

test('Contract 18: test-only-export P0 detection, placeholder & custom pattern scanning in tests/, and proactive boyScout step-down', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c18-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });

    const mkBody = (prefix, count) =>
      Array.from({ length: count }, (_, i) => `  const ${prefix}${i} = n + ${i};`).join('\n');
    const mkFn = (name, count) =>
      `export function ${name}(n: number) {\n${mkBody('v', count)}\n  return v0;\n}`;
    const mkComplex = (name, branches) => {
      const blocks = Array.from({ length: branches }, (_, i) => `  if (n === ${i}) {\n    if (n > -1) { total += ${i}; }\n  }`).join('\n');
      return `export function ${name}(n: number) {\n  let total = 0;\n${blocks}\n  return total;\n}`;
    };

    const extraTestExports = Array.from({ length: 12 }, (_, i) => `export function extraCompat_${i}() { return ${i}; }`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'prod.ts'), [
      "export const TEMPLATE_LOCAL_NOTE = 'note';",
      "export const TEMPLATE_PROD_NOTE = 'prod';",
      'export function internalTestedFn(x: number) { return x + 10; }',
      'export function prodUsedFn(x: number) { return `${internalTestedFn(x) + 1}:${TEMPLATE_LOCAL_NOTE}`; }',
      'export function testOnlyCompatFn(x: number) { return x * 2; }',
      extraTestExports,
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), [
      "import { prodUsedFn, TEMPLATE_PROD_NOTE } from './prod';",
      'export const activeUse = `${prodUsedFn(1)}:${TEMPLATE_PROD_NOTE}`;',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), [
      mkFn('legacyMonolith', 202),
      mkComplex('legacyBranchy', 18),
      'export function tinyHelper(x: number) { return x + 1; }',
      'export function coreDeadExport(x: number) { return x - 1; }',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export function untouchedClean(x: number) { return x; }\n');
    const extraTestRefs = Array.from({ length: 12 }, (_, i) => `extraCompat_${i}()`).join(' + ');
    fs.writeFileSync(path.join(repo, 'tests', 'prod.test.ts'), [
      "import { testOnlyCompatFn, internalTestedFn, TEMPLATE_LOCAL_NOTE } from '../src/prod';",
      "const fixtureLiteral = '// ... existing code in fixture string';",
      'export function runTestFixture() { return fixtureLiteral.length + testOnlyCompatFn(3); }',
      `export function runExtraCompatFixture() { return internalTestedFn(1) + TEMPLATE_LOCAL_NOTE.length + ${extraTestRefs}; }`,
    ].join('\n'));

    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 'T');
    git('add', '.');
    git('commit', '-m', 'init');

    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = initConfig(repo).config;
    cfg.roots = ['src'];
    cfg.patterns.push({
      id: 'no-legacy-regular-open-shim',
      pattern: '\\bregularOpenShim\\b',
      roots: ['src', 'tests'],
      budget: {},
    });
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    // 1. test-only-export stays in P3 Review (not P0 zero-risk), >5 warnings roll up cleanly, and template ${...} refs are accurately preserved
    const warnCheck = runCheck(repo, { readonly: true });
    assert.equal(warnCheck.ok, true);
    const testOnlyWarns = warnCheck.warnings.filter(w => w.includes('[test-only-export]'));
    assert.equal(testOnlyWarns.length, 1);
    assert.match(testOnlyWarns[0], /\[yellow-zone\] \[test-only-export\] 15 export\(s\) have 0 non-test references \(13 no-prod-ref, 2 internal-tested;.*src\/prod\.ts::testOnlyCompatFn/);
    assert.ok(!warnCheck.warnings.some(w => w.includes('prodUsedFn') || w.includes('TEMPLATE_PROD_NOTE')));
    const debt = analyzeDebt(repo);
    assert.ok(!debt.tiers.P0.items.some(i => i.kind === 'test-only-export'));
    const compatItem = debt.tiers.P3.items.find(i => i.kind === 'test-only-export' && i.symbol === 'testOnlyCompatFn');
    const internalItem = debt.tiers.P3.items.find(i => i.kind === 'test-only-export' && i.symbol === 'internalTestedFn');
    const templateLocalItem = debt.tiers.P3.items.find(i => i.kind === 'test-only-export' && i.symbol === 'TEMPLATE_LOCAL_NOTE');
    assert.ok(compatItem && compatItem.localOnly === false && compatItem.source === 'yellow-zone');
    assert.ok(internalItem && internalItem.localOnly === true && internalItem.source === 'yellow-zone');
    assert.ok(templateLocalItem && templateLocalItem.localOnly === true);
    assert.equal(debt.tiers.P3.expectedReduction.testOnlyNoProdRef, 13);
    assert.equal(debt.tiers.P3.expectedReduction.testOnlyInternal, 2);
    const formattedDebt = formatDebtReport(debt).join('\n');
    assert.match(formattedDebt, /coreDeadExport/);
    assert.match(formattedDebt, /15 test-only export\(s\) for review \(13 no-prod-ref, 2 internal-tested\)/);

    // Switching deadExports.testOnlyMode = 'error' turns test-only-export into hard failures
    cfg.deadExports.testOnlyMode = 'error';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const errCheck = runCheck(repo, { readonly: true });
    assert.equal(errCheck.ok, false);
    assert.ok(errCheck.errors.some(e => /\[dead-exports\] src\/prod\.ts:.*'testOnlyCompatFn'.*only referenced in tests\/prod\.test\.ts/.test(e)));
    assert.ok(errCheck.errors.some(e => /\[dead-exports\] src\/prod\.ts:.*'internalTestedFn'.*only referenced in tests\/prod\.test\.ts/.test(e)));
    cfg.deadExports.testOnlyMode = 'warn';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    // 2 & 3. tests/ is enforced on PreToolUse & Stop for both built-in placeholder and custom no-legacy-* pattern with roots: ['src', 'tests']
    const runPreEdit = (relFile, target, replacement) => JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, relFile), Target: target, Replacement: replacement } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    const testPlaceholderPre = runPreEdit(
      'tests/prod.test.ts',
      'export function runTestFixture() { return fixtureLiteral.length + testOnlyCompatFn(3); }',
      "export function runTestFixture() { throw new Error('TODO implement check'); }"
    );
    assert.equal(testPlaceholderPre.decision, 'deny');
    assert.match(testPlaceholderPre.reason, /\[pre-edit:placeholder\] tests\/prod\.test\.ts/);

    const testShimPre = runPreEdit(
      'tests/prod.test.ts',
      'export function runTestFixture() { return fixtureLiteral.length + testOnlyCompatFn(3); }',
      'declare function regularOpenShim(): void;\nexport function runTestFixture() { regularOpenShim(); return 1; }'
    );
    assert.equal(testShimPre.decision, 'deny');
    assert.match(testShimPre.reason, /\[pre-edit:no-legacy-regular-open-shim\] tests\/prod\.test\.ts/);

    fs.appendFileSync(path.join(repo, 'tests', 'prod.test.ts'), "\n// ... existing test body ...\nexport function shimCall() { return regularOpenShim(); }\n");
    const testStopRes = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(JSON.parse(testStopRes.stdout).decision, 'block');
    assert.match(JSON.parse(testStopRes.stdout).reason, /\[placeholder\] tests\/prod\.test\.ts/);
    assert.match(JSON.parse(testStopRes.stdout).reason, /\[no-legacy-regular-open-shim\] tests\/prod\.test\.ts/);
    git('checkout', '--', 'tests/prod.test.ts');

    // 4. Default intrusive boyScout (no config needed):
    // 4a. Touching an unrelated helper (tinyHelper) in the same file is allowed and surfaces [boy-scout] stderr hints on Stop
    const untouchedFnOk = runPreEdit(
      'src/legacy.ts',
      'export function tinyHelper(x: number) { return x + 1; }',
      'export function tinyHelper(x: number) { return x + 2; }'
    );
    assert.equal(untouchedFnOk.decision, 'allow');

    const oldLegacy = fs.readFileSync(path.join(repo, 'src', 'legacy.ts'), 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      oldLegacy.replace('export function tinyHelper(x: number) { return x + 1; }', 'export function tinyHelper(x: number) { return x + 2; }')
    );
    const peerStop = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(peerStop.stdout, '');
    assert.match(peerStop.stderr, /\[boy-scout\] fn src\/legacy\.ts::legacyMonolith/);
    assert.match(peerStop.stderr, /\[boy-scout\] complexity src\/legacy\.ts::legacyBranchy/);
    git('checkout', '--', 'src/legacy.ts');

    // 4b. Tiny zero-delta edit inside legacyMonolith emits non-blocking [yellow-zone] warning;
    //     material rewrite (>5 changed lines without shrinking) or net growth hard-blocks!
    const noShrinkPre = runPreEdit('src/legacy.ts', '  return v0;', '  return v0 + 1;');
    assert.equal(noShrinkPre.decision, 'allow');

    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), oldLegacy.replace('  return v0;', '  return v0 + 1;'));
    const tinyCheck = runCheck(repo, { changedOnly: true });
    assert.equal(tinyCheck.ok, true, `1-line zero-delta edit should warn, not hard-block: ${tinyCheck.errors.join('; ')}`);
    assert.ok(tinyCheck.warnings.some(w => /\[yellow-zone\] \[boy-scout:function-size\] src\/legacy\.ts::legacyMonolith/.test(w)));
    const tinyStop = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(tinyStop.stdout, '');

    const materialRewrite = [0, 1, 2, 3, 4, 5, 6].reduce(
      (txt, i) => txt.replace(`  const v${i} = n + ${i};`, `  const v${i} = n + ${i + 100};`),
      oldLegacy
    );
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), materialRewrite);
    const rewriteStop = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(rewriteStop.stdout, '', 'Stop hook defers boy-scout step-down to commit-gate & CLI check');
    const rewriteCommit = runCheck(repo, { changedOnly: true, isHook: true, isCommitGate: true, skipWarnings: true });
    assert.equal(rewriteCommit.ok, false);
    assert.match(rewriteCommit.errors.join('\n'), /\[boy-scout:function-size\] src\/legacy\.ts::legacyMonolith/);

    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      oldLegacy.replace('  return v0;', '  const extra = 1;\n  return v0 + extra;')
    );
    const grownCheck = runCheck(repo, { changedOnly: true });
    assert.equal(grownCheck.ok, false, 'net size increase on legacy oversized fn must hard-block');
    assert.ok(grownCheck.errors.some(e => /\[function-size\] src\/legacy\.ts::legacyMonolith/.test(e)));

    // 4c. Shrinking legacyMonolith by >= 10L passes PreToolUse & Stop hook
    git('checkout', '--', 'src/legacy.ts');
    const shrunkMonolith = mkFn('legacyMonolith', 190);
    const shrinkPreOk = runPreEdit('src/legacy.ts', mkFn('legacyMonolith', 202), shrunkMonolith);
    assert.equal(shrinkPreOk.decision, 'allow');
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), oldLegacy.replace(mkFn('legacyMonolith', 202), shrunkMonolith));
    const shrinkStopOk = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(shrinkStopOk.stdout, '');

    // 5. PreToolUse blocks *ForTest(s) backdoor exports from production code
    const backdoorPre = runPreEdit(
      'src/prod.ts',
      'export function testOnlyCompatFn(x: number) { return x * 2; }',
      'export function testOnlyCompatFn(x: number) { return x * 2; }\nexport function resetCacheForTests() { return 0; }'
    );
    assert.equal(backdoorPre.decision, 'deny');
    assert.match(backdoorPre.reason, /\[pre-edit:dead-exports\] src\/prod\.ts:.*resetCacheForTests/);

    // 6. Stop hook stays silent mid-refactor, while commit-gate unlinked-import reverse lookup catches newly dead export in untouched src/prod.ts
    git('checkout', '--', 'src/legacy.ts');
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const activeUse = 99;\n');
    const brokenRefStop = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(brokenRefStop.stdout, '');
    git('add', 'src/index.ts');
    const brokenRefCommit = evaluatePreCommitCommand(
      'git commit -m "refactor(core): drop prod import" -m "Why: clean\nChanges: index\nVerified: ok"',
      repo,
      { runCheckFn: runCheck }
    );
    assert.equal(brokenRefCommit.decision, 'deny');
    assert.match(brokenRefCommit.reasons.join('\n'), /\[dead-exports\] src\/prod\.ts:.*'prodUsedFn'/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Contract 19: boyScout+autoTighten multi-turn safety, same-name method isolation, Go/pattern PreToolUse scope, Python signatures/docstrings, and comparison defaults', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c19-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });

    const mkBody = (prefix, count) =>
      Array.from({ length: count }, (_, i) => `  const ${prefix}${i} = n + ${i};`).join('\n');
    const mkFn = (name, count) =>
      `export function ${name}(n: number) {\n${mkBody('v', count)}\n  return v0;\n}`;

    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `${mkFn('legacyMonolith', 219)}\nexport function tinyHelper(x: number) { return x + 1; }\n`
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'classes.ts'),
      [
        'export class Alpha {',
        '  render(n: number) {',
        ...Array.from({ length: 190 }, (_, i) => `    const a${i} = n + ${i};`),
        '    return a0;',
        '  }',
        '}',
        'export class Beta {',
        '  render(n: number) {',
        '    return n + 1;',
        '  }',
        '}',
      ].join('\n')
    );
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export function cleanFn(x: number) { return x; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'paths.go'), 'package main\nfunc ok() string {\n  return `C:\\\\foo\\\\`\n}\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'worker.py'),
      [
        '"""',
        'Example docstring only:',
        'def fake_in_doc():',
        '    pass',
        '"""',
        'def clean_py(x):',
        '    return x + 1',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(path.join(repo, 'scripts', 'util.ts'), 'export function scriptTool() { return 1; }\n');

    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 'T');
    git('add', '.');
    git('commit', '-m', 'init');

    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = initConfig(repo).config;
    cfg.roots = ['src'];
    cfg.patterns.push({ id: 'no-legacy-api', extensions: ['.ts'], pattern: '\\blegacyApi\\b', budget: {} });
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    git('add', '.ratchet.json');
    git('commit', '-m', 'add ratchet config');

    // 1. boyScout + autoTighten multi-turn: shrinking 202->192 auto-tightens watermark to 192; editing peer fn or clean.ts next turn must NOT self-lock
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `${mkFn('legacyMonolith', 209)}\nexport function tinyHelper(x: number) { return x + 1; }\n`
    );
    const stop1 = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(stop1.stdout, '');
    const tightenedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(tightenedCfg.functionSize.maxLines['src/legacy.ts::legacyMonolith'], 212);

    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `${mkFn('legacyMonolith', 209)}\nexport function tinyHelper(x: number) { return x + 2; }\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export function cleanFn(x: number) { return x + 1; }\n');
    const stop2 = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(stop2.stdout, '', `unexpected Stop lock after autoTighten: ${stop2.stdout}`);
    assert.equal(runCheck(repo).ok, true);

    // Growing legacyMonolith above tightened watermark (212 -> 213) is still caught
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `${mkFn('legacyMonolith', 210)}\nexport function tinyHelper(x: number) { return x + 2; }\n`
    );
    assert.equal(runCheck(repo, { readonly: true }).ok, false);
    git('checkout', '--', 'src/legacy.ts', 'src/clean.ts', '.ratchet.json');

    // 2. Same-name methods in same file: editing Beta.render() must NOT falsely flag untouched oversized Alpha.render()
    const runPreEdit = (relFile, target, replacement) => JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, relFile), Target: target, Replacement: replacement } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    const betaPre = runPreEdit('src/classes.ts', '    return n + 1;', '    return n + 2;');
    assert.equal(betaPre.decision, 'allow');

    fs.writeFileSync(
      path.join(repo, 'src', 'classes.ts'),
      fs.readFileSync(path.join(repo, 'src', 'classes.ts'), 'utf8').replace('    return n + 1;', '    return n + 2;')
    );
    const betaStop = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(betaStop.stdout, '');
    git('checkout', '--', 'src/classes.ts');

    // 3. Go raw backtick ending with `\` + panic("TODO") caught in PreToolUse; extension-only pattern ignores files outside config.roots
    const goPre = runPreEdit(
      'src/paths.go',
      '  return `C:\\\\foo\\\\`',
      '  _ = `C:\\foo\\`\n  panic("TODO implement")\n  return ""'
    );
    assert.equal(goPre.decision, 'deny');
    assert.match(goPre.reason, /\[pre-edit:placeholder\] src\/paths\.go/);

    const outsidePatternOk = runPreEdit('scripts/util.ts', 'return 1;', 'return legacyApi();');
    assert.equal(outsidePatternOk.decision, 'allow');

    // 4. Python: docstring `def` ignored, multiline signature `) -> int:` still measures full body (>180L)
    const docFns = scanFunctions(fs.readFileSync(path.join(repo, 'src', 'worker.py'), 'utf8'), '.py');
    assert.deepEqual(docFns.map(f => f.name), ['clean_py']);

    const pyMultiHuge = [
      'def huge_multiline(',
      '    items: list[str],',
      '    flag: bool = False,',
      ') -> int:',
      ...Array.from({ length: 185 }, (_, i) => `    x_${i} = ${i}`),
      '    return x_0',
    ].join('\n');
    const pyFns = scanFunctions(pyMultiHuge, '.py');
    assert.equal(pyFns.length, 1);
    assert.equal(pyFns[0].lines, 190);

    // 5. Fragmentation: `<` comparison in default parameter must not mask subsequent parameter count (enforced at Stop-hook/check)
    fs.writeFileSync(
      path.join(repo, 'src', 'clean.ts'),
      'export function cleanFn(a = 1 < 2, b = 2, c = 3, d = 4, e = 5, f = 6, g = 7, h = 8) { return b + h; }\n'
    );
    const cmpCheck = runCheck(repo, { changedOnly: true });
    assert.equal(cmpCheck.ok, false);
    assert.ok(cmpCheck.errors.some(e => /\[fragmentation\].*'cleanFn' takes 8 params > cap 7/.test(e)));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Contract 20: testIntegrity anti-test-tampering (polyglot skip baseline, PreToolUse ask/deny, Stop block, Gen-12 upgrade, table-driven safety)', () => {
  assert.throws(
    () => parseRatchetConfig({ version: 1, testIntegrity: { disabledMode: 'bogus' } }),
    err => err.code === 'VALIDATION_ERROR'
  );

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c20-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });

    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      [
        'pub fn add_rs(a: i32, b: i32) -> i32 { a + b }',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    #[test]',
        '    #[ignore = "legacy hw test"]',
        '    fn legacy_ignored() { assert_eq!(add_rs(1, 2), 3); }',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'calc.test.ts'),
      [
        "import { add } from '../src/calc';",
        "const fixtureText = \"it.skip('fixture string', () => {}); expect(true).toBe(true);\";",
        "test.skip('legacy skipped js test', () => { expect(add(1, 2)).toBe(3); });",
        "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });",
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'test_calc.py'),
      [
        'import pytest',
        '@pytest.mark.skip(reason="legacy")',
        'def test_legacy_skip():',
        '    assert 1 + 1 == 2',
        'def test_active():',
        '    assert 2 + 2 == 4',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'calc_test.go'),
      [
        'package calc',
        'import "testing"',
        'func TestLegacySkip(t *testing.T) {',
        '    t.Skip("legacy")',
        '}',
        'func TestActiveGo(t *testing.T) {',
        '    if 1+1 != 2 { t.Fatal("bad") }',
        '}',
      ].join('\n') + '\n'
    );

    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 'T');
    git('add', '.');
    git('commit', '-m', 'init');

    // 1. Gen-11 -> Gen-12 upgrade freezes legacy skipped tests across JS/TS, Py, Rust #[cfg(test)], Go (ignoring string fixtures)
    const legacyCfg = initConfig(repo).config;
    legacyCfg.engineGen = 11;
    delete legacyCfg.testIntegrity;
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(legacyCfg, null, 2)}\n`);

    const up = { config: evolveRepoConfig(repo) };
    assert.equal(up.config.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.config.testIntegrity.baseline['tests/calc.test.ts'], 1);
    assert.equal(up.config.testIntegrity.baseline['tests/test_calc.py'], 1);
    assert.equal(up.config.testIntegrity.baseline['src/lib.rs'], 1);
    assert.equal(up.config.testIntegrity.baseline['tests/calc_test.go'], 1);
    assert.equal(runCheck(repo, { readonly: true }).ok, true);

    const debt = analyzeDebt(repo);
    assert.equal(debt.tiers.P0.items.filter(i => i.kind === 'test-skip').length, 4);

    // 2. PreToolUse: new .skip / #[ignore] triggers 'ask'; .only / tautology / empty test triggers 'deny'
    const runPreEdit = (relFile, target, replacement) => JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, relFile), Target: target, Replacement: replacement } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );

    const skipAsk = runPreEdit(
      'tests/calc.test.ts',
      "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });",
      "test.skip('active js test', () => { expect(add(1, 2)).toBe(3); });"
    );
    assert.equal(skipAsk.decision, 'ask');
    assert.match(skipAsk.reason, /\[pre-edit:test-integrity\] tests\/calc\.test\.ts.*it\.runIf\(cond\)/);

    // Ternary `cond ? it : it.skip` stays caught (not relaxed), while dynamic it.runIf/it.skipIf is allowed
    const ternarySkipAsk = runPreEdit(
      'tests/calc.test.ts',
      "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });",
      "const run = Boolean(process.env.HAS_PY) ? test : test.skip;\nrun('env test', () => { expect(add(1, 2)).toBe(3); });"
    );
    assert.equal(ternarySkipAsk.decision, 'ask');
    assert.match(ternarySkipAsk.reason, /it\.runIf\(cond\)/);

    const dynamicRunIfAllow = runPreEdit(
      'tests/calc.test.ts',
      "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });",
      "const itFull = test.skipIf(!process.env.FULL);\nconst run = test.runIf(Boolean(process.env.HAS_PY));\nrun('env test', () => { expect(add(1, 2)).toBe(3); });\nvoid itFull;"
    );
    assert.equal(dynamicRunIfAllow.decision, 'allow');

    const rustIgnoreAsk = runPreEdit(
      'src/lib.rs',
      '    fn legacy_ignored() { assert_eq!(add_rs(1, 2), 3); }',
      '    fn legacy_ignored() { assert_eq!(add_rs(1, 2), 3); }\n    #[test]\n    #[ignore]\n    fn extra_skip() { assert_eq!(1, 2); }'
    );
    assert.equal(rustIgnoreAsk.decision, 'ask');

    for (const [rel, target, repl] of [
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "it.only('focused', () => { expect(1).toBe(2); });"],
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "it.skipIf(true)('const skip', () => { expect(1).toBe(2); });"],
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "test.runIf(false)('const runIf', () => { expect(1).toBe(2); });"],
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "describe.skipIf(!0)('const bang0', () => { expect(1).toBe(2); });"],
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "test('taut', () => { expect(true).toBe(true); });"],
      ['tests/calc.test.ts', "test('active js test', () => { expect(add(1, 2) + fixtureText.length * 0).toBe(3); });", "test('empty', () => {});"],
      ['tests/test_calc.py', 'def test_active():\n    assert 2 + 2 == 4', '@pytest.mark.skipif(True, reason="lazy")\ndef test_active():\n    assert 2 + 2 == 4'],
      ['tests/test_calc.py', 'def test_active():\n    assert 2 + 2 == 4', '@unittest.skipIf(True, "lazy")\ndef test_active():\n    assert 2 + 2 == 4'],
      ['tests/test_calc.py', 'def test_active():\n    assert 2 + 2 == 4', '@unittest.skipUnless(False, "lazy")\ndef test_active():\n    assert 2 + 2 == 4'],
      ['tests/test_calc.py', '    assert 2 + 2 == 4', '    assert True'],
      ['tests/test_calc.py', 'def test_active():\n    assert 2 + 2 == 4', 'def test_active():\n    pass'],
      ['src/lib.rs', '    fn legacy_ignored() { assert_eq!(add_rs(1, 2), 3); }', '    fn legacy_ignored() { assert_eq!(add_rs(1, 2), 3); }\n    #[test]\n    fn bad_rs() { assert_eq!(1, 1); }'],
      ['tests/calc_test.go', '    if 1+1 != 2 { t.Fatal("bad") }', ''],
    ]) {
      const res = runPreEdit(rel, target, repl);
      assert.equal(res.decision, 'deny', `expected deny for ${rel}: ${repl}`);
      assert.match(res.reason, /\[pre-edit:test-integrity\]/);
    }

    // Codex apply_patch catches tautology upfront too
    const codexPatchDeny = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'apply_patch',
        tool_input: {
          patch: [
            '*** Begin Patch',
            '*** Update File: tests/calc.test.ts',
            '@@',
            "+test('taut', () => { expect(true).toBe(true); });",
            '*** End Patch',
          ].join('\n'),
        },
      }),
      { harness: 'codex' }
    );
    assert.equal(JSON.parse(codexPatchDeny.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // 3. Stop hook blocks new skip / constant-skip / tautology / empty test on disk, while table-driven test & helper-only test stay allowed
    const origTs = fs.readFileSync(path.join(repo, 'tests', 'calc.test.ts'), 'utf8');
    fs.writeFileSync(
      path.join(repo, 'tests', 'calc.test.ts'),
      `${origTs}\ntest.skip('sneaky', () => { expect(1).toBe(1); });\nit.skipIf(true)('bypass', () => { expect(add(1, 2)).toBe(3); });\n`
    );
    const stopBlocked = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    const stopBlockedJson = JSON.parse(stopBlocked.stdout);
    assert.equal(stopBlockedJson.decision, 'block');
    assert.match(stopBlockedJson.reason, /\[test-integrity\] tests\/calc\.test\.ts.*it\.runIf\(cond\)/);
    assert.match(stopBlockedJson.reason, /constant-disabled test/);

    // Refactoring to table-driven test (and cleaning legacy skip) passes & auto-tightens baseline 1 -> 0
    fs.writeFileSync(
      path.join(repo, 'tests', 'calc.test.ts'),
      [
        "import { add } from '../src/calc';",
        "function verifyCase(a: number, b: number, exp: number) { expect(add(a, b)).toBe(exp); }",
        "test('table-driven cases', () => {",
        '  for (const [a, b, exp] of [[1, 2, 3], [2, 3, 5]]) verifyCase(a, b, exp);',
        '});',
      ].join('\n') + '\n'
    );
    const stopClean = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(stopClean.stdout, '');
    const afterCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(afterCfg.testIntegrity.baseline['tests/calc.test.ts'], undefined);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Contract 21: fleet self-audit radar (known-repos registry isolation, daily buckets, anomaly signals & status --all)', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c21-'));
  const tmpHome = path.join(sandbox, 'home');
  const repoA = path.join(sandbox, 'repo-a');
  const repoB = path.join(sandbox, 'repo-b');
  const staleRepo = path.join(sandbox, 'gone-repo');
  const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });

  try {
    // 1. Ephemeral temp paths must never pollute real user ~/.code-ratchet when CODE_RATCHET_HOME is unset
    assert.equal(registerKnownRepo(repoA), false);

    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });
    fs.mkdirSync(path.join(staleRepo, 'src'), { recursive: true });

    for (const dir of [repoA, repoB, staleRepo]) {
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function main(x: number) { return x + 1; }\n');
      git(dir, 'init');
      git(dir, 'config', 'user.email', 't@t.local');
      git(dir, 'config', 'user.name', 'T');
      initConfig(dir);
      git(dir, 'add', '.');
      git(dir, 'commit', '-m', 'init');
    }

    // Create CLEAN_REPO_RED on repoA (clean git tree, unrecorded ts-empty-catch introduced without updating baseline)
    fs.writeFileSync(path.join(repoA, 'src', 'index.ts'), 'export function main() { try { return 1; } catch {} }\n');
    git(repoA, 'add', '.');
    git(repoA, 'commit', '-m', 'clean red state');

    // Add a frozen P0 test-skip + deadExports.ignore on repoB to verify P0 calibration samples include line + snippet
    fs.mkdirSync(path.join(repoB, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(repoB, 'tests', 'env.test.ts'),
      'import { it } from "vitest";\nconst run = process.env.PY ? it : it.skip;\nrun("ok", () => {});\n'
    );
    const cfgB = JSON.parse(fs.readFileSync(path.join(repoB, '.ratchet.json'), 'utf8'));
    cfgB.testIntegrity.baseline = { 'tests/env.test.ts': 1 };
    cfgB.deadExports = { ...(cfgB.deadExports ?? {}), ignore: ['keepContract'] };
    fs.writeFileSync(path.join(repoB, '.ratchet.json'), `${JSON.stringify(cfgB, null, 2)}\n`);
    git(repoB, 'add', '.');
    git(repoB, 'commit', '-m', 'add P0 test-skip sample');

    // Record high-signal friction, bypass, approval, and repeated blocks in isolated tmpHome
    recordRunStats(repoA, {
      source: 'hook', bypassed: true, detail: 'stop_hook_active',
      errors: ['[ts-empty-catch] src/index.ts: 1 > baseline 0'], homeDir: tmpHome,
    });
    recordRunStats(repoA, {
      source: 'cli', approved: 1, kinds: ['pattern'], homeDir: tmpHome,
    });
    recordRunStats(repoB, {
      source: 'pre-edit', blocked: true, errors: ['[pre-edit:complexity] src/index.ts::main: score=45'], homeDir: tmpHome,
    });
    recordRunStats(repoB, {
      source: 'pre-edit', blocked: true, errors: ['[pre-edit:complexity] src/index.ts::main: score=45'], homeDir: tmpHome,
    });
    registerKnownRepo(staleRepo, new Date().toISOString(), { homeDir: tmpHome });
    fs.rmSync(staleRepo, { recursive: true, force: true });

    const statsA = readRepoStats(repoA);
    const todayKey = new Date().toISOString().slice(0, 10);
    assert.equal(statsA.daily[todayKey].hookBypassed, 1);
    assert.equal(statsA.daily[todayKey].approvals, 1);
    assert.equal(statsA.recent[0].kinds[0], 'pattern');

    // 2. CLI status --all --json scans active repos, prunes deleted repo, and surfaces anomalies
    const cliOut = execFileSync(process.execPath, [CLI_PATH, 'status', '--all', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODE_RATCHET_HOME: tmpHome },
    });
    const fleetJson = JSON.parse(cliOut);
    assert.equal(fleetJson.repoCount, 2);
    assert.equal(fleetJson.failCount, 1);
    assert.equal(fleetJson.passCount, 1);
    const cleanRed = fleetJson.anomalies.find(a => a.kind === 'CLEAN_REPO_RED' && a.repo === 'repo-a');
    const bypassSig = fleetJson.anomalies.find(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'repo-a');
    const exemptSig = fleetJson.anomalies.find(a => a.kind === 'RECENT_EXEMPTION_SIGNAL' && a.repo === 'repo-a');
    const repeatedSig = fleetJson.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK' && a.repo === 'repo-b');
    const debtSampleB = fleetJson.anomalies.find(a => a.kind === 'DEBT_CALIBRATION_SAMPLE' && a.repo === 'repo-b');
    const p0Sample = debtSampleB?.evidence?.find(e => e.tier === 'P0' && e.kind === 'test-skip');
    assert.ok(cleanRed && cleanRed.evidence?.[0]?.snippet?.includes('catch {}'));
    assert.ok(bypassSig && bypassSig.evidence?.[0]?.samples?.[0]?.includes('ts-empty-catch'));
    assert.ok(exemptSig);
    assert.ok(repeatedSig && repeatedSig.evidence?.[0]?.sample?.includes('score=45'));
    assert.equal(p0Sample?.line, 2);
    assert.match(p0Sample?.snippet ?? '', /L2: const run = process\.env\.PY \? it : it\.skip;/);
    assert.equal(readKnownRepos({ homeDir: tmpHome }).some(r => r.path === staleRepo), false);

    const formatted = formatFleetDiagnosticsReport(collectFleetDiagnostics({ homeDir: tmpHome })).join('\n');
    assert.match(formatted, /Fleet Self-Audit \(2 repo\(s\): 1 PASS, 1 FAIL/);
    assert.match(formatted, /\[CLEAN_REPO_RED\] repo-a/);
    assert.match(formatted, /\| L1: export function main\(\) \{ try \{ return 1; \} catch \{\} \}/);
    assert.match(formatted, /\[P0\] tests\/env\.test\.ts:2/);
    assert.match(formatted, /\[REPEATED_RULE_BLOCK\] repo-b/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 22: fleet radar resolves Next.js dynamic route paths, symbol lines, P0 duplicate snippets & rule-level block evidence', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c22-'));
  const tmpHome = path.join(sandbox, 'home');
  const repo = path.join(sandbox, 'next-app');
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });

  try {
    fs.mkdirSync(path.join(repo, 'app', 'api', 'users', '[id]'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // Create a flat oversized function (>200 lines, no empty-line split points) inside a dynamic route path
    const bodyLines = Array.from({ length: 205 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    const routePath = path.join(repo, 'app', 'api', 'users', '[id]', 'route.ts');
    fs.writeFileSync(
      routePath,
      `import { calcA } from '../../../dupA';\nimport { calcB } from '../../../dupB';\n` +
        `export async function handleUserRoute() {\n${bodyLines}\n  return v0 + calcA(1) + calcB(2);\n}\n`
    );

    // Create 2 identical functions in separate files to trigger duplicate-code (P0 frozen baseline)
    const dupBody = Array.from({ length: 10 }, (_, i) => `  const step${i} = (x * ${i + 2}) + ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'app', 'dupA.ts'), `export function calcA(x: number) {\n${dupBody}\n  return step0 + step9;\n}\n`);
    fs.writeFileSync(path.join(repo, 'app', 'dupB.ts'), `export function calcB(x: number) {\n${dupBody}\n  return step0 + step9;\n}\n`);

    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 'T');
    initConfig(repo);

    // Clear functionSize watermark so handleUserRoute fails cleanly on a clean git tree (CLEAN_REPO_RED),
    // and freeze duplicateCode + add 5 test-only exports? No, add P0 duplicate baseline so DEBT_CALIBRATION_SAMPLE triggers (P0 >= 3 or test-only >= 5).
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.roots = ['app'];
    cfg.functionSize.maxLines = {};
    cfg.duplicateCode = { mode: 'warn', baseline: ['app/dupA.ts::calcA<==>app/dupB.ts::calcB'] };
    // Add 3 placeholders baseline? No, duplicate-code is P0; let's add 5 deadExports.ignore? No, manualIgnores triggers DEBT_CALIBRATION_SAMPLE!
    cfg.deadExports = { ...(cfg.deadExports ?? {}), ignore: ['keepRoute'] };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);

    git('add', '.');
    git('commit', '-m', 'init');

    // Record 3 blocked events across 3 DIFFERENT files (including [id] dynamic route) so hotPairs is empty and hotRules triggers
    for (const f of ['app/api/users/[id]/route.ts', 'app/a.ts', 'app/b.ts']) {
      recordRunStats(repo, {
        source: 'pre-edit',
        blocked: true,
        errors: [`[pre-edit:complexity] ${f}::fn: score=45`],
        homeDir: tmpHome,
      });
    }
    const stats = readRepoStats(repo);
    assert.equal(stats.recent[2].files[0], 'app/api/users/[id]/route.ts');

    const fleet = collectFleetDiagnostics({ homeDir: tmpHome });
    const cleanRed = fleet.anomalies.find(a => a.kind === 'CLEAN_REPO_RED');
    assert.ok(cleanRed, 'expected CLEAN_REPO_RED');
    assert.equal(cleanRed.evidence[0].file, 'app/api/users/[id]/route.ts');
    assert.equal(cleanRed.evidence[0].line, 4);
    assert.match(cleanRed.evidence[0].snippet ?? '', /L3: export async function handleUserRoute/);

    // Verify symbol-line fallback end-to-end via boy-scout:complexity (emits no L<n> in error text)
    const complexFile = path.join(repo, 'app', 'complex.ts');
    const branches = Array.from({ length: 44 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
    fs.writeFileSync(complexFile, `export function complexGate(x: number) {\n${branches}\n  return -1;\n}\n`);
    const cfgComplex = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfgComplex.complexity.maxScores = { 'app/complex.ts::complexGate': 46 };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfgComplex, null, 2)}\n`);
    git('add', '.');
    git('commit', '-m', 'add complexGate watermark');
    fs.writeFileSync(complexFile, `export function complexGate(x: number) {\n${branches}\n  if (x === 99) return 99;\n  return -1;\n}\n`);

    const dirtyFleet = collectFleetDiagnostics({ homeDir: tmpHome });
    const dirtyRed = dirtyFleet.anomalies.find(a => a.kind === 'DIRTY_REPO_RED');
    const boyEv = dirtyRed?.evidence?.find(e => e.error.includes('[boy-scout:complexity]'));
    assert.ok(boyEv, 'expected DIRTY_REPO_RED evidence for [boy-scout:complexity]');
    assert.equal(boyEv.file, 'app/complex.ts');
    assert.equal(boyEv.line, 1);
    assert.match(boyEv.snippet ?? '', /L1: export function complexGate/);

    const repeated = fleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(repeated, 'expected REPEATED_RULE_BLOCK');
    assert.ok(repeated.evidence.length > 0, 'REPEATED_RULE_BLOCK must include rule-level evidence when hotPairs is empty');
    assert.equal(repeated.evidence[0].target, 'pre-edit:complexity');
    assert.equal(repeated.evidence[0].count, 3);
    assert.match(repeated.evidence[0].sample ?? '', /score=45/);

    const debtSample = fleet.anomalies.find(a => a.kind === 'DEBT_CALIBRATION_SAMPLE');
    const dupEv = debtSample?.evidence?.find(e => e.kind === 'duplicate-code');
    assert.ok(dupEv, 'expected duplicate-code P0 evidence in DEBT_CALIBRATION_SAMPLE');
    assert.equal(dupEv.file, 'app/dupA.ts');
    assert.equal(dupEv.line, 1);
    assert.match(dupEv.snippet ?? '', /L1: export function calcA/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 23: fleet REPEATED_RULE_BLOCK avoids Cartesian pairs, matches exact rule@file samples & extracts pre-edit:boy-scout paths', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c23-'));
  const tmpHome = path.join(sandbox, 'home');
  const repo = path.join(sandbox, 'multi-rule-repo');
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });

  try {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function fnA() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export function fnB() { return 2; }\n');
    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 'T');
    initConfig(repo);
    git('add', '.');
    git('commit', '-m', 'init');

    // 1. Multi-rule + multi-file blocked events: must NOT fabricate Cartesian pairs or pick wrong sample[0]
    for (let i = 0; i < 2; i++) {
      recordRunStats(repo, {
        source: 'pre-edit',
        blocked: true,
        errors: [
          '[pre-edit:ts-empty-catch] src/a.ts: projected 1 > allowed 0 (L1 catch {})',
          '[pre-edit:complexity] src/b.ts::fnB: projected score=57 (maxNesting=2 at L10) > cap 40',
        ],
        homeDir: tmpHome,
      });
    }
    // 2. [pre-edit:boy-scout] complexity prefix must still record files & feed REPEATED_RULE_BLOCK
    for (let i = 0; i < 2; i++) {
      recordRunStats(repo, {
        source: 'pre-edit',
        blocked: true,
        errors: ['[pre-edit:boy-scout] complexity src/a.ts::fnA: edited inside legacy complex fn (score=43 > cap 41)'],
        homeDir: tmpHome,
      });
    }

    const stats = readRepoStats(repo);
    assert.deepEqual(stats.recent[0].files, ['src/a.ts']);

    const fleet = collectFleetDiagnostics({ homeDir: tmpHome });
    const repeated = fleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(repeated, 'expected REPEATED_RULE_BLOCK');
    assert.doesNotMatch(repeated.detail, /pre-edit:ts-empty-catch @ src\/b\.ts/);
    assert.doesNotMatch(repeated.detail, /pre-edit:complexity @ src\/a\.ts/);
    assert.match(repeated.detail, /pre-edit:boy-scout @ src\/a\.ts \(2x\)/);

    const compEv = repeated.evidence.find(e => e.target === 'pre-edit:complexity @ src/b.ts');
    assert.ok(compEv, 'expected exact pair pre-edit:complexity @ src/b.ts');
    assert.match(compEv.sample ?? '', /^\[pre-edit:complexity\] src\/b\.ts::fnB/);

    // 3. Multi-rule block where samples (capped at 3) omit a later rule must NOT attach samples[0] to unrelated rules,
    //    while single-rule / wrapped [commit:quality] events must still keep their sample.
    const iso = new Date().toISOString();
    for (let i = 0; i < 3; i++) {
      recordRunStats(repo, {
        source: 'hook',
        blocked: true,
        now: iso,
        errors: [
          '[function-size] src/b.ts::fn1: 300 lines > cap 250',
          '[function-size] src/b.ts::fn2: 290 lines > cap 250',
          '[function-size] src/b.ts::fn3: 280 lines > cap 250',
          '[dead-exports] src/a.ts:1 unused export',
        ],
        homeDir: tmpHome,
      });
    }
    for (let i = 0; i < 3; i++) {
      recordRunStats(repo, {
        source: 'hook',
        blocked: true,
        now: iso,
        errors: [
          '[commit:quality] [complexity] src/a.ts::fnA: score=45 > cap 40',
          '[commit:msg] Missing scope',
        ],
        homeDir: tmpHome,
      });
    }
    const fleetAfter = collectFleetDiagnostics({ repos: [repo], homeDir: tmpHome, fresh: true });
    const repAfter = fleetAfter.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(repAfter, 'expected REPEATED_RULE_BLOCK after multi-rule blocks');
    const deadRuleEv = repAfter.evidence.find(e => e.target === 'dead-exports');
    assert.ok(deadRuleEv, 'expected dead-exports entry in REPEATED_RULE_BLOCK');
    assert.equal(deadRuleEv.sample, null, `unrelated sample leaked to dead-exports: ${deadRuleEv.sample}`);
    const compPairEv = repAfter.evidence.find(e => e.target === 'complexity @ src/a.ts');
    assert.ok(compPairEv, 'expected unwrapped complexity @ src/a.ts entry in REPEATED_RULE_BLOCK');
    assert.match(compPairEv.sample ?? '', /^\[commit:quality\] \[complexity\]/);
    assert.equal(
      repAfter.evidence.some(e => e.target === 'commit:quality'),
      false,
      'commit:quality wrapper must not duplicate alongside its already-surfaced inner rule'
    );

    // 3b. Reverse check: unwrapped [commit:quality] errors (no inner [rule]) must stay surfaced in REPEATED_RULE_BLOCK.
    const unwrapRepo = path.join(sandbox, 'unwrap-commit-quality-repo');
    const unwrapGit = (...args) => execFileSync('git', args, { cwd: unwrapRepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(unwrapRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(unwrapRepo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(unwrapRepo, 'src', 'a.ts'), 'export function fnA() { return 1; }\n');
    unwrapGit('init');
    unwrapGit('config', 'user.email', 't@t.local');
    unwrapGit('config', 'user.name', 'T');
    initConfig(unwrapRepo);
    unwrapGit('add', '.');
    unwrapGit('commit', '-m', 'init');
    for (let i = 0; i < 3; i++) {
      recordRunStats(unwrapRepo, {
        source: 'hook',
        blocked: true,
        now: iso,
        errors: ['[commit:quality] (Commit #1) custom commit gate failure'],
        homeDir: tmpHome,
      });
    }
    const unwrapStats = readRepoStats(unwrapRepo);
    assert.deepEqual(unwrapStats.recent[0].rules, ['commit:quality']);
    const unwrapFleet = collectFleetDiagnostics({ repos: [unwrapRepo], homeDir: tmpHome, fresh: true });
    const unwrapRep = unwrapFleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(unwrapRep, 'expected REPEATED_RULE_BLOCK for unwrapped commit:quality repo');
    const unwrapCommitQualEv = unwrapRep.evidence.find(e => e.target === 'commit:quality');
    assert.ok(unwrapCommitQualEv, 'expected unwrapped commit:quality entry to remain visible');
    assert.equal(unwrapCommitQualEv.sample, '[commit:quality] (Commit #1) custom commit gate failure');

    // 3c. Multi-commit wrapped [commit:quality] (Commit #1) [dead-exports] must unwrap inner rule & hide wrapper duplicate.
    const multiWrapRepo = path.join(sandbox, 'multi-wrap-commit-quality-repo');
    const multiWrapGit = (...args) => execFileSync('git', args, { cwd: multiWrapRepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(multiWrapRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(multiWrapRepo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(multiWrapRepo, 'src', 'a.ts'), 'export function fnA() { return 1; }\n');
    multiWrapGit('init');
    multiWrapGit('config', 'user.email', 't@t.local');
    multiWrapGit('config', 'user.name', 'T');
    initConfig(multiWrapRepo);
    multiWrapGit('add', '.');
    multiWrapGit('commit', '-m', 'init');
    for (let i = 0; i < 3; i++) {
      recordRunStats(multiWrapRepo, {
        source: 'hook',
        blocked: true,
        now: iso,
        errors: ['[commit:quality] (Commit #1) [dead-exports] src/a.ts:1 unused export'],
        homeDir: tmpHome,
      });
    }
    const multiWrapStats = readRepoStats(multiWrapRepo);
    assert.deepEqual(multiWrapStats.recent[0].rules, ['commit:quality', 'dead-exports']);
    const multiWrapFleet = collectFleetDiagnostics({ repos: [multiWrapRepo], homeDir: tmpHome, fresh: true });
    const multiWrapRep = multiWrapFleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(multiWrapRep, 'expected REPEATED_RULE_BLOCK for multi-commit wrapped repo');
    assert.equal(multiWrapRep.evidence.some(e => e.target === 'commit:quality'), false);
    assert.ok(multiWrapRep.evidence.some(e => e.target === 'dead-exports @ src/a.ts' && e.count === 3));

    // 4. Fallback pairSamples path (exactPairs.length === 0 && files.length === 1 && rules.length > 1):
    //    when samples only hold fileless [commit:msg] lines, unrelated rule@file must stay sample=null
    //    while matching [commit:msg] rule@file keeps its sample.
    const pairRepo = path.join(sandbox, 'pair-fallback-repo');
    const pairGit = (...args) => execFileSync('git', args, { cwd: pairRepo, stdio: 'pipe' });
    fs.mkdirSync(path.join(pairRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(pairRepo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(pairRepo, 'src', 'a.ts'), 'export function fnA() { return 1; }\n');
    pairGit('init');
    pairGit('config', 'user.email', 't@t.local');
    pairGit('config', 'user.name', 'T');
    initConfig(pairRepo);
    pairGit('add', '.');
    pairGit('commit', '-m', 'init');

    for (let i = 0; i < 2; i++) {
      recordRunStats(pairRepo, {
        source: 'hook',
        blocked: true,
        now: iso,
        errors: [
          '[commit:msg] missing required scope',
          '[commit:msg] missing body explanation',
          '[commit:msg] subject exceeds limit',
          '[dead-exports] src/a.ts:1 unused export',
        ],
        homeDir: tmpHome,
      });
    }
    const pairStats = readRepoStats(pairRepo);
    assert.deepEqual(pairStats.recent[0].rules, ['commit:msg', 'dead-exports']);
    assert.deepEqual(pairStats.recent[0].files, ['src/a.ts']);
    assert.equal(pairStats.recent[0].samples.length, 3);

    const pairFleet = collectFleetDiagnostics({ repos: [pairRepo], homeDir: tmpHome, fresh: true });
    const pairRep = pairFleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(pairRep, 'expected REPEATED_RULE_BLOCK for fallback pairSamples repo');
    const deadPairEv = pairRep.evidence.find(e => e.target === 'dead-exports @ src/a.ts');
    assert.ok(deadPairEv, 'expected dead-exports @ src/a.ts entry in REPEATED_RULE_BLOCK');
    assert.equal(deadPairEv.sample, null, `unrelated sample leaked to dead-exports @ src/a.ts: ${deadPairEv.sample}`);
    const commitMsgPairEv = pairRep.evidence.find(e => e.target === 'commit:msg @ src/a.ts');
    assert.ok(commitMsgPairEv, 'expected commit:msg @ src/a.ts entry in REPEATED_RULE_BLOCK');
    assert.equal(commitMsgPairEv.sample, '[commit:msg] missing required scope');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 24: fleet diagnostics caches unchanged/dormant git repos, invalidates on edits, and supports --fresh', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c24-'));
  const tmpHome = path.join(sandbox, 'home');
  const activeRepo = path.join(sandbox, 'active-repo');
  const dormantRepo = path.join(sandbox, 'dormant-repo');
  const git = (dir, args, envExtra = {}) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, ...envExtra } });

  try {
    for (const dir of [activeRepo, dormantRepo]) {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function main(x: number) { return x + 1; }\n');
      git(dir, ['init']);
      git(dir, ['config', 'user.email', 't@t.local']);
      git(dir, ['config', 'user.name', 'T']);
      initConfig(dir);
    }

    git(activeRepo, ['add', '.']);
    git(activeRepo, ['commit', '-m', 'active init']);

    const oldDate = new Date(Date.now() - 10 * 86400_000).toISOString();
    git(dormantRepo, ['add', '.']);
    git(dormantRepo, ['commit', '-m', 'dormant init'], {
      GIT_AUTHOR_DATE: oldDate,
      GIT_COMMITTER_DATE: oldDate,
    });

    registerKnownRepo(activeRepo, new Date().toISOString(), { homeDir: tmpHome });
    registerKnownRepo(dormantRepo, new Date().toISOString(), { homeDir: tmpHome });

    // 1. Cold scan: neither repo is cached
    const cold = collectFleetDiagnostics({ homeDir: tmpHome });
    assert.equal(cold.repoCount, 2);
    assert.equal(cold.repos.every(r => !r.cached), true);

    // 2. Immediate repeat scan: both hit git-unchanged cache, while fresh stats still surface live
    recordRunStats(activeRepo, {
      source: 'hook', bypassed: true, detail: 'stop_hook_active',
      errors: ['[ts-empty-catch] src/index.ts: 1 > baseline 0'], homeDir: tmpHome,
    });
    const warm = collectFleetDiagnostics({ homeDir: tmpHome });
    assert.equal(warm.repos.every(r => r.cached === true && r.cacheReason === 'git-unchanged'), true);
    assert.ok(warm.anomalies.some(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'active-repo'));

    // 3. Modify activeRepo dirty file -> activeRepo invalidates & re-scans; dormantRepo stays cached
    fs.writeFileSync(path.join(activeRepo, 'src', 'index.ts'), 'export function main() { try { return 1; } catch {} }\n');
    const afterEdit = collectFleetDiagnostics({ homeDir: tmpHome });
    const actRec = afterEdit.repos.find(r => r.name === 'active-repo');
    const dorRec = afterEdit.repos.find(r => r.name === 'dormant-repo');
    assert.equal(actRec.cached, false);
    assert.equal(actRec.ok, false);
    assert.equal(dorRec.cached, true);

    // 4. Simulate engineSig drift: activeRepo (recent commit, dirty) must re-scan; dormantRepo (>7d clean) stays cached as git-dormant
    const cachePath = path.join(tmpHome, '.code-ratchet', 'fleet-cache.json');
    const cacheData = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    for (const entry of Object.values(cacheData.entries)) entry.engineSig = 'stale-engine-sig';
    fs.writeFileSync(cachePath, `${JSON.stringify(cacheData, null, 2)}\n`);

    const afterEngineBump = collectFleetDiagnostics({ homeDir: tmpHome });
    assert.equal(afterEngineBump.repos.find(r => r.name === 'active-repo').cached, false);
    const dorAfterBump = afterEngineBump.repos.find(r => r.name === 'dormant-repo');
    assert.equal(dorAfterBump.cached, true);
    assert.equal(dorAfterBump.cacheReason, 'git-dormant');

    // 5. CLI status --all --fresh --json forces full re-scan of all repos
    const freshOut = execFileSync(process.execPath, [CLI_PATH, 'status', '--all', '--fresh', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, CODE_RATCHET_HOME: tmpHome },
    });
    const freshJson = JSON.parse(freshOut);
    assert.equal(freshJson.repos.every(r => r.cached === false), true);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 25: hardcoding guardrails (PreToolUse single-file & cross-file deny, language isolation, Gen-14 evolve, P1 debt & tighten)', () => {
  // 1. Crash Early config validation
  for (const bad of [
    { hardcoding: 'strict' },
    { hardcoding: { mode: 'bogus' } },
    { hardcoding: { userPath: 'yes' } },
    { hardcoding: { localhost: 1 } },
    { hardcoding: { envFallback: 'no' } },
    { hardcoding: { minEnvFiles: 1 } },
    { hardcoding: { minLiteralFiles: 0 } },
    { hardcoding: { configEntry: '' } },
    { hardcoding: { configEntry: 123 } },
    { hardcoding: { baseline: { files: { 'src/a.ts': -1 } } } },
    { hardcoding: { baseline: { spread: { 'env:FOO': 0 } } } },
  ]) {
    assert.throws(() => parseRatchetConfig(bad), err => err.code === 'VALIDATION_ERROR');
  }
  assert.doesNotThrow(() => parseRatchetConfig({ hardcoding: 'error' }));

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c25-'));
  const preEdit = (cwd, toolCall) =>
    JSON.parse(evaluatePreEditResult(JSON.stringify({ cwd, hookEventName: 'PreToolUse', toolCall }), { harness: 'antigravity' }).stdout);

  try {
    const repo = path.join(sandbox, 'app');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'config.ts'),
      [
        "export const API_URL = 'https://api.hyperliquid.xyz';",
        "export const MODEL_ID = 'gpt-5.4';",
        "export const DATA_PATH = 'data/math1/syllabus.json';",
        "export const SVG_NS = 'http://www.w3.org/2000/svg';",
        "export const BREW_BIN = '/home/linuxbrew/.linuxbrew/bin/brew';",
        "export const DOC_PLACEHOLDER = '/Users/<user>/project';",
        'export const LOCAL_BIND = (port: number) => `http://localhost:${port}`;',
        "export const EPHEMERAL_ADDR = '127.0.0.1:0';",
        "export const HELP_MSG = 'Usage: goto http://localhost:5173';",
        "export const OPTIONAL_PROXY = process.env.BINANCE_PROXY_URL || '';",
        "export const SYS_PATH = process.env.PATH || '/usr/bin';",
        "export const WIN_DRIVE = process.env.SystemDrive || 'C:';",
        "export const HDR_NAME = 'ChatGPT-Account-ID';",
        "export const FLAG_MODE = process.env.MY_FEATURE_FLAG ? 'on' : 'off';",
        "export const TTS_PORT = process.env.STARMAID_LOCAL_TTS_PORT || '18765';",
        "export const REQ_TIMEOUT = process.env.REQUEST_TIMEOUT_MS || '5000';",
        "export const LOG_LVL = process.env.LOG_LEVEL || 'info';",
        '// comment with /Users/alice/secret and http://localhost:3000',
        'export const CUSTOM_SECRET = process.env.APP_API_SECRET;',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'worker.py'),
      [
        'import os',
        'API_URL = "https://api.hyperliquid.xyz"',
        'SECRET = os.getenv("APP_API_SECRET")',
        '',
      ].join('\n')
    );
    initConfig(repo);

    // 2. Single-source constants, exemptions, comments, and cross-language mirror all pass cleanly
    const cleanRes = runCheck(repo);
    assert.equal(cleanRes.ok, true, `unexpected errors: ${cleanRes.errors.join('\n')}`);

    // 3. PreToolUse single-file hardcoding deny matrix (userPath, localhost, envFallback + ternary bypass + py/rs)
    const singleFileCases = [
      {
        label: 'macOS user path',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const p = '/Users/alice/project/data.json';\n",
        expect: /\[pre-edit:hardcoding\].*user-path.*os\.homedir\(\)/,
      },
      {
        label: 'Windows user path',
        file: path.join(repo, 'src', 'bad.ts'),
        content: 'export const p = "C:\\\\Users\\\\alice\\\\file.txt";\n',
        expect: /\[pre-edit:hardcoding\].*user-path/,
      },
      {
        label: 'standalone fixed localhost port',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const u = 'http://localhost:3000/api';\n",
        expect: /\[pre-edit:hardcoding\].*localhost.*127\.0\.0\.1:0/,
      },
      {
        label: 'JS env silent fallback',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const m = process.env.LLM_MODEL || 'gpt-4o';\n",
        expect: /\[pre-edit:hardcoding\].*env-fallback.*Crash Early/,
      },
      {
        label: 'JS ternary env fallback bypass',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const m = process.env.LLM_MODEL ? process.env.LLM_MODEL : 'gpt-4o';\n",
        expect: /\[pre-edit:hardcoding\].*env-fallback/,
      },
      {
        label: 'Python os.getenv non-empty fallback',
        file: path.join(repo, 'src', 'bad.py'),
        content: 'import os\nM = os.getenv("LLM_MODEL", "gpt-4o")\n',
        expect: /\[pre-edit:hardcoding\].*env-fallback.*os\.environ/,
      },
      {
        label: 'JS sensitive API_KEY env fallback',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const k = process.env.OPENAI_API_KEY || 'sk-fallback';\n",
        expect: /\[pre-edit:hardcoding\].*env-fallback/,
      },
      {
        label: 'JS DATABASE_URL env fallback',
        file: path.join(repo, 'src', 'bad.ts'),
        content: "export const d = process.env.DATABASE_URL || 'postgres://db/app';\n",
        expect: /\[pre-edit:hardcoding\].*env-fallback/,
      },
      {
        label: 'Rust env::var unwrap_or fallback',
        file: path.join(repo, 'src', 'bad.rs'),
        content: 'pub fn m() -> String { std::env::var("LLM_MODEL").unwrap_or("gpt-4o".into()) }\n',
        expect: /\[pre-edit:hardcoding\].*env-fallback.*env::var/,
      },
    ];
    for (const tc of singleFileCases) {
      const out = preEdit(repo, { name: 'write_file', args: { Path: tc.file, Content: tc.content } });
      assert.equal(out.decision, 'deny', `expected deny for ${tc.label}, got ${JSON.stringify(out)}`);
      assert.match(out.reason, tc.expect, `unexpected reason for ${tc.label}: ${out.reason}`);
      assert.doesNotMatch(out.reason, /\|\|\s*['"]['"]/, `deny guidance must never suggest || '' bypass: ${out.reason}`);
    }

    // 4. Unapproved // ratchet-ignore:hardcoding added in the same edit must NOT clear hardcoding deny,
    //    while an existing blessed directive in oldContent continues to be honored on subsequent edits
    const unapprovedEscape = preEdit(repo, {
      name: 'write_file',
      args: {
        Path: path.join(repo, 'src', 'local-daemon.ts'),
        Content: "// ratchet-ignore:hardcoding\nexport const DAEMON = 'http://127.0.0.1:18765/tts';\n",
      },
    });
    assert.equal(unapprovedEscape.decision, 'deny', `expected deny for unapproved same-edit ignore, got ${JSON.stringify(unapprovedEscape)}`);
    assert.match(unapprovedEscape.reason, /\[pre-edit:hardcoding\]/);

    const existingDaemon = path.join(repo, 'src', 'local-daemon.ts');
    fs.writeFileSync(existingDaemon, "// ratchet-ignore:hardcoding\nexport const DAEMON = 'http://127.0.0.1:18765/tts';\nexport const VER = 1;\n");
    const keepExistingEscape = preEdit(repo, {
      name: 'edit_file',
      args: {
        Path: existingDaemon,
        Target: 'export const VER = 1;',
        Replacement: 'export const VER = 2;',
      },
    });
    assert.equal(keepExistingEscape.decision, 'allow', `existing directive must remain honored, got ${JSON.stringify(keepExistingEscape)}`);
    fs.rmSync(existingDaemon, { force: true });

    // 5. Cross-file envSpread & literalDrift: PreToolUse allows creating a new shared module (no chicken-and-egg refactoring deadlock),
    //    while Stop-hook/runCheck blocks if duplication remains at turn end
    const sharedFile = path.join(repo, 'src', 'service.ts');
    const spreadCases = [
      {
        label: '2nd TS file reading APP_API_SECRET',
        content: 'export const s = process.env.APP_API_SECRET;\n',
        expect: /\[hardcoding\].*env-spread.*APP_API_SECRET.*src\/config\.ts/,
      },
      {
        label: '2nd TS file hardcoding API URL',
        content: "export const u = 'https://api.hyperliquid.xyz';\n",
        expect: /\[hardcoding\].*literal-drift.*https:\/\/api\.hyperliquid\.xyz.*src\/config\.ts/,
      },
      {
        label: '2nd TS file hardcoding AI model ID',
        content: "export const m = 'gpt-5.4';\n",
        expect: /\[hardcoding\].*literal-drift.*gpt-5\.4.*src\/config\.ts/,
      },
      {
        label: '2nd TS file hardcoding config path',
        content: "export const d = 'data/math1/syllabus.json';\n",
        expect: /\[hardcoding\].*literal-drift.*data\/math1\/syllabus\.json.*src\/config\.ts.*do NOT invent new env vars/,
      },
    ];
    for (const tc of spreadCases) {
      const preOut = preEdit(repo, { name: 'write_file', args: { Path: sharedFile, Content: tc.content } });
      assert.equal(preOut.decision, 'allow', `PreToolUse must not deadlock creating shared module for ${tc.label}`);
      fs.writeFileSync(sharedFile, tc.content);
      const chk = runCheck(repo);
      assert.equal(chk.ok, false, `expected runCheck failure for ${tc.label}`);
      assert.ok(chk.errors.some(e => tc.expect.test(e)), `unexpected errors for ${tc.label}: ${chk.errors.join('\n')}`);
      fs.rmSync(sharedFile, { force: true });
    }

    // Standard XML namespace & relative dot-path in 2nd TS file must NOT trigger literal-drift
    const iconFile = path.join(repo, 'src', 'icon.ts');
    fs.writeFileSync(iconFile, "const ns = 'http://www.w3.org/2000/svg';\nconst p = '../../manifest.json';\nconst h = 'ChatGPT-Account-ID';\nvoid [ns, p, h];\n");
    const stdChk = runCheck(repo);
    assert.equal(stdChk.ok, true, `unexpected block on exempt literals: ${stdChk.errors.join('\n')}`);
    fs.rmSync(iconFile, { force: true });

    // 6. Legacy Gen-13 -> Gen-14 auto-upgrade freezes baseline.files & baseline.spread, blocks 3rd spread file, reports P1 debt, and tightens
    const legacy = path.join(sandbox, 'legacy');
    fs.mkdirSync(path.join(legacy, 'src'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(legacy, 'src', 'a.ts'), "export const a = process.env.LEGACY_API_KEY;\nexport const u = 'http://localhost:4000';\n");
    fs.writeFileSync(path.join(legacy, 'src', 'b.ts'), 'export const b = process.env.LEGACY_API_KEY;\n');
    fs.writeFileSync(
      path.join(legacy, '.ratchet.json'),
      JSON.stringify({
        version: 1, engineGen: 13, roots: ['src'],
        fileSize: { defaultMaxLines: 800, maxLines: {} }, patterns: [],
      }, null, 2)
    );

    const up = evolveRepoConfig(legacy);
    assert.equal(up.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.hardcoding.mode, 'error');
    assert.equal(up.hardcoding.baseline.files['src/a.ts'], 1);
    assert.equal(up.hardcoding.baseline.spread['env:LEGACY_API_KEY'], 2);
    assert.equal(runCheck(legacy).ok, true);

    // Explicit configEntry points PreToolUse & P1 debt directly at declared canonical module
    const legacyCfgPath = path.join(legacy, '.ratchet.json');
    const legacyCfgObj = JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8'));
    legacyCfgObj.hardcoding.configEntry = 'src/env.ts';
    fs.writeFileSync(legacyCfgPath, `${JSON.stringify(legacyCfgObj, null, 2)}\n`);

    // P1 debt radar surfaces both single-file and spread hardcoding items with explicit configEntry hint
    const debt = analyzeDebt(legacy);
    assert.ok(debt.tiers.P1.items.some(i => i.kind === 'hardcoding-file' && i.file === 'src/a.ts'));
    assert.ok(debt.tiers.P1.items.some(i => i.kind === 'hardcoding-spread' && i.target === 'env:LEGACY_API_KEY'));
    const debtText = formatDebtReport(debt).join('\n');
    assert.match(debtText, /\[hardcoding\] src\/a\.ts/);
    assert.match(debtText, /\[hardcoding-spread\] env:LEGACY_API_KEY/);
    assert.match(debtText, /src\/env\.ts/);

    // Adding a 3rd file reading LEGACY_API_KEY is allowed mid-edit (no refactoring deadlock) and blocked at Stop-hook/runCheck naming src/env.ts
    const thirdFilePath = path.join(legacy, 'src', 'c.ts');
    const thirdPre = preEdit(legacy, {
      name: 'write_file',
      args: { Path: thirdFilePath, Content: 'const c = process.env.LEGACY_API_KEY;\nvoid c;\n' },
    });
    assert.equal(thirdPre.decision, 'allow');
    fs.writeFileSync(thirdFilePath, 'const c = process.env.LEGACY_API_KEY;\nvoid c;\n');
    const thirdCheck = runCheck(legacy);
    assert.equal(thirdCheck.ok, false);
    assert.ok(thirdCheck.errors.some(e => /\[hardcoding\].*LEGACY_API_KEY.*src\/env\.ts/.test(e)));
    fs.rmSync(thirdFilePath, { force: true });

    // Consolidating LEGACY_API_KEY down to 1 file & removing localhost tightens both baselines to empty
    fs.writeFileSync(path.join(legacy, 'src', 'a.ts'), 'export const a = process.env.LEGACY_API_KEY;\n');
    fs.writeFileSync(path.join(legacy, 'src', 'b.ts'), "import { a } from './a.ts';\nexport const b = a;\n");
    const tightened = tightenConfig(legacy);
    assert.deepEqual(tightened.config.hardcoding.baseline.files, {});
    assert.deepEqual(tightened.config.hardcoding.baseline.spread, {});
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 26: boyScout intrusive step-down forces clearing legacy hardcoding debt on touched files without multi-turn deadlocks', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c26-'));
  const git = (dir, args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  const preEdit = (cwd, toolCall) =>
    JSON.parse(evaluatePreEditResult(JSON.stringify({ cwd, hookEventName: 'PreToolUse', toolCall }), { harness: 'antigravity' }).stdout);

  try {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      [
        "export const u = 'http://localhost:4100';",
        "export const m = process.env.LEGACY_MODEL || 'gpt-4o';",
        'export const v = 1;',
        '',
      ].join('\n')
    );
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = process.env.SHARED_TOKEN;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = process.env.SHARED_TOKEN;\n');
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), 'export const c = process.env.SHARED_TOKEN;\n');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 1;\n');

    git(repo, ['init']);
    git(repo, ['config', 'user.email', 't@t.local']);
    git(repo, ['config', 'user.name', 'T']);
    initConfig(repo);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'baseline with legacy hardcoding']);

    // 1. Editing an unrelated clean file passes (no collateral harassment on untouched legacy files)
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 2;\n');
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true);

    // 2. Single-file legacy hardcoding: PreToolUse allows mid-edit (no multi-step deadlock), while Stop-hook/runCheck enforces boyScout step-down
    const untouchedDebtEdit = preEdit(repo, {
      name: 'edit_file',
      args: { Path: path.join(repo, 'src', 'legacy.ts'), Target: 'export const v = 1;', Replacement: 'export const v = 2;' },
    });
    assert.equal(untouchedDebtEdit.decision, 'allow');

    // Touching only an unrelated line in a legacy-hardcoding file emits non-blocking [yellow-zone] warning
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      "export const u = 'http://localhost:4100';\nexport const m = process.env.LEGACY_MODEL || 'gpt-4o';\nexport const v = 2;\n"
    );
    const singleWarnOnly = runCheck(repo, { changedOnly: true });
    assert.equal(singleWarnOnly.ok, true, `unrelated edit must warn, not block: ${singleWarnOnly.errors.join('; ')}`);
    assert.ok(singleWarnOnly.warnings.some(w => /\[yellow-zone\] \[boy-scout:hardcoding\] src\/legacy\.ts:/.test(w)));

    // Touching an actual legacy hardcoding line without fixing it hard-blocks runCheck
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      "export const u = 'http://localhost:4101';\nexport const m = process.env.LEGACY_MODEL || 'gpt-4o';\nexport const v = 2;\n"
    );
    const singleBlocked = runCheck(repo, { changedOnly: true });
    assert.equal(singleBlocked.ok, false);
    assert.ok(singleBlocked.errors.some(e => /\[boy-scout:hardcoding\] src\/legacy\.ts:/.test(e)));

    // 3. Removing 1 of 2 hits satisfies step-down in runCheck, tightens 2 -> 1, and allows a 2nd edit in the same commit
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), "export const m = process.env.LEGACY_MODEL || 'gpt-4o';\nexport const v = 2;\n");
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true);
    tightenConfig(repo);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8')).hardcoding.baseline.files['src/legacy.ts'], 1);

    // Multi-turn safety in same commit: HEAD baseline was 2, current is 1 -> 2nd edit must NOT deadlock
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), "export const m = process.env.LEGACY_MODEL || 'gpt-4o';\nexport const v = 3;\n");
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true);

    // 4. Cross-file spread legacy debt: unrelated line appends warn; touching the legacy spread line without fixing hard-blocks
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = process.env.SHARED_TOKEN;\nconst extra = 1;\nvoid extra;\n');
    const spreadWarnOnly = runCheck(repo, { changedOnly: true });
    assert.equal(spreadWarnOnly.ok, true, `unrelated spread-file edit must warn: ${spreadWarnOnly.errors.join('; ')}`);
    assert.ok(spreadWarnOnly.warnings.some(w => /\[yellow-zone\] \[boy-scout:hardcoding\] src\/b\.ts:.*SHARED_TOKEN/.test(w)));

    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = String(process.env.SHARED_TOKEN);\nconst extra = 1;\nvoid extra;\n');
    const spreadBlocked = runCheck(repo, { changedOnly: true });
    assert.equal(spreadBlocked.ok, false);
    assert.ok(spreadBlocked.errors.some(e => /\[boy-scout:hardcoding\] src\/b\.ts:.*SHARED_TOKEN/.test(e)));

    // Consolidating src/b.ts to import from src/a.ts drops spread 3 -> 2 -> passes, tightens, and allows touching src/a.ts in same commit
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { a } from './a.ts';\nexport const b = a;\nconst extra = 1;\nvoid extra;\n");
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true);
    tightenConfig(repo);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8')).hardcoding.baseline.spread['env:SHARED_TOKEN'], 2);

    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = process.env.SHARED_TOKEN;\nconst a2 = 2;\nvoid a2;\n');
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true, 'multi-turn spread edit in same commit must honor HEAD baseline');

    // 5. Opting out via boyScout: false disables hardcoding step-down
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'after step-down']);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.boyScout = false;
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    git(repo, ['add', '.ratchet.json']);
    git(repo, ['commit', '-m', 'disable boyScout for opt-out test']);
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), "export const m = process.env.LEGACY_MODEL || 'gpt-4o';\nexport const v = 4;\n");
    assert.equal(runCheck(repo, { changedOnly: true }).ok, true);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 27: .ratchet.json PreToolUse anti-gaming ask, test-only-export warning rollup, and unified single-pass lexer parity', () => {
  // 1. Unified single-pass scanFileLex must match standalone channels across comments, URLs, and template ${...} interpolations
  const tricky = [
    "const url = 'https://api.example.com/v1'; // trailing /Users/alice/comment",
    '/* block comment with http://localhost:3000 */ const msg = `hi ${localRef} from "ok"`;',
    'export function demo() { return url + msg; }',
  ].join('\n');
  const unified = scanFileLex(tricky, '.ts');
  assert.deepEqual(unified.codeLines, stripCodeByLine(tricky, '.ts'));
  assert.deepEqual(unified.commentLines, scanLinesLex(tricky, { includeHtml: true, ext: '.ts' }).commentLines);
  assert.deepEqual(unified.codeWithStringsLines, stripCommentsByLine(tricky, '.ts'));
  assert.deepEqual(unified.refCodeLines, stripCodeByLine(tricky, '.ts', { keepTemplateInterpolation: true }));

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c27-'));
  try {
    const repo = path.join(sandbox, 'app');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // Create 7 test-only exports (4 no-prod-ref + 3 internal-tested) to verify warning rollup (>5 -> 1 summary line)
    fs.writeFileSync(
      path.join(repo, 'src', 'api.ts'),
      [
        'export const A1 = 1;',
        'export const A2 = 2;',
        'export const A3 = 3;',
        'export const A4 = 4;',
        'export function internal1() { return 1; }',
        'export function internal2() { return 2; }',
        'export function internal3() { return 3; }',
        'export function publicEntry() { return internal1() + internal2() + internal3(); }',
        '',
      ].join('\n')
    );
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), "import { publicEntry } from './api';\nconsole.log(publicEntry());\n");
    fs.writeFileSync(
      path.join(repo, 'tests', 'api.test.ts'),
      "import { A1, A2, A3, A4, internal1, internal2, internal3 } from '../src/api';\nvoid [A1, A2, A3, A4, internal1(), internal2(), internal3()];\n"
    );
    initConfig(repo);

    // 2. Direct AI edit to .ratchet.json triggers PreToolUse human approval 'ask' (and respects antiGaming.enabled = false)
    const cfgPath = path.join(repo, '.ratchet.json');
    const agAsk = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: cfgPath, Target: '"mode": "error"', Replacement: '"mode": "off"' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(agAsk.decision, 'ask', `expected ask on direct .ratchet.json edit, got ${JSON.stringify(agAsk)}`);
    assert.match(agAsk.reason, /\[pre-edit:anti-gaming\] \.ratchet\.json/);

    const claudeAsk = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: cfgPath, old_string: '"mode": "error"', new_string: '"mode": "off"' },
        }),
        { harness: 'claude' }
      ).stdout
    );
    assert.equal(claudeAsk.hookSpecificOutput.permissionDecision, 'ask');

    // 3. >5 test-only-export warnings collapse to 1 compact summary line while P3 debt preserves all 7 items
    const chk = runCheck(repo);
    assert.equal(chk.ok, true);
    const testOnlyWarns = chk.warnings.filter(w => w.includes('[test-only-export]'));
    assert.equal(testOnlyWarns.length, 1, `expected 1 rolled-up summary warning, got ${testOnlyWarns.length}: ${testOnlyWarns.join('\n')}`);
    assert.match(testOnlyWarns[0], /7 export\(s\).*4 no-prod-ref.*3 internal-tested.*status --debt/);

    const debt = analyzeDebt(repo);
    assert.equal(debt.tiers.P3.items.filter(i => i.kind === 'test-only-export').length, 7);

    // <=5 unbaselined test-only exports still render individually with inline remediation
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.deadExports.baseline = { 'src/api.ts': ['A2', 'A3', 'A4', 'internal2', 'internal3'] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const inlineChk = runCheck(repo, { readonly: true });
    const inlineWarns = inlineChk.warnings.filter(w => w.includes('[test-only-export]'));
    assert.equal(inlineWarns.length, 2);
    assert.ok(inlineWarns.some(w => /src\/api\.ts:.*'A1'.*referenced only in tests\/api\.test\.ts/.test(w)));
    assert.ok(inlineWarns.some(w => /src\/api\.ts:.*'internal1'.*used locally & tested in tests\/api\.test\.ts/.test(w)));

    // antiGaming.enabled = false disables the .ratchet.json ask gate
    cfg.antiGaming = { enabled: false };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const optOut = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: cfgPath, Target: '"mode": "error"', Replacement: '"mode": "off"' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(optOut.decision, 'allow');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 28: commit governance (Crash Early schema, module discovery, commit-plan, PreToolUse shell gate, and Git hooks)', () => {
  // 1. Crash Early schema validation on invalid commit sections
  for (const badCfg of [
    { commit: true },
    { commit: 'aggressive' },
    { commit: { mode: 'strict', maxFiles: 0 } },
    { commit: { mode: 'strict', maxLines: -5 } },
    { commit: { mode: 'strict', modules: { core: { paths: [] } } } },
    { commit: { mode: 'strict', modules: { core: { paths: ['src/**'], risk: 'bogus' } } } },
    { commit: { mode: 'strict', tooLargeExclude: 'data/**' } },
    { commit: { mode: 'strict', modules: { data: { paths: ['data/**'], exemptTooLarge: 'yes' } } } },
  ]) {
    assert.throws(() => parseRatchetConfig(badCfg), err => err?.code === 'VALIDATION_ERROR', JSON.stringify(badCfg));
  }
  assert.doesNotThrow(() =>
    parseRatchetConfig({
      commit: {
        mode: 'strict',
        calibrated: true,
        tooLargeExclude: ['fixtures/**'],
        modules: {
          core: { paths: ['src/**'], risk: 'business' },
          data: { paths: ['data/**'], risk: 'data', exemptTooLarge: true },
        },
      },
    })
  );

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c28-'));
  try {
    const repo = path.join(sandbox, 'multi');
    for (const dir of ['src/platform', 'src/projects/perp-arb', 'src/projects/news-trading', 'src/admin', 'ops', 'test']) {
      fs.mkdirSync(path.join(repo, dir), { recursive: true });
    }
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src/platform/config.mjs'), 'export const X = 1;\n');
    fs.writeFileSync(path.join(repo, 'src/projects/perp-arb/exec.mjs'), 'export const run = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src/projects/news-trading/bot.mjs'), 'export const tick = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src/admin/auth.mjs'), 'export const auth = () => true;\n');
    fs.writeFileSync(path.join(repo, 'ops/deploy.sh'), '#!/bin/sh\necho ok\n');
    fs.writeFileSync(path.join(repo, 'test/perp-arb-exec.test.mjs'), 'export const t = 1;\n');

    // Legacy Gen-14 repo auto-upgrades to Gen-15 with auto-detected modules & calibration warning
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({ version: 1, engineGen: 14, roots: ['src'], patterns: [] }, null, 2)
    );
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "init"', { cwd: repo, stdio: 'ignore' });

    const detected = detectCommitModules(repo);
    assert.ok(detected['perp-arb'] && detected['news-trading'] && detected.platform && detected.admin && detected.ops);
    const up = evolveRepoConfig(repo);
    assert.equal(up.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.commit.mode, 'strict');
    assert.equal(up.commit.calibrated, false);

    const preCalChk = runCheck(repo);
    assert.ok(preCalChk.warnings.some(w => w.includes('[commit-calibration]')));

    // Calibrate modules (set calibrated = true) clears calibration warning
    const cfgObj = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfgObj.commit.calibrated = true;
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfgObj, null, 2)}\n`);
    execSync('git add .ratchet.json && git -c user.name="t" -c user.email="t@t" commit -m "chore(ratchet): calibrate"', {
      cwd: repo, stdio: 'ignore',
    });
    assert.ok(!runCheck(repo).warnings.some(w => w.includes('[commit-calibration]')));

    // Dirty work across multiple modules clusters into atomic batches & binds companion tests
    fs.writeFileSync(path.join(repo, 'src/platform/config.mjs'), 'export const X = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/projects/perp-arb/exec.mjs'), 'export const run = () => 2;\n');
    fs.writeFileSync(path.join(repo, 'test/perp-arb-exec.test.mjs'), 'export const t = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/admin/auth.mjs'), 'export const auth = () => false;\n');

    const plan = buildCommitPlanForRepo(repo);
    assert.equal(plan.batchCount, 3);
    const perpBatch = plan.batches.find(b => b.scope === 'perp-arb');
    assert.ok(perpBatch.files.includes('src/projects/perp-arb/exec.mjs'));
    assert.ok(perpBatch.files.includes('test/perp-arb-exec.test.mjs'));

    // PreToolUse shell gate matrix across Antigravity run_command & Claude Bash
    const runShellPre = (command, harness = 'antigravity') => {
      const payload = harness === 'antigravity'
        ? { cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: command } } }
        : { cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } };
      const out = evaluatePreEditResult(JSON.stringify(payload), { harness }).stdout;
      if (!out) return 'allow';
      const parsed = JSON.parse(out);
      return harness === 'antigravity' ? parsed : parsed.hookSpecificOutput;
    };

    assert.equal(runShellPre('npm test', 'antigravity').decision, 'allow');
    assert.equal(runShellPre('git status', 'claude'), 'allow');

    const noVerifyRes = runShellPre('git commit --no-verify -m "fix(platform): x"', 'antigravity');
    assert.equal(noVerifyRes.decision, 'deny');
    assert.match(noVerifyRes.reason, /\[commit:anti-bypass\]/);

    const bulkRes = runShellPre('git add -A && git commit -m "fix(platform): x"', 'claude');
    assert.equal(bulkRes.permissionDecision, 'deny');
    assert.match(bulkRes.permissionDecisionReason, /\[commit:bulk-add\]/);

    const badScopeRes = runShellPre(
      'git add src/admin/auth.mjs && git commit -m "fix(perp-arb): update auth" -m "Why: fix\nChanges: auth\nVerified: ok"'
    );
    assert.equal(badScopeRes.decision, 'deny');
    assert.match(badScopeRes.reason, /\[commit:scope-mismatch\]/);

    const mixedStageRes = runShellPre(
      'git add src/platform/config.mjs src/admin/auth.mjs && git commit -m "fix(platform): both" -m "Why: test\nChanges: two\nVerified: ok"'
    );
    assert.equal(mixedStageRes.decision, 'deny');
    assert.match(mixedStageRes.reason, /\[commit:mixed-modules\]/);

    fs.writeFileSync(path.join(repo, 'src/platform/extra.mjs'), 'export const Y = 1;\n');
    const missingBodyRes = runShellPre('git add src/platform/config.mjs src/platform/extra.mjs && git commit -m "harden(platform): tweak config"');
    assert.equal(missingBodyRes.decision, 'deny');
    assert.match(missingBodyRes.reason, /\[commit:msg\]/);

    const goodSingleRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update default config value" -m "Why: tighten config; keep parity && safety\nChanges: update X\nVerified: npm test"'
    );
    assert.equal(goodSingleRes.decision, 'allow');
    assert.equal(runShellPre('git commit -m "Revert \\"bad commit\\""').decision, 'allow');

    // Chained multi-commit atomic transactions in one shell call are allowed when each batch is pure & valid
    const goodChainRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update config X" -m "Why: clean\nChanges: X\nVerified: ok" && ' +
      'git add src/admin/auth.mjs && git commit -m "harden(admin): update auth guard" -m "Why: clean\nChanges: auth\nVerified: ok"'
    );
    assert.equal(goodChainRes.decision, 'allow', `expected chained atomic commits allowed, got ${JSON.stringify(goodChainRes)}`);

    const badChainRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update config X" -m "Why: clean\nChanges: X\nVerified: ok" && ' +
      'git add src/admin/auth.mjs src/projects/perp-arb/exec.mjs && git commit -m "harden(admin): mixed second commit" -m "Why: clean\nChanges: two\nVerified: ok"'
    );
    assert.equal(badChainRes.decision, 'deny');
    assert.match(badChainRes.reason, /\[commit:mixed-modules\] \(Commit #2\)/);

    // commit-gate skips slow/failing extraChecks by default, requires trust in hook mode, and honors runExtraChecks: true once trusted
    const extraCmd = 'node -e "process.exit(1)"';
    const extraHome = path.join(path.dirname(repo), '.isolated-home');
    const commitRatchetCfg = msg => {
      fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfgObj, null, 2)}\n`);
      execSync(`git add .ratchet.json && git commit --only -qm "${msg}" -- .ratchet.json`, { cwd: repo, stdio: 'ignore' });
    };
    cfgObj.extraChecks = [{ name: 'slow-fail', command: extraCmd, timeoutSec: 5 }];
    commitRatchetCfg('chore(ratchet): add extraCheck fixture');
    execSync('git add src/platform/config.mjs', { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck, homeDir: extraHome }).ok, true);
    cfgObj.commit.runExtraChecks = true;
    commitRatchetCfg('chore(ratchet): enable runExtraChecks fixture');
    const untrustedExtraGate = runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck, homeDir: extraHome });
    assert.equal(untrustedExtraGate.ok, true, 'untrusted extraChecks must be skipped in commit-gate');
    trustExtraCheck(repo, extraCmd, { homeDir: extraHome });
    const withExtraGate = runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck, homeDir: extraHome });
    assert.equal(withExtraGate.ok, false);
    assert.ok(withExtraGate.errors.some(e => e.includes('[extra:slow-fail]')));
    delete cfgObj.extraChecks;
    delete cfgObj.commit.runExtraChecks;
    commitRatchetCfg('chore(ratchet): restore fixture config');
    execSync('git reset', { cwd: repo, stdio: 'ignore' });

    // Import-aware companion test binding binds unrelated test filenames to dominant business domain (without testPaths),
    // while keeping genuine multi-domain pipeline tests in 'test'
    fs.writeFileSync(path.join(repo, 'src/projects/news-trading/bot.mjs'), 'export const tick = () => 2;\n');
    fs.writeFileSync(
      path.join(repo, 'test/bsc-dual-engine.test.mjs'),
      "import { tick } from '../src/projects/news-trading/bot.mjs';\nvoid tick;\n"
    );
    fs.writeFileSync(
      path.join(repo, 'test/cross-module.test.mjs'),
      "import { run } from '../src/projects/perp-arb/exec.mjs';\nimport { tick } from '../src/projects/news-trading/bot.mjs';\nvoid [run, tick];\n"
    );
    const importBoundRes = runShellPre(
      'git add src/projects/news-trading/bot.mjs test/bsc-dual-engine.test.mjs && git commit -m "fix(news-trading): fix bot tick behavior" -m "Why: fix\nChanges: bot + test\nVerified: ok"'
    );
    assert.equal(importBoundRes.decision, 'allow', `expected import-bound test allowed, got ${JSON.stringify(importBoundRes)}`);
    const crossTestMixed = runShellPre(
      'git add src/projects/news-trading/bot.mjs test/cross-module.test.mjs && git commit -m "fix(news-trading): update cross test" -m "Why: fix\nChanges: two\nVerified: ok"'
    );
    assert.equal(crossTestMixed.decision, 'deny');
    assert.match(crossTestMixed.reason, /\[commit:mixed-modules\]/);
    fs.writeFileSync(path.join(repo, 'src/projects/news-trading/bot.mjs'), 'export const tick = () => 1;\n');
    fs.rmSync(path.join(repo, 'test/bsc-dual-engine.test.mjs'), { force: true });
    fs.rmSync(path.join(repo, 'test/cross-module.test.mjs'), { force: true });

    // Real Git hooks (pre-commit + commit-msg) enforce staged purity, quality, and message scope end-to-end
    const cliBin = fileURLToPath(new URL('../bin/code-ratchet.mjs', import.meta.url));
    installGitHook(repo, { binPath: cliBin });
    execSync('git add src/platform/config.mjs src/admin/auth.mjs', { cwd: repo, stdio: 'ignore' });
    assert.throws(
      () => execSync('git -c user.name="t" -c user.email="t@t" commit -m "fix(platform): mixed"', { cwd: repo, stdio: 'pipe' }),
      err => /\[commit:mixed-modules\]/.test(String(err.stderr ?? ''))
    );

    execSync('git reset && git add src/platform/config.mjs', { cwd: repo, stdio: 'ignore' });
    assert.throws(
      () => execSync('git -c user.name="t" -c user.email="t@t" commit -m "fix(admin): wrong scope"', { cwd: repo, stdio: 'pipe' }),
      err => /\[commit:scope-mismatch\]/.test(String(err.stderr ?? ''))
    );

    // Quality error in staged file blocks commit via pre-commit gate
    fs.writeFileSync(path.join(repo, 'src/platform/config.mjs'), 'export const X = 2;\ntry { console.log(X); } catch {}\n');
    execSync('git add src/platform/config.mjs', { cwd: repo, stdio: 'ignore' });
    const badQualityGate = runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck });
    assert.equal(badQualityGate.ok, false);
    assert.ok(badQualityGate.errors.some(e => e.includes('[commit:quality]')));

    fs.writeFileSync(path.join(repo, 'src/platform/config.mjs'), 'export const X = 2;\n');
    execSync('git add src/platform/config.mjs', { cwd: repo, stdio: 'ignore' });
    execSync(
      'git -c user.name="t" -c user.email="t@t" commit -m "harden(platform): update default config X" -m "Why: clean update\nChanges: set X=2\nVerified: ratchet pass"',
      { cwd: repo, stdio: 'pipe' }
    );

    // Commit-gate blocks feed directly into dedicated commitGate telemetry without inflating Stop-hook counters
    const stats = readRepoStats(repo);
    assert.ok((stats?.preEditBlocked ?? 0) >= 1, 'PreToolUse commit denials must record preEditBlocked');
    assert.ok((stats?.commitGateBlocked ?? 0) >= 1, 'Git commit-gate denials must record commitGateBlocked');
    assert.equal(stats?.hookBlocked ?? 0, 0, 'Git commit-gate must not inflate Stop-hook hookBlocked');
    assert.ok((stats?.byRule?.['commit:anti-bypass'] ?? 0) >= 1);
    assert.ok((stats?.byRule?.['commit:mixed-modules'] ?? 0) >= 1);
    assert.ok((stats?.byRule?.['ts-empty-catch'] ?? 0) >= 1, 'commit:quality must preserve inner rule tag telemetry');

    // P0-2 Shell parser bypasses (newlines, git -c, -nm/-am/-anm, ./, -u, absolute /usr/bin/git, subshell) & valid heredoc/--message=
    fs.writeFileSync(path.join(repo, 'src/admin/auth.mjs'), 'export const auth = () => false;\n');
    const bypassCases = [
      'git add src/platform/config.mjs src/admin/auth.mjs\ngit commit --no-verify -m "wip"',
      'git -c core.hooksPath=/dev/null commit --no-verify -m "wip"',
      'git -c core.hooksPath=/dev/null commit -m "fix(admin): hooksPath only" -m "Why: a\nChanges: b\nVerified: c"',
      'GIT_CONFIG_PARAMETERS="core.hooksPath=/dev/null" git commit -m "fix(admin): env hooksPath" -m "Why: a\nChanges: b\nVerified: c"',
      'git add src/admin/auth.mjs && git commit --amend -m "fix(admin): amend over platform HEAD" -m "Why: x\nChanges: y\nVerified: z"',
      'git commit -nm "wip"',
      'git commit -nm"wip!"',
      'git commit -m"bad msg"',
      'git commit -am "fix(platform): wrong dirty scope" -m "Why: x\nChanges: y\nVerified: z"',
      'git commit -anm "wip"',
      'git commit -anm"bad msg"',
      'git add ./ && git commit -m "fix(platform): bulk ./" -m "Why: x\nChanges: y\nVerified: z"',
      'git add -u && git commit -m "fix(platform): bulk -u" -m "Why: x\nChanges: y\nVerified: z"',
      '/usr/bin/git commit --no-verify -m "wip"',
      '(git commit --no-verify -m "wip")',
    ];
    for (const cmd of bypassCases) {
      const res = runShellPre(cmd);
      assert.equal(res.decision, 'deny', `expected shell commit bypass denied: ${cmd}`);
    }

    // Valid --date "-2 days" (value must not parse 'a' as -a), --message=, <<EOF & <<\EOF heredocs, and non-git `echo git commit`
    const validDate = runShellPre(
      'git add src/admin/auth.mjs && git commit --date "-2 days" -m "harden(admin): tighten auth guard"'
    );
    assert.equal(validDate.decision, 'allow', `expected --date "-2 days" allow, got ${JSON.stringify(validDate)}`);

    const validEq = runShellPre(
      'git add src/admin/auth.mjs && git commit --message="harden(admin): tighten auth guard"'
    );
    assert.equal(validEq.decision, 'allow', `expected --message= allow, got ${JSON.stringify(validEq)}`);

    const validHeredoc = runShellPre(
      'git add src/admin/auth.mjs && git commit -m "$(cat <<\'EOF\'\nharden(admin): tighten auth guard\n\nWhy: clean boundary\nChanges: auth\nVerified: ratchet pass\nEOF\n)"'
    );
    assert.equal(validHeredoc.decision, 'allow', `expected heredoc EOF allow, got ${JSON.stringify(validHeredoc)}`);

    const validBareHeredoc = runShellPre(
      'git add src/admin/auth.mjs && git commit -m "$(cat <<\\EOF\nharden(admin): tighten auth guard\n\nWhy: clean boundary\nChanges: auth\nVerified: ratchet pass\nEOF\n)"'
    );
    assert.equal(validBareHeredoc.decision, 'allow', `expected <<\\EOF heredoc allow, got ${JSON.stringify(validBareHeredoc)}`);

    // ANSI-C $'...' quoting: valid multi-line message decodes escapes (including \' and \\),
    // while invalid/escaped commits and plain single quotes keep strict enforcement.
    const validAnsiC = runShellPre(
      "git add src/admin/auth.mjs && git commit -m $'harden(admin): it\\'s tight\\\\clean\\n\\nWhy: boundary\\nChanges: auth\\tguard\\nVerified: ratchet pass'"
    );
    assert.equal(validAnsiC.decision, 'allow', `expected ANSI-C $'...' commit allow, got ${JSON.stringify(validAnsiC)}`);

    const validAnsiCHex = runShellPre(
      "git add src/admin/auth.mjs && git commit -m $'harden(admin): tighten auth hex guard\\x0a\\x0aWhy: a\\nChanges: b\\nVerified: c'"
    );
    assert.equal(validAnsiCHex.decision, 'allow', `expected ANSI-C hex newline allow, got ${JSON.stringify(validAnsiCHex)}`);

    const invalidAnsiCCases = [
      "git add src/admin/auth.mjs && git commit -m $'wip\\n\\nWhy: bad'",
      "git add src/admin/auth.mjs && git commit -m $'harden(platform): wrong scope\\n\\nWhy: a\\nChanges: b\\nVerified: c'",
      "git add src/admin/auth.mjs && git commit -m $'harden(admin): it\\'s ok\\n\\nWhy: a\\nChanges: b\\nVerified: c' && git commit --no-verify -m 'wip'",
      "git commit -m \"$(echo $'it\\'s')\" --no-verify",
    ];
    for (const cmd of invalidAnsiCCases) {
      const res = runShellPre(cmd);
      assert.equal(res.decision, 'deny', `expected ANSI-C/quote boundary denied: ${cmd}`);
    }
    const plainSingleTx = parseGitTransactions(
      "git commit -m 'harden(admin): literal\\n\\nWhy: a\\nChanges: b'",
      repo
    );
    assert.equal(plainSingleTx?.[0]?.message, 'harden(admin): literal\\n\\nWhy: a\\nChanges: b');
    const ansiCTx = parseGitTransactions(
      "git commit -m $'harden(admin): it\\'s ok\\n\\nWhy: a\\t\\x31'",
      repo
    );
    assert.equal(ansiCTx?.[0]?.message, "harden(admin): it's ok\n\nWhy: a\t1");

    execSync('git add src/platform/config.mjs src/admin/auth.mjs', { cwd: repo, stdio: 'ignore' });
    assert.equal(runShellPre('echo git commit').decision, 'allow');
    execSync('git reset', { cwd: repo, stdio: 'ignore' });

    // P1-2 Import-first binding beats filename hijack & multi-domain imports stay in 'test' without filename fallback
    fs.mkdirSync(path.join(repo, 'src/web'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/web/app.mjs'), 'export const web = 1;\n');
    cfgObj.commit.modules.web = { paths: ['src/web/**'], risk: 'ui' };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfgObj, null, 2)}\n`);
    fs.writeFileSync(path.join(repo, 'src/platform/webhook.mjs'), 'export const hook = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'test/webhook.test.mjs'),
      "// import { web } from '../src/web/app.mjs';\nimport { hook } from '../src/platform/webhook.mjs';\nvoid hook;\n"
    );
    const webhookRes = runShellPre(
      'git add src/platform/webhook.mjs test/webhook.test.mjs && git commit -m "fix(platform): verify webhook payload" -m "Why: ok\nChanges: hook+test\nVerified: ok"'
    );
    assert.equal(webhookRes.decision, 'allow', `expected webhook test bound by real import to platform, got ${JSON.stringify(webhookRes)}`);

    fs.writeFileSync(
      path.join(repo, 'test/admin-and-platform.test.mjs'),
      "import { auth } from '../src/admin/auth.mjs';\nimport { X } from '../src/platform/config.mjs';\nvoid [auth, X];\n"
    );
    const multiDomainTestMixed = runShellPre(
      'git add src/admin/auth.mjs test/admin-and-platform.test.mjs && git commit -m "fix(admin): mix multi test" -m "Why: a\nChanges: b\nVerified: c"'
    );
    assert.equal(multiDomainTestMixed.decision, 'deny');
    assert.match(multiDomainTestMixed.reason, /\[commit:mixed-modules\]/);
    const multiDomainTestAlone = runShellPre(
      'git add test/admin-and-platform.test.mjs && git commit -m "test(test): verify admin platform seam" -m "Why: a\nChanges: b\nVerified: c"'
    );
    assert.equal(multiDomainTestAlone.decision, 'allow', `expected multi-domain test stayed in test scope, got ${JSON.stringify(multiDomainTestAlone)}`);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 29: Gen-16 sync-io-in-async ratchet, zero-config JS/ESM no-undef, Stop hook hard-cutover & P1 debt', () => {
  // Config schema rejects invalid syncIo / noUndef modes & validates baselinePending / onCommit
  assert.throws(
    () => parseRatchetConfig({ fileSize: { defaultMaxLines: 700, maxLines: {} }, syncIo: { mode: 'bogus' } }),
    /syncIo\.mode/
  );
  assert.throws(
    () => parseRatchetConfig({ fileSize: { defaultMaxLines: 700, maxLines: {} }, noUndef: { mode: 'bogus' } }),
    /noUndef\.mode/
  );

  // 1) syncIo ratchet: legacy freeze, state-machine edges, exclusions, PreToolUse + Stop check, ignore & auto-tighten
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src/transcripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/loops'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/cabin'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"sync-test","type":"module"}\n');
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}\n');
    const legacyWorker = [
      "import fs from 'node:fs';",
      "import { execSync } from 'node:child_process';",
      '// fs.readFileSync("comment-only.txt")',
      'const HINT = "execSync(\'echo hi\')";',
      'export function bootLoadSync() { return fs.readFileSync("boot.json", "utf8"); }',
      'export async function readLegacy() { return fs.readFileSync("legacy.json", "utf8"); }',
      'export { HINT, execSync };',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src/worker.mjs'), legacyWorker);
    fs.writeFileSync(path.join(repo, 'src/cli.mjs'), 'import fs from "node:fs"; export async function main(){ return fs.readFileSync("a"); }\n');
    fs.writeFileSync(path.join(repo, 'src/config.mjs'), 'import fs from "node:fs"; export async function cfg(){ return fs.existsSync("a"); }\n');
    fs.writeFileSync(path.join(repo, 'scripts/seed.mjs'), 'import fs from "node:fs"; export async function seed(){ return fs.readFileSync("a"); }\n');
    fs.writeFileSync(path.join(repo, 'test/worker.test.mjs'), 'import fs from "node:fs"; export async function t(){ return fs.readFileSync("a"); }\n');

    const { config } = initConfig(repo);
    assert.equal(config.engineGen, CURRENT_ENGINE_GEN);
    assert.deepEqual(config.syncIo, {
      mode: 'error',
      scope: 'async',
      exclude: [],
      baseline: { 'src/worker.mjs': 1 },
    });
    assert.deepEqual(config.noUndef, { mode: 'auto', exclude: [], baseline: {} });
    assert.equal(runCheck(repo).ok, true);

    // PreToolUse denies new sync I/O inside async function
    const oldSnippet = 'export { HINT, execSync };';
    const newSnippet = 'async function hotTick() { return execSync("pwd", { encoding: "utf8" }); }\nvoid hotTick;\nexport { HINT, execSync };';
    const nextBadWorker = legacyWorker.replace(oldSnippet, newSnippet);
    const preDeny = evaluatePreEditResult(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: path.join(repo, 'src/worker.mjs'), old_string: oldSnippet, new_string: newSnippet },
      }),
      { cwd: repo }
    );
    const preParsed = JSON.parse(preDeny.stdout);
    assert.equal(preParsed.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(preParsed.hookSpecificOutput?.permissionDecisionReason ?? '', /\[pre-edit:sync-io\].*FIX:/);

    // Stop check fails on unapproved sync I/O regression in async body, allows ratchet-ignore:sync-io, and auto-tightens on fix
    fs.writeFileSync(path.join(repo, 'src/worker.mjs'), nextBadWorker);
    const badCheck = runCheck(repo, { readOnly: true });
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.errors.some(e => e.includes('[sync-io]') && e.includes('FIX:')));

    fs.writeFileSync(
      path.join(repo, 'src/worker.mjs'),
      legacyWorker.replace(
        'export { HINT, execSync };',
        'async function hotTick() { return execSync("pwd", { encoding: "utf8" }); } // ratchet-ignore:sync-io\nvoid hotTick;\nexport { HINT, execSync };'
      )
    );
    assert.equal(runCheck(repo, { readOnly: true }).ok, true);

    // Removing legacy async readFileSync auto-tightens syncIo baseline even under incremental changedRelSet
    fs.writeFileSync(
      path.join(repo, 'src/worker.mjs'),
      "export async function readLegacy() { return 'ok'; }\nexport function bootLoadSync() { return 'ok'; }\n"
    );
    const incrClean = runCheck(repo, { changedOnly: true, changedRelSet: new Set(['src/worker.mjs']), readOnly: true });
    assert.equal(incrClean.ok, true);
    assert.ok(incrClean.tightenHints.some(h => h.includes('syncIo · src/worker.mjs cleaned')));
    tightenConfig(repo);
    const tightenedCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(tightenedCfg.syncIo.baseline['src/worker.mjs'], undefined);

    // P0-3 state machine edges: Express callback async without leaking to sync sibling, multiline arrow expr without ASI leak,
    // template interpolation, regex paren literal, TS return object + generic, and non-excluded paths like transcripts/loops/cabin
    const edgeCases = [
      {
        file: 'src/transcripts/worker.mjs',
        code: [
          "import fs from 'node:fs';",
          'const router = { get: (_p, fn) => fn };',
          "router.get('/x', async (req, res) => { return res.send(fs.readFileSync('a', 'utf8')); });",
          "function pureSyncBoot() { return fs.readFileSync('boot.json', 'utf8'); }",
          'void [router, pureSyncBoot];',
        ].join('\n'),
        expectedLine: 'L3 readFileSync()',
      },
      {
        file: 'src/loops/worker.mjs',
        code: [
          "import fs from 'node:fs';",
          'const RE = /\\(/;',
          'const load = async p =>\n  fs.readFileSync(p, "utf8");',
          "function nextSync() { return fs.readFileSync('ok.json', 'utf8'); }",
          'void [RE, load, nextSync];',
        ].join('\n'),
        expectedLine: 'L4 readFileSync()',
      },
      {
        file: 'src/cabin/a.mjs',
        code: [
          "import fs from 'node:fs';",
          'async function tpl(p) { return `${fs.readFileSync(p, "utf8")}`; }',
          'void tpl;',
        ].join('\n'),
        expectedLine: 'L2 readFileSync()',
      },
      {
        file: 'src/ts-edge.ts',
        code: [
          "import fs from 'node:fs';",
          'async function load<T>(p: T): Promise<{ ok: boolean }> {',
          "  return { ok: fs.existsSync(String(p)) };",
          '}',
          'void load;',
        ].join('\n'),
        expectedLine: 'L3 existsSync()',
      },
      {
        file: 'src/jsx-close.tsx',
        code: [
          "import fs from 'node:fs';",
          'async function ViewAsync() {',
          '  return <div><span>ok</span>{fs.readFileSync("a", "utf8")}</div>;',
          '}',
          'void ViewAsync;',
        ].join('\n'),
        expectedLine: 'L3 readFileSync()',
      },
      {
        file: 'src/async-op.mjs',
        code: [
          "import fs from 'node:fs';",
          'const isReady = () => true;',
          'const flag = async && isReady()',
          "function pureSyncBoot() { return fs.readFileSync('boot.json', 'utf8'); }",
          "async function realAsync() { return fs.readFileSync('real.json', 'utf8'); }",
          'void [flag, pureSyncBoot, realAsync];',
        ].join('\n'),
        expectedLine: 'L5 readFileSync()',
      },
    ];
    for (const edge of edgeCases) {
      fs.writeFileSync(path.join(repo, edge.file), `${edge.code}\n`);
      const res = runCheck(repo, { changedOnly: true, changedRelSet: new Set([edge.file]), readOnly: true });
      assert.equal(res.ok, false, `expected [sync-io] block for ${edge.file}`);
      assert.ok(
        res.errors.some(e => e.includes(edge.file) && e.includes('1 > baseline 0') && e.includes(edge.expectedLine)),
        `expected exact count=1 & ${edge.expectedLine} on ${edge.file}, got ${JSON.stringify(res.errors)}`
      );
      fs.rmSync(path.join(repo, edge.file), { force: true });
    }

    // scope: 'runtime' also catches sync calls in non-async runtime files
    fs.writeFileSync(path.join(repo, 'src/worker.mjs'), legacyWorker);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.syncIo = { mode: 'error', scope: 'runtime', exclude: [], baseline: {} };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    const runtimeCheck = runCheck(repo, { readOnly: true });
    assert.equal(runtimeCheck.ok, false);
    assert.ok(runtimeCheck.errors.some(e => e.includes('src/worker.mjs: 2 > baseline 0')));
  });

  // 2) noUndef safety (oxlint-missing / oxlint-error preserve baselines & pending Gen-15->16 upgrade), JSONC extends, real oxlint & checkJs bypass
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"noundef-test","type":"module"}\n');
    fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function f() { return legacyMissingGlobal(); }\n');
    const cfgWithBase = parseRatchetConfig({
      fileSize: { defaultMaxLines: 700, maxLines: {} },
      noUndef: { mode: 'auto', exclude: [], baseline: { 'src/app.mjs': 1 } },
    });
    const fakeWalker = () => [path.join(repo, 'src/app.mjs')];

    // oxlint-missing skips cleanly, preserves baseline under hook/tighten, and emits CLI-only warning
    const skippedM = measureNoUndef(repo, cfgWithBase, {
      walkSourceFiles: fakeWalker, relPath: (r, p) => path.relative(r, p), detectOxlintBin: () => null,
    });
    assert.equal(skippedM.noUndefSkippedReason, 'oxlint-missing');

    const hookErrors = [];
    const hookHints = [];
    const hookWarnings = [];
    evaluateNoUndef(skippedM, cfgWithBase, null, hookErrors, hookHints, hookWarnings, { isHook: true, skipWarnings: true });
    assert.equal(hookErrors.length, 0);
    assert.equal(hookHints.length, 0, 'oxlint-missing under Stop Hook must never emit cleaned tightenHints');
    assert.equal(hookWarnings.length, 0);

    const reconciledMissing = reconcileBudgets(cfgWithBase, skippedM, { mode: 'tighten' });
    assert.deepEqual(reconciledMissing.config.noUndef.baseline, { 'src/app.mjs': 1 });

    // Trusted local stub oxlint returning invalid output -> oxlint-error preserves baseline instead of silent 0
    const binDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeOx = path.join(binDir, 'oxlint');
    fs.writeFileSync(fakeOx, '#!/usr/bin/env node\nconsole.error("invalid config");\nprocess.exit(2);\n');
    fs.chmodSync(fakeOx, 0o755);
    const errMeasure = measureNoUndef(repo, cfgWithBase, {
      walkSourceFiles: fakeWalker, relPath: (r, p) => path.relative(r, p), trustLocalBins: true,
    });
    assert.equal(errMeasure.noUndefSkippedReason, 'oxlint-error');
    const reconciledErr = reconcileBudgets(cfgWithBase, errMeasure, { mode: 'tighten' });
    assert.deepEqual(reconciledErr.config.noUndef.baseline, { 'src/app.mjs': 1 });
    fs.rmSync(binDir, { recursive: true, force: true });

    // Upgrade when oxlint missing sets baselinePending: true, then freezes cleanly once oxlint is available
    const upgradeMissing = reconcileBudgets(
      { fileSize: { defaultMaxLines: 700, maxLines: {} }, noUndef: { mode: 'auto', exclude: [], baseline: {} } },
      skippedM,
      { mode: 'upgrade', addedNoUndef: true }
    );
    assert.equal(upgradeMissing.config.noUndef.baselinePending, true);

    // PATH-resolved mock oxlint returning valid JSON diagnostics (works in CI without global oxlint & respects S-02)
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-mockox-'));
    const mockOx = path.join(mockDir, 'oxlint');
    fs.writeFileSync(
      mockOx,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const files = process.argv.slice(2).filter(a => a.endsWith(".mjs") && fs.existsSync(a));',
        'const diags = [];',
        'for (const f of files) {',
        '  const lines = fs.readFileSync(f, "utf8").split("\\n");',
        '  lines.forEach((ln, idx) => {',
        '    for (const m of ln.matchAll(/\\b(legacyMissingGlobal|freshMissingRef)\\b/g)) {',
        '      diags.push({ filename: f, message: `\'${m[1]}\' is not defined.`, labels: [{ span: { line: idx + 1 } }] });',
        '    }',
        '  });',
        '}',
        'process.stdout.write(JSON.stringify({ diagnostics: diags }));',
        'process.exit(diags.length > 0 ? 1 : 0);',
      ].join('\n')
    );
    fs.chmodSync(mockOx, 0o755);
    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${mockDir}${path.delimiter}${prevPath}`;
    try {
      fs.writeFileSync(
        path.join(repo, '.ratchet.json'),
        `${JSON.stringify({
          roots: ['src'],
          fileSize: { defaultMaxLines: 700, maxLines: {} },
          noUndef: { mode: 'auto', baselinePending: true, exclude: [], baseline: {} },
        }, null, 2)}\n`
      );
      const pendingWarn = runCheck(repo, { readOnly: true });
      assert.equal(pendingWarn.ok, true);
      assert.ok(pendingWarn.warnings.some(w => w.includes('initial baseline is pending')));
      // Writable check auto-freezes pending baseline even when autoTighten: false
      const noAutoCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
      noAutoCfg.autoTighten = false;
      fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(noAutoCfg, null, 2)}\n`);
      execFileSync(process.execPath, [CLI_PATH, 'check', repo], {
        env: { ...process.env, CODE_RATCHET_HOME: path.join(repo, '.cli-home') },
        stdio: 'ignore',
      });
      const frozenByCli = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
      assert.equal(frozenByCli.noUndef.baselinePending, undefined);
      assert.equal(frozenByCli.noUndef.baseline['src/app.mjs'], 1);

      fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function f() { return legacyMissingGlobal() + freshMissingRef(); }\n');
      const mockFail = runCheck(repo, { readOnly: true });
      assert.equal(mockFail.ok, false);
      assert.ok(mockFail.errors.some(e => e.includes('[no-undef]') && e.includes('src/app.mjs: 2 > baseline 1')));
      fs.writeFileSync(
        path.join(repo, 'src/app.mjs'),
        'export function f() {\n  return legacyMissingGlobal() +\n    freshMissingRef(); // ratchet-ignore:no-undef\n}\n'
      );
      assert.equal(runCheck(repo, { readOnly: true }).ok, true);
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(mockDir, { recursive: true, force: true });
      fs.rmSync(path.join(repo, '.ratchet.json'), { force: true });
    }
    fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function f() { return legacyMissingGlobal(); }\n');

    const realProbe = measureNoUndef(repo, cfgWithBase, { walkSourceFiles: fakeWalker, relPath: (r, p) => path.relative(r, p) });
    if (realProbe.noUndefSkippedReason === null) {
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src/prod-leak.mjs'), 'export function g() { return describe; }\n');
      fs.writeFileSync(path.join(repo, 'tests/unit.test.mjs'), 'describe("suite", () => { it("ok", () => { expect(vi).toBeDefined(); }); });\n');
      const prodScopeCheck = measureNoUndef(
        repo,
        parseRatchetConfig({ roots: ['src', 'tests'], fileSize: { defaultMaxLines: 700, maxLines: {} }, noUndef: { mode: 'auto' } }),
        { walkSourceFiles: () => [path.join(repo, 'src/prod-leak.mjs'), path.join(repo, 'tests/unit.test.mjs')], relPath: (r, p) => path.relative(r, p) }
      );
      assert.equal(prodScopeCheck.currentNoUndef['src/prod-leak.mjs'], 1, 'prod code must still flag undeclared test globals like describe');
      assert.equal(prodScopeCheck.currentNoUndef['tests/unit.test.mjs'], undefined, 'test files should have jest/vitest/mocha globals via overrides');
      fs.rmSync(path.join(repo, 'src/prod-leak.mjs'), { force: true });
      fs.rmSync(path.join(repo, 'tests'), { recursive: true, force: true });
      // Unpending upgrade freezes legacy ref without blocking
      const afterPendingFreeze = reconcileBudgets(upgradeMissing.config, realProbe, { mode: 'tighten' });
      assert.equal(afterPendingFreeze.config.noUndef.baseline['src/app.mjs'], 1);
      assert.equal(afterPendingFreeze.config.noUndef.baselinePending, undefined);

      const { config } = initConfig(repo);
      assert.equal(config.noUndef.baseline['src/app.mjs'], 1);
      assert.equal(runCheck(repo).ok, true);

      fs.writeFileSync(
        path.join(repo, 'src/app.mjs'),
        'export function f() { return legacyMissingGlobal() + freshMissingRef(); }\n'
      );
      const undefErr = runCheck(repo, { readOnly: true });
      assert.equal(undefErr.ok, false);
      assert.ok(undefErr.errors.some(e => e.includes('[no-undef]') && e.includes('src/app.mjs: 2 > baseline 1')));

      fs.writeFileSync(
        path.join(repo, 'src/app.mjs'),
        'export function f() {\n  return legacyMissingGlobal() +\n    freshMissingRef(); // ratchet-ignore:no-undef\n}\n'
      );
      assert.equal(runCheck(repo, { readOnly: true }).ok, true);

      // Clean app.mjs reports tightenHint even with incremental filterRelSet
      fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function f() { return 1; }\n');
      const cleanedIncr = runCheck(repo, { changedOnly: true, changedRelSet: new Set(['src/app.mjs']), readOnly: true });
      assert.equal(cleanedIncr.ok, true);
      assert.ok(cleanedIncr.tightenHints.some(h => h.includes('noUndef · src/app.mjs cleaned')));

      // tsconfig extends + JSONC comments/trailing comma with checkJs: true turns off auto noUndef pass
      fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function f() { return legacyMissingGlobal() + freshMissingRef(); }\n');
      fs.writeFileSync(path.join(repo, 'tsconfig.base.json'), '{\n  // shared js typecheck\n  "compilerOptions": { "allowJs": true, "checkJs": true, "noEmit": true, },\n}\n');
      fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "extends": "./tsconfig.base.json", }\n');
      assert.equal(runCheck(repo, { readOnly: true }).ok, true);
    }
  });

  // 3) Gen-15 auto-upgrade, P1 debt entry (frozen & warn), PreToolUse skipExternalBins, and Hard Cutover removal of noisy [seam-check]
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"seam-test","type":"module"}\n');
    fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src/b.mjs'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/c.mjs'), 'export const c = 3;\n');
    fs.writeFileSync(path.join(repo, 'test/a.test.mjs'), 'import "../src/a.mjs";\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Seam Test\n');
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      `${JSON.stringify({
        engineGen: 15,
        roots: ['src'],
        fileSize: { defaultMaxLines: 700, maxLines: {} },
        ignore: ['node_modules/**', '.git/**', 'test/**'],
        syncIo: { mode: 'error', scope: 'async', exclude: [], baseline: { 'src/a.mjs': 1 } },
        noUndef: { mode: 'auto', exclude: [], baseline: { 'src/b.mjs': 2 } },
      }, null, 2)}\n`
    );

    const debt = analyzeDebt(repo);
    assert.ok(debt.tiers.P1.items.some(i => i.kind === 'sync-io' && i.file === 'src/a.mjs'));
    assert.ok(debt.tiers.P1.items.some(i => i.kind === 'no-undef' && i.file === 'src/b.mjs'));

    // Strip syncIo/noUndef to simulate clean Gen-15 repo for git hook test
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      `${JSON.stringify({
        engineGen: 15,
        roots: ['src'],
        fileSize: { defaultMaxLines: 700, maxLines: {} },
        ignore: ['node_modules/**', '.git/**', 'test/**'],
        commit: { mode: 'strict', calibrated: true, modules: { engine: { paths: ['src/**'], testPaths: ['test/**'] } } },
      }, null, 2)}\n`
    );
    execSync('git init -q && git config user.name t && git config user.email t@t && git add -A && git commit -qm init', { cwd: repo });

    const upgraded = evolveRepoConfig(repo);
    assert.equal(upgraded.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(upgraded.syncIo?.mode, 'error');
    assert.equal(upgraded.noUndef?.mode, 'auto');
    execSync('git add .ratchet.json && git commit -qm evolve', { cwd: repo });

    // PreToolUse shell commit check passes skipExternalBins: true so oxlint never runs under PreToolUse
    fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 11;\n');
    execSync('git add src/a.mjs', { cwd: repo, stdio: 'ignore' });
    let capturedRunOpts = null;
    evaluatePreCommitCommand('git commit -m "fix(engine): update a" -m "Why: ok\nChanges: a\nVerified: ok"', repo, {
      runCheckFn: (_r, opts) => { capturedRunOpts = opts; return { ok: true, errors: [] }; },
    });
    assert.equal(capturedRunOpts?.skipExternalBins, true);
    execSync('git reset', { cwd: repo, stdio: 'ignore' });

    // Hard Cutover: touching 3+ prod files never emits noisy [seam-check] or tracks seamChecks
    fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 10;\n');
    fs.writeFileSync(path.join(repo, 'src/b.mjs'), 'export const b = 20;\n');
    fs.writeFileSync(path.join(repo, 'src/c.mjs'), 'export const c = 30;\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Updated\n');
    const threeProdHook = evaluateHookResult('{}', { cwd: repo, harness: 'claude' });
    assert.equal(threeProdHook.exitCode, 0);
    assert.equal((threeProdHook.stderr ?? '').includes('[seam-check]'), false);
    assert.equal(readRepoStats(repo)?.seamChecks, undefined);

    // Fleet Scorecard aggregates per-rule catches, override precision, baseline burn-down & oxlint-missing coverage
    const isoHome = path.join(repo, '.fake-home');
    recordRunStats(repo, {
      source: 'pre-edit',
      blocked: true,
      errors: ['[pre-edit:sync-io] src/a.mjs:3 L3 readFileSync()'],
      homeDir: isoHome,
    });
    recordRunStats(repo, {
      source: 'pre-edit',
      blocked: true,
      errors: ['[pre-edit:sync-io] src/a.mjs:4 L4 execSync()'],
      homeDir: isoHome,
    });
    recordRunStats(repo, {
      source: 'cli',
      approved: 1,
      kinds: ['syncIo'],
      approvedRules: ['syncIo'],
      homeDir: isoHome,
    });
    const curCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    curCfg.syncIo = { mode: 'error', scope: 'async', exclude: [], baseline: { 'src/a.mjs': 1 } };
    curCfg.hardcoding = { mode: 'error', baseline: { files: { 'src/a.mjs': 1 }, spread: { 'env:API_KEY': 2 } } };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(curCfg, null, 2)}\n`);
    recordRunStats(repo, {
      source: 'cli',
      blocked: false,
      tightenedChanges: [
        { kind: 'syncIo', key: 'src/a.mjs', from: 3, to: 1 },
        { kind: 'syncIo', key: 'src/cleaned.mjs', from: 5, to: null },
        { kind: 'noUndef', key: '<pending>', from: 'pending', to: 'frozen' },
        { kind: 'hardcodingSpread', key: 'env:API_KEY', from: 3, to: 2 },
      ],
      baselineSnapshot: { 'sync-io': 8, hardcoding: 4 },
      noUndefSkippedReason: 'oxlint-missing',
      homeDir: isoHome,
    });
    recordRunStats(repo, {
      source: 'cli',
      approved: 1,
      kinds: ['hardcodingSpread'],
      approvedRules: ['hardcodingSpread'],
      homeDir: isoHome,
    });

    // CLI approve cleans legacy stale syncIo ('src/a.mjs': 1 -> 0) as tightened (+1), never inflating approvalsByRule
    execFileSync(process.execPath, [CLI_PATH, 'approve', repo], {
      env: { ...process.env, CODE_RATCHET_HOME: isoHome },
      stdio: 'ignore',
    });

    const fleet = collectFleetDiagnostics({ repos: [repo], homeDir: isoHome, fresh: true });
    assert.ok(fleet.scorecard, 'collectFleetDiagnostics must include scorecard');
    assert.equal('seamChecks' in fleet.scorecard.totals, false);
    const syncScore = fleet.scorecard.rulesById['sync-io'];
    assert.equal(syncScore.caught, 2);
    assert.equal(syncScore.approvals, 1, 'downward approve cleanup must not count as approvals');
    assert.equal(syncScore.precisionPct, 66.7);
    assert.equal(syncScore.baseline.tightened, 8, '2 (3->1) + 5 (5->null) + 1 (approve 1->0)');
    const noUndefScore = fleet.scorecard.rulesById['no-undef'];
    assert.equal(noUndefScore.baseline.tightened, 0, 'pending -> frozen must never count as tightened debt');
    const hcScore = fleet.scorecard.rulesById.hardcoding;
    assert.equal(hcScore.approvals, 1, 'hardcoding-spread approval must aggregate under hardcoding');
    assert.equal(hcScore.baseline.tightened, 4, '1 (spread 3->2) + 3 (approve cleanup 1 file + 2 spread)');
    const rendered = formatFleetDiagnosticsReport(fleet).join('\n');
    assert.match(rendered, /Guardrail Scorecard:/);
    assert.match(rendered, /sync-io\s+caught=2, approvals=1/);

    const stubOxlintGap = collectFleetDiagnostics({ repos: [], homeDir: isoHome });
    assert.equal(stubOxlintGap.scorecard.totals.oxlintMissingCount, 0);
    assert.equal(
      buildFleetScorecard([{ name: 'js-bare', path: '/tmp/js-bare', noUndefMode: 'auto', noUndefSkippedReason: 'oxlint-missing' }]).totals.oxlintMissingCount,
      1
    );
  });
});

test('Contract 30: fleet scorecard aggregates boy-scout:hardcoding catches under hardcoding rule group', () => {
  const scorecard = buildFleetScorecard([
    {
      name: 'biz-a',
      path: '/tmp/biz-a',
      statsSummary: {
        byRule: { hardcoding: 2, 'pre-edit:hardcoding': 3, 'boy-scout:hardcoding': 7 },
        approvalsByRule: { hardcoding: 1 },
        tightenedByRule: { hardcoding: 2 },
      },
      baselineCounts: { hardcoding: 4 },
    },
    {
      name: 'biz-b',
      path: '/tmp/biz-b',
      statsSummary: {
        byRule: { 'boy-scout:hardcoding': 5 },
      },
      baselineCounts: { hardcoding: 10 },
    },
  ]);
  const hc = scorecard.rulesById.hardcoding;
  assert.equal(hc.caught, 17);
  assert.equal(hc.approvals, 1);
  assert.equal(hc.baseline.current, 14);
  assert.equal(hc.baseline.tightened, 2);

  // Next.js App Router layout maps app/components/styles -> ui, lib -> lib, scripts -> scripts without core duplication
  withTempDir(nextRepo => {
    for (const d of ['app', 'components', 'lib', 'scripts', 'styles', 'docs']) {
      fs.mkdirSync(path.join(nextRepo, d), { recursive: true });
    }
    const nextMods = detectCommitModules(nextRepo);
    assert.deepEqual(nextMods.ui?.paths, ['app/**', 'components/**', 'styles/**']);
    assert.deepEqual(nextMods.lib?.paths, ['lib/**']);
    assert.deepEqual(nextMods.scripts?.paths, ['scripts/**']);
    assert.equal(nextMods.core, undefined, 'scripts/** must not be duplicated into core');
  });
});

test('Contract 31: SVG inline bloat guardrails, patterns[].message rendering, contextual SVG hints, and Gen-18 auto-upgrade', () => {
  // 1. Crash Early schema validation on patterns[].message
  for (const badMsg of ['', '   ', 123, null]) {
    assert.throws(
      () => parseRatchetConfig({ patterns: [{ id: 'custom-rule', pattern: 'foo', message: badMsg }] }),
      err => err?.code === 'VALIDATION_ERROR',
      `expected VALIDATION_ERROR for message=${JSON.stringify(badMsg)}`
    );
  }
  assert.doesNotThrow(() =>
    parseRatchetConfig({ patterns: [{ id: 'custom-rule', pattern: 'foo', message: 'Use bar() instead.' }] })
  );

  // 2. Prompt templates stay synced with SVG discipline & svg-inline-bloat escape hatch
  const slashMd = buildSlashCommandMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs');
  const skillMd = buildCodexSkillMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs');
  for (const [label, md] of [['commands/ratchet.md', slashMd], ['skills/ratchet/SKILL.md', skillMd]]) {
    assert.ok(md.includes('svg-inline-bloat'), `${label} must reference svg-inline-bloat`);
    assert.ok(md.includes('SvgFrame') && md.includes('.map()'), `${label} must include data-driven SVG guidance`);
  }

  const longPathD = `M10 20 ${Array.from({ length: 36 }, (_, i) => `L${i * 10} ${i * 5}`).join(' ')} Z`;
  const longPoints = Array.from({ length: 42 }, (_, i) => `${i * 10},${i * 5}`).join(' ');
  const packedSvg = `<svg viewBox="0 0 800 600">${Array.from({ length: 8 }, (_, i) => `<rect x="${i}" y="${i}" width="10" height="10" />`).join('')}</svg>`;
  assert.ok(longPathD.length > 220 && longPoints.length > 220 && packedSvg.length > 180);

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // Clean valid SVGs: 30 tiny icon components + data-driven .map() chart + multiline <svg> with long className + self-closing <svg/>
    const cleanIcons = [
      ...Array.from({ length: 30 }, (_, i) =>
        `export function Icon${i}() {\n  return <svg viewBox="0 0 24 24"><path d="M5 12h14" /></svg>;\n}`
      ),
      'export function EmptyFrame() {',
      '  return (',
      '    <svg',
      '      viewBox="0 0 24 24"',
      '    />',
      '  );',
      '}',
      'export function DataDrivenDiagram({ nodes }: { nodes: Array<{ id: string; x: number; y: number }> }) {',
      `  const cls = "${'w-full '.repeat(35)}";`,
      '  return (',
      '    <svg viewBox="0 0 600 400" className="w-full h-auto text-slate-500 border border-slate-200 rounded-xl shadow-sm bg-white transition-colors duration-200 ease-in-out hover:border-slate-300 focus:outline-none">',
      '      <g data-cls={cls}>',
      '        {nodes.map(n => <circle key={n.id} cx={n.x} cy={n.y} r={4} />)}',
      '      </g>',
      '    </svg>',
      '  );',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'Icons.tsx'), `${cleanIcons}\n`);

    // Legacy Gen-17 repo with 1 pre-existing hardcoded SVG upgrades cleanly to Gen-18 and freezes baseline
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      `export const LEGACY_SVG = \`\n  <path d="${longPathD}" />\n\`;\n`
    );
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        engineGen: 17,
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        fileSize: { defaultMaxLines: 700, roots: ['src'], maxLines: {} },
        patterns: [],
      }, null, 2)
    );

    const up = evolveRepoConfig(repo);
    assert.equal(up.engineGen, CURRENT_ENGINE_GEN);
    const svgRule = up.patterns.find(p => p.id === 'svg-inline-bloat');
    assert.ok(svgRule && svgRule.message, 'Gen-18 upgrade must install svg-inline-bloat with FIX message');
    assert.equal(svgRule.budget['src/legacy.ts'], 1, 'legacy hardcoded SVG must be frozen on Gen-18 upgrade');
    assert.equal(svgRule.budget['src/Icons.tsx'], undefined, 'clean icons + data-driven SVG must have 0 hits');

    const postUpgradeCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(postUpgradeCheck.ok, true, `upgraded repo must stay green, got: ${postUpgradeCheck.errors.join('; ')}`);

    const debt = analyzeDebt(repo);
    assert.ok(debt.tiers.P1.items.some(i => i.ruleId === 'svg-inline-bloat' && i.file === 'src/legacy.ts'));

    const runPreWrite = (relPath, content) => {
      const payload = {
        cwd: repo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: path.join(repo, relPath), Content: content } },
      };
      return JSON.parse(evaluatePreEditResult(JSON.stringify(payload), { harness: 'antigravity' }).stdout);
    };

    // 3. PreToolUse + runCheck block long <path d>, long points, packed single-line <svg>, and >=25-primitive <svg> blocks
    const badPathTsx = `export function BadCard() {\n  return <svg viewBox="0 0 100 100"><path d="${longPathD}" /></svg>;\n}\n`;
    const prePathRes = runPreWrite('src/BadCard.tsx', badPathTsx);
    assert.equal(prePathRes.decision, 'deny');
    assert.match(prePathRes.reason, /\[pre-edit:svg-inline-bloat\]/);
    assert.match(prePathRes.reason, /standalone \.svg in assets\/ or data\//);

    const badBlockLines = [
      'export function HardcodedIllustration() {',
      '  return (',
      '    <svg',
      '      viewBox="0 0 800 600"',
      '    >',
      ...Array.from({ length: 26 }, (_, i) => `      <rect x="${i * 10}" y="0" width="8" height="8" />`),
      '    </svg>',
      '  );',
      '}',
    ].join('\n');
    const preBlockRes = runPreWrite('src/BadBlock.tsx', `${badBlockLines}\n`);
    assert.equal(preBlockRes.decision, 'deny');
    assert.match(preBlockRes.reason, /\[pre-edit:svg-inline-bloat\].*26 hardcoded primitives/);

    // Verify all 4 forms in runCheck (including points="..." and packed single-line <svg> in .ts template)
    fs.writeFileSync(path.join(repo, 'src', 'bad-cases.ts'), [
      `export const A = \`\n  <path d="${longPathD}" />\n\`;`,
      `export const B = \`\n  <polygon points="${longPoints}" />\n\`;`,
      `export const C = \`${packedSvg}\`;`,
      'export function renderBulk() {',
      '  return `<svg viewBox="0 0 400 400">',
      ...Array.from({ length: 25 }, (_, i) => `    <circle cx="${i}" cy="${i}" r="2" />`),
      '  </svg>`;',
      '}',
    ].join('\n'));
    const badCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(badCheck.ok, false);
    const svgErr = badCheck.errors.find(e => e.includes('[svg-inline-bloat] src/bad-cases.ts: 4 > baseline 0'));
    assert.ok(svgErr, `expected 4 svg-inline-bloat hits, got: ${badCheck.errors.join('\n')}`);
    assert.match(svgErr, /standalone \.svg in assets\/ or data\//);
    const longLineSvgErr = badCheck.errors.find(e => e.includes('[long-line] src/bad-cases.ts'));
    assert.ok(longLineSvgErr && longLineSvgErr.includes('external .svg / JSON'), `expected SVG hint on long-line, got: ${longLineSvgErr}`);

    // Inline ignore suppresses block hit cleanly
    fs.writeFileSync(path.join(repo, 'src', 'bad-cases.ts'), [
      'export function allowedBulk() {',
      '  return (',
      '    // ratchet-ignore:svg-inline-bloat',
      '    `<svg viewBox="0 0 400 400">',
      ...Array.from({ length: 25 }, (_, i) => `      <circle cx="${i}" cy="${i}" r="2" />`),
      '    </svg>`',
      '  );',
      '}',
    ].join('\n'));
    const ignoredCheck = runCheck(repo, { skipExtraChecks: true });
    assert.ok(!ignoredCheck.errors.some(e => e.includes('[svg-inline-bloat]')));
    fs.rmSync(path.join(repo, 'src', 'bad-cases.ts'), { force: true });

    // 4. Contextual svg hint on oversized function-size & file-size (both PreToolUse and runCheck)
    const oversizedSvgFn = [
      'export function HugeSvgCanvas() {',
      '  const body = `<svg viewBox="0 0 800 600">',
      ...Array.from({ length: 14 }, (_, i) => `    <g>\n      <path d="M0 ${i} L10 ${i}" />\n    </g>`),
      ...Array.from({ length: 160 }, (_, i) => `    <!-- filler ${i} -->`),
      '  </svg>`;',
      '  return body;',
      '}',
    ].join('\n');
    const preFnRes = runPreWrite('src/HugeSvgCanvas.ts', `${oversizedSvgFn}\n`);
    assert.equal(preFnRes.decision, 'deny');
    assert.match(preFnRes.reason, /\[pre-edit:function-size\][\s\S]*svg hint:.*SvgFrame\/Arrow\/Label/);

    fs.writeFileSync(path.join(repo, 'src', 'HugeSvgCanvas.ts'), `${oversizedSvgFn}\n`);
    const sizeCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(sizeCheck.ok, false);
    assert.ok(
      sizeCheck.errors.some(e => e.includes('[function-size] src/HugeSvgCanvas.ts::HugeSvgCanvas') && e.includes('svg hint:')),
      `expected svg hint in function-size error, got: ${sizeCheck.errors.join('\n')}`
    );
  });
});

test('Contract 32: docSync cross-project anti-drift guardrails (dead paths/scripts, HANDOFF.md, doc-bloat, PreToolUse, Stop reminder)', () => {
  for (const badDocCfg of [
    { docSync: { mode: 'strict' } },
    { docSync: { maxAgentDocLines: -1 } },
    { docSync: { blockHandoff: 'yes' } },
    { docSync: { baseline: { paths: { 'README.md': -1 } } } },
  ]) {
    assert.throws(() => parseRatchetConfig(badDocCfg), err => err?.code === 'VALIDATION_ERROR', JSON.stringify(badDocCfg));
  }
  assert.doesNotThrow(() =>
    parseRatchetConfig({
      docSync: {
        mode: 'error',
        maxAgentDocLines: 150,
        blockHandoff: true,
        checkScripts: true,
        checkPaths: true,
        exclude: ['docs/archive/**'],
        baseline: { paths: { 'README.md': 1 }, scripts: {}, handoff: {} },
      },
    })
  );

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'api'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'packages'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      name: 'doc-sync-demo',
      version: '1.0.0',
      scripts: { build: 'echo build', test: 'echo test' },
    }, null, 2));
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 1;\nexport const realBeta = 2;\nexport const realGamma = 3;\n');
    fs.writeFileSync(path.join(repo, 'src', 'unused-later.ts'), 'export const later = 1;\n');
    fs.writeFileSync(path.join(repo, 'docs', 'API Spec.md'), '# API Spec\n');
    fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), [
      '# Guide',
      'Never add // ratchet-ignore-file in production code.',
      'See [real module](../src/real.ts), [API Spec](./API%20Spec.md), and `src/unused-later.ts`.',
      'Syntax `[notes.md](notes.md)`, versions `api/v1.2` / `packages/app@1.0.0`, https://example.com/missing.ts, `~/.claude/settings.json`, `path/to/example.ts`.',
      'Flags: `npm run --silent test`, `npm run --if-present lint`, `npm run -w web build`, `pnpm --filter web run dev`.',
      '```bash',
      'cd packages/web && npm run dev',
      'cd packages/web',
      'npm run dev',
      "printf '`' # odd backtick must not break subsequent HTML ignore comment",
      '```',
      '<!-- ratchet-ignore:doc-sync -->',
      'Intentional missing example [ignored](../src/intentionally-missing.ts).',
      '```ts',
      "import { x } from './not-a-doc-link.ts';",
      '```',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'README.md'), [
      '# Demo',
      'Read [Guide](./docs/guide.md) and legacy [Old](./src/legacy-missing.ts).',
      '```bash',
      'npm run build',
      'npm run --silent test',
      'npm run legacy-script',
      '```',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), Array.from({ length: 215 }, (_, i) => `- Rule ${i + 1}`).join('\n') + '\n');
    execSync('git init -q', { cwd: repo });
    execSync('git add . && git -c user.name="t" -c user.email="t@t" commit -qm init', { cwd: repo });

    // 1. initConfig freezes pre-existing broken path/script baselines with 0 false positives on guide.md
    const { config } = initConfig(repo);
    assert.equal(config.docSync.baseline.paths['README.md'], 1);
    assert.equal(config.docSync.baseline.scripts['README.md'], 1);
    assert.equal(config.docSync.baseline.paths['docs/guide.md'], undefined);
    assert.equal(config.docSync.baseline.scripts['docs/guide.md'], undefined);
    assert.equal(config.directiveBudget?.['docs/guide.md']?.inlineIgnores, 1);

    const initialCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(initialCheck.ok, true, `frozen doc baseline must pass, got: ${initialCheck.errors.join('\n')}`);
    assert.ok(initialCheck.warnings.some(w => w.includes('[doc-bloat]') && w.includes('AGENTS.md')));
    const debt = analyzeDebt(repo);
    assert.ok(debt.tiers.P1.items.some(i => i.ruleId === 'doc-sync:path' && i.file === 'README.md'));
    assert.ok(debt.tiers.P1.items.some(i => i.ruleId === 'doc-sync:script' && i.file === 'README.md'));
    assert.ok(debt.tiers.P1.items.some(i => i.ruleId === 'doc-bloat' && i.file === 'AGENTS.md'));

    // 2. Deleting a code file referenced in docs/guide.md is caught even under changedOnly Stop check
    //    (proving prose `// ratchet-ignore-file` on line 2 did NOT silence guide.md!)
    fs.rmSync(path.join(repo, 'src', 'unused-later.ts'));
    const changedOnlyCheck = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/unused-later.ts']),
      skipExtraChecks: true,
    });
    assert.equal(changedOnlyCheck.ok, false);
    assert.ok(changedOnlyCheck.errors.some(e => e.includes('[doc-sync:path] docs/guide.md') && e.includes('src/unused-later.ts')));
    execSync('git checkout -- src/unused-later.ts', { cwd: repo, stdio: 'ignore' });

    // 3. Removing a script or referencing `npm run --silent ghost` is caught by [doc-sync:script]
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      name: 'doc-sync-demo',
      version: '1.0.0',
      scripts: { test: 'echo test' },
    }, null, 2));
    const deadScriptCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(deadScriptCheck.ok, false);
    assert.ok(deadScriptCheck.errors.some(e => e.includes('[doc-sync:script] README.md: 2 missing package script ref(s) > baseline 1')));
    execSync('git checkout -- package.json', { cwd: repo, stdio: 'ignore' });

    // 4. Option A PreToolUse: hard-denies HANDOFF.md (including nested & explicit 0 baseline),
    //    prompts ask on new <!-- ratchet-ignore* --> in .md, and allows doc-first edits (enforced at Stop/check)
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfgForHandoff = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgForHandoff.docSync.baseline.handoff = { 'HANDOFF.md': 0 };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfgForHandoff, null, 2)}\n`);

    for (const handoffRel of ['HANDOFF.md', 'docs/sub/HANDOFF.md']) {
      const preHandoff = JSON.parse(evaluatePreEditResult(JSON.stringify({
        cwd: repo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: path.join(repo, handoffRel), Content: '# Handoff\n' } },
      }), { harness: 'antigravity' }).stdout);
      assert.equal(preHandoff.decision, 'deny', `creating ${handoffRel} must be denied`);
      assert.match(preHandoff.reason, /\[pre-edit:doc-sync\].*HANDOFF\.md/);
    }

    const badReadme = `${fs.readFileSync(path.join(repo, 'README.md'), 'utf8')}\nSee [broken](./src/never-existed.ts) and \`npm run --silent ghost\`.\n`;
    const preDocFirst = JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: path.join(repo, 'README.md'), Content: badReadme } },
    }), { harness: 'antigravity' }).stdout);
    assert.equal(preDocFirst.decision, 'allow', 'doc-first cross-file edit must not deadlock PreToolUse');

    // Leaving badReadme unresolved IS caught at check/Stop Hook
    fs.writeFileSync(path.join(repo, 'README.md'), badReadme);
    const unresolvedDocCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(unresolvedDocCheck.ok, false);
    assert.ok(unresolvedDocCheck.errors.some(e => e.includes('[doc-sync:path] README.md')));
    assert.ok(unresolvedDocCheck.errors.some(e => e.includes('[doc-sync:script] README.md') && e.includes('ghost')));

    // Anti-gaming guards .md directives in both PreToolUse (ask) and runCheck ([anti-gaming]),
    // while inline code `// ratchet-ignore` in docs stays cleanly allowed
    const inlineMentionDoc = `${fs.readFileSync(path.join(repo, 'README.md'), 'utf8')}\nMention \`// ratchet-ignore\` safely.\n`;
    const preInlineMention = JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: path.join(repo, 'README.md'), Content: inlineMentionDoc } },
    }), { harness: 'antigravity' }).stdout);
    assert.equal(preInlineMention.decision, 'allow');

    const bypassDoc = `<!-- ratchet-ignore-file -->\n${badReadme}`;
    const preBypassDoc = JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: path.join(repo, 'README.md'), Content: bypassDoc } },
    }), { harness: 'antigravity' }).stdout);
    assert.equal(preBypassDoc.decision, 'ask');
    assert.match(preBypassDoc.reason, /\[pre-edit:anti-gaming\] README\.md/);

    fs.writeFileSync(path.join(repo, 'README.md'), bypassDoc);
    const antiGamingDocCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(antiGamingDocCheck.ok, false);
    assert.ok(antiGamingDocCheck.errors.some(e => e.includes('[anti-gaming] README.md')));
    execSync('git checkout -- README.md', { cwd: repo, stdio: 'ignore' });

    // 5. commit-gate isolates pure-code commits from unrelated unstaged dirty docs
    fs.writeFileSync(path.join(repo, 'docs', 'draft.md'), '# Draft\nSee [wip](./src/not-created-yet.ts).\n');
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 2;\n');
    execSync('git add src/real.ts', { cwd: repo, stdio: 'ignore' });
    const pureCodeGate = runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck });
    assert.equal(pureCodeGate.ok, true, `unstaged dirty doc must not block pure-code commit-gate, got: ${pureCodeGate.errors.join('; ')}`);
    execSync('git reset && git checkout -- src/real.ts', { cwd: repo, stdio: 'ignore' });
    fs.rmSync(path.join(repo, 'docs', 'draft.md'), { force: true });

    // 6. Fixing legacy dead refs auto-tightens docSync baseline to empty
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\nRead [Guide](./docs/guide.md).\n```bash\nnpm run build\n```\n');
    const fixedCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(fixedCheck.ok, true);
    assert.ok(fixedCheck.tightenHints.some(h => h.includes('doc-sync:path README.md')));
    assert.ok(fixedCheck.tightenHints.some(h => h.includes('doc-sync:script README.md')));
    const tightened = tightenConfig(repo);
    assert.deepEqual(tightened.config.docSync.baseline.paths, {});
    assert.deepEqual(tightened.config.docSync.baseline.scripts, {});

    // 7. Gen 18 -> 19 auto-upgrade installs docSync cleanly without breaking legacy repos
    const gen18Cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    gen18Cfg.engineGen = 18;
    delete gen18Cfg.docSync;
    fs.writeFileSync(cfgPath, `${JSON.stringify(gen18Cfg, null, 2)}\n`);
    const up19 = evolveRepoConfig(repo);
    assert.equal(up19.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up19.docSync?.mode, 'error');

    // 7b. Bloat ratchet: frozen at 216 -> growing to 219 fails hard, slimming tightens & clears,
    //     re-bloating fails hard, and direct baseline.bloat raise is blocked by anti-relaxation
    assert.equal(config.docSync.baseline.bloat['AGENTS.md'], 216);
    assert.ok(debt.tiers.P1.items.some(i => i.ruleId === 'doc-bloat' && i.file === 'AGENTS.md' && i.source === 'frozen'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), Array.from({ length: 218 }, (_, i) => `- Rule ${i + 1}`).join('\n') + '\n');
    const bloatGrowCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(bloatGrowCheck.ok, false);
    assert.ok(bloatGrowCheck.errors.some(e => e.includes('[doc-sync:bloat] AGENTS.md: 219 lines > baseline 216')));

    fs.writeFileSync(path.join(repo, 'AGENTS.md'), Array.from({ length: 205 }, (_, i) => `- Rule ${i + 1}`).join('\n') + '\n');
    const bloatShrinkCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(bloatShrinkCheck.ok, true);
    assert.ok(bloatShrinkCheck.tightenHints.some(h => h.includes('doc-sync:bloat AGENTS.md reduced (216 -> 206)')));
    const shrunkCfg = tightenConfig(repo).config;
    assert.equal(shrunkCfg.docSync.baseline.bloat['AGENTS.md'], 206);
    const bloatRelax = classifyRatchetConfigEdit(
      JSON.stringify(shrunkCfg),
      JSON.stringify({
        ...shrunkCfg,
        docSync: { ...shrunkCfg.docSync, baseline: { ...shrunkCfg.docSync.baseline, bloat: { 'AGENTS.md': 250 } } },
      })
    );
    assert.equal(bloatRelax.allow, false);
    assert.ok(bloatRelax.relaxations.some(r => r.includes('docSync.baseline.bloat')));

    // 7c. Agent dirs (.agents/skills, .cursor/rules, nested packages/*/AGENTS.md), command-token & shell-fence paths,
    //     npm test shorthand, Makefile targets, and README shell-fence conservatism
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'release'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.cursor', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'packages', 'web'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts', 'ok-tool.mjs'), 'console.log(1);\n');
    fs.writeFileSync(path.join(repo, 'Makefile'), '.PHONY: build\nbuild:\n\techo build\n');
    fs.writeFileSync(path.join(repo, 'README.md'), [
      '# Demo',
      'Read [Guide](./docs/guide.md).',
      '```bash',
      'npm run build',
      'npm test',
      'bun test',
      'make build',
      'node src/example-only-in-readme-fence.ts',
      '```',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), [
      '# Agent Context',
      '- Run `node scripts/ok-tool.mjs --check` and inspect `src/real.ts`.',
      '- Tests live in `test/real.test.ts`; config lives in `.ratchet.json`.',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'release', 'SKILL.md'), [
      '# Release',
      'Verify `src/real.ts` with:',
      '```bash',
      'node scripts/ok-tool.mjs',
      '```',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'style.mdc'), 'Follow `src/real.ts` style.\n');
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'AGENTS.md'), '# Web Agent\n- Keep lean.\n');
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'test', 'real.test.ts'), 'export const t = 1;\n');
    const clearedCfg = tightenConfig(repo).config;
    assert.deepEqual(clearedCfg.docSync.baseline.bloat, {});
    const cleanBCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(cleanBCheck.ok, true, `clean Option B docs must pass with 0 false positives, got: ${cleanBCheck.errors.join('\n')}`);

    // Dead command token, dead agent-fence path, dead .cursor/rules path, dead Makefile target, & bloated nested AGENTS.md
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'release', 'SKILL.md'), [
      '# Release',
      'Run `node scripts/missing-inline-tool.mjs --dry-run` and `make missing-target`.',
      '```bash',
      'node scripts/missing-fence-tool.mjs',
      '```',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'style.mdc'), 'Follow `src/missing-cursor-ref.ts` style.\n');
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'AGENTS.md'), Array.from({ length: 210 }, (_, i) => `- W${i}`).join('\n') + '\n');
    const optionBErrCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(optionBErrCheck.ok, false);
    assert.ok(optionBErrCheck.errors.some(e => e.includes('[doc-sync:path] .agents/skills/release/SKILL.md') && e.includes('scripts/missing-inline-tool.mjs') && e.includes('scripts/missing-fence-tool.mjs')));
    assert.ok(optionBErrCheck.errors.some(e => e.includes('[doc-sync:script] .agents/skills/release/SKILL.md') && e.includes('make missing-target')));
    assert.ok(optionBErrCheck.errors.some(e => e.includes('[doc-sync:path] .cursor/rules/style.mdc') && e.includes('src/missing-cursor-ref.ts')));
    assert.ok(optionBErrCheck.errors.some(e => e.includes('[doc-sync:bloat] packages/web/AGENTS.md: 211 lines > max 200 lines')));

    // Gen 23 -> Gen 25 auto-upgrade freezes clean legacy doc drift/bloat while leaving dirty doc regressions unmasked
    execSync('git add Makefile scripts/ok-tool.mjs README.md AGENTS.md test/real.test.ts .agents/skills/release/SKILL.md packages/web/AGENTS.md && git -c user.name="t" -c user.email="t@t" commit -qm gen23-legacy', { cwd: repo });
    const gen23Cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    gen23Cfg.engineGen = 23;
    delete gen23Cfg.docSync.baseline.bloat;
    fs.writeFileSync(cfgPath, `${JSON.stringify(gen23Cfg, null, 2)}\n`);
    const up24 = evolveRepoConfig(repo);
    assert.equal(up24.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up24.docSync.baseline.paths['.agents/skills/release/SKILL.md'], 2);
    assert.equal(up24.docSync.baseline.scripts['.agents/skills/release/SKILL.md'], 1);
    assert.equal(up24.docSync.baseline.bloat['packages/web/AGENTS.md'], 211);
    assert.equal(up24.docSync.baseline.paths['.cursor/rules/style.mdc'], undefined, 'dirty doc must not be frozen on Gen 24 upgrade');

    // Restore clean Agent docs & tighten before testing commit-gate reverse-ref & entry reminders
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'release', 'SKILL.md'), '# Release\nVerify `src/real.ts`.\n');
    fs.writeFileSync(path.join(repo, '.cursor', 'rules', 'style.mdc'), 'Follow `src/real.ts` style.\n');
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'AGENTS.md'), '# Web Agent\n- Keep lean.\n');
    tightenConfig(repo);

    // 8. Commit-gate only doc-sync reminders: Stop hook stays silent during normal chat (both Antigravity & Claude),
    //    while git commit fires one-shot deduplicated [doc-sync:ref] / [doc-sync] without deadlocking retries
    execSync('git add . && git -c user.name="t" -c user.email="t@t" commit -qm clean', { cwd: repo });
    const makeCommitPayload = (cmd, convId = 'conv-doc-sync-1') => JSON.stringify({
      conversationId: convId,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });
    const validCommitCmd = 'git commit -m "fix(core): update real logic" -m "Why: fix\nChanges: real\nVerified: ok"';

    // 8a. Test-only staged commit must NOT trigger [doc-sync:ref]
    fs.writeFileSync(path.join(repo, 'test', 'real.test.ts'), 'export const t = 2;\n');
    execSync('git add test/real.test.ts', { cwd: repo, stdio: 'ignore' });
    const testCommitRes = evaluatePreEditResult(
      makeCommitPayload('git commit -m "test(test): update real test" -m "Why: test\nChanges: test\nVerified: ok"'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(testCommitRes.stdout).decision, 'allow');
    execSync('git reset && git checkout -- test/real.test.ts', { cwd: repo, stdio: 'ignore' });

    // 8b. Editing referenced prod file (even with >160-char long line or broken doc ref) must NOT interrupt chat on Stop hook,
    //     while commit-gate still hard-blocks long-line & doc-sync drift before commit
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), `export const real = 99; // ${'x'.repeat(170)}\n`);
    const stopAgyChat = evaluateHookResult(
      JSON.stringify({ conversationId: 'conv-doc-sync-1', executionNum: 0, continuationActive: false, terminationReason: 'NO_TOOL_CALL' }),
      { cwd: repo, harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(stopAgyChat.stdout), {}, 'Stop hook must never interrupt chat for doc-sync or long-line');
    const stopClaudeChat = evaluateHookResult('{}', { cwd: repo, harness: 'claude' });
    assert.equal(stopClaudeChat.stdout, '');
    assert.doesNotMatch(stopClaudeChat.stderr ?? '', /\[doc-sync/);
    const commitLongLine = runCheck(repo, { changedOnly: true, isHook: true, isCommitGate: true, skipWarnings: true });
    assert.equal(commitLongLine.ok, false);
    assert.match(commitLongLine.errors.join('\n'), /\[long-line\]/);
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 99;\n');

    // 8c. Value-only edit (same public exports) must NOT trigger [doc-sync:ref]; bad message still blocks with [commit:msg]
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 99;\nexport const realBeta = 2;\nexport const realGamma = 3;\n');
    execSync('git add src/real.ts', { cwd: repo, stdio: 'ignore' });
    const valueOnlyCommit = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-valonly'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(valueOnlyCommit.stdout).decision, 'allow');
    assert.doesNotMatch(valueOnlyCommit.stderr ?? '', /\[doc-sync:ref\]/, 'value-only edit must not fire noisy doc-sync:ref');

    // Removing a public export triggers [doc-sync:ref] after valid commit message
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 99;\nexport const realGamma = 3;\n');
    execSync('git add src/real.ts', { cwd: repo, stdio: 'ignore' });
    const badMsgCommit = evaluatePreEditResult(
      makeCommitPayload('git commit -m "wip"'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(badMsgCommit.stdout).decision, 'deny');
    assert.match(JSON.parse(badMsgCommit.stdout).reason, /\[commit:msg\]/);
    const preBlockedBeforeReminder = readRepoStats(repo)?.preEditBlocked ?? 0;

    // 8d. Valid git commit fires one-shot ADVISORY [doc-sync:ref] (allow + stderr), records telemetry, and does NOT inflate preEditBlocked
    const firstCommitRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    const firstCommitBody = JSON.parse(firstCommitRes.stdout);
    assert.equal(firstCommitBody.decision, 'allow', 'default doc-sync reminder must be non-blocking advisory warn');
    assert.match(firstCommitRes.stderr, /\[doc-sync:ref\] Referenced code changed structurally .* src\/real\.ts/);
    assert.match(firstCommitRes.stderr, /AGENTS\.md:L2/);
    assert.match(firstCommitRes.stderr, /commit them separately/);
    assert.match(firstCommitRes.stderr, /Reminder: commit allowed/);
    const statsAfterRef = readRepoStats(repo);
    assert.equal(statsAfterRef.preEditBlocked, preBlockedBeforeReminder, 'one-shot doc-sync reminder must not inflate preEditBlocked');
    assert.ok((statsAfterRef?.docSyncReminders ?? 0) >= 1);
    assert.ok((statsAfterRef?.docSyncRefReminders ?? 0) >= 1);
    assert.match(formatRepoStatsLines(statsAfterRef).join('\n'), /doc-sync reminder\(s\) \(\d+ ref\)/);
    const remCountAfterFirst = statsAfterRef.docSyncReminders;

    // 8e. Reverse check (dedup): re-running exact same git commit stays silent and does not double-count
    const retryCommitRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(retryCommitRes.stdout).decision, 'allow');
    assert.doesNotMatch(retryCommitRes.stderr ?? '', /\[doc-sync:ref\]/);
    assert.equal(readRepoStats(repo).docSyncReminders, remCountAfterFirst);

    // 8f. Positive re-arm: removing another export in src/real.ts changes fingerprint -> reminds once more; off mode silences completely
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 1000;\n');
    execSync('git add src/real.ts', { cwd: repo, stdio: 'ignore' });
    const offEnvRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-off'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'off' } }
    );
    assert.equal(JSON.parse(offEnvRes.stdout).decision, 'allow');
    assert.doesNotMatch(offEnvRes.stderr ?? '', /\[doc-sync:ref\]/);
    assert.equal(readRepoStats(repo).docSyncReminders, remCountAfterFirst);

    const rearmedCommitRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(rearmedCommitRes.stdout).decision, 'allow');
    assert.match(rearmedCommitRes.stderr, /\[doc-sync:ref\]/);
    assert.equal(readRepoStats(repo).docSyncReminders, remCountAfterFirst + 1);
    execSync('git reset && git checkout -- src/real.ts', { cwd: repo, stdio: 'ignore' });

    // 8g. Unreferenced entry/manifest (package.json) fires one-shot advisory [doc-sync] at commit time
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      name: 'doc-sync-demo',
      version: '1.0.1',
      scripts: { build: 'echo build', test: 'echo test' },
    }, null, 2));
    execSync('git add package.json', { cwd: repo, stdio: 'ignore' });
    const pkgCmd = 'git commit -m "chore(chore): bump version" -m "Why: bump\nChanges: pkg\nVerified: ok"';
    const pkgFirst = evaluatePreEditResult(
      makeCommitPayload(pkgCmd, 'conv-doc-sync-entry'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(pkgFirst.stdout).decision, 'allow');
    assert.match(pkgFirst.stderr, /\[doc-sync\] Entry\/manifest files changed without doc updates/);
    const pkgRetry = evaluatePreEditResult(
      makeCommitPayload(pkgCmd, 'conv-doc-sync-entry'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(pkgRetry.stdout).decision, 'allow');
    assert.doesNotMatch(pkgRetry.stderr ?? '', /\[doc-sync\]/);
    execSync('git reset && git checkout -- package.json', { cwd: repo, stdio: 'ignore' });

    // 8h. Explicit CODE_RATCHET_DOC_SYNC_REMINDER=error still blocks once interactively, non-interactive env downgrades even =error, and hard guardrails never weaken
    fs.writeFileSync(path.join(repo, 'src', 'real.ts'), 'export const real = 2000;\n');
    execSync('git add src/real.ts', { cwd: repo, stdio: 'ignore' });
    const optInBlockRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-optin-block'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'error' } }
    );
    assert.equal(JSON.parse(optInBlockRes.stdout).decision, 'deny');
    assert.match(JSON.parse(optInBlockRes.stdout).reason, /\[doc-sync:ref\]/);
    const optInRetry = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-optin-block'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'error' } }
    );
    assert.equal(JSON.parse(optInRetry.stdout).decision, 'allow');

    const inlineBypassRes = evaluatePreEditResult(
      makeCommitPayload(`CODE_RATCHET_NON_INTERACTIVE=1 ${validCommitCmd}`, 'conv-doc-sync-inline-bypass'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'error' } }
    );
    assert.equal(JSON.parse(inlineBypassRes.stdout).decision, 'deny', 'inline shell env must NOT bypass opt-in blocking doc-sync reminder');

    const remBeforeNonInteractive = readRepoStats(repo).docSyncReminders;
    const preBlockedBeforeNonInteractive = readRepoStats(repo).preEditBlocked;
    const nonInteractiveRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-runner'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'error', CODE_RATCHET_NON_INTERACTIVE: '1' } }
    );
    assert.equal(JSON.parse(nonInteractiveRes.stdout).decision, 'allow');
    assert.match(nonInteractiveRes.stderr, /\[doc-sync:ref\]/);
    assert.match(nonInteractiveRes.stderr, /Non-interactive warning/);
    assert.equal(readRepoStats(repo).docSyncReminders, remBeforeNonInteractive + 1);
    assert.equal(readRepoStats(repo).preEditBlocked, preBlockedBeforeNonInteractive);

    const warnEnvRes = evaluatePreEditResult(
      makeCommitPayload(validCommitCmd, 'conv-doc-sync-warn-env'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'warn' } }
    );
    assert.equal(JSON.parse(warnEnvRes.stdout).decision, 'allow');
    assert.match(warnEnvRes.stderr, /\[doc-sync:ref\]/);

    const hardErrUnderNonInteractive = evaluatePreEditResult(
      makeCommitPayload('git commit --no-verify -m "wip"', 'conv-doc-sync-hard'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_NON_INTERACTIVE: '1' } }
    );
    assert.equal(JSON.parse(hardErrUnderNonInteractive.stdout).decision, 'deny', 'non-interactive env must NEVER weaken hard commit guardrails');
    execSync('git reset && git checkout -- src/real.ts', { cwd: repo, stdio: 'ignore' });

    // Prompt templates stay synced with doc-sync rules
    for (const [label, md] of [
      ['commands/ratchet.md', buildSlashCommandMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs')],
      ['skills/ratchet/SKILL.md', buildCodexSkillMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs')],
    ]) {
      assert.ok(md.includes('doc-sync:path') && md.includes('ratchet-ignore:doc-sync'), `${label} must document docSync`);
    }
  });

  // 9. Cut #2: doc-sync:path deterministically ignores config.ignore, .gitignore (w/ ! negation), build dirs & non-repo prefixes
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'live.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(repo, 'scripts', 'live.mjs'), 'export const y = 2;\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'generated-out/\n.env.*\n!.env.example\n**/preview.zip\na/**/out.bin\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Clean\nSee `src/live.mjs`.\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.ignore = ['custom-ignored'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const docWithMix = [
      '# Mix',
      '- Build artifact: `dist/gmgn-auto-link-preview.zip`',
      '- Config ignored: `custom-ignored/artifact.json`',
      '- Gitignored dir & **/ zero-dir globs: `generated-out/report.html`, [ignored](./.env.local), [p](./preview.zip), [a](./a/out.bin)',
      '- Home/abs path: `~/.ssh/config` and `/Users/alice/notes.md`',
      '- Negated gitignore & non-matching prefix missing: [env](./.env.example), [ab](./ab/out.bin)',
      '- Real missing code: `src/deleted.mjs` and `scripts/old.mjs`',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'README.md'), docWithMix);

    const checkBeforeDist = runCheck(repo, { skipExtraChecks: true, includeMeasurement: true });
    fs.mkdirSync(path.join(repo, 'dist', 'extension'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'extension', 'manifest.json'), '{}');
    const checkAfterDist = runCheck(repo, { skipExtraChecks: true, includeMeasurement: true });

    assert.equal(checkBeforeDist.ok, false);
    assert.deepEqual(checkBeforeDist.errors, checkAfterDist.errors, 'doc-sync:path must be 100% deterministic w/ or w/o dist/');
    assert.deepEqual(
      checkBeforeDist.measurement.docPathDetails['README.md'].map(h => h.target).sort(),
      ['.env.example', 'ab/out.bin', 'scripts/old.mjs', 'src/deleted.mjs']
    );
    assert.ok(checkBeforeDist.errors.some(e => e.includes('[doc-sync:path] README.md: 4 missing path ref(s)')));
  });
});

test('Contract 40: v1.6.1 Cut #5c/#6a/#6b — base64 long-line skip, smart test-runner/helper closure, dynamic spread & slim init', () => {
  // 1. Cut #5c: long-line skips base64 data URIs while still catching long normal code lines
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'avatars.mjs'), 'export const seed = 1;\n');
    initConfig(repo);
    const b64 = `export const AVATAR = "data:image/jpeg;base64,${'A'.repeat(180)}";\n`;
    fs.writeFileSync(path.join(repo, 'src', 'avatars.mjs'), b64);
    const okB64 = runCheck(repo, { skipExtraChecks: true });
    assert.equal(okB64.errors.some(e => e.includes('[long-line]')), false, `base64 data URI must skip long-line: ${okB64.errors.join('; ')}`);

    fs.writeFileSync(path.join(repo, 'src', 'avatars.mjs'), `${b64}export const LONG = "${'x'.repeat(180)}";\n`);
    const badLong = runCheck(repo, { skipExtraChecks: true });
    assert.equal(badLong.errors.some(e => /\[long-line\] src\/avatars\.mjs:/.test(e)), true);
  });

  // 2. Cut #6a: isTestFileContent (node:test vs bare playwright), test-helpers/, transitive test-only infra closure (S1a/S1b/S2) & dynamic spread
  withTempDir(repo => {
    for (const d of ['src/utils', 'scripts', 'tools/test-helpers', 'tests']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'config.mjs'), 'export const SECRET = process.env.APP_API_SECRET;\n');
    fs.writeFileSync(path.join(repo, 'src', 'dyn-ext.mjs'), 'export function calculateZoom(n) { return n * 2; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'unused-mod.mjs'), 'export function trulyDeadFn() { return 0; }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'main.mjs'),
      "import { SECRET } from './config.mjs';\nconst ext = await import('./dyn-ext.mjs');\nconst R = { ...ext };\nconsole.log(SECRET, R);\n"
    );
    fs.writeFileSync(
      path.join(repo, 'scripts', 'verify_dual_brain.mjs'),
      "import test from 'node:test';\nexport const probe = process.env.APP_API_SECRET;\ntest('ok', () => void probe);\n"
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'crawler.mjs'),
      "import { chromium } from 'playwright';\nexport const deadCrawler = () => chromium;\nexport const leaked = process.env.CRAWLER_SECRET || 'hardcoded-secret';\n"
    );
    fs.writeFileSync(path.join(repo, 'tools', 'test-helpers', 'mock.mjs'), 'export const mkMock = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'test-infra-leaf.mjs'), 'export const leafHelper = () => 2;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'test-infra-bridge.mjs'),
      "import { leafHelper } from './test-infra-leaf.mjs';\nexport const bridgeHelper = () => leafHelper();\nexport const zombieZeroRef = () => 9;\n"
    );
    fs.writeFileSync(path.join(repo, 'src', 'utils', 'legacy.mjs'), 'export const usedInTest = () => 4;\nexport const zombieInUtils = () => 5;\n');
    fs.writeFileSync(path.join(repo, 'src', 'orphan-tested.mjs'), 'export const orphanFn = () => 3;\n');
    fs.writeFileSync(
      path.join(repo, 'tests', 'app.test.mjs'),
      "import { mkMock } from '../tools/test-helpers/mock.mjs';\nimport { bridgeHelper } from '../src/test-infra-bridge.mjs';\n" +
        "import { usedInTest } from '../src/utils/legacy.mjs';\nimport { orphanFn } from '../src/orphan-tested.mjs';\n" +
        'void [mkMock(), bridgeHelper(), usedInTest(), orphanFn()];\n'
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'extra.test.mjs'),
      "import { bridgeHelper } from '../src/test-infra-bridge.mjs';\nvoid bridgeHelper();\n"
    );
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 21, roots: ['src', 'scripts', 'tools'], extensions: ['.mjs'], ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} }, functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], deadExports: { enabled: true, mode: 'strict', testOnlyMode: 'warn', ignore: [], baseline: {} },
      hardcoding: { mode: 'error', minEnvFiles: 2, minLiteralFiles: 2, exclude: [], ignore: [], baseline: { files: {}, spread: {} } },
      thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
    }, null, 2));

    const res = runCheck(repo, { skipExtraChecks: true });
    assert.equal(res.ok, false);
    for (const re of [
      /\[dead-exports\] src\/unused-mod\.mjs:\d+ 'trulyDeadFn'/,
      /\[dead-exports\] src\/test-infra-bridge\.mjs:\d+ 'zombieZeroRef'/,
      /\[dead-exports\] src\/utils\/legacy\.mjs:\d+ 'zombieInUtils'/,
      /\[dead-exports\] src\/crawler\.mjs:\d+ 'deadCrawler'/,
      /\[hardcoding\] src\/crawler\.mjs:\d+.*env-fallback/,
    ]) {
      assert.ok(res.errors.some(e => re.test(e)), `expected ${re}, got:\n${res.errors.join('\n')}`);
    }
    assert.ok(!res.errors.some(e => /calculateZoom|verify_dual_brain|APP_API_SECRET|mkMock|leafHelper|bridgeHelper/.test(e)),
      `unexpected errors: ${res.errors.join('\n')}`);
    const testOnlyWarns = res.warnings.filter(w => w.includes('[test-only-export]'));
    assert.ok(testOnlyWarns.some(w => w.includes("'orphanFn'")), 'single unwired prod module must keep test-only-export warning');
    assert.ok(testOnlyWarns.some(w => w.includes("'usedInTest'")), 'generic src/utils/legacy.mjs must keep test-only-export warning (S1b)');
    assert.ok(!testOnlyWarns.some(w => /mkMock|leafHelper|bridgeHelper|probe/.test(w)),
      `test infra must not spam test-only-export warnings: ${testOnlyWarns.join('\n')}`);
  });

  // 3. Cut #6b: slim detected-language init omits non-present languages; empty repo falls back to all 5 core languages
  withTempDir(jsOnly => {
    fs.mkdirSync(path.join(jsOnly, 'src'), { recursive: true });
    fs.writeFileSync(path.join(jsOnly, 'src', 'app.js'), 'export const ok = 1;\n');
    const { config } = initConfig(jsOnly);
    assert.ok(config.extensions.includes('.js') && config.extensions.includes('.ts'));
    for (const ext of ['.rs', '.go', '.py', '.cpp']) assert.ok(!config.extensions.includes(ext), `JS-only repo must omit ${ext}`);
    for (const ex of ['_tests.rs', '_test.go', '_test.py']) assert.ok(!config.fileSize.exclude.includes(ex), `JS-only repo must omit ${ex}`);
    const longLine = config.patterns.find(p => p.id === 'long-line');
    assert.equal(longLine?.stopAtPattern, undefined, 'JS-only repo must omit Rust cfg(test) stopAtPattern');
  });

  withTempDir(empty => {
    const { config } = initConfig(empty);
    for (const ext of ['.ts', '.py', '.rs', '.go', '.cpp']) {
      assert.ok(config.extensions.includes(ext), `empty repo fallback must include ${ext}`);
    }
  });
});

test('Contract 43: testIntegrity warn PreToolUse, prev-line ignore for sync-io/no-undef, and scoped tightenHints', () => {
  // 1. #15: testIntegrity warn mode allows tautology/emptyTest in PreToolUse while error mode still denies
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    const testFile = path.join(repo, 'test', 'sample.test.mjs');
    fs.writeFileSync(testFile, 'import assert from "node:assert/strict";\ntest("base", () => { assert.equal(1 + 1, 2); });\n');
    const baseCfg = {
      version: 1,
      roots: ['src', 'test'],
      extensions: ['.mjs'],
      ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} },
      functionSize: { enabled: false },
      complexity: { enabled: false },
      patterns: [],
      deadExports: { enabled: false },
      thinShim: 'off',
      antiGaming: { enabled: false },
      testIntegrity: { enabled: true, disabledMode: 'error', tautology: 'warn', emptyTest: 'warn', noAssertWarn: false, exclude: [], baseline: {} },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify(baseCfg, null, 2));

    const warnPayload = JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'write_file',
        args: {
          Path: testFile,
          Content: 'import assert from "node:assert/strict";\ntest("taut", () => { assert.ok(true); });\ntest("empty", () => {});\n',
        },
      },
    });
    const warnOut = JSON.parse(evaluatePreEditResult(warnPayload, { harness: 'antigravity' }).stdout);
    assert.equal(warnOut.decision, 'allow', `warn mode must allow tautology & emptyTest in PreToolUse, got ${JSON.stringify(warnOut)}`);

    // Focused test (.only) must still be hard-denied even when tautology/emptyTest are warn
    const focusedPayload = JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'write_file',
        args: { Path: testFile, Content: 'test.only("focus", () => { expect(1).toBe(2); });\n' },
      },
    });
    const focusedOut = JSON.parse(evaluatePreEditResult(focusedPayload, { harness: 'antigravity' }).stdout);
    assert.equal(focusedOut.decision, 'deny');
    assert.match(focusedOut.reason, /\[pre-edit:test-integrity\]/);

    // Reverse: error mode must hard-deny both tautology and emptyTest
    baseCfg.testIntegrity.tautology = 'error';
    baseCfg.testIntegrity.emptyTest = 'error';
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify(baseCfg, null, 2));
    const errOut = JSON.parse(evaluatePreEditResult(warnPayload, { harness: 'antigravity' }).stdout);
    assert.equal(errOut.decision, 'deny', 'error mode must hard-deny tautology and emptyTest');
    assert.match(errOut.reason, /\[pre-edit:test-integrity\]/);
  });

  // 2. #16: Previous-line ignore directives for sync-io & no-undef work; 2-line gap or wrong rule still fail
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} },
      functionSize: { enabled: false },
      complexity: { enabled: false },
      patterns: [],
      deadExports: { enabled: false },
      thinShim: 'off',
      testIntegrity: false,
      antiGaming: { enabled: false },
      syncIo: { mode: 'error', scope: 'async', exclude: [], baseline: {} },
      noUndef: 'off',
    }, null, 2));

    // Positive: previous-line ignore exempts sync-io & sync-io-in-async
    fs.writeFileSync(path.join(repo, 'src', 'svc.mjs'), [
      'import fs from "node:fs";',
      'export async function load() {',
      '  // ratchet-ignore:sync-io',
      '  const a = fs.readFileSync("a.txt", "utf8");',
      '  // ratchet-ignore:sync-io-in-async',
      '  const b = fs.readFileSync("b.txt", "utf8");',
      '  return a + b;',
      '}',
    ].join('\n'));
    assert.equal(runCheck(repo, { readOnly: true }).ok, true);

    // Reverse: 2-line gap or wrong rule name must still be blocked
    fs.writeFileSync(path.join(repo, 'src', 'svc.mjs'), [
      'import fs from "node:fs";',
      'export async function load() {',
      '  // ratchet-ignore:sync-io',
      '  const pad = 1;',
      '  const a = fs.readFileSync("a.txt", "utf8");',
      '  // ratchet-ignore:no-undef',
      '  const b = fs.readFileSync("b.txt", "utf8");',
      '  return pad + a + b;',
      '}',
    ].join('\n'));
    const badSync = runCheck(repo, { readOnly: true });
    assert.equal(badSync.ok, false);
    assert.ok(badSync.errors.some(e => e.includes('[sync-io]') && e.includes('src/svc.mjs: 2 > baseline 0')));

    // no-undef with deterministic stub oxlint binary
    const stubBin = path.join(repo, 'stub-oxlint.mjs');
    fs.writeFileSync(stubBin, [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      'const files = process.argv.slice(2).filter(a => a.endsWith(".mjs"));',
      'const diagnostics = [];',
      'for (const f of files) {',
      '  const lines = fs.readFileSync(f, "utf8").split("\\n");',
      '  lines.forEach((l, i) => {',
      '    if (l.includes("missingSymbol()")) diagnostics.push({ filename: f, message: "missingSymbol is not defined", labels: [{ span: { line: i + 1 } }] });',
      '  });',
      '}',
      'process.stdout.write(JSON.stringify({ diagnostics }));',
    ].join('\n'), { mode: 0o755 });

    const nuFile = path.join(repo, 'src', 'nu.mjs');
    fs.writeFileSync(nuFile, [
      'export function ok() {',
      '  // ratchet-ignore:no-undef',
      '  return missingSymbol();',
      '}',
    ].join('\n'));
    const cfgNu = { roots: ['src'], ignore: [], noUndef: { mode: 'error', exclude: [], baseline: {} } };
    const mOk = measureNoUndef(repo, cfgNu, {
      walkSourceFiles: () => [nuFile],
      relPath: (r, f) => path.relative(r, f).split(path.sep).join('/'),
      readFileSafe: f => fs.readFileSync(f, 'utf8'),
      detectOxlintBin: () => stubBin,
      platform: 'linux',
    });
    assert.deepEqual(mOk.currentNoUndef, {}, 'previous-line no-undef ignore directive must exempt diagnostic');

    fs.writeFileSync(nuFile, [
      'export function bad() {',
      '  // ratchet-ignore:no-undef',
      '  const gap = 1;',
      '  const a = missingSymbol();',
      '  // ratchet-ignore:sync-io',
      '  const b = missingSymbol();',
      '  return gap + a + b;',
      '}',
    ].join('\n'));
    const mBad = measureNoUndef(repo, cfgNu, {
      walkSourceFiles: () => [nuFile],
      relPath: (r, f) => path.relative(r, f).split(path.sep).join('/'),
      readFileSafe: f => fs.readFileSync(f, 'utf8'),
      detectOxlintBin: () => stubBin,
      platform: 'linux',
    });
    assert.equal(mBad.currentNoUndef['src/nu.mjs'], 2, '2-line gap and mismatched rule must still report no-undef');
  });

  // 3. #17: Scoped runCheck (isCommitGate & changedRelSet) must NOT emit false cleared/cleaned tightenHints
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'See `src/missing-file.mjs` for details.\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), Array.from({ length: 160 }, (_, i) => `line ${i + 1}`).join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'legacy.mjs'), 'import fs from "node:fs";\nexport async function r() { return fs.readFileSync("x", "utf8"); }\n');
    fs.writeFileSync(path.join(repo, 'src', 'clean.mjs'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} },
      functionSize: { enabled: false },
      complexity: { enabled: false },
      patterns: [],
      deadExports: { enabled: false },
      thinShim: 'off',
      testIntegrity: false,
      antiGaming: { enabled: false },
      syncIo: { mode: 'error', scope: 'async', exclude: [], baseline: { 'src/legacy.mjs': 1 } },
      noUndef: { mode: 'error', exclude: [], baseline: { 'src/legacy.mjs': 1 } },
      docSync: {
        mode: 'error', maxAgentDocLines: 150, blockHandoff: true, checkScripts: false, checkPaths: true, exclude: [],
        baseline: { paths: { 'README.md': 1 }, scripts: {}, handoff: {}, bloat: { 'AGENTS.md': 160 } },
      },
    }, null, 2));

    // Scoped commit-gate touching only src/clean.mjs must not falsely clear README.md/AGENTS.md or clean src/legacy.mjs
    const commitScoped = runCheck(repo, {
      isCommitGate: true, changedOnly: true, changedRelSet: new Set(['src/clean.mjs']), readOnly: true,
    });
    assert.equal(commitScoped.ok, true, `unexpected errors: ${commitScoped.errors.join('; ')}`);
    assert.ok(!commitScoped.tightenHints.some(h => h.includes('README.md') || h.includes('AGENTS.md')),
      `unscanned docs must not emit cleared hints: ${commitScoped.tightenHints.join('; ')}`);
    assert.ok(!commitScoped.tightenHints.some(h => h.includes('src/legacy.mjs')),
      `unscanned baseline file must not emit cleaned hints: ${commitScoped.tightenHints.join('; ')}`);

    // Scoped changedRelSet with changedOnly: false (filterRelSet=null, deadExportFilterSet=Set) must not falsely clean syncIo/noUndef
    const partialChanged = runCheck(repo, {
      changedOnly: false, changedRelSet: new Set(['src/clean.mjs']), readOnly: true, includeMeasurement: true,
    });
    assert.equal(partialChanged.ok, true, `unexpected errors: ${partialChanged.errors.join('; ')}`);
    assert.ok(!partialChanged.tightenHints.some(h => h.includes('syncIo · src/legacy.mjs cleaned') || h.includes('noUndef · src/legacy.mjs cleaned')),
      `unscanned syncIo/noUndef baseline must not emit cleaned hints: ${partialChanged.tightenHints.join('; ')}`);

    // Deterministic noUndef check regardless of host oxlint availability: scoped changedRelSet must not clean unscanned noUndef baseline
    const simulatedNoUndefScoped = runCheck(repo, {
      changedOnly: false,
      changedRelSet: new Set(['src/clean.mjs']),
      readOnly: true,
      measurement: { ...partialChanged.measurement, noUndefSkippedReason: null, currentNoUndef: {}, noUndefDetails: {} },
    });
    assert.equal(simulatedNoUndefScoped.ok, true);
    assert.ok(!simulatedNoUndefScoped.tightenHints.some(h => h.includes('noUndef · src/legacy.mjs cleaned')),
      `unscanned noUndef baseline must not emit cleaned hint: ${simulatedNoUndefScoped.tightenHints.join('; ')}`);

    // Reverse: after real cleanup, full runCheck emits cleared/cleaned tightenHints
    fs.writeFileSync(path.join(repo, 'README.md'), 'See `src/clean.mjs` for details.\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Compact\n');
    fs.writeFileSync(path.join(repo, 'src', 'legacy.mjs'), 'export async function r() { return 1; }\n');
    const fullAfterClean = runCheck(repo, { readOnly: true, includeMeasurement: true });
    assert.equal(fullAfterClean.ok, true, `unexpected errors: ${fullAfterClean.errors.join('; ')}`);
    assert.ok(fullAfterClean.tightenHints.some(h => h.includes('doc-sync:path README.md cleared')));
    assert.ok(fullAfterClean.tightenHints.some(h => h.includes('doc-sync:bloat AGENTS.md cleared')));
    assert.ok(fullAfterClean.tightenHints.some(h => h.includes('syncIo · src/legacy.mjs cleaned')));
    const simulatedNoUndefFull = runCheck(repo, {
      readOnly: true,
      measurement: { ...fullAfterClean.measurement, noUndefSkippedReason: null, currentNoUndef: {}, noUndefDetails: {} },
    });
    assert.ok(simulatedNoUndefFull.tightenHints.some(h => h.includes('noUndef · src/legacy.mjs cleaned')));
  });
});

test('Contract 44: opt-in hardcoding.numericSpread detects cross-file magic numbers with whitelist, const reuse hint & Stop Hook skip', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c43-'));
  try {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // 3 business files repeating 10.5 (10.50 normalized) + 1 const def + 2 raw uses of 0.055
    // Plus noise that must NOT trigger: trivial numbers (0/1/2/100/0.5), UI opacity/padding, strings/comments
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), [
      'export const MIN_FEE = 0.055;',
      'export function feeA(n: number) {',
      '  if (n < 10.5 || n > 100 || n === 0 || n === 1) return 0.5;',
      '  return n * 2;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), [
      'export function feeB(n: number) {',
      '  // comment 17.75 should be ignored',
      '  const label = "17.75";',
      '  void label;',
      '  if (n >= 10.50) return n - 0.055;',
      '  if (n > 100) return 0.5;',
      '  return 2;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), [
      'export function feeC(n: number) {',
      '  const opacity = 0.37;',
      '  const padding = 17;',
      '  void opacity; void padding;',
      '  if (n > 10.5 && n < 100) return Math.max(n, 0.055);',
      '  return 0.5;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'view.tsx'), [
      'export function View(n: number) {',
      '  const x = n > 17.75 ? 17.75 : 0;',
      '  return x;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'd.ts'), 'export const d = (n: number) => (n > 100 ? 0.5 : 17.75);\n');
    fs.writeFileSync(path.join(repo, 'src', 'e.ts'), 'export const e = (n: number) => (n > 17 ? 17.75 : 0.37);\n');

    const writeCfg = hc => {
      const cfg = {
        version: 1,
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        patterns: [],
        hardcoding: hc,
      };
      fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    };

    // 1. Default (no numericSpread) stays completely off
    writeCfg({ mode: 'error' });
    const offRes = runCheck(repo, { readOnly: true });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.warnings.some(w => w.includes('[numeric-spread]')), false);

    // 2. mode='error' + numericSpread='warn' emits warnings for 10.5 (3f) & 0.055 (2 raw uses + MIN_FEE) without false positives
    writeCfg({ mode: 'error', numericSpread: 'warn', minNumericFiles: 3 });
    const warnRes = runCheck(repo, { readOnly: true });
    assert.equal(warnRes.ok, true);
    assert.ok(warnRes.warnings.some(w => w.includes('[numeric-spread]') && w.includes("'10.5'") && w.includes('3f:')));
    assert.ok(warnRes.warnings.some(w => w.includes('[numeric-spread]') && w.includes("'0.055'") && w.includes('reuse MIN_FEE')));
    assert.equal(warnRes.warnings.some(w => w.includes("'100'") || w.includes("'0.5'") || w.includes("'17'") || w.includes("'0.37'")), false);
    assert.equal(warnRes.warnings.some(w => w.includes("'17.75'")), false, 'only 2 non-UI files use 17.75 (< minNumericFiles=3)');

    // 3. numericSpread='error' blocks, respects ignoreNumbers whitelist, and skips in Stop Hook
    writeCfg({ mode: 'error', numericSpread: 'error', minNumericFiles: 3 });
    const errRes = runCheck(repo, { readOnly: true });
    assert.equal(errRes.ok, false);
    assert.ok(errRes.errors.some(e => e.includes('[numeric-spread]') && e.includes("'10.5'")));
    assert.ok(errRes.errors.some(e => e.includes('[numeric-spread]') && e.includes("'0.055'") && e.includes('MIN_FEE')));

    const stopRes = runCheck(repo, {
      readOnly: true,
      changedOnly: true,
      changedRelSet: new Set(['src/a.ts']),
      isHook: true,
      isCommitGate: false,
      isPreEdit: false,
    });
    assert.equal(stopRes.ok, true, `Stop Hook must skip numericSpread, got: ${stopRes.errors.join('; ')}`);

    writeCfg({ mode: 'error', numericSpread: 'error', minNumericFiles: 3, ignoreNumbers: ['10.5', '0.055'] });
    assert.equal(runCheck(repo, { readOnly: true }).ok, true);

    // 4. Schema Crash Early & config-diff anti-relaxation
    assert.throws(() => parseRatchetConfig({ version: 1, roots: ['src'], hardcoding: { numericSpread: 'invalid' } }), /numericSpread/);
    assert.throws(() => parseRatchetConfig({ version: 1, roots: ['src'], hardcoding: { minNumericFiles: 1 } }), /minNumericFiles/);
    const diffRelax = classifyRatchetConfigEdit(
      JSON.stringify({ version: 1, hardcoding: { mode: 'error', numericSpread: 'error' } }),
      JSON.stringify({ version: 1, hardcoding: { mode: 'error', numericSpread: 'warn' } })
    );
    assert.equal(diffRelax.allow, false);
    assert.ok(diffRelax.relaxations.some(r => r.includes('hardcoding.numericSpread')));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Contract 44b: numericSpread handles underscore separators, sign separation, same-file constDef & Stop Hook skip', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-c44b-'));
  try {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    // P1 #2: underscore separator parity between full scan and changedOnly incremental scan
    fs.writeFileSync(path.join(repo, 'src', 'num_a.ts'), 'export const na = (x: number) => (x > 100000 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'num_b.ts'), 'export const nb = (x: number) => (x > 100_000 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'num_c.ts'), 'export const nc = (x: number) => (x > 100_000 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'num_d.ts'), 'export const nd = (x: number) => (x > 10500.5 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'num_e.ts'), 'export const ne = (x: number) => (x > 10_500.5 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'num_f.ts'), 'export const nf = (x: number) => (x > 10_500.50 ? 1 : 0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'unrelated.ts'), 'export const ok = (x: number) => x + 1;\n');

    // P1 #3a: sign separation (MIN_TEMP = -47 must NOT collide with +47; negative trivial numbers ignored)
    fs.writeFileSync(path.join(repo, 'src', 'neg_def.ts'), 'export const MIN_TEMP = -47;\n');
    fs.writeFileSync(path.join(repo, 'src', 'neg_u1.ts'), 'export const nu1 = (x: number) => (x < -47 ? -1 : -100);\n');
    fs.writeFileSync(path.join(repo, 'src', 'neg_u2.ts'), 'export const nu2 = (x: number) => (x === -47 ? -0.5 : -0);\n');
    fs.writeFileSync(path.join(repo, 'src', 'triv_n.ts'), 'export const tn = (x: number) => (x < -1 || x < -100 ? -0.5 : -0);\n');

    // P1 #3b: same-file constDef + raw usage retains constName (and binary minus does NOT negate)
    fs.writeFileSync(path.join(repo, 'src', 'same1.ts'), [
      'export const MAX_RETRIES_LIMIT = 47;',
      'export const check1 = (x: number) => x > 47;',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'same2.ts'), 'export const check2 = (x: number) => x - 47 > 0;\n');

    // Also keep an env/url file pair to verify non-numeric pre-filter and Stop Hook blocking stay intact
    fs.writeFileSync(path.join(repo, 'src', 'env1.ts'), 'export const e1 = () => process.env.CUSTOM_FLAG_XYZ;\n');
    fs.writeFileSync(path.join(repo, 'src', 'env2.ts'), 'export const e2 = () => process.env.CUSTOM_FLAG_XYZ;\n');

    const writeCfg = hc => {
      fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify({
        version: 1,
        roots: ['src'],
        extensions: ['.ts'],
        patterns: [],
        hardcoding: hc,
      }, null, 2)}\n`);
    };

    writeCfg({ mode: 'error', numericSpread: 'error', minNumericFiles: 3 });

    // Full scan checks
    const full = runCheck(repo, { readOnly: true });
    assert.equal(full.ok, false);
    assert.ok(full.errors.some(e => e.includes("'100000'") && e.includes('3 files')));
    assert.ok(full.errors.some(e => e.includes("'10500.5'") && e.includes('3 files')));
    assert.ok(full.errors.some(e => e.includes("'-47'") && e.includes('MIN_TEMP')));
    assert.ok(full.errors.some(e => e.includes("'47'") && e.includes('MAX_RETRIES_LIMIT')));
    assert.ok(!full.errors.some(e => e.includes("'47'") && e.includes('MIN_TEMP')), 'negative constDef must not collide with +47');
    assert.ok(!full.errors.some(e => e.includes("'-1'") || e.includes("'-100'") || e.includes("'-0.5'") || e.includes("'0'")));

    // Incremental scan parity for underscore separators (changedOnly = src/num_a.ts, src/num_d.ts)
    const inc = runCheck(repo, {
      readOnly: true,
      changedOnly: true,
      changedRelSet: new Set(['src/num_a.ts', 'src/num_d.ts']),
    });
    assert.equal(inc.ok, false);
    assert.ok(inc.errors.some(e => e.includes("'100000'") && e.includes('3 files')), `inc errors: ${inc.errors.join('; ')}`);
    assert.ok(inc.errors.some(e => e.includes("'10500.5'") && e.includes('3 files')), `inc errors: ${inc.errors.join('; ')}`);
    assert.equal(inc.errors.some(e => e.includes('unrelated.ts')), false);

    // P1 #4a: mode='warn', numericSpread='error' + Stop Hook (skipWarnings) must NOT walk files or error
    let walkCalls = 0;
    const stopWalkRes = measureHardcoding(repo, {
      roots: ['src'],
      extensions: ['.ts'],
      hardcoding: { mode: 'warn', numericSpread: 'error', minNumericFiles: 3 },
    }, {
      walkSourceFiles: () => { walkCalls++; return []; },
      relPath: (_r, f) => f,
      isStopHook: true,
      skipWarnings: true,
      lexCache: new Map(),
    });
    assert.equal(walkCalls, 0);
    assert.deepEqual(stopWalkRes.currentHardcodingSpread, {});
    assert.equal(stopWalkRes.skippedNumeric, true);

    // P1 #4b: baseline.spread['num:999'] must NOT emit tightenHints in Stop Hook with scopeSet=null,
    // while CLI DOES emit tightenHints and Stop Hook still blocks env-spread
    writeCfg({
      mode: 'error',
      numericSpread: 'error',
      minNumericFiles: 3,
      baseline: { files: {}, spread: { 'num:999': 3 } },
    });
    const stopFull = runCheck(repo, {
      readOnly: true,
      changedOnly: false,
      isHook: true,
      isCommitGate: false,
      isPreEdit: false,
    });
    assert.equal(stopFull.ok, false);
    assert.ok(stopFull.errors.some(e => e.includes('[env-spread]') && e.includes('CUSTOM_FLAG_XYZ')));
    assert.equal(stopFull.errors.some(e => e.includes('[numeric-spread]')), false);
    assert.equal(stopFull.tightenHints.some(h => h.includes('num:999')), false);

    const cliFull = runCheck(repo, { readOnly: true, changedOnly: false });
    assert.ok(cliFull.tightenHints.some(h => h.includes('hardcoding-spread num:999 consolidated to single source (baseline 3)')));

    // Verify MIN_TEMP (-47) does NOT collide with two +47 raw uses when same1 has no MAX_RETRIES_LIMIT
    fs.writeFileSync(path.join(repo, 'src', 'same1.ts'), 'export const check1 = (x: number) => x > 47;\n');
    const noCollision = runCheck(repo, { readOnly: true });
    assert.equal(noCollision.errors.some(e => e.includes("'47'")), false);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('commit.hardCutoverReminder enforces boolean schema and anti-gaming config-diff', () => {
  // Positive: non-boolean values rejected by parseRatchetConfig
  for (const badVal of ['off', 0, 1, null]) {
    assert.throws(
      () => parseRatchetConfig({ version: 1, commit: { hardCutoverReminder: badVal } }),
      err => err?.code === 'VALIDATION_ERROR' && /hardCutoverReminder/.test(err.message),
      `expected VALIDATION_ERROR for ${JSON.stringify(badVal)}`
    );
  }

  // Negative: boolean true/false accepted
  assert.equal(parseRatchetConfig({ version: 1, commit: { hardCutoverReminder: true } }).commit.hardCutoverReminder, true);
  assert.equal(parseRatchetConfig({ version: 1, commit: { hardCutoverReminder: false } }).commit.hardCutoverReminder, false);

  // Positive: disabling from default/true -> false or non-boolean blocked by classifyRatchetConfigEdit
  for (const [oldCommit, newCommit] of [
    [{ mode: 'strict' }, { mode: 'strict', hardCutoverReminder: false }],
    [{ mode: 'strict', hardCutoverReminder: true }, { mode: 'strict', hardCutoverReminder: false }],
    [{ mode: 'strict', hardCutoverReminder: true }, { mode: 'strict', hardCutoverReminder: 'off' }],
  ]) {
    const res = classifyRatchetConfigEdit(
      JSON.stringify({ version: 1, commit: oldCommit }),
      JSON.stringify({ version: 1, commit: newCommit })
    );
    assert.equal(res.allow, false);
    assert.ok(res.relaxations.some(r => r.includes('commit.hardCutoverReminder')));
  }

  // Negative: keeping false unchanged, tightening false -> true / default, or explicitly setting default -> true allowed
  for (const [oldCommit, newCommit] of [
    [{ mode: 'strict', hardCutoverReminder: false }, { mode: 'strict', hardCutoverReminder: false }],
    [{ mode: 'strict', hardCutoverReminder: false }, { mode: 'strict', hardCutoverReminder: true }],
    [{ mode: 'strict', hardCutoverReminder: false }, { mode: 'strict' }],
    [{ mode: 'strict' }, { mode: 'strict', hardCutoverReminder: true }],
  ]) {
    const res = classifyRatchetConfigEdit(
      JSON.stringify({ version: 1, commit: oldCommit }),
      JSON.stringify({ version: 1, commit: newCommit })
    );
    assert.equal(res.allow, true, `expected allow for ${JSON.stringify(oldCommit)} -> ${JSON.stringify(newCommit)}: ${res.relaxations.join('; ')}`);
  }
});
