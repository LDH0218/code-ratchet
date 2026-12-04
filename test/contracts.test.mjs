import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CURRENT_ENGINE_GEN,
  initConfig,
  measureFunctionComplexity,
  parseFileDirectives,
  parseRatchetConfig,
  reconcileBudgets,
  runCheck,
  scanFunctions,
  tightenConfig,
  updateConfig,
  upgradeConfig,
} from '../src/core.mjs';
import {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  evaluateHookResult,
  formatAllowResult,
  formatBlockResult,
  shouldBypassHook,
} from '../src/hook.mjs';
import { parseArgs, validateCommandArgs } from '../bin/code-ratchet.mjs';
import { readRepoStats } from '../src/stats.mjs';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');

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

    // Attack 3: string spoofing ratchet-max-fn-lines above mega function (>160 default cap)
    const mega = Array.from({ length: 170 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(
      path.join(root, 'src', 'a.ts'),
      `const fake = "ratchet-max-fn-lines: 999";\nexport function mega() {\n${mega}\n  return v0;\n}\n`
    );
    const megaRes = runCheck(root);
    assert.equal(megaRes.ok, false);
    assert.ok(megaRes.errors.some(e => e.includes('[function-size] src/a.ts::mega')));
  });
});

test('Contract 3: reconcileBudgets unified policy & tightenConfig vs updateConfig separation', () => {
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

  // Public tightenConfig vs updateConfig must be distinct and non-boolean
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export const x = 1;\n');
    initConfig(root);
    fs.writeFileSync(path.join(root, 'src', 'x.ts'), 'export const x: any = 1;\n');
    tightenConfig(root);
    assert.equal(runCheck(root).ok, false, 'tightenConfig must never raise baseline');
    updateConfig(root);
    assert.equal(runCheck(root).ok, true, 'updateConfig explicitly re-measures baseline');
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
    '              if (item.valid) { console.log(item); }',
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
  assert.ok(deepScore.score > 20 && deepScore.maxNesting >= 5, `Deep nesting must exceed 20 (got ${JSON.stringify(deepScore)})`);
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

    // Human blessing via updateConfig authorizes the directive
    updateConfig(root);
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
      name: 'export referenced only by tests/ (outside config.roots) passes',
      files: {
        'src/math.ts': 'export function calcBonus(x: number) { return x * 2; }\n',
        'tests/math.test.ts': "import { calcBonus } from '../src/math';\nconsole.log(calcBonus(2));\n",
      },
      expectBlock: false,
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
      name: 'local-only export warns in default dead-only mode without blocking',
      files: {
        'src/local.ts': 'export function localHelper() { return 1; }\nexport function liveEntry() { return localHelper(); }\n',
        'src/main.ts': "import { liveEntry } from './local';\nliveEntry();\n",
      },
      expectBlock: false,
      expectWarning: /\[yellow-zone\] \[dead-exports\] src\/local\.ts:1 'localHelper'/,
    },
    {
      name: 'local-only export hard-blocked in strict mode',
      files: {
        'src/local.ts': 'export function localHelper() { return 1; }\nexport function liveEntry() { return localHelper(); }\n',
        'src/main.ts': "import { liveEntry } from './local';\nliveEntry();\n",
      },
      deadMode: 'strict',
      expectBlock: true,
      expectError: /\[dead-exports\] src\/local\.ts:1 'localHelper'/,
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

      const hookRes = evaluateHookResult(
        JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
        { harness: 'claude' }
      );
      if (tc.expectBlock) {
        assert.ok(hookRes.stdout.trim().length > 0, `${tc.name}: expected Stop hook to block`);
        const parsed = JSON.parse(hookRes.stdout);
        assert.equal(parsed.decision, 'block', tc.name);
        assert.match(parsed.reason, tc.expectError, tc.name);
      } else {
        assert.equal(hookRes.stdout, '', `${tc.name}: expected Stop hook allow, got ${hookRes.stdout}`);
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

    const up = upgradeConfig(repo);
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
    const up = upgradeConfig(repo);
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

    // Copying & renaming fnA -> fnB is hard-blocked passively in Stop hook & creates .git/code-ratchet.cache.json
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), `${fnB}\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'use.ts'),
      "import { computeOrderDigest } from './a';\nimport { summarizeCartLedger } from './b';\ncomputeOrderDigest([]); summarizeCartLedger([]);\n"
    );
    const hookBlock = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    const parsedHook = JSON.parse(hookBlock.stdout);
    assert.equal(parsedHook.decision, 'block');
    assert.match(parsedHook.reason, /\[duplicate-code\].*computeOrderDigest.*summarizeCartLedger/);
    assert.ok(!parsedHook.reason.includes('rust-only-gate'), 'extensions:[".rs"] extraCheck must be skipped on .ts edits');
    assert.ok(fs.existsSync(path.join(repo, '.git', 'code-ratchet.cache.json')), 'Expected warm .git cache file');

    // Warn mode emits yellow-zone warning without failing check
    cfg.duplicateCode = 'warn';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const warnRes = runCheck(repo, { skipExtraChecks: true });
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
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function oldUnused() { return 1; }\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Trigger a Stop-hook block via newly added dead export
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export function oldUnused() { return 1; }\nexport function newlyDead() { return 2; }\n');
    const blocked = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(JSON.parse(blocked.stdout).decision, 'block');

    const afterBlock = readRepoStats(repo);
    assert.equal(afterBlock.runs.hook, 1);
    assert.equal(afterBlock.hookBlocked, 1);
    assert.equal(afterBlock.totalViolationsCaught, 1);
    assert.equal(afterBlock.byRule['dead-exports'], 1);
    assert.equal(afterBlock.recent[0].kind, 'blocked');

    // Clean both new + legacy dead exports -> Stop hook passes and auto-tightens baseline
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'const cleaned = 1;\nexport default cleaned;\n');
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

    // status --repo-only --json and text output both surface local activity & auto-guardrails
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only', '--json'], { encoding: 'utf8' })
    );
    assert.equal(statusJson.stats.hookBlocked, 1);
    assert.equal(statusJson.stats.autoTightens, 1);

    const statusText = execFileSync(process.execPath, [CLI_PATH, 'status', repo, '--repo-only'], { encoding: 'utf8' });
    assert.match(statusText, /Auto-guardrails : autoUpgrade=on .* autoTighten=on/);
    assert.match(statusText, /Local activity/);
    assert.match(statusText, /1 blocked/);
    assert.match(statusText, /1 auto-tighten/);
  });
});
