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
import { buildFleetScorecard, classifyApproveChanges } from '../src/telemetry/fleet-scorecard.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { installHarness } from '../src/hooks/installer.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';
import { recordSessionTouch } from '../src/hooks/sessions.mjs';
import {
  readGlobalInternalErrors, readRepoStats, recordInternalError, recordRunStats,
} from '../src/telemetry/stats.mjs';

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

    // 3. Untrusted extraCheck wiring in evaluateHookResult -> info HOOK_SKIP_ANOMALY
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    cfg.extraChecks = [{ name: 'untrusted-demo', command: 'node -e "process.exit(0)"' }];
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    const extraRes = evaluateHookResult(
      JSON.stringify({ cwd: repo, session_id: 'owner-sess', hook_event_name: 'Stop' }),
      { harness: 'claude', disableAutoEvolve: true }
    );
    assert.equal(extraRes.exitCode, 0);
    const afterExtra = readRepoStats(repo);
    assert.equal(afterExtra.skipReasons['untrusted-extra'], 1);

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

    // Boundary check: 3000ms hook and 500ms pre-edit must NOT trigger SLOW_HOOK_RUNTIME
    recordRunStats(repo, { source: 'hook', blocked: false, durationMs: 3000, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', blocked: false, durationMs: 500, homeDir: fakeHome });
    const atBoundary = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(atBoundary.anomalies.some(a => a.kind === 'SLOW_HOOK_RUNTIME'), false);
    assert.equal(atBoundary.repos[0].recent2d.maxHookMs, 3000);
    assert.equal(atBoundary.repos[0].recent2d.maxPreEditMs, 500);

    // Exceeding thresholds (3001ms / 501ms) triggers SLOW_HOOK_RUNTIME (medium)
    recordRunStats(repo, { source: 'hook', blocked: false, durationMs: 3001, homeDir: fakeHome });
    recordRunStats(repo, { source: 'pre-edit', blocked: false, durationMs: 501, homeDir: fakeHome });
    const stats = readRepoStats(repo);
    assert.equal(stats.slowHookCount, 1);
    assert.equal(stats.slowPreEditCount, 1);

    // Stale 8-day-old repo & global internal errors must auto-heal after 7 clean days
    const eightDaysAgo = new Date(Date.now() - 8 * 86400_000).toISOString();
    recordInternalError(repo, { source: 'hook', error: new Error('old-repo-crash'), now: eightDaysAgo, homeDir: fakeHome });
    recordInternalError(null, { source: 'hook', harness: 'claude', error: new Error('old-global-crash'), now: eightDaysAgo, homeDir: fakeHome });
    const healedFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(healedFleet.globalInternalErrors.length, 0);
    assert.equal(healedFleet.anomalies.some(a => a.kind === 'HOOK_INTERNAL_ERROR'), false);
    assert.equal(healedFleet.repos[0].recent2d.internalErrors7d, 0);
    const slowAnomaly = healedFleet.anomalies.find(a => a.kind === 'SLOW_HOOK_RUNTIME');
    assert.equal(slowAnomaly?.severity, 'medium');

    // Fresh global + repo internal errors surface high-severity HOOK_INTERNAL_ERROR and top-level globalInternalErrors
    recordInternalError(repo, { source: 'pre-edit', error: new Error('fresh-repo-crash'), homeDir: fakeHome });
    recordInternalError(null, { source: 'hook', harness: 'codex', error: new Error('fresh-global-crash'), homeDir: fakeHome });
    const alertFleet = collectFleetDiagnostics({ repos: [repo], homeDir: fakeHome, fresh: true });
    assert.equal(alertFleet.globalInternalErrors.length, 1);
    assert.equal(alertFleet.repos[0].recent2d.internalErrors7d, 1);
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
