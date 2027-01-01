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

    // 4. Unapproved inline hardcoding ignore directive added in the same edit must NOT clear hardcoding deny,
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
    const inlineChk = runCheck(repo, { readOnly: true });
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

    // Legacy Gen-14 repo auto-upgrades cleanly without requiring commit.modules calibration
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({ version: 1, engineGen: 14, roots: ['src'], patterns: [] }, null, 2)
    );
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n');
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "init"', { cwd: repo, stdio: 'ignore' });

    const up = evolveRepoConfig(repo);
    assert.equal(up.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(up.commit.mode, 'strict');
    assert.equal(up.commit.modules, undefined);
    assert.ok(!runCheck(repo).warnings.some(w => w.includes('[commit-calibration]')));

    const cfgObj = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    execSync('git add .ratchet.json && git -c user.name="t" -c user.email="t@t" commit -m "chore(ratchet): upgrade config"', {
      cwd: repo, stdio: 'ignore',
    });

    // Dirty work across ordinary code + test stays in 1 vertical-slice batch, while Tier C governance splits out
    fs.writeFileSync(path.join(repo, 'src/platform/config.mjs'), 'export const X = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/projects/perp-arb/exec.mjs'), 'export const run = () => 2;\n');
    fs.writeFileSync(path.join(repo, 'test/perp-arb-exec.test.mjs'), 'export const t = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/admin/auth.mjs'), 'export const auth = () => false;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents v2\n');

    const plan = buildCommitPlanForRepo(repo);
    assert.equal(plan.batchCount, 2);
    const sliceBatch = plan.batches.find(b => !b.isolatedClass);
    const govBatch = plan.batches.find(b => b.isolatedClass === 'referee');
    assert.ok(sliceBatch.files.includes('src/projects/perp-arb/exec.mjs'));
    assert.ok(sliceBatch.files.includes('test/perp-arb-exec.test.mjs'));
    assert.ok(sliceBatch.files.includes('src/platform/config.mjs'));
    assert.ok(govBatch.files.includes('AGENTS.md'));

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

    // Bulk add across code + Tier C governance file is denied
    const bulkRes = runShellPre('git add -A && git commit -m "fix: update everything"', 'claude');
    assert.equal(bulkRes.permissionDecision, 'deny');
    assert.match(bulkRes.permissionDecisionReason, /\[commit:bulk-add\]/);

    // Mixing ordinary code with Tier C governance file is denied
    const mixedTierCRes = runShellPre(
      'git add src/platform/config.mjs AGENTS.md && git commit -m "fix: mix code and governance" -m "Why: test\nChanges: two\nVerified: ok"'
    );
    assert.equal(mixedTierCRes.decision, 'deny');
    assert.match(mixedTierCRes.reason, /\[commit:mixed-modules\]/);

    // Vertical slice across platform + admin is allowed cleanly (scope optional)
    const verticalSliceRes = runShellPre(
      'git add src/platform/config.mjs src/admin/auth.mjs && git commit -m "fix: align config and auth guard" -m "Why: vertical slice\nChanges: config + auth\nVerified: ok"'
    );
    assert.equal(verticalSliceRes.decision, 'allow', `expected vertical slice allowed, got ${JSON.stringify(verticalSliceRes)}`);

    fs.writeFileSync(path.join(repo, 'src/platform/extra.mjs'), 'export const Y = 1;\n');
    const missingBodyRes = runShellPre('git add src/platform/config.mjs src/platform/extra.mjs && git commit -m "harden(platform): tweak config"');
    assert.equal(missingBodyRes.decision, 'deny');
    assert.match(missingBodyRes.reason, /\[commit:msg\]/);

    const goodSingleRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update default config value" -m "Why: tighten config; keep parity && safety\nChanges: update X\nVerified: npm test"'
    );
    assert.equal(goodSingleRes.decision, 'allow');
    assert.equal(runShellPre('git commit -m "Revert \\"bad commit\\""').decision, 'allow');

    // Chained multi-commit atomic transactions in one shell call are allowed when each batch is clean & valid
    const goodChainRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update config X" -m "Why: clean\nChanges: X\nVerified: ok" && ' +
      'git add AGENTS.md && git commit -m "chore(ratchet): update agents doc" -m "Why: governance\nChanges: AGENTS\nVerified: ok"'
    );
    assert.equal(goodChainRes.decision, 'allow', `expected chained atomic commits allowed, got ${JSON.stringify(goodChainRes)}`);

    const badChainRes = runShellPre(
      'git add src/platform/config.mjs && git commit -m "harden(platform): update config X" -m "Why: clean\nChanges: X\nVerified: ok" && ' +
      'git add src/admin/auth.mjs AGENTS.md && git commit -m "harden: mixed second commit" -m "Why: clean\nChanges: two\nVerified: ok"'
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

    // Real Git hooks (pre-commit + commit-msg) enforce Tier C isolation, quality, and message rules end-to-end
    const cliBin = fileURLToPath(new URL('../bin/code-ratchet.mjs', import.meta.url));
    installGitHook(repo, { binPath: cliBin });
    execSync('git add src/platform/config.mjs AGENTS.md', { cwd: repo, stdio: 'ignore' });
    assert.throws(
      () => execSync('git -c user.name="t" -c user.email="t@t" commit -m "fix: mixed with governance"', { cwd: repo, stdio: 'pipe' }),
      err => /\[commit:mixed-modules\]/.test(String(err.stderr ?? ''))
    );

    execSync('git reset && git add src/platform/config.mjs', { cwd: repo, stdio: 'ignore' });
    assert.throws(
      () => execSync('git -c user.name="t" -c user.email="t@t" commit -m "wip"', { cwd: repo, stdio: 'pipe' }),
      err => /\[commit:msg\]/.test(String(err.stderr ?? ''))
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
      'git add src/platform/config.mjs AGENTS.md\ngit commit --no-verify -m "wip"',
      'git -c core.hooksPath=/dev/null commit --no-verify -m "wip"',
      'git -c core.hooksPath=/dev/null commit -m "fix(admin): hooksPath only" -m "Why: a\nChanges: b\nVerified: c"',
      'GIT_CONFIG_PARAMETERS="core.hooksPath=/dev/null" git commit -m "fix(admin): env hooksPath" -m "Why: a\nChanges: b\nVerified: c"',
      'git add AGENTS.md && git commit --amend -m "fix: amend governance over platform HEAD" -m "Why: x\nChanges: y\nVerified: z"',
      'git commit -nm "wip"',
      'git commit -nm"wip!"',
      'git commit -m"bad msg"',
      'git commit -am "fix: bulk all including dirty AGENTS.md" -m "Why: x\nChanges: y\nVerified: z"',
      'git commit -anm "wip"',
      'git commit -anm"bad msg"',
      'git add ./ && git commit -m "fix: bulk ./ with governance" -m "Why: x\nChanges: y\nVerified: z"',
      'git add -u && git commit -m "fix: bulk -u with governance" -m "Why: x\nChanges: y\nVerified: z"',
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
      "git add src/admin/auth.mjs AGENTS.md && git commit -m $'harden: mix governance\\n\\nWhy: a\\nChanges: b\\nVerified: c'",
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

    execSync('git add src/platform/config.mjs AGENTS.md', { cwd: repo, stdio: 'ignore' });
    assert.equal(runShellPre('echo git commit').decision, 'allow');
    execSync('git reset', { cwd: repo, stdio: 'ignore' });

    // Multi-domain code + cross-cutting integration test commits together as one vertical slice
    fs.writeFileSync(
      path.join(repo, 'test/admin-and-platform.test.mjs'),
      "import { auth } from '../src/admin/auth.mjs';\nimport { X } from '../src/platform/config.mjs';\nvoid [auth, X];\n"
    );
    const sliceWithTest = runShellPre(
      'git add src/admin/auth.mjs test/admin-and-platform.test.mjs && git commit -m "fix: update auth and integration test" -m "Why: vertical slice\nChanges: auth + test\nVerified: ok"'
    );
    assert.equal(sliceWithTest.decision, 'allow', `expected code + cross-domain test slice allowed, got ${JSON.stringify(sliceWithTest)}`);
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

    // Stop check fails on unapproved sync I/O regression in async body, allows inline sync-io ignore, and auto-tightens on fix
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
    //    prompts ask on new HTML ignore directives in .md, and allows doc-first edits (enforced at Stop/check)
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
    // while inline code ignore mentions in docs stay cleanly allowed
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

  // 3. Cut #6b: slim detected-language init omits non-present languages; empty repo falls back to all 4 core languages
  withTempDir(jsOnly => {
    fs.mkdirSync(path.join(jsOnly, 'src'), { recursive: true });
    fs.writeFileSync(path.join(jsOnly, 'src', 'app.js'), 'export const ok = 1;\n');
    const { config } = initConfig(jsOnly);
    assert.ok(config.extensions.includes('.js') && config.extensions.includes('.ts'));
    for (const ext of ['.rs', '.go', '.py', '.cpp']) assert.ok(!config.extensions.includes(ext), `JS-only repo must omit ${ext}`);
    for (const ex of ['_tests.rs', '_test.py']) assert.ok(!config.fileSize.exclude.includes(ex), `JS-only repo must omit ${ex}`);
    const longLine = config.patterns.find(p => p.id === 'long-line');
    assert.equal(longLine?.stopAtPattern, undefined, 'JS-only repo must omit Rust cfg(test) stopAtPattern');
  });

  withTempDir(empty => {
    const { config } = initConfig(empty);
    for (const ext of ['.ts', '.py', '.rs', '.cpp']) {
      assert.ok(config.extensions.includes(ext), `empty repo fallback must include ${ext}`);
    }
    assert.ok(!config.extensions.includes('.go'), 'empty repo fallback must omit dropped .go');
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

test('boyScout.exclude validates schema and exempts vendored paths from step-down without weakening hard caps', () => {
  // 1. Schema validation: reject non-array or non-string exclude entries; accept string[]
  assert.throws(
    () => parseRatchetConfig({ version: 1, boyScout: { exclude: 'src/vps_kit/**' } }),
    /boyScout\.exclude/
  );
  assert.throws(
    () => parseRatchetConfig({ version: 1, boyScout: { exclude: [123] } }),
    /boyScout\.exclude/
  );
  const valid = parseRatchetConfig({ version: 1, boyScout: { exclude: ['src/vps_kit/**'] } });
  assert.deepEqual(valid.boyScout.exclude, ['src/vps_kit/**']);

  // 2. Runtime behavior across function-size, complexity, hardcoding-file, and hardcoding-spread
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-boyscout-exclude-'));
  const git = (dir, args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  try {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'vps_kit'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');

    const makeComplexFn = (name, extraBranches = 0, padLines = 0) => {
      const branches = Array.from({ length: 12 + extraBranches }, (_, i) => `  if (x === ${i}) return ${i};`);
      const pad = Array.from({ length: padLines }, (_, i) => `  const p${i} = ${i}; void p${i};`);
      return [`export function ${name}(x: number) {`, ...branches, ...pad, '  return -1;', '}', ''].join('\n');
    };

    const vendorFile = path.join(repo, 'src', 'vps_kit', 'lib.ts');
    const appFile = path.join(repo, 'src', 'app.ts');
    const vendorHard = path.join(repo, 'src', 'vps_kit', 'hc.ts');
    const appHard = path.join(repo, 'src', 'app_hc.ts');
    fs.writeFileSync(vendorFile, makeComplexFn('vendoredHeavy', 0, 12));
    fs.writeFileSync(appFile, makeComplexFn('appHeavy', 0, 12));
    fs.writeFileSync(vendorHard, "export const u = 'http://localhost:4100';\nexport const s = process.env.SHARED_API_KEY;\n");
    fs.writeFileSync(appHard, 'export const s = process.env.SHARED_API_KEY;\n');

    git(repo, ['init']);
    git(repo, ['config', 'user.email', 't@t.local']);
    git(repo, ['config', 'user.name', 'T']);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.functionSize.defaultMaxLines = 20;
    cfg.functionSize.maxLines = {
      'src/vps_kit/lib.ts::vendoredHeavy': 30,
      'src/app.ts::appHeavy': 30,
    };
    cfg.complexity.defaultMaxScore = 8;
    cfg.complexity.maxScores = {
      'src/vps_kit/lib.ts::vendoredHeavy': 13,
      'src/app.ts::appHeavy': 13,
    };
    cfg.boyScout = { enabled: true, exclude: ['src/vps_kit/**'] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'baseline with vendored and app legacy debt']);

    // Positive: touching excluded vendored files (>10% body lines & debt line) skips boy-scout errors & warnings
    const editSixPadLines = text => text
      .replace('const p0 = 0; void p0;', 'const p0 = 100; void p0;')
      .replace('const p1 = 1; void p1;', 'const p1 = 101; void p1;')
      .replace('const p2 = 2; void p2;', 'const p2 = 102; void p2;')
      .replace('const p3 = 3; void p3;', 'const p3 = 103; void p3;')
      .replace('const p4 = 4; void p4;', 'const p4 = 104; void p4;')
      .replace('const p5 = 5; void p5;', 'const p5 = 105; void p5;');
    fs.writeFileSync(vendorFile, editSixPadLines(makeComplexFn('vendoredHeavy', 0, 12)));
    fs.writeFileSync(vendorHard, "export const u = 'http://localhost:4101';\nexport const s = String(process.env.SHARED_API_KEY);\n");
    const vendorTouch = runCheck(repo, { changedOnly: true });
    assert.equal(vendorTouch.ok, true, `excluded vendor touch must not trigger boy-scout: ${vendorTouch.errors.join('; ')}`);
    assert.equal(vendorTouch.warnings.some(w => /\[boy-scout/.test(w) && w.includes('src/vps_kit/')), false);

    // Negative A: excluded vendor file exceeding hard watermark still hard-fails function-size / complexity / hardcoding
    fs.writeFileSync(vendorFile, makeComplexFn('vendoredHeavy', 10, 20));
    fs.writeFileSync(vendorHard, "export const u = 'http://localhost:4101';\nexport const u2 = 'http://localhost:4102';\nexport const s = process.env.SHARED_API_KEY;\n");
    const vendorCapHit = runCheck(repo, { changedOnly: true });
    assert.equal(vendorCapHit.ok, false);
    assert.ok(vendorCapHit.errors.some(e => e.includes('[function-size] src/vps_kit/lib.ts::vendoredHeavy')));
    assert.ok(vendorCapHit.errors.some(e => e.includes('[complexity] src/vps_kit/lib.ts::vendoredHeavy')));
    assert.ok(vendorCapHit.errors.some(e => e.includes('[hardcoding] src/vps_kit/hc.ts')));

    // Restore vendor files cleanly
    fs.writeFileSync(vendorFile, makeComplexFn('vendoredHeavy', 0, 12));
    fs.writeFileSync(vendorHard, "export const u = 'http://localhost:4100';\nexport const s = process.env.SHARED_API_KEY;\n");

    // Negative B: non-excluded app files still trigger boy-scout function-size, complexity, and shared hardcoding spread
    // Change >10% of body lines so small zero-delta downgrade does not apply
    fs.writeFileSync(appFile, editSixPadLines(makeComplexFn('appHeavy', 0, 12)));
    fs.writeFileSync(appHard, 'export const s = String(process.env.SHARED_API_KEY);\n');
    const appTouch = runCheck(repo, { changedOnly: true });
    assert.equal(appTouch.ok, false);
    assert.ok(appTouch.errors.some(e => e.includes('[boy-scout:function-size] src/app.ts::appHeavy')), `got: ${appTouch.errors.join('; ')}`);
    assert.ok(appTouch.errors.some(e => e.includes('[boy-scout:complexity] src/app.ts::appHeavy')), `got: ${appTouch.errors.join('; ')}`);
    assert.ok(appTouch.errors.some(e => e.includes('[boy-scout:hardcoding] src/app_hc.ts')), `got: ${appTouch.errors.join('; ')}`);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
