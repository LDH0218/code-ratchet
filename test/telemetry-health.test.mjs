import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { approveConfig, initConfig } from '../src/core.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';
import { collectFleetDiagnostics } from '../src/telemetry/fleet.mjs';
import { formatFleetDiagnosticsReport } from '../src/telemetry/fleet-format.mjs';
import {
  buildFleetScorecard,
  classifyApproveChanges,
  collectPrecisionAnomalies,
  extractBaselineCountsFromConfig,
  extractPatternBaselineCountsFromConfig,
  formatFleetScorecardLines,
} from '../src/telemetry/fleet-scorecard.mjs';
import { toCanonicalChangeRule } from '../src/telemetry/stats-outcomes.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { installHarness } from '../src/hooks/installer.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';
import { recordSessionTouch } from '../src/hooks/sessions.mjs';
import {
  formatRepoStatsLines, readGlobalInternalErrors, readRepoStats, recordInternalError, recordRunStats, registerKnownRepo,
} from '../src/telemetry/stats.mjs';
import { summarizeCausalTelemetry } from '../src/telemetry/stats-causal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STOP_HOOK = path.join(ROOT, 'scripts', 'stop-hook.mjs');
const PRE_EDIT_HOOK = path.join(ROOT, 'scripts', 'pre-edit-hook.mjs');

async function withTempDir(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-health-'));
  try {
    return await fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
}

test('internalErrors: sanitizes paths/payloads <= 160 chars, routes repo vs global ring buffer, and stays fail-open', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);

    // 1. Sanitization: strip os.homedir(), /Users/<user>/..., newlines, and cap <= 160 chars while keeping @ basename:line
    const err = new TypeError(
      `Failed reading ${os.homedir()}/secret-proj/src/app.ts and /Users/alice/private/key.pem\nconst secretPayload = "USER_CODE_LEAK"; ${'x'.repeat(240)}`
    );
    err.stack = [
      `TypeError: ${err.message}`,
      '    at node:internal/fs/utils:100:5',
      '    at evalFile (/Users/alice/workspace/code-ratchet/src/hook-proto.mjs:358:17)',
    ].join('\n');

    const repoRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: err, homeDir: fakeHome });
    assert.equal(repoRec?.scope, 'repo');
    const stats = readRepoStats(repo);
    assert.equal(stats.internalErrors, 1);
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(stats.daily[today].internalErrors, 1);
    assert.equal(stats.recent[0].kind, 'internal-error');
    assert.ok(stats.recent[0].detail.length <= 160, `Expected <= 160 chars, got ${stats.recent[0].detail.length}`);
    assert.ok(stats.recent[0].detail.startsWith('TypeError: '));
    assert.ok(stats.recent[0].detail.endsWith('@ hook-proto.mjs:358'));
    assert.ok(!stats.recent[0].detail.includes('/Users/alice'));
    assert.ok(!stats.recent[0].detail.includes('USER_CODE_LEAK'));
    if (os.homedir().length > 1) {
      assert.ok(!stats.recent[0].detail.includes(os.homedir()));
    }

    // 1b. Internal-only ESM SyntaxError stacks must keep node:internal/... context instead of bare '@ utils:346'
    const esmErr = new SyntaxError("Identifier 'warnings' has already been declared");
    esmErr.stack = [
      "SyntaxError: Identifier 'warnings' has already been declared",
      '    at compileSourceTextModule (node:internal/modules/esm/utils:346:16)',
      '    at ModuleLoader.moduleStrategy (node:internal/modules/esm/translators:107:18)',
    ].join('\n');
    const esmRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: esmErr, homeDir: fakeHome });
    assert.ok(esmRec?.detail.includes('@ node:internal/modules/esm/utils:346'), `got ${esmRec?.detail}`);
    assert.equal(esmRec?.detail.endsWith('@ utils:346'), false);

    // 1c. Relative module specifiers must not be mangled (e.g. '../guards/parity.mjs' -> '..parity.mjs'),
    //     while absolute/home paths and Windows drive paths must still collapse to basename.
    const relErr = new SyntaxError(
      "The requested module '../guards/parity.mjs' and './sub/commit-plan.mjs' (path=/opt/app/src/index.mjs, C:\\Users\\alice\\proj\\src\\win.ts)"
    );
    const relRec = recordInternalError(repo, { source: 'pre-edit', harness: 'claude', error: relErr, homeDir: fakeHome });
    assert.ok(relRec?.detail.includes("'../guards/parity.mjs'"), `relative specifier mangled: ${relRec?.detail}`);
    assert.ok(relRec?.detail.includes("'./sub/commit-plan.mjs'"), `dot-slash specifier mangled: ${relRec?.detail}`);
    assert.ok(relRec?.detail.includes('path=index.mjs'), `absolute path should collapse: ${relRec?.detail}`);
    assert.ok(relRec?.detail.includes('win.ts'), `windows path should collapse: ${relRec?.detail}`);
    assert.ok(!relRec?.detail.includes('/opt/app'), `absolute prefix leaked: ${relRec?.detail}`);
    assert.ok(!relRec?.detail.includes('alice'), `windows user leaked: ${relRec?.detail}`);

    // Paired delimiter boundaries & Windows forward-slash / non-Users drive paths (positive + negative)
    const wrappedErr = new Error(
      'read `/opt/secret/prod/config.json` [/opt/secret/prod/config.json] </opt/secret/prod/config.json> {/opt/secret/prod/config.json}'
    );
    const wrappedRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: wrappedErr, homeDir: fakeHome });
    assert.ok(wrappedRec?.detail.includes('`config.json`'), `backtick path not collapsed: ${wrappedRec?.detail}`);
    assert.ok(wrappedRec?.detail.includes('[config.json]'), `bracket path not collapsed: ${wrappedRec?.detail}`);
    assert.ok(wrappedRec?.detail.includes('<config.json>'), `angle path not collapsed: ${wrappedRec?.detail}`);
    assert.ok(wrappedRec?.detail.includes('{config.json}'), `brace path not collapsed: ${wrappedRec?.detail}`);
    assert.ok(!wrappedRec?.detail.includes('/opt/secret'), `wrapped secret prefix leaked: ${wrappedRec?.detail}`);

    const winAndUriErr = new Error(
      'uri `file:///Users/alice/app/boot.mjs` nonUser D:\\work\\proj\\src\\win.ts home C:/Users/alice'
    );
    const winAndUriRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: winAndUriErr, homeDir: fakeHome });
    assert.ok(winAndUriRec?.detail.includes('`boot.mjs`'), `file URI in backticks not collapsed: ${winAndUriRec?.detail}`);
    assert.ok(winAndUriRec?.detail.includes('nonUser win.ts'), `non-Users Windows path not collapsed: ${winAndUriRec?.detail}`);
    assert.ok(winAndUriRec?.detail.includes('home ~'), `forward-slash Windows home not masked: ${winAndUriRec?.detail}`);
    assert.ok(!winAndUriRec?.detail.includes('alice'), `username leaked: ${winAndUriRec?.detail}`);
    assert.ok(!winAndUriRec?.detail.includes('D:\\work'), `Windows drive prefix leaked: ${winAndUriRec?.detail}`);

    const keepRelErr = new Error(
      "ok `../guards/parity.mjs` [./sub/commit-plan.mjs] '../../guards/parity.mjs'"
    );
    const keepRelRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: keepRelErr, homeDir: fakeHome });
    assert.ok(keepRelRec?.detail.includes('`../guards/parity.mjs`'), `backtick relative mangled: ${keepRelRec?.detail}`);
    assert.ok(keepRelRec?.detail.includes('[./sub/commit-plan.mjs]'), `bracket relative mangled: ${keepRelRec?.detail}`);
    assert.ok(keepRelRec?.detail.includes("'../../guards/parity.mjs'"), `parent relative mangled: ${keepRelRec?.detail}`);

    const keepRefErr = new Error(
      'ref @scope/pkg/sub.mjs node:internal/modules/esm/utils:346 https://example.com/a/b'
    );
    const keepRefRec = recordInternalError(repo, { source: 'hook', harness: 'claude', error: keepRefErr, homeDir: fakeHome });
    assert.ok(keepRefRec?.detail.includes('@scope/pkg/sub.mjs'), `scoped pkg mangled: ${keepRefRec?.detail}`);
    assert.ok(keepRefRec?.detail.includes('node:internal/modules/esm/utils:346'), `node:internal mangled: ${keepRefRec?.detail}`);
    assert.ok(keepRefRec?.detail.includes('https://example.com/a/b'), `https url mangled: ${keepRefRec?.detail}`);

    // 2. Global fallback when root is null or lacks .git -> ring buffer max 20 entries, 0o700 dir / 0o600 file
    const notGit = path.join(tmp, 'no-git');
    fs.mkdirSync(notGit, { recursive: true });
    for (let i = 0; i < 25; i++) {
      const target = i === 0 ? notGit : null;
      const res = recordInternalError(target, {
        source: i % 2 === 0 ? 'hook' : 'pre-edit',
        harness: 'antigravity',
        error: new Error(`crash-${i}`),
        homeDir: fakeHome,
      });
      assert.equal(res?.scope, 'global');
    }
    const entries = readGlobalInternalErrors({ homeDir: fakeHome });
    assert.equal(entries.length, 20, 'global internal-errors.json must cap ring buffer at 20 entries');
    assert.ok(entries[0].detail.includes('crash-24'));
    assert.ok(entries[19].detail.includes('crash-5'));
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.join(fakeHome, '.code-ratchet')).mode & 0o777;
      const fileMode = fs.statSync(path.join(fakeHome, '.code-ratchet', 'internal-errors.json')).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(fileMode, 0o600);
    }

    // 3. Fail-open immunity when homeDir points to an unwriteable regular file
    const blockingFile = path.join(tmp, 'file-not-dir');
    fs.writeFileSync(blockingFile, 'locked');
    assert.doesNotThrow(() => {
      const out = recordInternalError(null, { source: 'hook', error: new Error('boom'), homeDir: blockingFile });
      assert.equal(out, null);
    });
  });
});

test('internalErrors: stop-hook and pre-edit-hook fail-open on malformed stdin and record to CODE_RATCHET_HOME', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'env-home');
    const env = { ...process.env, CODE_RATCHET_HOME: fakeHome };

    const stopOut = execFileSync(process.execPath, [STOP_HOOK, '--harness', 'claude'], {
      input: '{bad-json-payload',
      encoding: 'utf8',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(stopOut, '');

    const preOut = execFileSync(process.execPath, [PRE_EDIT_HOOK, '--harness', 'antigravity'], {
      input: '{bad-pre-edit-json',
      encoding: 'utf8',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(JSON.parse(preOut).decision, 'allow');

    const globalErrors = readGlobalInternalErrors({ homeDir: fakeHome });
    assert.equal(globalErrors.length, 2);
    assert.equal(globalErrors[0].source, 'pre-edit');
    assert.equal(globalErrors[1].source, 'hook');
    assert.ok(!globalErrors.some(e => e.detail.includes('bad-json-payload')));

    // Intentional INVALID_ARGUMENT (--harness invalid) must fail-open without polluting global crash blackbox
    execFileSync(process.execPath, [STOP_HOOK, '--harness', 'nonexistent-harness'], {
      input: '{}',
      encoding: 'utf8',
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(readGlobalInternalErrors({ homeDir: fakeHome }).length, 2);

    // OpenCode plugin template must include recordInternalError in fail-open catch
    const ocRes = installHarness('opencode', { homeDir: path.join(tmp, 'oc-home') });
    const ocSource = fs.readFileSync(ocRes.path, 'utf8');
    assert.match(ocSource, /recordInternalError/);
  });
});

test('skipReasons: enforces whitelist, wires hook skip paths, and triggers Fleet HOOK_SKIP_ANOMALY thresholds', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const ok = 1;\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // 1. Whitelist rejects unknown reason, accepts whitelisted ones
    const s0 = recordRunStats(repo, {
      source: 'hook',
      blocked: false,
      skipReason: 'high-cardinality-junk',
      skipReasons: ['no-target-files', 'unknown-thing'],
      homeDir: fakeHome,
    });
    assert.deepEqual(s0.skipReasons, { 'no-target-files': 1 });

    // 2. Session-skip wiring in evaluateHookResult
    const targetFile = path.join(repo, 'src', 'ok.ts');
    fs.writeFileSync(targetFile, 'export const ok = 2;\n');
    recordSessionTouch(repo, 'owner-sess', [targetFile], { ownerPid: process.pid });
    const skippedRes = evaluateHookResult(
      JSON.stringify({ cwd: repo, session_id: 'peer-sess', hook_event_name: 'Stop' }),
      { harness: 'claude' }
    );
    assert.equal(skippedRes.stdout, '');
    const afterSessionSkip = readRepoStats(repo);
    assert.equal(afterSessionSkip.skipReasons['session-skip'], 1);
    assert.equal(afterSessionSkip.hookSkipped, 1);

    // 3. Stop Hook skips extraChecks cleanly (zero untrusted-extra noise); untrusted-extra skipReason remains whitelisted
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.extraChecks = [{ name: 'untrusted-demo', command: 'node -e "process.exit(0)"' }];
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    const extraRes = evaluateHookResult(
      JSON.stringify({ cwd: repo, session_id: 'owner-sess', hook_event_name: 'Stop' }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(extraRes.exitCode, 0);
    assert.equal(readRepoStats(repo).skipReasons['untrusted-extra'], undefined);
    const untrustedRecorded = recordRunStats(repo, {
      source: 'hook',
      blocked: false,
      skipReasons: ['untrusted-extra'],
      homeDir: fakeHome,
    });
    assert.equal(untrustedRecorded.skipReasons['untrusted-extra'], 1);

    // 4. Invalid .ratchet.json wiring in evaluateHookResult -> invalid-config
    const badCfgRepo = path.join(tmp, 'bad-cfg-repo');
    initGitRepo(badCfgRepo);
    fs.mkdirSync(path.join(badCfgRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(badCfgRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(badCfgRepo, '.ratchet.json'), '{invalid-json');
    const badCfgOut = evaluateHookResult(
      JSON.stringify({ cwd: badCfgRepo, hook_event_name: 'Stop' }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(badCfgOut.stdout, '');
    assert.equal(readRepoStats(badCfgRepo).skipReasons['invalid-config'], 1);

    // 4b. Pre-edit on corrupt .ratchet.json: warn + record invalid-config on non-config files, ALWAYS allow .ratchet.json itself with zero self-lock
    const badPreEditSrc = evaluatePreEditResult(
      JSON.stringify({
        cwd: badCfgRepo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'edit_file', args: { Path: path.join(badCfgRepo, 'src', 'a.ts'), Target: 'a = 1', Replacement: 'a = 2' } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(badPreEditSrc.stdout).decision, 'allow');
    assert.match(badPreEditSrc.stderr, /invalid \.ratchet\.json/i);
    assert.equal(readRepoStats(badCfgRepo).skipReasons['invalid-config'], 2);
    assert.equal(readRepoStats(badCfgRepo).preEditAllow, 0, 'invalid-config skip must not inflate preEditAllow');

    const badPreEditSelf = evaluatePreEditResult(
      JSON.stringify({
        cwd: badCfgRepo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: path.join(badCfgRepo, '.ratchet.json'), Content: '{}\n' } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(badPreEditSelf.stdout).decision, 'allow');
    assert.equal(badPreEditSelf.stderr, '', 'editing corrupt .ratchet.json itself must stay unobstructed and quiet');
    assert.equal(readRepoStats(badCfgRepo).skipReasons['invalid-config'], 2);

    const badPreEditCommit = evaluatePreEditResult(
      JSON.stringify({
        cwd: badCfgRepo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "chore: repair config"' } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(badPreEditCommit.stdout).decision, 'allow');
    assert.match(badPreEditCommit.stderr, /invalid \.ratchet\.json/i);
    assert.equal(readRepoStats(badCfgRepo).skipReasons['invalid-config'], 3);

    const uncfgCommitRepo = path.join(tmp, 'uncfg-commit-repo');
    initGitRepo(uncfgCommitRepo);
    const uncfgCommit = evaluatePreEditResult(
      JSON.stringify({
        cwd: uncfgCommitRepo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "init"' } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(uncfgCommit.stdout).decision, 'allow');
    assert.equal(uncfgCommit.stderr, '');
    assert.equal(readRepoStats(uncfgCommitRepo), null, 'unconfigured repo commit must not emit invalid-config stats');

    // 5. Git-timeout / broken git wiring in evaluateHookResult -> git-timeout
    const brokenGitRepo = path.join(tmp, 'broken-git-repo');
    initGitRepo(brokenGitRepo);
    fs.mkdirSync(path.join(brokenGitRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(brokenGitRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(brokenGitRepo);
    fs.writeFileSync(path.join(brokenGitRepo, '.git', 'index'), 'corrupt-index-bytes');
    const gitErrOut = evaluateHookResult(
      JSON.stringify({ cwd: brokenGitRepo, hook_event_name: 'Stop' }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(gitErrOut.stdout, '');
    assert.equal(readRepoStats(brokenGitRepo).skipReasons['git-timeout'], 1);
    // Clear corrupt index (simulates transient git timeout recovered before fleet scan runs)
    fs.rmSync(path.join(brokenGitRepo, '.git', 'index'), { force: true });

    // 6. Fleet thresholds: no-target-files never alerts; session-skip > 50% & >= 3 triggers medium
    const quietRepo = path.join(tmp, 'quiet-repo');
    initGitRepo(quietRepo);
    fs.mkdirSync(path.join(quietRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(quietRepo, 'src', 'q.ts'), 'export const q = 1;\n');
    initConfig(quietRepo);
    execFileSync('git', ['add', '.'], { cwd: quietRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: quietRepo, stdio: 'ignore' });
    for (let i = 0; i < 10; i++) {
      recordRunStats(quietRepo, { source: 'hook', blocked: false, noUndefSkippedReason: 'no-target-files', homeDir: fakeHome });
    }
    const fleetNoTarget = collectFleetDiagnostics({ repos: [quietRepo], homeDir: fakeHome, fresh: true });
    assert.equal(fleetNoTarget.anomalies.some(a => a.kind === 'HOOK_SKIP_ANOMALY'), false);

    // session-skip = 3, hookPass = 3 -> 3/6 = 50% (NOT > 50%), must NOT alert
    const ratioRepo = path.join(tmp, 'ratio-repo');
    initGitRepo(ratioRepo);
    fs.mkdirSync(path.join(ratioRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ratioRepo, 'src', 'r.ts'), 'export const r = 1;\n');
    initConfig(ratioRepo);
    execFileSync('git', ['add', '.'], { cwd: ratioRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ratioRepo, stdio: 'ignore' });
    for (let i = 0; i < 3; i++) {
      recordRunStats(ratioRepo, { source: 'hook', blocked: false, homeDir: fakeHome });
      recordRunStats(ratioRepo, { source: 'hook', skipped: true, skipReason: 'session-skip', homeDir: fakeHome });
    }
    const fleetHalf = collectFleetDiagnostics({ repos: [ratioRepo], homeDir: fakeHome, fresh: true });
    assert.equal(fleetHalf.anomalies.some(a => a.kind === 'HOOK_SKIP_ANOMALY'), false);

    // One more session-skip -> 4/7 (57% > 50% and >= 3) -> medium HOOK_SKIP_ANOMALY
    recordRunStats(ratioRepo, { source: 'hook', skipped: true, skipReason: 'session-skip', homeDir: fakeHome });
    const fleetRatioAlert = collectFleetDiagnostics({ repos: [ratioRepo], homeDir: fakeHome, fresh: true });
    const ratioAnomaly = fleetRatioAlert.anomalies.find(a => a.kind === 'HOOK_SKIP_ANOMALY');
    assert.equal(ratioAnomaly?.severity, 'medium');

    // Verify untrusted-extra (info) on `repo` and git-timeout (medium) on `brokenGitRepo`
    const fleetMulti = collectFleetDiagnostics({ repos: [repo, brokenGitRepo], homeDir: fakeHome, fresh: true });
    const infoSkip = fleetMulti.anomalies.find(a => a.repo === path.basename(repo) && a.kind === 'HOOK_SKIP_ANOMALY');
    const medSkip = fleetMulti.anomalies.find(a => a.repo === path.basename(brokenGitRepo) && a.kind === 'HOOK_SKIP_ANOMALY');
    assert.equal(infoSkip?.severity, 'info');
    assert.equal(medSkip?.severity, 'medium');
  });
});

test('latency peaks, 7d internal-error auto-heal, Fleet isolation, and unconfigured fast-path no-write SLA', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Boundary check: 3000ms hook, 500ms pre-edit, and 3000ms shell-commit must NOT trigger SLOW_HOOK_RUNTIME
    recordRunStats(repo, { source: 'hook', blocked: false, durationMs: 3000, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', blocked: false, durationMs: 500, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', durationKind: 'shell-commit', blocked: false, durationMs: 3000, homeDir: fakeHome });
    const atBoundary = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(atBoundary.anomalies.some(a => a.kind === 'SLOW_HOOK_RUNTIME'), false);
    assert.equal(atBoundary.repos[0].recent2d.maxHookMs, 3000);
    assert.equal(atBoundary.repos[0].recent2d.maxPreEditMs, 500);
    assert.equal(atBoundary.repos[0].recent2d.maxShellCommitMs, 3000);

    // Real PreToolUse git commit gate must record maxShellCommitMs without polluting maxPreEditMs (500ms SLA)
    const shellCommitRepo = path.join(tmp, 'shell-commit-latency');
    initGitRepo(shellCommitRepo);
    fs.mkdirSync(path.join(shellCommitRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(shellCommitRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(shellCommitRepo);
    execFileSync('git', ['add', '.'], { cwd: shellCommitRepo, stdio: 'ignore' });
    const shellCommitRes = evaluatePreEditResult(
      JSON.stringify({
        cwd: shellCommitRepo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit --no-verify -m "wip"' } },
      }),
      { harness: 'antigravity', startMs: performance.now() - 1200 }
    );
    assert.equal(JSON.parse(shellCommitRes.stdout).decision, 'deny');
    const shellCommitStats = readRepoStats(shellCommitRepo);
    assert.equal(shellCommitStats.preEditBlocked, 1, 'shell-commit deny must preserve preEditBlocked contract');
    assert.equal(shellCommitStats.maxPreEditMs, 0, 'shell-commit latency must not pollute maxPreEditMs');
    assert.ok(shellCommitStats.maxShellCommitMs >= 1000, 'shell-commit latency must record maxShellCommitMs');
    const shellCommitFleet = collectFleetDiagnostics({ repos: [shellCommitRepo], homeDir: fakeHome, fresh: true });
    assert.equal(shellCommitFleet.anomalies.some(a => a.kind === 'SLOW_HOOK_RUNTIME'), false);

    // Exceeding thresholds (3001ms hook / 501ms pre-edit / 3001ms shell-commit) triggers SLOW_HOOK_RUNTIME (medium)
    recordRunStats(repo, { source: 'hook', blocked: false, durationMs: 3001, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', blocked: false, durationMs: 501, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', durationKind: 'shell-commit', blocked: false, durationMs: 3001, homeDir: fakeHome });
    const stats = readRepoStats(repo);
    assert.equal(stats.slowHookCount, 1);
    assert.equal(stats.slowPreEditCount, 1);
    assert.equal(stats.slowShellCommitCount, 1);

    // Stale 3-day-old (>2d unified radar window) errors, blocks, and exemptions must auto-heal
    const threeDaysAgo = new Date(Date.now() - 3 * 86400_000).toISOString();
    recordInternalError(repo, { source: 'hook', error: new Error('old-repo-crash'), now: threeDaysAgo, homeDir: fakeHome });
    recordInternalError(null, { source: 'hook', harness: 'claude', error: new Error('old-global-crash'), now: threeDaysAgo, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', asked: true, errors: ['[pre-edit:anti-gaming] .ratchet.json'], now: threeDaysAgo, homeDir: fakeHome });
    for (let i = 0; i < 3; i++) {
      recordRunStats(repo, { source: 'hook', blocked: true, errors: ['[complexity] src/a.ts::fn: score=50'], now: threeDaysAgo, homeDir: fakeHome });
    }
    const healedFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(healedFleet.globalInternalErrors.length, 0);
    assert.equal(healedFleet.anomalies.some(a => a.kind === 'HOOK_INTERNAL_ERROR'), false);
    assert.equal(healedFleet.anomalies.some(a => a.kind === 'RECENT_EXEMPTION_SIGNAL'), false);
    assert.equal(healedFleet.anomalies.some(a => a.kind === 'REPEATED_RULE_BLOCK'), false);
    assert.equal(healedFleet.repos[0].recent2d.internalErrors2d, 0);
    const slowAnomaly = healedFleet.anomalies.find(a => a.kind === 'SLOW_HOOK_RUNTIME');
    assert.equal(slowAnomaly?.severity, 'medium');
    assert.equal(slowAnomaly?.maxShellCommitMs, 3001);
    assert.match(slowAnomaly?.detail ?? '', /maxShellCommitMs=3001ms/);

    // Fresh global + repo internal errors surface high-severity HOOK_INTERNAL_ERROR and top-level globalInternalErrors
    recordInternalError(repo, { source: 'pre-edit', error: new Error('fresh-repo-crash'), homeDir: fakeHome });
    recordInternalError(null, { source: 'hook', harness: 'codex', error: new Error('fresh-global-crash'), homeDir: fakeHome });
    const alertFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(alertFleet.globalInternalErrors.length, 1);
    assert.equal(alertFleet.repos[0].recent2d.internalErrors2d, 1);
    const repoErr = alertFleet.anomalies.find(a => a.kind === 'HOOK_INTERNAL_ERROR' && a.repo === path.basename(repo));
    const globalErr = alertFleet.anomalies.find(a => a.kind === 'HOOK_INTERNAL_ERROR' && a.repo === 'global');
    assert.equal(repoErr?.severity, 'high');
    assert.equal(globalErr?.severity, 'high');
    const report = formatFleetDiagnosticsReport(alertFleet).join('\n');
    assert.match(report, /HOOK_INTERNAL_ERROR/);
    assert.match(report, /fresh-global-crash/);

    // Real pre-edit evaluation records non-negative maxPreEditMs on configured repo
    const preEditRes = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'a.ts'), Target: 'a = 1', Replacement: 'a = 2' } },
      }),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(preEditRes.stdout).decision, 'allow');
    assert.ok(typeof readRepoStats(repo).maxPreEditMs === 'number');

    // Unconfigured dir fast-skip must NOT write any stats or global crash file
    const unconfigured = path.join(tmp, 'unconfigured-git');
    initGitRepo(unconfigured);
    const emptyHome = path.join(tmp, 'empty-home');
    const env = { ...process.env, CODE_RATCHET_HOME: emptyHome };
    execFileSync(process.execPath, [STOP_HOOK, '--harness', 'claude'], {
      input: JSON.stringify({ cwd: unconfigured, hook_event_name: 'Stop' }),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    execFileSync(process.execPath, [PRE_EDIT_HOOK, '--harness', 'antigravity'], {
      input: JSON.stringify({
        cwd: unconfigured,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'edit_file', args: { Path: path.join(unconfigured, 'a.ts') } },
      }),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(readRepoStats(unconfigured), null);
    assert.equal(readGlobalInternalErrors({ homeDir: emptyHome }).length, 0);
  });
});

test('Cut #3: initial approve baseline onboarding tracks onboardingApprovals without lowering Fleet scorecard precisionPct', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    const cli = path.join(ROOT, 'bin', 'code-ratchet.mjs');
    const env = { ...process.env, CODE_RATCHET_HOME: fakeHome };
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), "import { b } from './b';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { a } from './a';\nexport const b = a + 1;\n");
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 21, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} }, functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      boundaries: { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // 1. First-time onboarding approve (null -> baseline) must record onboardingApprovals, NOT precision-lowering overrides
    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterOnboard = readRepoStats(repo);
    assert.ok(afterOnboard.onboardingApprovals >= 1, `expected onboardingApprovals >= 1, got ${JSON.stringify(afterOnboard)}`);
    assert.equal(afterOnboard.approvals, 0);
    assert.ok(afterOnboard.recent.some(e => e.kind === 'onboarded'));

    recordRunStats(repo, { source: 'hook', blocked: true, errors: ['[boundaries:cycle] src/x.ts -> src/y.ts -> src/x.ts'], homeDir: fakeHome });
    const fleetOnboarded = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    const bRule1 = fleetOnboarded.scorecard.rulesById.boundaries;
    assert.equal(bRule1.caught, 1);
    assert.equal(bRule1.approvals, 0);
    assert.ok(bRule1.onboarded >= 1);
    assert.equal(bRule1.precisionPct, 100);

    // 2. Subsequent relaxation override (new cycle approved after baseline/catch) MUST count as override & lower precisionPct
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), "import { d } from './d';\nexport const c = d + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'd.ts'), "import { c } from './c';\nexport const d = c + 1;\n");
    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterOverride = readRepoStats(repo);
    assert.equal(afterOverride.approvals, 1);
    const fleetOverridden = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    const bRule2 = fleetOverridden.scorecard.rulesById.boundaries;
    assert.equal(bRule2.approvals, 1);
    assert.equal(bRule2.precisionPct, 50);
  });
});

test('P1 SCC cluster diagnostics: analyzeDebt & formatDebtReport surface truncated 10-node SCC clusters and inline tags', async () => {
  const writeSccGraph = (repo, nodeCount, edges) => {
    const out = new Map(Array.from({ length: nodeCount }, (_, i) => [i, new Set()]));
    for (const [u, v] of edges) out.get(u).add(v);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    for (let i = 0; i < nodeCount; i++) {
      const name = `n${String(i).padStart(2, '0')}`;
      const targets = [...out.get(i)].sort((a, b) => a - b);
      const imps = targets.map(t => {
        const tn = `n${String(t).padStart(2, '0')}`;
        return `import { ${tn} } from './${tn}';`;
      });
      const refs = targets.map(t => `n${String(t).padStart(2, '0')}`);
      fs.writeFileSync(
        path.join(repo, 'src', `${name}.ts`),
        `${imps.join('\n')}${imps.length ? '\n' : ''}export const ${name} = [${refs.join(', ')}].length;\n`
      );
    }
  };

  await withTempDir(repo => {
    // 10-node bidirectional ring (20 edges) + 2 bidirectional spokes on n00 (4 edges) = 24 edges, n00 uniquely top hub (in=4,out=4)
    const edges = [];
    for (let i = 0; i < 10; i++) edges.push([i, (i + 1) % 10], [(i + 1) % 10, i]);
    edges.push([0, 4], [4, 0], [0, 5], [5, 0]);
    writeSccGraph(repo, 10, edges);
    // Standalone 2-node cycle (size=2 < 3) must NOT become an SCC cluster or receive an inline [SCC ...] tag
    fs.writeFileSync(path.join(repo, 'src', 'x.ts'), "import { y } from './y';\nexport const x = y + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'y.ts'), "import { x } from './x';\nexport const y = x + 1;\n");

    const baseCfg = {
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} }, functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      boundaries: { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify(baseCfg, null, 2));

    // 1. Frozen baseline mode (after approveConfig)
    approveConfig(repo);
    // Also inject a stale frozen cycle to verify stale cycles do NOT get scc metadata or inflate p1CycleCount
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.boundaries.baseline.cycles.push('src/n00.ts -> src/stale.ts -> src/n00.ts');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify(cfg, null, 2));

    const debt = analyzeDebt(repo, { skipArch: true });
    assert.equal(debt.tiers.P1.sccClusters?.length, 1, 'only SCCs of size >= 3 should populate tiers.P1.sccClusters');
    const cluster = debt.tiers.P1.sccClusters[0];
    assert.equal(cluster.size, 10);
    assert.equal(cluster.internalEdges, 24);
    assert.equal(cluster.truncated, true);
    assert.equal(cluster.sampledCount, 8);
    assert.equal(cluster.p1CycleCount, 8);
    assert.equal(cluster.hubs[0]?.node, 'src/n00.ts');
    assert.equal(cluster.hubs[0]?.inDeg, 4);
    assert.equal(cluster.hubs[0]?.outDeg, 4);
    assert.ok(cluster.hubs.length >= 1 && cluster.hubs.length <= 3);

    const sccCycleItems = debt.tiers.P1.items.filter(i => i.kind === 'boundaries-cycle' && i.scc);
    assert.equal(sccCycleItems.length, 8);
    for (const item of sccCycleItems) {
      assert.deepEqual(item.scc, { size: 10, internalEdges: 24, hub: 'src/n00.ts', truncated: true });
    }
    const twoNodeItem = debt.tiers.P1.items.find(i => i.kind === 'boundaries-cycle' && i.target === 'src/x.ts -> src/y.ts -> src/x.ts');
    assert.ok(twoNodeItem, '2-node cycle should still appear as a P1 item');
    assert.equal(twoNodeItem.scc, undefined, '2-node cycle (size < 3) must not carry scc metadata');
    const staleItem = debt.tiers.P1.items.find(i => i.target === 'src/n00.ts -> src/stale.ts -> src/n00.ts');
    assert.equal(staleItem?.stale, true);
    assert.equal(staleItem?.scc, undefined, 'stale cycle must not carry scc metadata');

    const report = formatDebtReport(debt, { verbose: true }).join('\n');
    assert.match(
      report,
      /⚠ \[boundaries:scc-cluster\] 8 P1 cycle\(s\) tangled in 1 SCC \(10 nodes, 24 internal edges, capped at 8 sampled cycles — more hidden!\)/
    );
    assert.match(report, /hubs:.*src\/n00\.ts\(in=4,out=4\)/);
    assert.match(report, /strategy: Decouple top hub\(s\) first to shatter the SCC instead of patching individual 2-node edges/);
    assert.match(report, /\[boundaries:cycle\][^\n]*\[SCC 10n · hub src\/n00\.ts\]/);
    const twoNodeLine = report.split('\n').find(l => l.includes('src/x.ts -> src/y.ts -> src/x.ts')) ?? '';
    assert.ok(!twoNodeLine.includes('[SCC '), `2-node cycle line must not have [SCC ...] tag, got: ${twoNodeLine}`);

    // 2. Yellow-zone mode (warn, empty baseline) also attaches sccClusters and item.scc
    const warnCfg = {
      ...baseCfg,
      boundaries: { mode: 'warn', noCycles: { enabled: true, mode: 'warn' }, rules: [], baseline: { edges: {}, cycles: [] } },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify(warnCfg, null, 2));
    const warnDebt = analyzeDebt(repo, { skipArch: true });
    assert.equal(warnDebt.tiers.P1.sccClusters?.length, 1);
    assert.equal(warnDebt.tiers.P1.sccClusters[0].p1CycleCount, 8);
    assert.equal(warnDebt.tiers.P1.items.filter(i => i.source === 'yellow-zone' && i.scc?.size === 10).length, 8);

    // 3. Repo with only 2-node cycle omits sccClusters from tiers.P1 (non-breaking)
    const tinyRepo = path.join(repo, 'tiny');
    fs.mkdirSync(path.join(tinyRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tinyRepo, 'src', 'a.ts'), "import { b } from './b';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(tinyRepo, 'src', 'b.ts'), "import { a } from './a';\nexport const b = a + 1;\n");
    fs.writeFileSync(path.join(tinyRepo, '.ratchet.json'), JSON.stringify(baseCfg, null, 2));
    approveConfig(tinyRepo);
    const tinyDebt = analyzeDebt(tinyRepo, { skipArch: true });
    assert.equal('sccClusters' in tinyDebt.tiers.P1, false);
  });
});

test('boundariesScc scorecard contract: classifies initial freeze as onboarding, relaxation as override, shrink as tighten, and aggregates into boundaries', async () => {
  // 1. Direct contract matrix on classifyApproveChanges
  const emptyCfg = { boundaries: { baseline: { edges: {}, cycles: [], sccs: [] } } };
  const sccExistingCfg = {
    boundaries: { baseline: { edges: {}, cycles: ['src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts'], sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: 3 }] } },
  };
  const cycleOnlyCfg = { boundaries: { baseline: { edges: {}, cycles: ['src/x.ts -> src/y.ts -> src/x.ts'] } } };

  // Initial freeze (no prior sccs/cycles, no prior boundaries:cycle catch) -> onboarding
  const initRes = classifyApproveChanges(
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: null, to: '10n/20e' }],
    emptyCfg,
    { byRule: {} }
  );
  assert.equal(initRes.onboardingChanges.length, 1);
  assert.equal(initRes.overrideChanges.length, 0);
  assert.equal(initRes.tightenedChanges.length, 0);

  // Subsequent relaxation: denser edges on same node set (4n/6e -> 4n/7e) -> override
  const denserRes = classifyApproveChanges(
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: '4n/6e', to: '4n/7e' }],
    sccExistingCfg,
    { byRule: {} }
  );
  assert.equal(denserRes.onboardingChanges.length, 0);
  assert.equal(denserRes.overrideChanges.length, 1);
  assert.equal(denserRes.tightenedChanges.length, 0);

  // Subsequent relaxation: expanded SCC (from: null -> 5n/8e) when prior sccs exist -> override
  const expandRes = classifyApproveChanges(
    [
      { kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: null, to: '5n/8e' },
      { kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: '3n/3e', to: null },
    ],
    sccExistingCfg,
    { byRule: {} }
  );
  assert.equal(expandRes.onboardingChanges.length, 0);
  assert.equal(expandRes.overrideChanges.length, 1);
  assert.equal(expandRes.tightenedChanges.length, 1);

  // Not onboarding when prior baseline.cycles exist or boundaries:cycle was already caught
  const withPriorCycles = classifyApproveChanges(
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: null, to: '3n/3e' }],
    cycleOnlyCfg,
    { byRule: {} }
  );
  assert.equal(withPriorCycles.overrideChanges.length, 1);
  const withPriorCatch = classifyApproveChanges(
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: null, to: '3n/3e' }],
    emptyCfg,
    { byRule: { 'boundaries:cycle': 1 } }
  );
  assert.equal(withPriorCatch.overrideChanges.length, 1);

  // Shrinking an SCC (10n/20e -> 8n/14e) -> tightenedChanges
  const shrinkRes = classifyApproveChanges(
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts', from: '10n/20e', to: '8n/14e' }],
    sccExistingCfg,
    { byRule: {} }
  );
  assert.equal(shrinkRes.tightenedChanges.length, 1);
  assert.equal(shrinkRes.overrideChanges.length, 0);
  assert.equal(shrinkRes.onboardingChanges.length, 0);

  // 2. Scorecard aggregation folds boundariesScc canonical stats into boundaries group
  const scorecard = buildFleetScorecard([{
    name: 'scc-repo',
    path: '/tmp/scc-repo',
    baselineCounts: { boundaries: 3 },
    statsSummary: {
      byRule: { 'boundaries:cycle': 3 },
      approvalsByRule: { boundariesScc: 1 },
      onboardingByRule: { boundariesScc: 2 },
      tightenedByRule: { boundariesScc: 1 },
    },
  }]);
  assert.equal(scorecard.rulesById.boundaries.caught, 3);
  assert.equal(scorecard.rulesById.boundaries.approvals, 1);
  assert.equal(scorecard.rulesById.boundaries.onboarded, 2);
  assert.equal(scorecard.rulesById.boundaries.precisionPct, 75);

  // 3. Real CLI approve end-to-end on a 4-node SCC: first approve onboards, denser SCC approve counts as override
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'scc-cli-repo');
    const cli = path.join(ROOT, 'bin', 'code-ratchet.mjs');
    const env = { ...process.env, CODE_RATCHET_HOME: fakeHome };
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), "import { b } from './b';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { c } from './c';\nexport const b = c + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'c.ts'), "import { d } from './d';\nexport const c = d + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'd.ts'), "import { a } from './a';\nexport const d = a + 1;\n");
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} }, functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      boundaries: { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterInit = readRepoStats(repo);
    assert.ok(afterInit.onboardingApprovals >= 2, `expected cycle + scc onboarding >= 2, got ${afterInit.onboardingApprovals}`);
    assert.equal(afterInit.approvals, 0);
    assert.ok(
      afterInit.recent.find(e => e.kind === 'onboarded')?.kinds?.includes('boundariesScc'),
      'initial CLI approve must classify boundariesScc as onboarding'
    );

    // Add intra-SCC edge a -> c (4n/4e -> 4n/5e) — boundariesScc relaxation must classify as override
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), "import { b } from './b';\nimport { c } from './c';\nexport const a = b + c;\n");
    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterDenser = readRepoStats(repo);
    assert.equal(afterDenser.approvals, 1, 'subsequent SCC edge relaxation must count as override approval');
    assert.ok(
      afterDenser.recent.find(e => e.kind === 'approved')?.kinds?.includes('boundariesScc'),
      'subsequent CLI approve must classify boundariesScc relaxation as override'
    );
  });
});

test('Fleet radar ARCH_STRUCTURAL_ALERT: exposes repo.arch, emits high alert on 8-node SCC, persists in cache v3, and renders badge', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const sccRepo = path.join(tmp, 'scc-alert-repo');
    const cleanRepo = path.join(tmp, 'clean-arch-repo');

    // 1. Repo with an 8-node bidirectional ring SCC + extra hub spokes on n00 -> uniquely topSccHub = src/n00.ts
    initGitRepo(sccRepo);
    fs.mkdirSync(path.join(sccRepo, 'src'), { recursive: true });
    const out = new Map(Array.from({ length: 8 }, (_, i) => [i, new Set()]));
    for (let i = 0; i < 8; i++) {
      out.get(i).add((i + 1) % 8);
      out.get((i + 1) % 8).add(i);
    }
    out.get(0).add(3); out.get(3).add(0);
    out.get(0).add(4); out.get(4).add(0);
    for (let i = 0; i < 8; i++) {
      const name = `n${String(i).padStart(2, '0')}`;
      const targets = [...out.get(i)].sort((a, b) => a - b);
      const imps = targets.map(t => {
        const tn = `n${String(t).padStart(2, '0')}`;
        return `import { ${tn} } from './${tn}';`;
      });
      const refs = targets.map(t => `n${String(t).padStart(2, '0')}`);
      fs.writeFileSync(
        path.join(sccRepo, 'src', `${name}.ts`),
        `${imps.join('\n')}\nexport const ${name} = [${refs.join(', ')}].length;\n`
      );
    }
    fs.writeFileSync(path.join(sccRepo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
      boundaries: { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
    }, null, 2));
    approveConfig(sccRepo);
    execFileSync('git', ['add', '.'], { cwd: sccRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init scc'], { cwd: sccRepo, stdio: 'ignore' });

    // 2. Clean acyclic repo must NOT emit ARCH_STRUCTURAL_ALERT or render arch= badge
    initGitRepo(cleanRepo);
    fs.mkdirSync(path.join(cleanRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cleanRepo, 'src', 'leaf.ts'), 'export const leaf = 1;\n');
    fs.writeFileSync(path.join(cleanRepo, 'src', 'index.ts'), "import { leaf } from './leaf';\nexport const main = leaf + 1;\n");
    fs.writeFileSync(path.join(cleanRepo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
      boundaries: { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: cleanRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init clean'], { cwd: cleanRepo, stdio: 'ignore' });

    const fleet = collectFleetDiagnostics({ repos: [sccRepo, cleanRepo], homeDir: fakeHome, fresh: true });
    assert.equal(fleet.anomalyCount, fleet.anomalies.length);
    const sccRec = fleet.repos.find(r => r.name === 'scc-alert-repo');
    const cleanRec = fleet.repos.find(r => r.name === 'clean-arch-repo');

    assert.ok(sccRec.arch, 'repo.arch summary must be populated');
    assert.equal(sccRec.arch.verdict, 'ARCHITECTURE-FIRST');
    assert.ok(sccRec.arch.highCount >= 1);
    assert.equal(sccRec.arch.cycleSccCount, 1);
    assert.equal(sccRec.arch.largestSccSize, 8);
    assert.equal(sccRec.arch.topSccHub, 'src/n00.ts');
    assert.equal(typeof sccRec.arch.recastLevel, 'string');
    assert.equal(typeof sccRec.arch.recastScore, 'number');

    const archAlert = fleet.anomalies.find(a => a.kind === 'ARCH_STRUCTURAL_ALERT' && a.repo === 'scc-alert-repo');
    assert.ok(archAlert, '8-node SCC must emit ARCH_STRUCTURAL_ALERT');
    assert.equal(archAlert.severity, 'high');
    assert.equal(archAlert.path, sccRepo);
    assert.equal(archAlert.verdict, 'ARCHITECTURE-FIRST');
    assert.equal(archAlert.largestSccSize, 8);
    assert.equal(archAlert.recastLevel, sccRec.arch.recastLevel);
    assert.match(archAlert.detail, /ARCHITECTURE-FIRST/);
    assert.match(archAlert.detail, /src\/n00\.ts/);
    assert.ok(Array.isArray(archAlert.evidence) && archAlert.evidence.length >= 1 && archAlert.evidence.length <= 3);
    assert.equal(archAlert.evidence[0].target, 'src/n00.ts');
    assert.ok(typeof archAlert.evidence[0].detail === 'string' && archAlert.evidence[0].detail.length > 0);

    assert.equal(cleanRec.arch?.verdict, 'CLEAN-SKELETON');
    assert.equal(fleet.anomalies.some(a => a.kind === 'ARCH_STRUCTURAL_ALERT' && a.repo === 'clean-arch-repo'), false);

    // Cache v3 schema check + warm cache preserves repo.arch, ARCH_STRUCTURAL_ALERT, pattern/layout metadata
    const cachePath = path.join(fakeHome, '.code-ratchet', 'fleet-cache.json');
    const cacheJson = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(cacheJson.v, 3, 'fleet-cache.json must bump schema version to v3');
    const cachedFleet = collectFleetDiagnostics({ repos: [sccRepo, cleanRepo], homeDir: fakeHome });
    const cachedScc = cachedFleet.repos.find(r => r.name === 'scc-alert-repo');
    assert.equal(cachedScc.cached, true);
    assert.equal(cachedScc.arch?.largestSccSize, 8);
    assert.equal(cachedScc.arch?.topSccHub, 'src/n00.ts');
    assert.ok(cachedFleet.anomalies.some(a => a.kind === 'ARCH_STRUCTURAL_ALERT' && a.repo === 'scc-alert-repo'));

    // Formatted report shows compact arch badge for alert repo, omits badge for clean repo, and prints signal details
    const report = formatFleetDiagnosticsReport(fleet).join('\n');
    assert.match(report, /scc-alert-repo[^\n]*arch=ARCHITECTURE-FIRST\(scc=8n\)/);
    const cleanLine = report.split('\n').find(l => l.includes('clean-arch-repo')) ?? '';
    assert.ok(!cleanLine.includes('arch='), `clean repo line should not include arch= badge, got: ${cleanLine}`);
    assert.match(report, /\[HIGH\] \[ARCH_STRUCTURAL_ALERT\] scc-alert-repo:/);
    assert.match(report, /src\/n00\.ts/);
  });
});

test('Fleet radar CAP_CEILING_PRESSURE: alerts on >=8 near-cap prod files, excludes stylesheets, and ignores healthy repos', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const tightRepo = path.join(tmp, 'tight-cap-repo');
    const healthyRepo = path.join(tmp, 'healthy-cap-repo');
    const makeLines = (idx, count) => {
      const body = Array.from({ length: count - 1 }, (_, k) => `const v${k} = ${k};`).join('\n');
      return `${body}\nexport const mod${idx} = v0;`;
    };
    const capCfg = {
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts', '.css'], ignore: [],
      fileSize: { defaultMaxLines: 20, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
    };

    // 1. Tight repo: 8 prod files at 19/20 lines (95%), 2 short files, 1 near-cap stylesheet (excluded)
    initGitRepo(tightRepo);
    fs.mkdirSync(path.join(tightRepo, 'src'), { recursive: true });
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(tightRepo, 'src', `m${i}.ts`), makeLines(i, 19));
    fs.writeFileSync(path.join(tightRepo, 'src', 'small1.ts'), 'export const s1 = 1;\n');
    fs.writeFileSync(path.join(tightRepo, 'src', 'small2.ts'), 'export const s2 = 2;\n');
    fs.writeFileSync(path.join(tightRepo, 'src', 'theme.css'), `${'.a { color: red; }\n'.repeat(19)}`);
    fs.writeFileSync(path.join(tightRepo, '.ratchet.json'), JSON.stringify(capCfg, null, 2));
    execFileSync('git', ['add', '.'], { cwd: tightRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init tight'], { cwd: tightRepo, stdio: 'ignore' });

    // 2. Healthy repo: only 1 near-cap file + 9 short files -> must NOT false-trigger
    initGitRepo(healthyRepo);
    fs.mkdirSync(path.join(healthyRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(healthyRepo, 'src', 'm0.ts'), makeLines(0, 19));
    for (let i = 1; i < 10; i++) fs.writeFileSync(path.join(healthyRepo, 'src', `s${i}.ts`), `export const s${i} = ${i};\n`);
    fs.writeFileSync(path.join(healthyRepo, '.ratchet.json'), JSON.stringify(capCfg, null, 2));
    execFileSync('git', ['add', '.'], { cwd: healthyRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init healthy'], { cwd: healthyRepo, stdio: 'ignore' });

    const fleet = collectFleetDiagnostics({ repos: [tightRepo, healthyRepo], homeDir: fakeHome, fresh: true });
    const tightRec = fleet.repos.find(r => r.name === 'tight-cap-repo');
    const healthyRec = fleet.repos.find(r => r.name === 'healthy-cap-repo');

    assert.equal(tightRec.debt.yellowZoneFiles, 8, 'must count non-stylesheet yellow-zone files only');
    assert.equal(tightRec.debt.yellowZoneFns, 0);
    assert.equal(healthyRec.debt.yellowZoneFiles, 1);

    const capAlert = fleet.anomalies.find(a => a.kind === 'CAP_CEILING_PRESSURE' && a.repo === 'tight-cap-repo');
    assert.ok(capAlert, 'expected CAP_CEILING_PRESSURE on tight-cap-repo');
    assert.equal(capAlert.severity, 'medium');
    assert.equal(capAlert.path, tightRepo);
    assert.equal(capAlert.yellowZoneFiles, 8);
    assert.equal(capAlert.yellowZoneFns, 0);
    assert.equal(capAlert.defaultMaxLines, 20);
    assert.ok(capAlert.fileRatio >= 0.12 && capAlert.fileRatio <= 1);
    assert.match(capAlert.detail, /defaultMaxLines=20/);
    assert.match(capAlert.detail, />=90%/);
    assert.equal(capAlert.evidence.length, 5, 'CAP_CEILING_PRESSURE evidence must carry top 5 near-cap samples');
    assert.equal(capAlert.evidence[0].tier, 'P3');
    assert.match(capAlert.evidence[0].target, /\(19\/20, 95%\)/);

    assert.equal(fleet.anomalies.some(a => a.kind === 'CAP_CEILING_PRESSURE' && a.repo === 'healthy-cap-repo'), false);

    // 3. Function-only pressure: top-level defaultMaxLines must report functionSize cap (150), not fileSize cap (1000).
    const fnRepo = path.join(tmp, 'fn-cap-repo');
    initGitRepo(fnRepo);
    fs.mkdirSync(path.join(fnRepo, 'src'), { recursive: true });
    const fnBody = Array.from({ length: 138 }, (_, k) => `  const v${k} = ${k};`).join('\n');
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(
        path.join(fnRepo, 'src', `f${i}.ts`),
        `export function fn${i}() {\n${fnBody}\n  return v0;\n}\n`
      );
    }
    fs.writeFileSync(path.join(fnRepo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 1000, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: true, defaultMaxLines: 150, maxLines: {} },
      complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: fnRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init fn'], { cwd: fnRepo, stdio: 'ignore' });

    const fnFleet = collectFleetDiagnostics({ repos: [fnRepo], homeDir: fakeHome, fresh: true });
    const fnAlert = fnFleet.anomalies.find(a => a.kind === 'CAP_CEILING_PRESSURE' && a.repo === 'fn-cap-repo');
    assert.ok(fnAlert, 'expected CAP_CEILING_PRESSURE on fn-cap-repo');
    assert.equal(fnAlert.yellowZoneFiles, 0);
    assert.equal(fnAlert.yellowZoneFns, 15);
    assert.equal(fnAlert.defaultMaxLines, 150, 'fn-only pressure must report functionSize.defaultMaxLines');
    assert.match(fnAlert.detail, /defaultMaxLines=150/);
  });
});

test('Fleet radar LOW_RULE_PRECISION: alerts on approvals >= 3 & overrideRate >= 0.4, ignores onboarding and < 3 overrides', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    const makeCleanRepo = dir => {
      initGitRepo(dir);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const ok = 1;\n');
      fs.writeFileSync(path.join(dir, '.ratchet.json'), JSON.stringify({
        version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
        fileSize: { defaultMaxLines: 800, tierMaxLines: {}, maxLines: {} },
        functionSize: { enabled: false }, complexity: { enabled: false },
        patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
        deadExports: { enabled: false },
      }, null, 2));
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    };
    makeCleanRepo(repoA);
    makeCleanRepo(repoB);

    // 1. Onboarding approvals (>= 5), < 3 real overrides, and stale >2d historical overrides must NOT trigger LOW_RULE_PRECISION
    const threeDaysAgo = new Date(Date.now() - 3 * 86400_000).toISOString();
    for (let i = 0; i < 12; i++) {
      recordRunStats(repoA, { source: 'cli', approved: 1, approvedRules: ['boundariesCycle'], now: threeDaysAgo, homeDir: fakeHome });
    }
    recordRunStats(repoA, {
      source: 'cli', onboarded: 5,
      onboardedRules: ['deadExports', 'deadExports', 'deadExports', 'deadExports', 'deadExports'],
      homeDir: fakeHome,
    });
    for (let i = 0; i < 2; i++) {
      recordRunStats(repoA, { source: 'cli', approved: 1, approvedRules: ['syncIo'], homeDir: fakeHome });
    }
    const quietFleet = collectFleetDiagnostics({ repos: [repoA, repoB], homeDir: fakeHome, fresh: true });
    assert.equal(quietFleet.anomalies.some(a => a.kind === 'LOW_RULE_PRECISION'), false);
    assert.equal(quietFleet.scorecard.rulesById.boundaries.approvals, 12, 'lifetime ledger must retain historical approvals');
    assert.equal(quietFleet.scorecard.rulesById.boundaries.recent2d.approvals, 0, '2d window must ignore 3-day-old approvals');

    // 2. Hardcoding: repo-a (approvals=3, caught=1) + repo-b (approvals=1, caught=3) -> 4/8 = 0.5 overrideRate -> medium alert
    for (let i = 0; i < 3; i++) {
      recordRunStats(repoA, { source: 'cli', approved: 1, approvedRules: ['hardcoding'], homeDir: fakeHome });
    }
    recordRunStats(repoA, { source: 'hook', blocked: true, errors: ['[hardcoding] src/index.ts:1'], homeDir: fakeHome });
    recordRunStats(repoB, { source: 'cli', approved: 1, approvedRules: ['hardcoding'], homeDir: fakeHome });
    for (let i = 0; i < 3; i++) {
      recordRunStats(repoB, { source: 'hook', blocked: true, errors: ['[hardcoding] src/index.ts:1'], homeDir: fakeHome });
    }

    const medFleet = collectFleetDiagnostics({ repos: [repoA, repoB], homeDir: fakeHome, fresh: true });
    assert.equal(medFleet.anomalyCount, medFleet.anomalies.length, 'anomalyCount must stay synced with anomalies.length');
    const medAlert = medFleet.anomalies.find(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'hardcoding');
    assert.ok(medAlert, 'expected LOW_RULE_PRECISION for hardcoding');
    assert.equal(medAlert.severity, 'medium');
    assert.equal(medAlert.repo, 'global');
    assert.equal(medAlert.path, null);
    assert.equal(medAlert.precisionPct, 50);
    assert.equal(medAlert.approvals, 4);
    assert.equal(medAlert.caught, 4);
    assert.equal(medAlert.overrideRate, 0.5);
    assert.match(medAlert.detail, /rule 'hardcoding' precision dropped to 50% \(4\/8 overrides\)/);
    assert.deepEqual(medAlert.evidence, [
      { detail: 'repo-a: approvals=3, caught=1' },
      { detail: 'repo-b: approvals=1, caught=3' },
    ]);

    // 3. Escalate approvals to >= 10 with overrideRate >= 0.5 -> high severity
    for (let i = 0; i < 6; i++) {
      recordRunStats(repoA, { source: 'cli', approved: 1, approvedRules: ['hardcoding'], homeDir: fakeHome });
    }
    const highFleet = collectFleetDiagnostics({ repos: [repoA, repoB], homeDir: fakeHome, fresh: true });
    const highAlert = highFleet.anomalies.find(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'hardcoding');
    assert.equal(highAlert?.severity, 'high');
    assert.equal(highAlert?.approvals, 10);
  });
});

test('Fleet formatter: renders Guardrail Scorecard even when anomalies.length === 0', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'quiet-scorecard-repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Record 2 catches (no overrides, no repeated-block threshold >= 3, no bypasses) -> 0 anomalies, non-empty scorecard
    recordRunStats(repo, { source: 'hook', blocked: true, errors: ['[sync-io] src/index.ts:1'], homeDir: fakeHome });
    recordRunStats(repo, { source: 'hook', blocked: true, errors: ['[sync-io] src/other.ts:1'], homeDir: fakeHome });

    const fleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(fleet.anomalies.length, 0);
    assert.equal(fleet.anomalyCount, 0);

    const rendered = formatFleetDiagnosticsReport(fleet).join('\n');
    assert.match(rendered, /All quiet across all monitored repos/);
    assert.match(rendered, /Guardrail Scorecard:/);
    assert.match(rendered, /sync-io\s+caught=2, approvals=0, 100% prec/);
  });
});

test('Fleet 14-day daily trend archive: persists counts-only snapshots, computes day-over-day delta, prunes >14d, and formats trend', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'trend-repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, tierMaxLines: {}, maxLines: {} },
      functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [{ id: 'ts-empty-catch', roots: ['src'], extensions: ['.ts'], pattern: 'catch\\s*\\{\\s*\\}', budget: {} }],
      thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
      deadExports: { enabled: false },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    registerKnownRepo(repo, '2026-12-14T08:00:00.000Z', { homeDir: fakeHome });

    // Day 1 morning: first snapshot -> previousDate is null
    const d1a = collectFleetDiagnostics({ homeDir: fakeHome, fresh: true, now: '2026-12-14T09:00:00.000Z' });
    assert.equal(d1a.trend?.previousDate, null);
    assert.equal(d1a.trend?.delta, null);
    assert.equal(d1a.trend?.historyDays, 1);

    // Day 1 evening: same-day overwrite must NOT compare against itself
    const d1b = collectFleetDiagnostics({ homeDir: fakeHome, fresh: true, now: '2026-12-14T18:00:00.000Z' });
    assert.equal(d1b.trend?.previousDate, null);
    assert.equal(d1b.trend?.historyDays, 1);

    // Day 2: introduce a clean-tree failure -> delta must reflect failCount +1, highAnomalies +1
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export function bad() { try { return 1; } catch {} }\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'break'], { cwd: repo, stdio: 'ignore' });
    const d2 = collectFleetDiagnostics({ homeDir: fakeHome, fresh: true, now: '2026-12-15T09:00:00.000Z' });
    assert.equal(d2.trend?.previousDate, '2026-12-14');
    assert.equal(d2.trend?.historyDays, 2);
    assert.equal(d2.trend?.delta?.failCount, 1);
    assert.equal(d2.trend?.delta?.highAnomalies, 1);
    const rendered = formatFleetDiagnosticsReport(d2).join('\n');
    assert.match(rendered, /Trend vs 2026-12-14:.*fail \+1.*high \+1/);

    // Verify counts-only privacy & 14-day retention pruning
    const histPath = path.join(fakeHome, '.code-ratchet', 'fleet-history.json');
    const rawHist = fs.readFileSync(histPath, 'utf8');
    assert.equal(rawHist.includes('src/index.ts'), false, 'fleet-history.json must store counts only, never file paths or snippets');
    const hist = JSON.parse(rawHist);
    for (let day = 1; day <= 15; day++) {
      const k = `2026-11-${String(day).padStart(2, '0')}`;
      hist.days[k] = { ...hist.days['2026-12-14'], date: k };
    }
    fs.writeFileSync(histPath, JSON.stringify(hist, null, 2));
    const d3 = collectFleetDiagnostics({ homeDir: fakeHome, fresh: true, now: '2026-12-16T09:00:00.000Z' });
    const pruned = JSON.parse(fs.readFileSync(histPath, 'utf8'));
    assert.equal(Object.keys(pruned.days).length, 14, 'fleet-history.json must retain at most 14 days');
    assert.equal(d3.trend?.previousDate, '2026-12-15');
    assert.equal(d3.trend?.historyDays, 14);
  });
});

test('Track 1: canonical change-rule normalization & layout onboarding/override approve end-to-end', async () => {
  // 1. Table-driven toCanonicalChangeRule coverage across all 21 reconcile/layout change kinds
  const cases = [
    [{ kind: 'fileSize', key: 'src/a.ts' }, 'file-size'],
    [{ kind: 'functionSize', key: 'src/a.ts::fn' }, 'function-size'],
    [{ kind: 'complexity', key: 'src/a.ts::fn' }, 'complexity'],
    [{ kind: 'pattern', ruleId: 'ts-empty-catch', key: 'src/a.ts' }, 'ts-empty-catch'],
    [{ kind: 'pattern', key: 'src/a.ts' }, 'pattern'],
    [{ kind: 'deadExports', key: 'src/a.ts::foo' }, 'dead-exports'],
    [{ kind: 'thinShim', key: 'src/a.ts::bar' }, 'thin-shim'],
    [{ kind: 'placeholder', key: 'src/a.ts' }, 'placeholder'],
    [{ kind: 'testIntegrity', key: 'test/a.test.ts' }, 'test-integrity'],
    [{ kind: 'duplicateCode', key: 'a<==>b' }, 'duplicate-code'],
    [{ kind: 'fragmentation', key: 'src/a.ts::fn' }, 'fragmentation'],
    [{ kind: 'hardcoding', key: 'src/a.ts' }, 'hardcoding'],
    [{ kind: 'hardcodingSpread', key: 'env:FOO' }, 'hardcoding-spread'],
    [{ kind: 'syncIo', key: 'src/a.ts' }, 'sync-io'],
    [{ kind: 'noUndef', key: 'src/a.ts' }, 'no-undef'],
    [{ kind: 'docSyncPaths', key: 'README.md' }, 'doc-sync'],
    [{ kind: 'docSyncScripts', key: 'README.md' }, 'doc-sync'],
    [{ kind: 'docSyncHandoff', key: 'HANDOFF.md' }, 'doc-sync'],
    [{ kind: 'docSyncBloat', key: 'AGENTS.md' }, 'doc-sync'],
    [{ kind: 'boundaries', ruleId: 'core-no-hooks', key: 'src/a.ts -> src/hooks/b.ts' }, 'boundaries'],
    [{ kind: 'boundariesCycle', ruleId: 'boundaries', key: 'a -> b -> a' }, 'boundaries'],
    [{ kind: 'boundariesScc', ruleId: 'boundaries', key: 'src/a.ts' }, 'boundaries'],
    [{ kind: 'layout', ruleId: 'data-root-lifecycle', key: 'data-root-lifecycle::root-file:data/x.json' }, 'layout'],
  ];
  for (const [change, expected] of cases) {
    assert.equal(toCanonicalChangeRule(change), expected, `toCanonicalChangeRule(${JSON.stringify(change)})`);
  }

  // 2. recordRunStats normalizes prefixed layout:* / boundaries:* rules & layout tighten details
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'layout-approve-repo');
    const cli = path.join(ROOT, 'bin', 'code-ratchet.mjs');
    const env = { ...process.env, CODE_RATCHET_HOME: fakeHome };
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, 'data', 'loose1.json'), '{}\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1, engineGen: 23, roots: ['src'], extensions: ['.ts'], ignore: [],
      fileSize: { defaultMaxLines: 800, maxLines: {} }, functionSize: { enabled: false }, complexity: { enabled: false },
      patterns: [{ id: 'ts-empty-catch', roots: ['src'], extensions: ['.ts'], pattern: 'catch\\s*\\{\\s*\\}', budget: {} }],
      thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false }, deadExports: { enabled: false },
      layout: {
        mode: 'error',
        rules: [{ id: 'data-root-lifecycle', dir: 'data', denyRootFiles: true }],
        baseline: {},
      },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // First approve: initial layout baseline freeze -> onboarding under canonical 'layout' (never raw ruleId)
    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterOnboard = readRepoStats(repo);
    assert.equal(afterOnboard.onboardingApprovals, 1);
    assert.equal(afterOnboard.approvals, 0);
    assert.equal(afterOnboard.onboardingByRule.layout, 1);
    assert.equal(afterOnboard.onboardingByRule['data-root-lifecycle'], undefined);

    // Second approve after adding another loose file -> override under canonical 'layout'
    fs.writeFileSync(path.join(repo, 'data', 'loose2.json'), '{}\n');
    execFileSync(process.execPath, [cli, 'approve', repo], { env, stdio: 'pipe' });
    const afterOverride = readRepoStats(repo);
    assert.equal(afterOverride.approvals, 1);
    assert.equal(afterOverride.approvalsByRule.layout, 1);
    assert.equal(afterOverride.approvalsByRule['data-root-lifecycle'], undefined);

    // Tighten + prefixed rule normalization in recordRunStats
    recordRunStats(repo, {
      source: 'cli',
      blocked: false,
      tightenedChanges: [
        { kind: 'layout', ruleId: 'data-root-lifecycle', key: 'data-root-lifecycle::root-file:data/loose1.json', from: 'baseline', to: null },
      ],
      homeDir: fakeHome,
    });
    recordRunStats(repo, {
      source: 'cli',
      approved: 2,
      approvedRules: ['layout:data-root-lifecycle', 'boundaries:core-no-hooks'],
      homeDir: fakeHome,
    });
    const afterNorm = readRepoStats(repo);
    assert.equal(afterNorm.tightenedByRule.layout, 1);
    assert.equal(afterNorm.tightenedByRule['data-root-lifecycle'], undefined);
    assert.equal(afterNorm.approvalsByRule.layout, 2);
    assert.equal(afterNorm.approvalsByRule.boundaries, 1);

    // Fleet cold + warm cache v3 exposes patternIds, patternBaselines, layoutRuleIds and never leaks layout ruleId into patterns
    const coldFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    const coldRepo = coldFleet.repos[0];
    assert.deepEqual(coldRepo.patternIds, ['ts-empty-catch']);
    assert.deepEqual(coldRepo.patternBaselines, { 'ts-empty-catch': 0 });
    assert.deepEqual(coldRepo.layoutRuleIds, ['data-root-lifecycle']);
    assert.equal(coldFleet.scorecard.rulesById.layout.onboarded, 1);
    assert.equal(coldFleet.scorecard.rulesById.layout.approvals, 2);
    assert.equal(coldFleet.scorecard.rulesById.patterns.details.some(p => p.id === 'data-root-lifecycle'), false);

    const warmFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome });
    assert.equal(warmFleet.repos[0].cached, true);
    assert.deepEqual(warmFleet.repos[0].patternIds, ['ts-empty-catch']);
    assert.deepEqual(warmFleet.repos[0].layoutRuleIds, ['data-root-lifecycle']);
  });
});

test('Track 1: full-rule scorecard config baselines, onboarding matrix, ROI statuses, dynamic patterns & anomalies', () => {
  // 1. Public scorecard boundary exposes all 21 rule groups with valid analyzer labels
  const emptyCard = buildFleetScorecard([]);
  const groupIds = new Set(emptyCard.rules.map(g => g.id));
  for (const expected of [
    'file-size', 'function-size', 'complexity', 'boy-scout', 'fragmentation', 'placeholder',
    'anti-gaming', 'layout', 'nested-button', 'sync-io', 'commit:*', 'hardcoding', 'test-integrity',
    'doc-sync', 'duplicate-code', 'thin-shim', 'no-undef', 'dead-exports', 'boundaries', 'extra:*', 'patterns',
  ]) {
    assert.ok(groupIds.has(expected), `scorecard missing '${expected}'`);
  }
  for (const g of emptyCard.rules) {
    assert.ok(g.analyzer === 'cheap-regex' || g.analyzer === 'heavy-graph', `group '${g.id}' missing valid analyzer`);
  }
  const kindCard = buildFleetScorecard([{
    name: 'kinds',
    path: '/tmp/kinds',
    statsSummary: {
      byRule: {
        'file-size': 1, 'function-size': 1, complexity: 1, 'boy-scout': 1, fragmentation: 1,
        placeholder: 1, 'anti-gaming': 1, layout: 1, 'nested-button': 1, 'sync-io': 1,
        hardcoding: 1, 'test-integrity': 1, 'doc-sync': 1, 'duplicate-code': 1, 'thin-shim': 1,
        'no-undef': 1, 'dead-exports': 1, boundaries: 1, 'boundaries:scc': 1, 'commit:msg': 1,
        'extra:check-meta': 1, 'tauri-ipc': 1,
      },
    },
  }]);
  for (const id of groupIds) {
    if (id === 'patterns') continue;
    assert.ok(kindCard.rulesById[id].caught >= 1, `canonical rule '${id}' failed to route into scorecard`);
  }

  // 2. extractBaselineCountsFromConfig counts watermark-cap maps by entry count, NOT line/score sums
  const cfg = {
    fileSize: { maxLines: { 'src/a.ts': 1200, 'src/b.ts': 1050 } },
    functionSize: { maxLines: { 'src/a.ts::f1': 220, 'src/a.ts::f2': 180, 'src/b.ts::f3': 160 } },
    complexity: { maxScores: { 'src/a.ts::f1': 65 } },
    fragmentation: { baseline: { 'src/a.ts::f1': 9, 'src/b.ts::f2': 11 } },
    duplicateCode: { baseline: ['src/a.ts::x<==>src/b.ts::y'] },
    thinShim: { baseline: { 'src/a.ts': ['s1', 's2'] } },
    placeholder: { baseline: { 'src/a.ts': 3 } },
    layout: { baseline: { 'r1': ['root-file:x', 'subdir:y'] } },
    syncIo: { baseline: { 'src/a.ts': 2 } },
    noUndef: { baseline: { 'src/a.ts': 1 } },
    hardcoding: { baseline: { files: { 'src/a.ts': 2 }, spread: { 'env:FOO': 3 } } },
    deadExports: { baseline: { 'src/a.ts': ['d1'] } },
    testIntegrity: { baseline: { 'test/a.test.ts': 2 } },
    docSync: {
      baseline: {
        paths: { 'README.md': 1 }, scripts: { 'README.md': 1 },
        handoff: { 'HANDOFF.md': 1 }, bloat: { 'AGENTS.md': 185 },
      },
    },
    boundaries: { baseline: { edges: { r1: ['a -> b'] }, cycles: ['a -> b -> a'] } },
    patterns: [
      { id: 'ts-empty-catch', budget: { 'src/a.ts': 2, 'src/b.ts': 1 } },
      { id: 'long-line', budget: {} },
    ],
  };
  const counts = extractBaselineCountsFromConfig(cfg);
  assert.equal(counts['file-size'], 2, 'fileSize must count files, not sum 2250 lines');
  assert.equal(counts['function-size'], 3, 'functionSize must count functions, not sum 560 lines');
  assert.equal(counts.complexity, 1, 'complexity must count functions, not sum score 65');
  assert.equal(counts.fragmentation, 2, 'fragmentation must count entries, not sum param caps');
  assert.equal(counts['duplicate-code'], 1);
  assert.equal(counts['thin-shim'], 2);
  assert.equal(counts.placeholder, 3);
  assert.equal(counts.layout, 2);
  assert.equal(counts['doc-sync'], 4, 'docSync bloat must count docs (1), not sum 185 lines');
  assert.equal(counts.patterns, 3);
  assert.deepEqual(extractPatternBaselineCountsFromConfig(cfg), { 'ts-empty-catch': 3, 'long-line': 0 });

  // 3. classifyApproveChanges: layout + newly covered kinds onboarding vs override
  const emptyCfg = { layout: { baseline: {} }, fileSize: { maxLines: {} }, placeholder: { baseline: {} } };
  const layoutOnboard = classifyApproveChanges(
    [{ kind: 'layout', ruleId: 'data-root', key: 'data-root::root-file:a', from: null, to: 'baseline' }],
    emptyCfg,
    { byRule: {} }
  );
  assert.equal(layoutOnboard.onboardingChanges.length, 1);
  const layoutAfterCatch = classifyApproveChanges(
    [{ kind: 'layout', ruleId: 'data-root', key: 'data-root::root-file:a', from: null, to: 'baseline' }],
    emptyCfg,
    { byRule: { 'layout:data-root': 1 } }
  );
  assert.equal(layoutAfterCatch.overrideChanges.length, 1);
  const layoutPriorBase = classifyApproveChanges(
    [{ kind: 'layout', ruleId: 'data-root', key: 'data-root::root-file:b', from: null, to: 'baseline' }],
    { layout: { baseline: { 'data-root': ['root-file:a'] } } },
    { byRule: {} }
  );
  assert.equal(layoutPriorBase.overrideChanges.length, 1);
  const newlyCoveredOnboard = classifyApproveChanges(
    [
      { kind: 'fileSize', key: 'src/big.ts', from: null, to: 1100 },
      { kind: 'functionSize', key: 'src/big.ts::fn', from: null, to: 180 },
      { kind: 'complexity', key: 'src/big.ts::fn', from: null, to: 48 },
      { kind: 'fragmentation', key: 'src/big.ts::fn', from: null, to: 9 },
      { kind: 'duplicateCode', key: 'a<==>b', from: null, to: 'baseline' },
      { kind: 'thinShim', key: 'src/s.ts::x', from: null, to: 'baseline' },
      { kind: 'placeholder', key: 'src/p.ts', from: null, to: 2 },
    ],
    {},
    { byRule: {} }
  );
  assert.equal(newlyCoveredOnboard.onboardingChanges.length, 7);
  assert.equal(newlyCoveredOnboard.overrideChanges.length, 0);

  // 4. ROI 4-tier boundary matrix via buildFleetScorecard (including recent2d auto-heal for stale lifetime noise)
  const roiCard = buildFleetScorecard([{
    name: 'roi-matrix',
    path: '/tmp/roi-matrix',
    baselineCounts: { 'dead-exports': 0, 'thin-shim': 4 },
    statsSummary: {
      byRule: {
        complexity: 3,
        'function-size': 20,
        boundaries: 11,
        'sync-io': 11,
        'doc-sync': 1,
      },
      approvalsByRule: {
        complexity: 3,
        'function-size': 3,
        boundaries: 19,
        'sync-io': 19,
        hardcoding: 2,
      },
      tightenedByRule: {
        'dead-exports': 3,
        'doc-sync': 3,
      },
    },
    recent2d: {
      byRule: { 'function-size': 1, boundaries: 2 },
      approvalsByRule: { 'function-size': 3 },
    },
  }]);
  // Without recent2d noise, stale lifetime overrides auto-heal to ACTIVE through buildFleetScorecard
  const staleCard = buildFleetScorecard([{
    name: 'healed-stale',
    path: '/tmp/healed-stale',
    statsSummary: { byRule: { complexity: 3 }, approvalsByRule: { complexity: 3 } },
  }]);
  assert.equal(staleCard.rulesById.complexity.status, 'ACTIVE');
  const roiExpected = [
    ['complexity', 'ACTIVE'],
    ['function-size', 'NOISY'],
    ['boundaries', 'ACTIVE'],
    ['sync-io', 'ACTIVE'],
    ['hardcoding', 'ACTIVE'],
    ['doc-sync', 'ACTIVE'],
    ['dead-exports', 'CLEANED'],
    ['thin-shim', 'ACTIVE'],
    ['placeholder', 'SILENT'],
  ];
  for (const [ruleId, expected] of roiExpected) {
    assert.equal(roiCard.rulesById[ruleId].status, expected, `ROI status mismatch for '${ruleId}'`);
  }

  // 5. buildFleetScorecard: boy-scout parent attribution without double-counting, watermark-cap units, Hard Cutover layout, dynamic patterns & anomalies
  const repos = [
    {
      name: 'alpha',
      path: '/tmp/alpha',
      patternIds: ['ts-empty-catch', 'noisy-pat', 'quiet-pat'],
      patternBaselines: { 'ts-empty-catch': 2, 'noisy-pat': 0, 'quiet-pat': 0 },
      layoutRuleIds: ['legacy-layout-rule'],
      baselineCounts: { 'dead-exports': 1, 'file-size': 3, 'function-size': 2, patterns: 2 },
      statsSummary: {
        byRule: {
          'boy-scout:hardcoding': 4,
          'boy-scout:complexity': 3,
          'boy-scout:function-size': 2,
          'pre-edit:boy-scout': 1,
          'boy-scout:custom': 2,
          'pre-edit:ts-empty-catch': 5,
          'noisy-pat': 1,
          'extra:check-meta': 2,
          other: 9,
        },
        approvalsByRule: { 'noisy-pat': 4, 'legacy-layout-rule': 24, 'layout:explicit': 1 },
        onboardingByRule: { 'legacy-layout-rule': 3, layout: 2 },
        tightenedByRule: { 'dead-exports': 3, 'file-size': 1363, fragmentation: 5, 'legacy-layout-rule': 24 },
      },
      recent2d: {
        byRule: { 'noisy-pat': 1, 'pre-edit:ts-empty-catch': 2 },
        approvalsByRule: { 'noisy-pat': 4, layout: 3 },
      },
    },
  ];
  const scorecard = buildFleetScorecard(repos);
  assert.equal(scorecard.rulesById.hardcoding.caught, 4);
  assert.equal(scorecard.rulesById.complexity.caught, 3);
  assert.equal(scorecard.rulesById['function-size'].caught, 2);
  assert.equal(scorecard.rulesById['boy-scout'].caught, 3, 'boy-scout must not double-count parent boy-scout:* catches');
  assert.equal(scorecard.rulesById['extra:*'].caught, 2);
  assert.equal(scorecard.rulesById['dead-exports'].status, 'CLEANED');
  // Hard Cutover on layout: raw legacy layoutRuleIds do NOT inflate layout or leak into patterns; canonical layout / layout:* DO aggregate
  assert.equal(scorecard.rulesById.layout.onboarded, 2);
  assert.equal(scorecard.rulesById.layout.approvals, 1, 'must ignore pre-fix raw legacy-layout-rule approvals');
  assert.equal(scorecard.rulesById.layout.baseline.tightened, 0);
  // Watermark-cap groups keep file/fn counts separate from line/score tightened deltas while preserving CLEANED status
  const fsRule = scorecard.rulesById['file-size'];
  assert.equal(fsRule.isWatermarkCap, true);
  assert.equal(fsRule.baseline.initial, 3, 'must not add tightened line deltas to watermark file count');
  assert.equal(fsRule.baseline.current, 3);
  assert.equal(fsRule.baseline.tightened, 1363);
  assert.equal(fsRule.baseline.reduced, 1363);
  assert.equal(scorecard.rulesById.fragmentation.status, 'CLEANED', 'watermark-cap tighten with 0 current/caught stays CLEANED');

  const patGroup = scorecard.rulesById.patterns;
  assert.equal(patGroup.analyzer, 'cheap-regex');
  assert.deepEqual(patGroup.details.map(d => d.id), ['noisy-pat', 'ts-empty-catch', 'quiet-pat']);
  assert.deepEqual(patGroup.details.map(d => d.status), ['NOISY', 'ACTIVE', 'SILENT']);
  assert.equal(patGroup.details.some(d => d.id === 'legacy-layout-rule' || d.id === 'other' || d.id === 'extra:check-meta'), false);

  const anomalies = [];
  collectPrecisionAnomalies(repos, scorecard, anomalies);
  assert.ok(anomalies.some(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'pattern:noisy-pat'));
  assert.equal(anomalies.some(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'patterns'), false, 'must avoid duplicate aggregate patterns alert');
  assert.ok(anomalies.some(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'layout'));

  // Spread-across-patterns fallback: 3 distinct patterns x 1 override each -> emits aggregate 'patterns' alert
  const spreadRepos = [{
    name: 'beta',
    path: '/tmp/beta',
    patternIds: ['p1', 'p2', 'p3'],
    statsSummary: { byRule: {}, approvalsByRule: { p1: 1, p2: 1, p3: 1 } },
    recent2d: { byRule: {}, approvalsByRule: { p1: 1, p2: 1, p3: 1 } },
  }];
  const spreadAnomalies = [];
  collectPrecisionAnomalies(spreadRepos, buildFleetScorecard(spreadRepos), spreadAnomalies);
  assert.ok(spreadAnomalies.some(a => a.kind === 'LOW_RULE_PRECISION' && a.rule === 'patterns'));

  const formatted = formatFleetScorecardLines(scorecard).join('\n');
  assert.match(formatted, /\[NOISY\]/);
  assert.match(formatted, /\[ACTIVE\]/);
  assert.match(formatted, /\[CLEANED\]/);
  assert.match(formatted, /file-size\s+caught=0, approvals=0, n\/a prec · caps=3 \(tightened -1363\)/);
  assert.match(formatted, /function-size\s+caught=2, approvals=0, 100% prec \(0\/2 override\) · caps=2(?:\n|$)/);
  assert.doesNotMatch(formatted, /debt 1366->3/);
  assert.match(formatted, /\[SILENT\]\s+patterns \[cheap-regex\] \(1\): quiet-pat/);
  assert.match(formatted, /\[SILENT\]\s+cheap-regex/);
  assert.match(formatted, /\[SILENT\]\s+heavy-graph/);
  assert.match(formatted, /noisy-pat/);
  assert.match(formatted, /ts-empty-catch/);

  // Healed historical-noisy rule: lifetime 36.7% override rate, but recent2d 100% -> ACTIVE + 48h precision note
  const healedRepos = [{
    name: 'healed',
    path: '/tmp/healed',
    statsSummary: { byRule: { boundaries: 11 }, approvalsByRule: { boundaries: 19 } },
    recent2d: { byRule: { boundaries: 2 }, approvalsByRule: {} },
  }];
  const healedCard = buildFleetScorecard(healedRepos);
  assert.equal(healedCard.rulesById.boundaries.status, 'ACTIVE');
  assert.match(formatFleetScorecardLines(healedCard).join('\n'), /\[ACTIVE\]\s+boundaries.*36\.7% prec.*48h=100% \(0\/2\)/);

  // DocReminders telemetry aggregation & scorecard line rendering
  const docRemRepos = [{
    name: 'doc-rem-demo',
    path: '/tmp/doc-rem-demo',
    statsSummary: { docSyncReminders: 4, docSyncRefReminders: 3, byRule: { 'doc-sync:bloat': 1 } },
    recent2d: { docSyncReminders: 2, docSyncRefReminders: 2, byRule: { 'doc-sync:bloat': 1 } },
  }];
  const docRemCard = buildFleetScorecard(docRemRepos);
  assert.equal(docRemCard.totals.docSyncReminders, 4);
  assert.equal(docRemCard.totals.docSyncReminders48h, 2);
  assert.equal(docRemCard.totals.docSyncRefReminders, 3);
  assert.equal(docRemCard.totals.docSyncRefReminders48h, 2);
  assert.equal(docRemCard.rulesById['doc-sync'].caught, 1);
  const docRemText = formatFleetScorecardLines(docRemCard).join('\n');
  assert.match(docRemText, /DocReminders=4 \(48h=2, ref=3\)/);

  // P1-1: anti-gaming:* sub-rules (e.g. anti-gaming:suppression) aggregate into anti-gaming and never leak into patterns
  const agRepos = [{
    name: 'ag-demo',
    path: '/tmp/ag-demo',
    patternIds: [],
    statsSummary: {
      byRule: { 'anti-gaming:suppression': 3, 'pre-edit:anti-gaming': 2, 'anti-gaming': 1 },
      approvalsByRule: {},
    },
    recent2d: { byRule: { 'anti-gaming:suppression': 3 }, approvalsByRule: {} },
  }];
  const agCard = buildFleetScorecard(agRepos);
  assert.equal(agCard.rulesById['anti-gaming'].caught, 6);
  assert.equal(agCard.rulesById['anti-gaming'].recent2d.caught, 3);
  assert.equal(agCard.rulesById.patterns.details.length, 0, 'anti-gaming:suppression must not leak into patterns');
});

test('P2-1: Windsurf commit-gate records invalid-config skip instead of commitGatePass, while valid config records normally', async () => {
  await withTempDir(tmp => {
    const badRepo = path.join(tmp, 'ws-bad');
    initGitRepo(badRepo);
    fs.mkdirSync(path.join(badRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(badRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(badRepo, '.ratchet.json'), '{corrupt-json');
    execFileSync('git', ['add', '.'], { cwd: badRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: badRepo, stdio: 'ignore' });

    const badOut = evaluateHookResult(
      JSON.stringify({
        agent_action_name: 'pre_run_command',
        cwd: badRepo,
        tool_info: { command_line: 'git commit -m "feat(src): test"' },
      }),
      { harness: 'windsurf', disableAutoEvolve: true }
    );
    assert.equal(badOut.exitCode, 0);
    const badStats = readRepoStats(badRepo);
    assert.equal(badStats.runs.commitGate, 1);
    assert.equal(badStats.skipReasons['invalid-config'], 1);
    assert.equal(badStats.commitGatePass, 0, 'invalid-config Windsurf commit-gate must not increment commitGatePass');

    // Negative / Normal case: valid config Windsurf commit-gate records commitGatePass / commitGateBlocked
    const okRepo = path.join(tmp, 'ws-ok');
    initGitRepo(okRepo);
    fs.mkdirSync(path.join(okRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(okRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(okRepo);
    const okCfgPath = path.join(okRepo, '.ratchet.json');
    const okCfg = JSON.parse(fs.readFileSync(okCfgPath, 'utf8'));
    okCfg.commit = { mode: 'strict', calibrated: true, modules: { src: { paths: ['src/**'], risk: 'business' } } };
    fs.writeFileSync(okCfgPath, `${JSON.stringify(okCfg, null, 2)}\n`);
    execFileSync('git', ['add', '.'], { cwd: okRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore(src): init'], { cwd: okRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(okRepo, 'src', 'a.ts'), 'export const a = 2;\n');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: okRepo, stdio: 'ignore' });
    const okOut = evaluateHookResult(
      JSON.stringify({
        agent_action_name: 'pre_run_command',
        cwd: okRepo,
        tool_info: { command_line: 'git commit -m "fix(src): update counter value"' },
      }),
      { harness: 'windsurf', disableAutoEvolve: true }
    );
    assert.equal(okOut.exitCode, 0, `unexpected windsurf block: ${okOut.stderr}`);
    const okStats = readRepoStats(okRepo);
    assert.equal(okStats.commitGatePass, 1);
    assert.equal(okStats.skipReasons?.['invalid-config'], undefined);
  });
});

test('Scorecard tracks commit:* sub-rules without fake precision and REPEATED_RULE_BLOCK surfaces daily rule bursts', async () => {
  // 1. Scorecard: commit:* and extra:* report precisionPct=null (n/a prec), populate sub-rule breakdown
  const card = buildFleetScorecard([{
    name: 'demo-commit',
    path: '/tmp/demo-commit',
    statsSummary: { byRule: { 'commit:too-large': 5, 'commit:msg': 3, 'extra:fmt': 2 }, approvalsByRule: {} },
    recent2d: { byRule: { 'commit:too-large': 4, 'extra:fmt': 1 }, approvalsByRule: {} },
  }]);
  const commitRule = card.rulesById['commit:*'];
  const extraRule = card.rulesById['extra:*'];
  assert.equal(commitRule.caught, 8);
  assert.equal(commitRule.precisionPct, null, 'commit:* must not report fake 100% precision');
  assert.equal(commitRule.recent2d.precisionPct, null);
  assert.equal(commitRule.status, 'ACTIVE');
  assert.equal(extraRule.precisionPct, null, 'extra:* must not report fake 100% precision');
  assert.deepEqual(
    commitRule.details.map(d => [d.id, d.caught, d.recent2d.caught]),
    [['commit:too-large', 5, 4], ['commit:msg', 3, 0]]
  );
  const formatted = formatFleetScorecardLines(card).join('\n');
  assert.match(formatted, /commit:\*\s+caught=8.*n\/a prec/);
  assert.match(formatted, /breakdown:\s+commit:too-large=5 \(48h=4\), commit:msg=3/);

  // 2. REPEATED_RULE_BLOCK: merges daily 2d counts even after stats.recent rollover & when hotPairs exist,
  //    excludes ask-only anti-gaming rules, and auto-heals once >2d old.
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'burst-repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repo, stdio: 'ignore' });

    const nowIso = new Date().toISOString();
    // 4 blocks on commit:too-large that get pushed out of the 30-item stats.recent ring buffer
    for (let i = 0; i < 4; i++) {
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: ['[commit:too-large] Staged 900 changed lines'], now: nowIso, homeDir: fakeHome });
    }
    // Ask-only confirmation asks (both anti-gaming and test-integrity) must NOT fire REPEATED_RULE_BLOCK
    for (let i = 0; i < 4; i++) {
      recordRunStats(repo, { source: 'pre-edit', asked: true, errors: ['[pre-edit:anti-gaming] .ratchet.json'], now: nowIso, homeDir: fakeHome });
      recordRunStats(repo, { source: 'pre-edit', asked: true, errors: ['[pre-edit:test-integrity] test/a.test.ts: skipped'], now: nowIso, homeDir: fakeHome });
    }
    // Hard-denied protected-path rolled out of stats.recent MUST still surface via daily 2d
    for (let i = 0; i < 3; i++) {
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: ['[pre-edit:protected-path] gen/a.ts: protected'], now: nowIso, homeDir: fakeHome });
    }
    // 5 rolled-out commit:too-large blocks + 2 recent hotPair blocks -> BOTH hotPair (2x) and total burst (11x) surface
    for (let i = 0; i < 5; i++) {
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: [`[commit:too-large] src/p${i}.tsx: Staged 900 changed lines`], now: nowIso, homeDir: fakeHome });
    }
    // Push earlier events out of stats.recent with 26 unrelated events + 2 hot-pair commit:too-large + 2 hot-pair long-line blocks
    for (let i = 0; i < 26; i++) {
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: ['[commit:msg] Missing scope'], now: nowIso, homeDir: fakeHome });
    }
    for (let i = 0; i < 2; i++) {
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: ['[commit:too-large] src/hot.tsx: Staged 950 changed lines'], now: nowIso, homeDir: fakeHome });
      recordRunStats(repo, { source: 'pre-edit', blocked: true, errors: ['[long-line] src/a.ts: 1 > 0'], now: nowIso, homeDir: fakeHome });
    }

    const fleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    const rep = fleet.anomalies.find(a => a.kind === 'REPEATED_RULE_BLOCK');
    assert.ok(rep, 'expected REPEATED_RULE_BLOCK anomaly');
    assert.ok(rep.evidence.some(e => e.target === 'long-line @ src/a.ts' && e.count === 2), 'hotPair must remain');
    assert.equal(rep.evidence.some(e => e.target === 'long-line'), false, 'exact-count hotPair must not duplicate rule entry');
    assert.ok(rep.evidence.some(e => e.target === 'commit:too-large @ src/hot.tsx' && e.count === 2), 'hotPair for commit:too-large must surface');
    assert.ok(rep.evidence.some(e => e.target === 'commit:too-large' && e.count === 11), 'rolled-over daily 2d burst must not be masked by a small hotPair');
    assert.ok(rep.evidence.some(e => e.target === 'pre-edit:protected-path' && e.count === 3), 'hard-denied protected-path must not be filtered as ask-only');
    assert.equal(rep.evidence.some(e => e.target.includes('anti-gaming')), false, 'ask-only anti-gaming must not enter REPEATED_RULE_BLOCK');
    assert.equal(rep.evidence.some(e => e.target.includes('test-integrity')), false, 'ask-only test-integrity must not enter REPEATED_RULE_BLOCK');

    // Auto-heal reverse check: if now is 3 days later, stale daily buckets must NOT emit REPEATED_RULE_BLOCK
    const threeDaysLater = new Date(Date.now() + 3 * 86400_000).toISOString();
    const healed = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true, now: threeDaysLater });
    assert.equal(healed.anomalies.some(a => a.kind === 'REPEATED_RULE_BLOCK'), false);
  });

  // 3. tauri-ipc routes to its own built-in scorecard group (never leaks into patterns)
  const tauriCard = buildFleetScorecard([{
    name: 'tauri-app',
    path: '/tmp/tauri-app',
    patternIds: [],
    statsSummary: { byRule: { 'tauri-ipc': 4 }, approvalsByRule: {} },
    recent2d: { byRule: { 'tauri-ipc': 2 }, approvalsByRule: {} },
  }]);
  assert.equal(tauriCard.rulesById['tauri-ipc'].caught, 4);
  assert.equal(tauriCard.rulesById['tauri-ipc'].recent2d.caught, 2);
  assert.equal(tauriCard.rulesById['tauri-ipc'].precisionPct, null);
  assert.equal(tauriCard.rulesById.patterns.details.some(d => d.id === 'tauri-ipc'), false, 'tauri-ipc must not leak into patterns');

  // 4. Stale transitive boundary baseline edge (' ~~> ') extracts clean source file path in analyzeDebt
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'trans-debt');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.boundaries = {
      mode: 'error',
      rules: [{ id: 'no-fs', from: 'src/core/**', denyTransitive: ['node:fs'] }],
      baseline: { edges: { 'no-fs': ['src/core/a.ts ~~> node:fs'] }, cycles: [] },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const debt = analyzeDebt(repo);
    const item = debt.tiers.P1.items.find(i => i.kind === 'boundaries-edge' && i.target === 'src/core/a.ts ~~> node:fs');
    assert.ok(item, 'expected stale transitive boundary debt item');
    assert.equal(item.file, 'src/core/a.ts', 'transitive edge file must strip ~~> suffix');
  });
});

test('causal telemetry: per-rule retry/bypass attribution, reminder adoption (docSync/parity/surgical), pre-edit ask allow rate, and legacy stats compat', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'causal-repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'big.mjs'), `${Array.from({ length: 12 }, (_, i) => `const x${i} = ${i};`).join('\n')}\n`);
    initConfig(repo);

    // 1. Per-rule retry count & bypass attribution (including partial-fix resolution + TTL negative bound)
    const t0 = Date.parse('2026-12-27T01:00:00Z');
    const iso = offSec => new Date(t0 + offSec * 1000).toISOString();
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(0),
      errors: ['[ts-empty-catch] src/a.mjs:1 empty catch', '[complexity] src/a.mjs::f score=45'],
    });
    // Next block: ts-empty-catch fixed, complexity still failing -> ts-empty-catch resolves with 1 block
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(10),
      errors: ['[complexity] src/a.mjs::f score=43'],
    });
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(20),
      errors: ['[complexity] src/a.mjs::f score=41'],
    });
    // Third try passes -> complexity resolves with 3 blocks
    recordRunStats(repo, { source: 'hook', blocked: false, homeDir: fakeHome, now: iso(30), touchedFiles: ['src/a.mjs'] });

    // Trigger dead-exports block then bypass with no explicit errors -> must infer bypassedByRule['dead-exports'] = 1
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(40),
      errors: ['[dead-exports] src/a.mjs:1 unused'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: iso(50),
      detail: 'stop_hook_active=true', files: ['src/a.mjs'],
    });

    // Reverse check: pending block on a disjoint file (.ratchet.json) must NOT be misattributed to bypass on src/c.mjs
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(55),
      errors: ['[anti-gaming] .ratchet.json: raising functionSize.defaultMaxLines (150 -> 200)'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: iso(58),
      detail: 'executionNum >= 2', files: ['src/c.mjs'],
    });

    // Reverse check: file-less repo-level pending block remains eligible when bypass omits matching files
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(59),
      errors: ['[doc-sync] repo-wide missing changelog entry'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: iso(59.5),
      detail: 'executionNum >= 2', files: ['src/c.mjs'],
    });

    // Reverse check: stale block (> 30 min old) must NOT be misattributed to a later unrelated bypass
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: iso(60),
      errors: ['[long-line] src/b.mjs:1 >160'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: iso(60 + 35 * 60),
      detail: 'stop_hook_active=true', files: ['src/b.mjs'],
    });

    let st = readRepoStats(repo);
    let summary = summarizeCausalTelemetry(st);
    assert.equal(summary.avgRetriesToResolveByRule['ts-empty-catch'], 1);
    assert.equal(summary.avgRetriesToResolveByRule.complexity, 3);
    assert.equal(summary.bypassedByRule['dead-exports'], 1);
    assert.equal(summary.bypassedByRule['anti-gaming'], undefined, 'disjoint-file pending block must not be misattributed');
    assert.equal(summary.bypassedByRule['doc-sync'], 1, 'file-less repo-level pending block should still infer');
    assert.equal(summary.bypassedByRule['long-line'], undefined, 'expired pending block must not be attributed to later bypass');
    const bypEvent = st.recent.find(e => e.kind === 'bypassed' && e.rules?.includes('dead-exports'));
    assert.ok(bypEvent?.inferredRules, 'inferred bypass rules should be tagged in recent');

    // 2. Reminder next-turn adoption: docSync (adopted), parity (ignored on commit pass), surgicalHint (adopted + ignored)
    const tRem = t0 + 40 * 60 * 1000;
    const remIso = offSec => new Date(tRem + offSec * 1000).toISOString();
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: false, homeDir: fakeHome, now: remIso(0),
      docSyncReminder: 'ref', docSyncTargets: ['README.md'],
      parityReminder: true, parityTargets: ['src/b.mjs'],
    });
    // Agent updates README.md (docSync adopted), does NOT touch src/b.mjs, then re-runs commit -> parity ignored
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\nUpdated docs.\n');
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: false, homeDir: fakeHome, now: remIso(15),
      touchedFiles: ['src/a.mjs', 'README.md'],
    });

    // Surgical split hint #1 -> file shrinks before next pass -> adopted
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: remIso(25),
      errors: ['[file-size] src/big.mjs: 12 lines > cap 10\n    surgical split hint: extract helper'],
    });
    fs.writeFileSync(path.join(repo, 'src', 'big.mjs'), 'export const slim = 1;\n');
    recordRunStats(repo, { source: 'hook', blocked: false, homeDir: fakeHome, now: remIso(35), touchedFiles: ['src/big.mjs'] });

    // Surgical split hint #2 -> file unchanged and bypassed -> ignored
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: remIso(45),
      errors: ['[file-size] src/big.mjs: 12 lines > cap 10\n    surgical split hint: extract helper'],
    });
    recordRunStats(repo, { source: 'hook', bypassed: true, homeDir: fakeHome, now: remIso(55), files: ['src/big.mjs'] });

    st = readRepoStats(repo);
    summary = summarizeCausalTelemetry(st);
    assert.deepEqual(summary.reminderAdoption.docSync, { sent: 1, adopted: 1, ignored: 0, adoptionPct: 100 });
    assert.deepEqual(summary.reminderAdoption.parity, { sent: 1, adopted: 0, ignored: 1, adoptionPct: 0 });
    assert.deepEqual(summary.reminderAdoption.surgicalHint, { sent: 2, adopted: 1, ignored: 1, adoptionPct: 50 });

    // 3. Real pre-edit ask -> Allow (edit lands on disk) vs Deny (edit rejected / rewritten without directive)
    const targetFile = path.join(repo, 'src', 'a.mjs');
    const askAllowPayload = JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: targetFile, content: '// ratchet-ignore: justified\nexport const a = 2;\n' },
    });
    const ask1 = evaluatePreEditResult(askAllowPayload, { harness: 'claude', env: {} });
    assert.match(ask1.stdout, /"permissionDecision":"ask"/);
    // Simulate human clicking Allow -> file written to disk, then next pre-edit runs
    fs.writeFileSync(targetFile, '// ratchet-ignore: justified\nexport const a = 2;\n');
    evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: path.join(repo, 'src', 'b.mjs'), content: 'export const b = 2;\n' },
      }),
      { harness: 'claude', env: {} }
    );

    // Second ask -> human clicks Deny -> file stays unchanged on disk -> settled as denied on next hook
    const ask2 = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: path.join(repo, 'src', 'b.mjs'), content: '// ratchet-ignore: nope\nexport const b = 3;\n' },
      }),
      { harness: 'claude', env: {} }
    );
    assert.match(ask2.stdout, /"permissionDecision":"ask"/);
    recordRunStats(repo, { source: 'hook', blocked: false, homeDir: fakeHome });

    st = readRepoStats(repo);
    summary = summarizeCausalTelemetry(st);
    assert.equal(summary.preEditAskResolution.allowed, 1);
    assert.equal(summary.preEditAskResolution.denied, 1);
    assert.equal(summary.preEditAskResolution.allowPct, 50);
    assert.deepEqual(summary.preEditAskResolution.byRule['pre-edit:anti-gaming'], {
      allowed: 1, denied: 1, allowPct: 50,
    });

    // Formatting & fleet scorecard surface causal metrics cleanly
    const repoText = formatRepoStatsLines(st).join('\n');
    assert.match(repoText, /Causal metrics\s+:/);
    assert.match(repoText, /bypassed=\[dead-exports:1/);
    assert.match(repoText, /avgRetries=\[complexity:3/);
    assert.match(repoText, /adopt=\[docSync=100%\(1\/1\), parity=0%\(0\/1\), surgical=50%\(1\/2\)\]/);
    assert.match(repoText, /askAllow=50%\(1\/2\)/);

    const card = buildFleetScorecard([{
      name: 'causal-repo',
      path: repo,
      patternIds: [],
      statsSummary: st,
      recent2d: null,
    }]);
    assert.equal(card.causal.preEditAskResolution.allowPct, 50);
    assert.equal(card.causal.avgRetriesToResolveByRule.complexity, 3);
    assert.equal(card.causal.bypassedByRule['dead-exports'], 1);
    const cardText = formatFleetScorecardLines(card).join('\n');
    assert.match(cardText, /Causal:.*Bypassed=\[dead-exports:1.*AskAllow=50%\(1\/2\)/);

    // 4. Legacy stats compatibility: missing causal fields must degrade cleanly with zero noise
    const legacyStats = {
      v: 1, since: '2026-12-01T00:00:00Z', runs: { hook: 1, preEdit: 0, commitGate: 0, cli: 0 },
      hookPass: 1, hookBlocked: 0, byRule: {}, recent: [],
    };
    const legacySum = summarizeCausalTelemetry(legacyStats);
    assert.deepEqual(legacySum.bypassedByRule, {});
    assert.deepEqual(legacySum.avgRetriesToResolveByRule, {});
    assert.equal(legacySum.preEditAskResolution.allowPct, null);
    assert.equal(formatRepoStatsLines(legacyStats).some(l => l.includes('Causal metrics')), false);
  });
});

test('Telemetry alerts: HOOK_RETRY_LOOP (high) with anti-FP and 2d decay', async () => {
  await withTempDir(async tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
    initConfig(repo);
    registerKnownRepo(repo, { homeDir: fakeHome });

    const nowMs = Date.parse('2026-12-28T05:00:00Z');
    const isoAt = deltaMs => new Date(nowMs + deltaMs).toISOString();

    // 1. Single bypass must NOT fire HOOK_RETRY_LOOP
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: isoAt(-600_000),
      errors: ['[anti-gaming] .ratchet.json: raising fileSize.defaultMaxLines (1000 -> 1500)'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: isoAt(-590_000),
      detail: 'executionNum >= 2', files: ['.ratchet.json'],
    });
    // Disjoint-file bypass must not pollute anti-gaming loop counts
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: isoAt(-580_000),
      detail: 'executionNum >= 2', files: ['src/unrelated.mjs'],
    });
    // Dead mixed-module alert must not be emitted or aggregated
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: true, homeDir: fakeHome, now: isoAt(-480_000),
      errors: ['[commit:mixed-modules] Isolated referee/governance [.ratchet.json] cannot be mixed with non-isolated file(s) [src/a.mjs]'],
    });

    const belowThreshold = collectFleetDiagnostics({ homeDir: fakeHome, now: isoAt(0), fresh: true });
    assert.equal(belowThreshold.repos[0].cached, false);
    assert.equal(belowThreshold.anomalies.some(a => a.kind === 'HOOK_RETRY_LOOP'), false);
    assert.equal(belowThreshold.anomalies.some(a => a.kind === 'CROSS_MODULE_HOTSPOT'), false);

    // 2. Second retry-cap bypass for the same rule triggers HOOK_RETRY_LOOP (high)
    recordRunStats(repo, {
      source: 'hook', blocked: true, homeDir: fakeHome, now: isoAt(-300_000),
      errors: ['[anti-gaming] .ratchet.json: raising fileSize.defaultMaxLines (1000 -> 1500)'],
    });
    recordRunStats(repo, {
      source: 'hook', bypassed: true, homeDir: fakeHome, now: isoAt(-290_000),
      detail: 'executionNum >= 2', files: ['.ratchet.json'],
    });

    const st = readRepoStats(repo);
    assert.equal(st.commitMixedPairs, undefined, 'removed commitMixedPairs must not be written');

    const fleet = collectFleetDiagnostics({ homeDir: fakeHome, now: isoAt(0), fresh: true });
    assert.equal(fleet.repos[0].cached, false);
    const loopAlert = fleet.anomalies.find(a => a.kind === 'HOOK_RETRY_LOOP');
    assert.ok(loopAlert, 'expected HOOK_RETRY_LOOP anomaly');
    assert.equal(loopAlert.severity, 'high');
    assert.equal(loopAlert.count, 2);
    assert.equal(loopAlert.evidence[0].target, 'anti-gaming');
    assert.equal(fleet.anomalies.some(a => a.kind === 'CROSS_MODULE_HOTSPOT'), false);

    const report = formatFleetDiagnosticsReport(fleet).join('\n');
    assert.match(report, /\[HIGH\] \[HOOK_RETRY_LOOP\]/);
    assert.doesNotMatch(report, /CROSS_MODULE_HOTSPOT/);

    // 3. Reverse check: 3 days later the 2-day signal auto-heals
    const healed = collectFleetDiagnostics({ homeDir: fakeHome, now: isoAt(3 * 86400_000), fresh: true });
    assert.equal(healed.repos[0].cached, false);
    assert.equal(healed.anomalies.some(a => a.kind === 'HOOK_RETRY_LOOP'), false);
    assert.equal(healed.anomalies.some(a => a.kind === 'CROSS_MODULE_HOTSPOT'), false);
  });
});

test('causal telemetry: shell-commit episodes stay isolated from file-edit pre-edit and Stop hook passes', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'shell-commit-isolation');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 1;\n');
    initConfig(repo);

    const t0 = Date.parse('2026-12-29T01:00:00Z');
    const iso = offSec => new Date(t0 + offSec * 1000).toISOString();

    // Seed both a shell-commit quality episode and a file-edit pre-edit boundary episode
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: true, homeDir: fakeHome, now: iso(0),
      errors: ['[commit:quality] [dead-exports] src/a.mjs:1 unused export'],
    });
    recordRunStats(repo, {
      source: 'pre-edit', blocked: true, homeDir: fakeHome, now: iso(5),
      errors: ['[pre-edit:boundaries] src/x.mjs:1 forbidden import'],
    });

    // Reverse check 1: mid-way pre-edit allow must NOT resolve shell-commit episodes
    recordRunStats(repo, {
      source: 'pre-edit', blocked: false, homeDir: fakeHome, now: iso(10),
      touchedFiles: ['src/a.mjs'],
    });
    // Reverse check 2: Stop hook pass must NOT resolve shell-commit episodes (even on same file)
    recordRunStats(repo, {
      source: 'hook', blocked: false, homeDir: fakeHome, now: iso(15),
      touchedFiles: ['src/a.mjs'],
    });
    // Reverse check 3: unrelated shell-commit failure ([commit:msg]) must NOT resolve pre-edit:boundaries
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: true, homeDir: fakeHome, now: iso(20),
      errors: ['[commit:msg] Commit message missing Why/Changes body'],
    });

    let st = readRepoStats(repo);
    assert.deepEqual(st.pendingCausal.blockedEpisodes['pre-edit:boundaries']?.sources, ['pre-edit']);
    assert.deepEqual(st.pendingCausal.blockedEpisodes['commit:msg']?.sources, ['commit-gate']);
    assert.equal(st.ruleEpisodes['dead-exports']?.resolved, 1);
    assert.equal(st.ruleEpisodes['commit:quality']?.resolved, 1);
    assert.equal(st.ruleEpisodes['pre-edit:boundaries'], undefined);

    // Re-trigger shell-commit quality block on src/a.mjs, verify neither pre-edit allow nor Stop pass closes it
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: true, homeDir: fakeHome, now: iso(25),
      errors: ['[commit:quality] [dead-exports] src/a.mjs:1 unused export'],
    });
    recordRunStats(repo, {
      source: 'pre-edit', blocked: false, homeDir: fakeHome, now: iso(30),
      touchedFiles: ['src/a.mjs'],
    });
    recordRunStats(repo, {
      source: 'hook', blocked: false, homeDir: fakeHome, now: iso(35),
      touchedFiles: ['src/a.mjs'],
    });
    st = readRepoStats(repo);
    assert.deepEqual(st.pendingCausal.blockedEpisodes['commit:quality']?.sources, ['commit-gate']);
    assert.deepEqual(st.pendingCausal.blockedEpisodes['dead-exports']?.sources, ['commit-gate']);
    assert.equal(st.ruleEpisodes['dead-exports']?.resolved, 1);
    assert.equal(st.ruleEpisodes['commit:quality']?.resolved, 1);

    // Positive check: fixing in src/b.mjs and passing shell-commit resolves commit-gate episodes
    // while leaving the pre-edit:boundaries episode untouched
    recordRunStats(repo, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: false, homeDir: fakeHome, now: iso(40),
      touchedFiles: ['src/b.mjs'],
    });
    st = readRepoStats(repo);
    assert.equal(st.pendingCausal.blockedEpisodes['commit:quality'], undefined);
    assert.equal(st.pendingCausal.blockedEpisodes['dead-exports'], undefined);
    assert.equal(st.pendingCausal.blockedEpisodes['commit:msg'], undefined);
    assert.deepEqual(st.pendingCausal.blockedEpisodes['pre-edit:boundaries']?.sources, ['pre-edit']);
    assert.equal(st.ruleEpisodes['dead-exports']?.resolved, 2);
    assert.equal(st.ruleEpisodes['commit:quality']?.resolved, 2);
    assert.equal(st.ruleEpisodes['commit:msg']?.resolved, 1);
    assert.equal(st.ruleEpisodes['pre-edit:boundaries'], undefined);

    // Legacy compat: even if a persisted episode has sources=['pre-edit'] for a commit: rule,
    // Stop hook pass and file-edit pre-edit allow must not resolve it.
    st.pendingCausal.blockedEpisodes['commit:legacy'] = {
      count: 1, firstAt: iso(45), lastAt: iso(45), files: ['src/a.mjs'], sources: ['pre-edit'],
    };
    fs.writeFileSync(path.join(repo, '.git', 'code-ratchet.stats.json'), `${JSON.stringify(st, null, 2)}\n`);
    recordRunStats(repo, {
      source: 'hook', blocked: false, homeDir: fakeHome, now: iso(50),
      touchedFiles: ['src/a.mjs'],
    });
    recordRunStats(repo, {
      source: 'pre-edit', blocked: false, homeDir: fakeHome, now: iso(55),
      touchedFiles: ['src/a.mjs'],
    });
    st = readRepoStats(repo);
    assert.ok(st.pendingCausal.blockedEpisodes['commit:legacy'], 'Stop/pre-edit pass must not close commit-scope rule');
  });
});
