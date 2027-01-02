import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  consumePolicyCommitAskTicket,
  recordPolicyCommitAskTicket,
} from '../src/hooks/commit-policy.mjs';
import { buildCommitPlanForRepo, evaluatePreCommitCommand, runCommitGate } from '../src/hooks/commit-guard.mjs';
import { classifyFileModule, formatCommitPlanText, resolveCommitConfig } from '../src/hooks/commit-plan.mjs';
import { parseGitTransactions } from '../src/hooks/commit-shell.mjs';
import { installGitHook } from '../src/hooks/installer.mjs';
import { parseRatchetConfig, parseToolSuppressions } from '../src/contracts.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { approveConfig, initConfig, runCheck } from '../src/core.mjs';
import {
  collectUnlinkedImportTargets,
  getHookBypassReason,
  shouldBypassHook,
} from '../src/hooks/hook-proto.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';
import { enqueuePreInvocationBrief, evaluatePreInvocationResult } from '../src/hooks/pre-invocation.mjs';
import { hasSessionReminderKey, recordSessionReminderKey, recordSessionTouch } from '../src/hooks/sessions.mjs';
import { readGlobalInternalErrors, readRepoStats } from '../src/telemetry/stats.mjs';
import { parseErrorLocation } from '../src/telemetry/stats-outcomes.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRE_EDIT_HOOK_PATH = path.join(ROOT_DIR, 'scripts', 'pre-edit-hook.mjs');
const PRE_INVOCATION_HOOK_PATH = path.join(ROOT_DIR, 'scripts', 'pre-invocation-hook.mjs');
const STOP_HOOK_PATH = path.join(ROOT_DIR, 'scripts', 'stop-hook.mjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-hg-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function initGitRepo(repo) {
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo, stdio: 'ignore' });
}

function commitAll(repo, msg = 'chore(core): initial commit') {
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', msg], { cwd: repo, stdio: 'ignore' });
}

function runPreEditScript(stdinText, args = [], cwd = os.tmpdir()) {
  return execFileSync(process.execPath, [PRE_EDIT_HOOK_PATH, ...args], {
    cwd,
    input: stdinText,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function runStopHookScript(stdinText, args = [], cwd = os.tmpdir()) {
  return execFileSync(process.execPath, [STOP_HOOK_PATH, ...args], {
    cwd,
    input: stdinText,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('S-06 + S-08 + O-06 + S-10: commit-guard -F containment, shell bypasses, merge/rebase exemption, and commit-plan -- quoting', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'billing'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export const login = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'pay.ts'), 'export const pay = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 1,
      modules: {
        auth: { paths: ['src/auth/**'], risk: 'business' },
        billing: { paths: ['src/billing/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'feat(auth): initial');

    // 1. S-06: -F / --file outside repo/.git/tmp is rejected WITHOUT reading or leaking content
    const secretFile = path.join(os.homedir(), `.ratchet-nonexistent-secret-${process.pid}`);
    const outsideSecret = path.join(sandbox, 'secret-outside.txt');
    fs.writeFileSync(outsideSecret, 'AWS_SECRET_ACCESS_KEY=SUPER_SECRET_LINE\n');
    const outsideMsgRes = evaluatePreCommitCommand(`git commit -F ${JSON.stringify(outsideSecret)}`, repo);
    assert.equal(outsideMsgRes.decision, 'deny');
    assert.ok(!outsideMsgRes.reasons.join('\n').includes('SUPER_SECRET_LINE'), 'must never echo external secret file content');

    // Even if symlink inside repo points outside, refuse without reading
    const symMsg = path.join(repo, 'sym-msg.txt');
    fs.symlinkSync(outsideSecret, symMsg);
    const symMsgRes = evaluatePreCommitCommand('git commit -F sym-msg.txt', repo);
    assert.equal(symMsgRes.decision, 'deny');
    assert.ok(!symMsgRes.reasons.join('\n').includes('SUPER_SECRET_LINE'));
    fs.rmSync(symMsg, { force: true });
    void secretFile;

    // -F inside os.tmpdir() is readable, validates message, and never leaks line content in error
    const tmpMsg = path.join(os.tmpdir(), `ratchet-tmp-msg-${process.pid}.txt`);
    fs.writeFileSync(tmpMsg, 'SENSITIVE_TMP_HEADER_TOKEN\n');
    try {
      const tmpMsgRes = evaluatePreCommitCommand(`git commit -F ${JSON.stringify(tmpMsg)}`, repo);
      assert.equal(tmpMsgRes.decision, 'deny');
      assert.ok(!tmpMsgRes.reasons.join('\n').includes('SENSITIVE_TMP_HEADER_TOKEN'));
    } finally {
      fs.rmSync(tmpMsg, { force: true });
    }

    // 2. S-08: --untracked-files --no-verify, git.exe, shell keywords, sh -c, GIT_CONFIG_COUNT, forged Merge
    for (const cmd of [
      'git commit --untracked-files --no-verify -m "fix(auth): update login flow" -m "Why: a\nChanges: b\nVerified: c"',
      'git.exe commit --no-verify -m "wip"',
      '{ git commit --no-verify -m "wip"; }',
      '! git commit --no-verify -m "wip"',
      'if git commit --no-verify -m "wip"; then echo ok; fi',
      'sh -c \'git commit --no-verify -m "wip"\'',
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "fix(auth): x" -m "Why: a\nChanges: b\nVerified: c"',
      'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null && git commit -m "fix(auth): x" -m "Why: a\nChanges: b\nVerified: c"',
    ]) {
      const res = evaluatePreCommitCommand(cmd, repo);
      assert.equal(res.decision, 'deny', `expected deny for bypass: ${cmd}`);
      assert.ok(res.reasons.some(r => r.includes('[commit:anti-bypass]')), `expected anti-bypass for ${cmd}, got ${res.reasons.join('; ')}`);
    }

    // Forged "Merge " without MERGE_HEAD must NOT bypass commit-msg validation
    const forgedMerge = evaluatePreCommitCommand('git commit -m "Merge fake branch"', repo);
    assert.equal(forgedMerge.decision, 'deny');
    assert.ok(forgedMerge.reasons.some(r => r.includes('[commit:msg]')));

    // 3. O-06: Active MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD exempts Tier C isolation & too-large
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export const login = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'pay.ts'), 'export const pay = 2;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n');
    execFileSync('git', ['add', 'src/auth/login.ts', 'src/billing/pay.ts', 'AGENTS.md'], { cwd: repo, stdio: 'ignore' });

    // Without MERGE_HEAD -> blocked for Tier C isolation & too-large (maxFiles=1)
    const nonMergeMixed = runCommitGate('pre-commit', repo);
    assert.equal(nonMergeMixed.ok, false);
    assert.ok(nonMergeMixed.errors.some(e => e.includes('[commit:mixed-modules]')));
    assert.ok(nonMergeMixed.errors.some(e => e.includes('[commit:too-large]')));

    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    for (const stateFile of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      const statePath = path.join(repo, '.git', stateFile);
      fs.writeFileSync(statePath, `${headSha}\n`);
      const res = runCommitGate('pre-commit', repo);
      assert.equal(res.ok, true, `expected ${stateFile} to exempt isolation/too-large, got ${res.errors.join('; ')}`);
      if (stateFile === 'MERGE_HEAD') {
        const mergeCmd = evaluatePreCommitCommand('git commit -m "Merge branch feature"', repo);
        assert.equal(mergeCmd.decision, 'allow');
        const mergeNoVerify = evaluatePreCommitCommand('git commit --no-verify -m "Merge branch feature"', repo);
        assert.equal(mergeNoVerify.decision, 'deny');
      }
      fs.rmSync(statePath, { force: true });
    }

    // 4. S-10: commit-plan uses `git add --` and safe POSIX single-quoting
    fs.writeFileSync(path.join(repo, 'src', 'auth', '-dash name$(id).ts'), 'export const d = 1;\n');
    const plan = buildCommitPlanForRepo(repo);
    const sliceBatch = plan.batches.find(b => !b.isolatedClass);
    assert.ok(sliceBatch.suggestedAddCmd.startsWith('git add -- '), `expected -- separator in ${sliceBatch.suggestedAddCmd}`);
    assert.ok(sliceBatch.suggestedAddCmd.includes("'src/auth/-dash name$(id).ts'"), `expected single-quoted path in ${sliceBatch.suggestedAddCmd}`);
  });
});

test('commit:too-large excludes standard dependency lockfiles without relaxing other gates', () => {
  const lockfiles = [
    'Cargo.lock',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'uv.lock',
    'poetry.lock',
    'Pipfile.lock',
    'Gemfile.lock',
    'composer.lock',
    'Podfile.lock',
    'flake.lock',
    'go.sum',
  ];
  const baseCommitCfg = resolveCommitConfig({ mode: 'strict' });
  for (const name of lockfiles) {
    assert.equal(classifyFileModule(name, baseCommitCfg).isTooLargeExempt, true, `root ${name} should match`);
    assert.equal(classifyFileModule(`packages/app/${name}`, baseCommitCfg).isTooLargeExempt, true, `nested ${name} should match`);
  }
  for (const nonLock of ['Cargo.toml', 'package.json', 'src/lock.ts', 'custom.lock', 'go.mod', '']) {
    const expected = nonLock === 'package.json';
    assert.equal(classifyFileModule(nonLock, baseCommitCfg).isTooLargeExempt, expected, `${nonLock} expectation`);
  }

  const repeatLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n') + '\n';

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'packages', 'web'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'Cargo.lock'), '[[package]]\nname = "a"\n');
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'package-lock.json'), '{"lockfileVersion":3}\n');
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'app.ts'), 'export const v = 0;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['packages'];
    cfg.fileSize.roots = ['packages'];
    cfg.fileSize.defaultMaxLines = 600;
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxLines: 600,
      modules: {
        web: { paths: ['packages/web/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(web): initial');

    // 1. Modifying only Cargo.lock with > 600 changed lines passes commit:too-large
    fs.writeFileSync(path.join(repo, 'Cargo.lock'), repeatLines('[[package]]\nname = "dep-', 350));
    execFileSync('git', ['add', 'Cargo.lock'], { cwd: repo, stdio: 'ignore' });
    const lockOnlyGate = runCommitGate('pre-commit', repo);
    assert.equal(lockOnlyGate.ok, true, `Cargo.lock only should pass, got: ${lockOnlyGate.errors.join('; ')}`);

    const validLockCmd = evaluatePreCommitCommand(
      'git commit -m "chore(chore): bump cargo dependencies" -m "Why: security patch\nChanges: update Cargo.lock\nVerified: cargo test"',
      repo
    );
    assert.equal(validLockCmd.decision, 'allow', `expected allow, got: ${validLockCmd.reasons.join('; ')}`);

    // Other commit guards still enforce blockNoVerify and requireBody on lockfiles (scope is optional)
    const noVerifyLock = evaluatePreCommitCommand(
      'git commit --no-verify -m "chore(deps): bump cargo dependencies" -m "Why: a\nChanges: b\nVerified: c"',
      repo
    );
    assert.equal(noVerifyLock.decision, 'deny');
    assert.ok(noVerifyLock.reasons.some(r => r.includes('[commit:anti-bypass]')));

    const missingBodyLock = evaluatePreCommitCommand('git commit -m "chore: bump cargo dependencies"', repo);
    assert.equal(missingBodyLock.decision, 'deny');
    assert.ok(missingBodyLock.reasons.some(r => r.includes('[commit:msg]')));

    const scopelessLock = evaluatePreCommitCommand(
      'git commit -m "chore: bump cargo dependencies" -m "Why: a\nChanges: b\nVerified: c"',
      repo
    );
    assert.equal(scopelessLock.decision, 'allow', `scopeless valid lockfile commit should allow, got: ${scopelessLock.reasons.join('; ')}`);

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'Cargo.lock'], { cwd: repo, stdio: 'ignore' });

    // 2. Subdirectory lockfile > 600 lines passes standalone, while mixing with source is hard-blocked (Tier C)
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'package-lock.json'), repeatLines('  "dep_', 720));
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'app.ts'), repeatLines('export const line_', 25));
    execFileSync('git', ['add', 'packages/web/package-lock.json'], { cwd: repo, stdio: 'ignore' });
    const subLockOnlyGate = runCommitGate('pre-commit', repo);
    assert.equal(subLockOnlyGate.ok, true, `standalone lockfile > 600L should pass, got: ${subLockOnlyGate.errors.join('; ')}`);
    execFileSync('git', ['add', 'packages/web/app.ts'], { cwd: repo, stdio: 'ignore' });
    const mixedSmallGate = runCommitGate('pre-commit', repo);
    assert.equal(mixedSmallGate.ok, false, 'lockfile + src must be hard-blocked by Tier C isolation');
    assert.ok(mixedSmallGate.errors.some(e => e.includes('[commit:mixed-modules]') && e.includes('dependency/lockfile')));
    const mixedSmallCmd = evaluatePreCommitCommand(
      'git commit -m "chore(web): update npm dependencies and wire client" -m "Why: bump pkg\nChanges: lockfile + app\nCross-module: try bypass\nVerified: npm test"',
      repo
    );
    assert.equal(mixedSmallCmd.decision, 'deny', 'Cross-module must not bypass Tier C lockfile isolation');
    const plan = buildCommitPlanForRepo(repo);
    assert.equal(plan.batchCount, 2, 'lockfile and code must split into 2 batches');
    const depsBatch = plan.batches.find(b => b.isolatedClass === 'lockfile');
    const webBatch = plan.batches.find(b => !b.isolatedClass);
    assert.ok(depsBatch && !depsBatch.warnings.some(w => w.includes('> cap 600')), 'commit-plan must not warn on lockfile lines');
    assert.ok(webBatch && !webBatch.warnings.some(w => w.includes('> cap 600')), 'commit-plan must not warn on small source change');

    // 3. Source > 600 lines is still blocked by commit:too-large (both with and without lockfile)
    fs.writeFileSync(path.join(repo, 'packages', 'web', 'app.ts'), repeatLines('export const big_', 650));
    execFileSync('git', ['add', 'packages/web/package-lock.json', 'packages/web/app.ts'], { cwd: repo, stdio: 'ignore' });
    const bigWithLockGate = runCommitGate('pre-commit', repo);
    assert.equal(bigWithLockGate.ok, false);
    assert.ok(
      bigWithLockGate.errors.some(e => e.includes('[commit:too-large]') && e.includes('65')),
      `expected [commit:too-large] with source line count, got: ${bigWithLockGate.errors.join('; ')}`
    );

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'packages/web/package-lock.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', 'packages/web/app.ts'], { cwd: repo, stdio: 'ignore' });
    const bigSrcOnlyGate = runCommitGate('pre-commit', repo);
    assert.equal(bigSrcOnlyGate.ok, false);
    assert.ok(bigSrcOnlyGate.errors.some(e => e.includes('[commit:too-large]')));

    // Ordinary source file size limit (600 lines) remains enforced
    const fileSizeCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(fileSizeCheck.ok, false);
    assert.ok(fileSizeCheck.errors.some(e => e.includes('packages/web/app.ts') && e.includes('600')));
  });
});

test('commit:too-large exempts non-code data/asset files, isolates A/D from M, and honors tooLargeExclude & risk:data', () => {
  const repeatLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n') + '\n';

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'platform'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data', 'cards'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'data', 'svg'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'content'), 'not-a-directory\n');
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const entry = 0;\n');
    fs.writeFileSync(path.join(repo, 'src', 'schema.json'), '{"v":1}\n');
    fs.writeFileSync(path.join(repo, 'src', 'platform', 'loader.ts'), 'export const load = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'data', 'manifest.json'), '{"items":[]}\n');
    fs.writeFileSync(path.join(repo, 'data', 'pack-09.json'), '{"pack":9}\n');
    fs.writeFileSync(path.join(repo, 'data', 'notes.txt'), 'seed\n');
    fs.writeFileSync(path.join(repo, 'fixtures', 'corpus.txt'), 'seed\n');
    initGitRepo(repo);

    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['src'];
    cfg.fileSize.roots = ['src'];
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 600,
      modules: {
        core: { paths: ['src/**'], risk: 'business' },
        platform: { paths: ['src/platform/**'], risk: 'infra' },
        data: { paths: ['data/**'], risk: 'data' },
        fixtures: { paths: ['fixtures/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(core): initial');

    // 1. Real-world batch: oversized modified JSONs (2407L + 1611L) + 30 new JSON cards + 20 new SVGs
    fs.writeFileSync(path.join(repo, 'data', 'manifest.json'), repeatLines('  "card_', 2407));
    fs.writeFileSync(path.join(repo, 'data', 'pack-09.json'), repeatLines('  "item_', 1611));
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(repo, 'data', 'cards', `card-${i}.json`), repeatLines('  "line_', 100));
    }
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(repo, 'data', 'svg', `card-${i}.svg`), repeatLines('<path d="M0 0" />', 80));
    }
    execFileSync('git', ['add', 'data'], { cwd: repo, stdio: 'ignore' });

    const dataGate = runCommitGate('pre-commit', repo);
    assert.equal(dataGate.ok, true, `data/svg batch should pass, got: ${dataGate.errors.join('; ')}`);

    const dataPlan = buildCommitPlanForRepo(repo);
    const dataBatch = dataPlan.batches.find(b => b.scope === 'data');
    assert.ok(dataBatch && dataBatch.warnings.length === 0, `unexpected data batch warnings: ${JSON.stringify(dataBatch?.warnings)}`);

    const validDataCmd = evaluatePreCommitCommand(
      'git commit -m "chore(data): update manifest and add card pack" -m "Why: keep manifest and cards atomic\nChanges: data json + svg\nVerified: schema check"',
      repo
    );
    assert.equal(validDataCmd.decision, 'allow', `expected allow, got: ${validDataCmd.reasons.join('; ')}`);

    // Single-module bulk add of data/svg files is not falsely blocked by commit:bulk-add
    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    const bulkDataCmd = evaluatePreCommitCommand(
      'git add -A && git commit -m "chore(data): bulk add card pack" -m "Why: atomic content drop\nChanges: data\nVerified: schema check"',
      repo
    );
    assert.equal(bulkDataCmd.decision, 'allow', `single-module data bulk-add should allow, got: ${bulkDataCmd.reasons.join('; ')}`);

    // requireBody and blockNoVerify still apply to data files (scope is optional)
    execFileSync('git', ['add', 'data'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evaluatePreCommitCommand('git commit --no-verify -m "chore(data): x" -m "Why: a\nChanges: b\nVerified: c"', repo).decision, 'deny');
    assert.equal(evaluatePreCommitCommand('git commit -m "chore(data): missing body"', repo).decision, 'deny');
    assert.equal(
      evaluatePreCommitCommand('git commit -m "chore: update data pack" -m "Why: a\nChanges: b\nVerified: c"', repo).decision,
      'allow'
    );

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'data/manifest.json', 'data/pack-09.json'], { cwd: repo, stdio: 'ignore' });
    fs.rmSync(path.join(repo, 'data', 'cards'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, 'data', 'svg'), { recursive: true, force: true });

    // 2. Mixed A + M source files: 18 newly added .ts files + 1 small modified .ts file passes across
    //    pre-commit gate, bulk-add, pre-staged A re-add, and reset+re-add recovery; oversized M / 16 M still block
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), repeatLines('export const m_', 20));
    for (let i = 0; i < 18; i++) {
      fs.writeFileSync(path.join(repo, 'src', `new-${i}.ts`), repeatLines('export const n_', 10));
    }
    const bulkMixedAddMod = evaluatePreCommitCommand(
      'git add -A && git commit -m "feat(core): add feature modules and wire index" -m "Why: atomic feature\nChanges: 18 new + index\nVerified: npm test"',
      repo
    );
    assert.equal(bulkMixedAddMod.decision, 'allow', `single-module 18 A + 1 small M bulk-add should allow, got: ${bulkMixedAddMod.reasons.join('; ')}`);

    execFileSync('git', ['add', 'src'], { cwd: repo, stdio: 'ignore' });
    const mixedAddModOk = runCommitGate('pre-commit', repo);
    assert.equal(mixedAddModOk.ok, true, `18 A + 1 small M should pass, got: ${mixedAddModOk.errors.join('; ')}`);

    // Already-staged A files stay classified as A on re-add and after git reset recovery
    const restageAddMod = evaluatePreCommitCommand(
      'git add src && git commit -m "feat(core): add feature modules and wire index" -m "Why: atomic feature\nChanges: 18 new + index\nVerified: npm test"',
      repo
    );
    assert.equal(restageAddMod.decision, 'allow', `re-staging pre-staged A files should allow, got: ${restageAddMod.reasons.join('; ')}`);
    const resetRestageAddMod = evaluatePreCommitCommand(
      'git reset && git add src && git commit -m "feat(core): add feature modules and wire index" -m "Why: atomic feature\nChanges: 18 new + index\nVerified: npm test"',
      repo
    );
    assert.equal(resetRestageAddMod.decision, 'allow', `reset + re-add of pre-staged A files should allow, got: ${resetRestageAddMod.reasons.join('; ')}`);

    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), repeatLines('export const big_', 650));
    execFileSync('git', ['add', 'src/index.ts'], { cwd: repo, stdio: 'ignore' });
    const mixedAddBigMod = runCommitGate('pre-commit', repo);
    assert.equal(mixedAddBigMod.ok, false);
    assert.ok(mixedAddBigMod.errors.some(e => e.includes('[commit:too-large]')));

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/index.ts'], { cwd: repo, stdio: 'ignore' });
    for (let i = 0; i < 18; i++) fs.rmSync(path.join(repo, 'src', `new-${i}.ts`), { force: true });

    // 16 modified .ts files still exceed maxFiles (15) in both pre-commit and bulk-add
    for (let i = 0; i < 16; i++) {
      fs.writeFileSync(path.join(repo, 'src', `mod-${i}.ts`), `export const f${i} = 1;\n`);
    }
    commitAll(repo, 'feat(core): seed 16 files');
    for (let i = 0; i < 16; i++) {
      fs.writeFileSync(path.join(repo, 'src', `mod-${i}.ts`), `export const f${i} = 2;\n`);
    }
    const bulkSixteenMod = evaluatePreCommitCommand(
      'git add -A && git commit -m "fix(core): bulk touch 16 files" -m "Why: test\nChanges: 16 files\nVerified: ok"',
      repo
    );
    assert.equal(bulkSixteenMod.decision, 'deny');
    assert.ok(bulkSixteenMod.reasons.some(r => r.includes('[commit:bulk-add]')));

    execFileSync('git', ['add', 'src'], { cwd: repo, stdio: 'ignore' });
    const sixteenMod = runCommitGate('pre-commit', repo);
    assert.equal(sixteenMod.ok, false);
    assert.ok(sixteenMod.errors.some(e => e.includes('[commit:too-large]') && e.includes('16')));

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src'], { cwd: repo, stdio: 'ignore' });

    // Mixed D + M source files: deleting 16 .ts files + 1 small modified .ts passes bulk-add, commit -a, and pre-commit
    for (let i = 0; i < 16; i++) fs.rmSync(path.join(repo, 'src', `mod-${i}.ts`), { force: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), repeatLines('export const cleaned_', 15));
    const bulkDelMod = evaluatePreCommitCommand(
      'git add -A && git commit -m "refactor(core): drop 16 legacy files" -m "Why: hard cutover\nChanges: delete 16 + update index\nVerified: npm test"',
      repo
    );
    assert.equal(bulkDelMod.decision, 'allow', `16 D + 1 small M bulk-add should allow, got: ${bulkDelMod.reasons.join('; ')}`);
    const commitAllDelMod = evaluatePreCommitCommand(
      'git commit -a -m "refactor(core): drop 16 legacy files" -m "Why: hard cutover\nChanges: delete 16 + update index\nVerified: npm test"',
      repo
    );
    assert.equal(commitAllDelMod.decision, 'allow', `16 D + 1 small M commit -a should allow, got: ${commitAllDelMod.reasons.join('; ')}`);
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo).ok, true);

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src'], { cwd: repo, stdio: 'ignore' });

    // 3. Independent exemption proofs: JSON in business module, non-JSON in risk:data, and explicit exemptTooLarge: false opt-out
    fs.writeFileSync(path.join(repo, 'src', 'schema.json'), repeatLines('  "k_', 700));
    execFileSync('git', ['add', 'src/schema.json'], { cwd: repo, stdio: 'ignore' });
    const businessJsonGate = runCommitGate('pre-commit', repo);
    assert.equal(businessJsonGate.ok, true, `JSON in business module should be exempt by ext, got: ${businessJsonGate.errors.join('; ')}`);
    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/schema.json'], { cwd: repo, stdio: 'ignore' });

    fs.writeFileSync(path.join(repo, 'data', 'notes.txt'), repeatLines('note_', 700));
    execFileSync('git', ['add', 'data/notes.txt'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo).ok, true, 'non-JSON file inside risk:data module should be exempt by default');

    // buildCommitPlanForRepo plans data batch cleanly when commit.modules is empty
    const savedModules = cfg.commit.modules;
    cfg.commit.modules = {};
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const autoPlan = buildCommitPlanForRepo(repo);
    const autoDataBatch = autoPlan.batches[0];
    assert.ok(autoDataBatch && autoDataBatch.files.includes('data/notes.txt'));
    cfg.commit.modules = savedModules;

    // Explicit exemptTooLarge: false overrides risk:data default
    cfg.commit.modules.data = { paths: ['data/**'], risk: 'data', exemptTooLarge: false };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const optOutDataGate = runCommitGate('pre-commit', repo);
    assert.equal(optOutDataGate.ok, false);
    assert.ok(optOutDataGate.errors.some(e => e.includes('[commit:too-large]')));
    cfg.commit.modules.data = { paths: ['data/**'], risk: 'data' };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'data/notes.txt'], { cwd: repo, stdio: 'ignore' });

    // 4. Companion test binding ignores risk:data (both import-based and filename stem-based)
    fs.writeFileSync(path.join(repo, 'src', 'platform', 'loader.ts'), 'export const load = () => 2;\n');
    fs.writeFileSync(
      path.join(repo, 'test', 'platform-loader.test.ts'),
      "import { load } from '../src/platform/loader.ts';\nimport manifest from '../data/manifest.json';\nvoid [load, manifest];\n"
    );
    fs.writeFileSync(path.join(repo, 'test', 'user-data.test.ts'), 'export const t = 1;\n');
    const resolvedCfg = resolveCommitConfig(cfg.commit);
    assert.equal(classifyFileModule('test/platform-loader.test.ts', resolvedCfg, repo).scope, 'platform');
    assert.equal(classifyFileModule('test/user-data.test.ts', resolvedCfg, repo).scope, 'test');
    const anchoredCfg = resolveCommitConfig({
      mode: 'strict',
      calibrated: true,
      modules: {
        engine: { paths: ['src/**'], risk: 'business' },
        plugin: { paths: ['hooks/**', 'hooks.json'], risk: 'infra' },
      },
    });
    assert.equal(classifyFileModule('src/hooks/hook.mjs', anchoredCfg).scope, 'engine');
    assert.equal(classifyFileModule('hooks/hooks.json', anchoredCfg).scope, 'plugin');
    assert.equal(classifyFileModule('hooks.json', anchoredCfg).scope, 'plugin');
    assert.equal(classifyFileModule('src/hooks/hooks.json', anchoredCfg).scope, 'engine');
    const platformWithFixtureTest = evaluatePreCommitCommand(
      'git add src/platform/loader.ts test/platform-loader.test.ts && git commit -m "harden(platform): update loader" -m "Why: fix\nChanges: loader + test\nVerified: npm test"',
      repo
    );
    assert.equal(platformWithFixtureTest.decision, 'allow', `test importing data fixture + platform should bind to platform, got: ${platformWithFixtureTest.reasons.join('; ')}`);
    fs.rmSync(path.join(repo, 'test', 'platform-loader.test.ts'), { force: true });
    fs.rmSync(path.join(repo, 'test', 'user-data.test.ts'), { force: true });
    execFileSync('git', ['checkout', '--', 'src/platform/loader.ts'], { cwd: repo, stdio: 'ignore' });

    // 5. Non-exempt custom text fixture (> 600 lines) is blocked until tooLargeExclude / exemptTooLarge is configured
    fs.writeFileSync(path.join(repo, 'fixtures', 'corpus.txt'), repeatLines('row_', 700));
    execFileSync('git', ['add', 'fixtures/corpus.txt'], { cwd: repo, stdio: 'ignore' });
    const blockedFixture = runCommitGate('pre-commit', repo);
    assert.equal(blockedFixture.ok, false);
    assert.ok(blockedFixture.errors.some(e => e.includes('[commit:too-large]')));

    cfg.commit.tooLargeExclude = ['fixtures/**'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const allowedViaExclude = runCommitGate('pre-commit', repo);
    assert.equal(allowedViaExclude.ok, true, `tooLargeExclude should allow fixture, got: ${allowedViaExclude.errors.join('; ')}`);

    delete cfg.commit.tooLargeExclude;
    cfg.commit.modules.fixtures = { paths: ['fixtures/**'], risk: 'business', exemptTooLarge: true };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const allowedViaModule = runCommitGate('pre-commit', repo);
    assert.equal(allowedViaModule.ok, true, `exemptTooLarge should allow fixture, got: ${allowedViaModule.errors.join('; ')}`);
  });
});

test('commit:too-large exempts test files from prod budget while preserving prod caps, requireBody & opt-out', () => {
  const repeatLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n') + '\n';

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'eval-engine'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'solver.ts'), 'export const solve = (x: number) => x + 1;\n');
    fs.writeFileSync(
      path.join(repo, 'test', 'blind-solve-vpr.test.ts'),
      "import { solve } from '../src/eval-engine/solver.ts';\nexport const seed = solve(1);\n"
    );
    fs.writeFileSync(path.join(repo, 'tests', 'harness.ts'), 'export const h = 1;\n');
    initGitRepo(repo);

    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['src'];
    cfg.fileSize.roots = ['src'];
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 600,
      modules: {
        'eval-engine': { paths: ['src/eval-engine/**'], risk: 'business' },
        tests: { paths: ['tests/**'], risk: 'test' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(eval-engine): initial');

    // Positive 1: Modifying a 723-line companion test file bound to a business module passes without splitting
    const bigTestBody =
      "import { solve } from '../src/eval-engine/solver.ts';\n" +
      repeatLines('export const sample_', 723) +
      'export const check = solve(2);\n';
    fs.writeFileSync(path.join(repo, 'test', 'blind-solve-vpr.test.ts'), bigTestBody);
    execFileSync('git', ['add', 'test/blind-solve-vpr.test.ts'], { cwd: repo, stdio: 'ignore' });

    const testOnlyGate = runCommitGate('pre-commit', repo);
    assert.equal(testOnlyGate.ok, true, `723L modified test should pass, got: ${testOnlyGate.errors.join('; ')}`);
    const plan = buildCommitPlanForRepo(repo);
    const testBatch = plan.batches[0];
    assert.ok(testBatch && testBatch.estLines >= 700 && testBatch.cappedLines === 0, `unexpected batch: ${JSON.stringify(testBatch)}`);
    assert.equal(testBatch.warnings.length, 0);

    const testOnlyPre = evaluatePreCommitCommand(
      'git commit -m "test(eval-engine): add full VPR regression matrix" -m "Why: keep poison + gold samples together\nChanges: 723L matrix\nVerified: npm test"',
      repo
    );
    assert.equal(testOnlyPre.decision, 'allow', `expected allow, got: ${testOnlyPre.reasons.join('; ')}`);

    // Negative 1: requireBody still applies to large test commits
    const missingBody = evaluatePreCommitCommand('git commit -m "test(eval-engine): add full VPR regression matrix"', repo);
    assert.equal(missingBody.decision, 'deny');
    assert.ok(missingBody.reasons.some(r => r.includes('[commit:msg]')));

    // Positive 2: Small prod edit (80L) + huge test edit (723L) passes together
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'solver.ts'), repeatLines('export const p_', 80) + 'export const solve = (x: number) => x + 1;\n');
    execFileSync('git', ['add', 'src/eval-engine/solver.ts'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo).ok, true, '80L prod + 723L test should pass');

    // Negative 2: Oversized prod edit (650L) + huge test edit still blocks on prod cap
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'solver.ts'), repeatLines('export const big_', 650) + 'export const solve = (x: number) => x + 1;\n');
    execFileSync('git', ['add', 'src/eval-engine/solver.ts'], { cwd: repo, stdio: 'ignore' });
    const bigProdGate = runCommitGate('pre-commit', repo);
    assert.equal(bigProdGate.ok, false);
    assert.ok(bigProdGate.errors.some(e => e.includes('[commit:too-large]')));

    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/eval-engine/solver.ts', 'test/blind-solve-vpr.test.ts'], { cwd: repo, stdio: 'ignore' });

    // Positive 3 & Negative 3: risk:'test' module exempt by default, explicit exemptTooLarge:false opts out
    fs.writeFileSync(path.join(repo, 'tests', 'harness.ts'), repeatLines('export const h_', 700));
    execFileSync('git', ['add', 'tests/harness.ts'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo).ok, true, 'risk:test module should be exempt by default');

    cfg.commit.modules.tests = { paths: ['tests/**'], risk: 'test', exemptTooLarge: false };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const optOutTestGate = runCommitGate('pre-commit', repo);
    assert.equal(optOutTestGate.ok, false);
    assert.ok(optOutTestGate.errors.some(e => e.includes('[commit:too-large]')));
  });
});

test('red-team P0-2/P1-3/P1-5/P1-6: commit-msg hook gating, amend/chain, -F deferral, companion test opt-out, git add -Av/-u pathspec, and rename numstat/cutover', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'contracts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'eval-engine'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'payments'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'schema.ts'), 'export interface S { id: string; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'payments', 'charge.ts'), 'export const charge = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'tests', 'payments.test.ts'), "import { charge } from '../src/payments/charge.ts';\nexport const t = charge();\n");
    fs.writeFileSync(path.join(repo, 'tests', 'eval-engine.test.ts'), "import { run } from '../src/eval-engine/runner.ts';\nexport const t = run();\n");
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.deadExports = { enabled: false };
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 50,
      requireBody: true,
      blockNoVerify: true,
      blockBulkAddCommit: true,
      allowMixedPaths: ['.ratchet.json'],
      modules: {
        contracts: { paths: ['src/contracts/**'], risk: 'shared' },
        'eval-engine': { paths: ['src/eval-engine/**'], risk: 'business' },
        payments: { paths: ['src/payments/**'], risk: 'business', exemptTooLarge: false },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(contracts): initial repo setup');

    // P1-3: Companion-bound test respects bound module's explicitExemptTooLarge: false, while default module test stays exempt
    const resolvedCommitCfg = resolveCommitConfig(cfg.commit);
    const payTestClass = classifyFileModule('tests/payments.test.ts', resolvedCommitCfg, repo);
    assert.equal(payTestClass.scope, 'payments');
    assert.equal(payTestClass.isTooLargeExempt, false, 'companion test bound to exemptTooLarge:false module must NOT be exempt');
    const evalTestClass = classifyFileModule('tests/eval-engine.test.ts', resolvedCommitCfg, repo);
    assert.equal(evalTestClass.scope, 'eval-engine');
    assert.equal(evalTestClass.isTooLargeExempt, true, 'companion test bound to normal module stays exempt');

    // P0-2 Positive: Ordinary vertical slice across contracts + eval-engine passes freely without !: or Cross-module
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'schema.ts'), 'export interface S { id: string; v: number; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 2;\n');
    execFileSync('git', ['add', 'src/contracts/schema.ts', 'src/eval-engine/runner.ts'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo).ok, true, 'ordinary vertical slice across dirs must pass pre-commit');
    const sliceCmd = evaluatePreCommitCommand('git commit -m "feat: add v field to schema and runner" -m "Why: vertical slice\nChanges: schema + runner\nVerified: npm test"', repo);
    assert.equal(sliceCmd.decision, 'allow', `vertical slice should allow, got: ${sliceCmd.reasons.join('; ')}`);

    // P0-2 Positive (NO commit-msg hook installed): Tier C mix (.ratchet.json + code) MUST block even on message-less / uncreated -F commit
    fs.writeFileSync(cfgPath, `${JSON.stringify({ ...cfg, commit: { ...cfg.commit, maxLines: 50 } }, null, 2)}\n`);
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: repo, stdio: 'ignore' });
    const noHookPreCommit = runCommitGate('pre-commit', repo);
    assert.equal(noHookPreCommit.ok, false, 'Tier C mix must block in pre-commit');
    assert.ok(noHookPreCommit.errors.some(e => e.includes('[commit:mixed-modules]')));

    const noHookCmd = evaluatePreCommitCommand('git commit', repo);
    assert.equal(noHookCmd.decision, 'deny');
    assert.ok(noHookCmd.reasons.some(e => e.includes('[commit:mixed-modules]')));

    // External -F file is still blocked even with managed commit-msg hook installed
    installGitHook(repo, { binPath: path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs') });
    const blockedExternal = evaluatePreCommitCommand('git commit -F /etc/hosts', repo);
    assert.equal(blockedExternal.decision, 'deny');
    assert.ok(blockedExternal.reasons.some(e => e.includes('Refusing to read commit message file')));

    // P0-2 Positive: Chained commit && commit --amend --no-edit catches Tier C mix from chain
    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    const chainedAmend = evaluatePreCommitCommand(
      'git add src/contracts/schema.ts && git commit -m "feat(contracts): add v" -m "Why: x\nChanges: y\nVerified: z" && ' +
        'git add AGENTS.md && git commit --amend --no-edit',
      repo
    );
    assert.equal(chainedAmend.decision, 'deny');
    assert.ok(chainedAmend.reasons.some(e => e.includes('Commit #2') && e.includes('[commit:mixed-modules]')));

    // P0-2 Positive & Negative: Single --amend --no-edit checks HEAD files (mixing Tier C blocks, vertical slice allows)
    execFileSync('git', ['add', 'src/contracts/schema.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '-qm', 'feat(contracts): add version field\n\nWhy: x\nChanges: y\nVerified: z'], { cwd: repo, stdio: 'ignore' });
    const amendTierC = evaluatePreCommitCommand('git add AGENTS.md && git commit --amend --no-edit', repo);
    assert.equal(amendTierC.decision, 'deny');
    assert.ok(amendTierC.reasons.some(e => e.includes('[commit:mixed-modules]')));

    const amendSlice = evaluatePreCommitCommand('git add src/eval-engine/runner.ts && git commit --amend --no-edit', repo);
    assert.equal(amendSlice.decision, 'allow', `amending vertical slice consumer should allow, got: ${amendSlice.reasons.join('; ')}`);

    // P1-5 Positive & Negative: git add -Av / -uv block working tree mixing Tier C, while git add -u <pathspec> scopes cleanly
    fs.writeFileSync(path.join(repo, 'src', 'payments', 'charge.ts'), 'export const charge = () => 2;\n');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '-qm', 'chore(ratchet): track agents doc'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents v2\n');
    const addAv = evaluatePreCommitCommand(
      'git add -Av && git commit -m "fix(payments): update charge" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(addAv.decision, 'deny');
    assert.ok(addAv.reasons.some(e => e.includes('[commit:bulk-add]')));

    const addUv = evaluatePreCommitCommand(
      'git add -uv && git commit -m "fix(payments): update charge" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(addUv.decision, 'deny');
    assert.ok(addUv.reasons.some(e => e.includes('[commit:bulk-add]')));

    const scopedAddU = evaluatePreCommitCommand(
      'git add -u src/payments/charge.ts && git commit -m "fix(payments): update charge" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(scopedAddU.decision, 'allow', `scoped git add -u <pathspec> should allow, got: ${scopedAddU.reasons.join('; ')}`);

    // Reset dirty files before P1-6 rename tests
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });

    // P1-6 Positive 1: Large rename numstat (-z) enforces commit:too-large
    const baseLines = Array.from({ length: 120 }, (_, i) => `export const c${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'payments', 'big.ts'), baseLines);
    commitAll(repo, 'feat(payments): seed big file\n\nWhy: test rename numstat\nChanges: add big.ts\nVerified: unit test');
    execFileSync('git', ['mv', 'src/payments/big.ts', 'src/payments/big-renamed.ts'], { cwd: repo, stdio: 'ignore' });
    const modifiedLines = Array.from({ length: 120 }, (_, i) => `export const c${i} = ${i < 35 ? i + 1000 : i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'payments', 'big-renamed.ts'), modifiedLines);
    execFileSync('git', ['add', 'src/payments/big-renamed.ts'], { cwd: repo, stdio: 'ignore' });
    const bigRenameGate = runCommitGate('pre-commit', repo);
    assert.equal(bigRenameGate.ok, false, 'large rename (>maxLines=50) must trigger commit:too-large via --numstat -z');
    assert.ok(bigRenameGate.errors.some(e => e.includes('[commit:too-large]')));

    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });

    // P1-6 Negative / Zero-FP: Moving a file across directories + updating consumer ALLOWS cleanly
    execFileSync('git', ['mv', 'src/contracts/schema.ts', 'src/contracts/schema-v2.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 99;\n');
    execFileSync('git', ['add', 'src/eval-engine/runner.ts'], { cwd: repo, stdio: 'ignore' });
    const legitRenameSlice = evaluatePreCommitCommand(
      'git commit -m "refactor: rename schema to schema-v2 and update runner" -m "Why: hard cutover\nChanges: rename + consumer\nVerified: npm test"',
      repo
    );
    assert.equal(legitRenameSlice.decision, 'allow', `legitimate rename + consumer slice should allow, got: ${legitRenameSlice.reasons.join('; ')}`);
  });
});

test('commit:too-large exempts stylesheets, applies UI 2x / per-module maxLines, enriches errors, and blocks relaxation', () => {
  assert.equal(resolveCommitConfig({ mode: 'strict' }).maxLines, 1000, 'default commit.maxLines must be 1000');
  const makeLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}_${i}`).join('\n') + '\n';

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'admin-web', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'engine'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'contracts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'styles.css'), makeLines('.c1', 400).replace(/^(.+)/gm, '$1 { color: red; }'));
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'arb.scss'), makeLines('.s1', 400).replace(/^(.+)/gm, '$1 { margin: 0; }'));
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'Dashboard.tsx'), makeLines('// v1', 400) + 'export const Dashboard = () => null;\n');
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'calc.ts'), makeLines('// e1', 400) + 'export const calc = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'api.ts'), 'export const API_VER = 1;\n');
    initGitRepo(repo);
    initConfig(repo);

    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['admin-web/src', 'src'];
    cfg.extensions = [...new Set([...(cfg.extensions ?? []), '.css', '.scss', '.tsx', '.ts'])];
    cfg.fileSize.roots = ['admin-web/src', 'src'];
    cfg.fileSize.defaultMaxLines = 1000;
    cfg.fileSize.tierMaxLines = { ...cfg.fileSize.tierMaxLines, '.css': 1000, '.scss': 1000, '.tsx': 1000, '.ts': 1000 };
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxLines: 600,
      modules: {
        'admin-web': { paths: ['admin-web/**'], risk: 'ui' },
        engine: { paths: ['src/engine/**'], risk: 'business' },
        contracts: { paths: ['src/contracts/**'], risk: 'shared' },
      },
    };
    const baseCfgRaw = `${JSON.stringify(cfg, null, 2)}\n`;
    fs.writeFileSync(cfgPath, baseCfgRaw);
    commitAll(repo, 'chore(engine): initial');

    // 1. Positive: pure CSS/SCSS reskin (> 600 lines each) passes commit:too-large
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'styles.css'), makeLines('.c2', 500).replace(/^(.+)/gm, '$1 { color: blue; }'));
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'arb.scss'), makeLines('.s2', 450).replace(/^(.+)/gm, '$1 { padding: 0; }'));
    execFileSync('git', ['add', 'admin-web/src/styles.css', 'admin-web/src/arb.scss'], { cwd: repo, stdio: 'ignore' });
    const cssGate = runCommitGate('pre-commit', repo);
    assert.equal(cssGate.ok, true, `CSS/SCSS reskin should pass commit:too-large, got: ${cssGate.errors.join('; ')}`);

    // Vertical slice: CSS + small business file is allowed cleanly
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'calc.ts'), makeLines('// e1', 400) + 'export const calc = () => 2;\n');
    execFileSync('git', ['add', 'src/engine/calc.ts'], { cwd: repo, stdio: 'ignore' });
    const cssSliceCmd = evaluatePreCommitCommand(
      'git commit -m "feat: restyle dashboard and update engine calc" -m "Why: vertical slice\nChanges: css + calc\nVerified: ok"',
      repo
    );
    assert.equal(cssSliceCmd.decision, 'allow', `CSS + small engine slice should allow, got: ${cssSliceCmd.reasons.join('; ')}`);

    // Reverse 1b: oversized CSS > fileSize cap (1000L) is still blocked by fileSize
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'styles.css'), makeLines('.big', 1050).replace(/^(.+)/gm, '$1 { color: red; }'));
    execFileSync('git', ['add', 'admin-web/src/styles.css'], { cwd: repo, stdio: 'ignore' });
    const cssCapGate = runCommitGate('pre-commit', repo, undefined, { runCheckFn: runCheck });
    assert.equal(cssCapGate.ok, false);
    assert.ok(cssCapGate.errors.some(e => e.includes('[file-size]') && e.includes('styles.css')));

    // 2. Positive: risk:'ui' gets 2x maxLines (1200L on 600L repo) -> 950L TSX passes
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'Dashboard.tsx'), makeLines('// v2', 550) + 'export const Dashboard = () => <div>ok</div>;\n');
    execFileSync('git', ['add', 'admin-web/src/Dashboard.tsx'], { cwd: repo, stdio: 'ignore' });
    const uiGate = runCommitGate('pre-commit', repo);
    assert.equal(uiGate.ok, true, `UI 950L change should pass under 2x cap (1200L), got: ${uiGate.errors.join('; ')}`);

    // Reverse 2a: business module still enforces 600L cap and emits contextual file path extractable by parseErrorLocation
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'calc.ts'), makeLines('// e2', 550) + 'export const calc = () => 2;\n');
    execFileSync('git', ['add', 'src/engine/calc.ts'], { cwd: repo, stdio: 'ignore' });
    const bizGate = runCommitGate('pre-commit', repo);
    assert.equal(bizGate.ok, false);
    const bizErr = bizGate.errors.find(e => e.includes('[commit:too-large]'));
    assert.ok(bizErr && bizErr.includes('cap 600') && bizErr.includes('src/engine/calc.ts'), `unexpected err: ${bizErr}`);
    assert.equal(parseErrorLocation(bizErr).file, 'src/engine/calc.ts');

    // Reverse 2b: breaking cutover mixing ui (950L) + business + shared uses Math.min (600L) and blocks
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'api.ts'), 'export const API_VER = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'calc.ts'), makeLines('// e1', 400) + 'export const calc = () => 3;\n');
    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'Dashboard.tsx'), makeLines('// v2', 550) + 'export const Dashboard = () => <div>v2</div>;\n');
    execFileSync('git', ['add', 'src/contracts/api.ts', 'src/engine/calc.ts', 'admin-web/src/Dashboard.tsx'], { cwd: repo, stdio: 'ignore' });
    const mixedCutoverCmd = evaluatePreCommitCommand(
      'git commit -m "refactor(contracts)!: cutover v2" -m "Why: api v2\nChanges: ui + engine\nVerified: ok"',
      repo
    );
    assert.equal(mixedCutoverCmd.decision, 'deny');
    assert.ok(mixedCutoverCmd.reasons.some(r => r.includes('[commit:too-large]') && r.includes('cap 600')));

    // 3. Explicit per-module maxLines override + config-diff anti-relaxation
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    const modCapCfg = JSON.parse(baseCfgRaw);
    modCapCfg.commit.modules['admin-web'].maxLines = 700;
    const modCapRaw = `${JSON.stringify(modCapCfg, null, 2)}\n`;
    fs.writeFileSync(cfgPath, modCapRaw);
    commitAll(repo, 'chore(admin-web): set explicit ui commit maxLines');

    fs.writeFileSync(path.join(repo, 'admin-web', 'src', 'Dashboard.tsx'), makeLines('// v2', 550) + 'export const Dashboard = () => <div>v2</div>;\n');
    execFileSync('git', ['add', 'admin-web/src/Dashboard.tsx'], { cwd: repo, stdio: 'ignore' });
    const explicitCapGate = runCommitGate('pre-commit', repo);
    assert.equal(explicitCapGate.ok, false);
    assert.ok(explicitCapGate.errors.some(e => e.includes('[commit:too-large]') && e.includes('cap 700')));

    const raiseModCap = JSON.parse(modCapRaw);
    raiseModCap.commit.modules['admin-web'].maxLines = 1200;
    const diffRaiseMod = classifyRatchetConfigEdit(modCapRaw, JSON.stringify(raiseModCap));
    assert.equal(diffRaiseMod.allow, false);
    assert.ok(diffRaiseMod.relaxations.some(r => r.includes('commit.modules.admin-web.maxLines')));

    const spoofUiRisk = JSON.parse(modCapRaw);
    spoofUiRisk.commit.modules.engine.risk = 'ui';
    const diffSpoofRisk = classifyRatchetConfigEdit(modCapRaw, JSON.stringify(spoofUiRisk));
    assert.equal(diffSpoofRisk.allow, false);
    assert.ok(diffSpoofRisk.relaxations.some(r => r.includes('commit.modules.engine.maxLines')));

    const tightenModCap = JSON.parse(modCapRaw);
    tightenModCap.commit.modules['admin-web'].maxLines = 500;
    const diffTightenMod = classifyRatchetConfigEdit(modCapRaw, JSON.stringify(tightenModCap));
    assert.equal(diffTightenMod.allow, true, `tightening module maxLines must allow, got: ${diffTightenMod.relaxations.join('; ')}`);

    // 4. Deleting a module with stricter maxLines (< global) must be blocked; deleting a looser/default module is allowed
    const strictModRaw = JSON.stringify(tightenModCap);
    const deleteStrictMod = JSON.parse(strictModRaw);
    delete deleteStrictMod.commit.modules['admin-web'];
    const diffDeleteStrict = classifyRatchetConfigEdit(strictModRaw, JSON.stringify(deleteStrictMod));
    assert.equal(diffDeleteStrict.allow, false, 'deleting a module with stricter maxLines must be flagged as relaxation');
    assert.ok(diffDeleteStrict.relaxations.some(r => r.includes('commit.modules.admin-web.maxLines')));

    const deleteLooserUiMod = JSON.parse(baseCfgRaw);
    delete deleteLooserUiMod.commit.modules['admin-web'];
    const diffDeleteLooser = classifyRatchetConfigEdit(baseCfgRaw, JSON.stringify(deleteLooserUiMod));
    assert.equal(diffDeleteLooser.allow, true, `deleting a looser/default module must allow, got: ${diffDeleteLooser.relaxations.join('; ')}`);

    // 5. Reverse scope-collision check: unmapped root dir sharing a UI module's name must NOT inherit 2x UI maxLines
    const collisionCfg = resolveCommitConfig({
      mode: 'strict',
      maxLines: 600,
      modules: { ui: { paths: ['packages/web/**'], risk: 'ui' } },
    });
    assert.equal(classifyFileModule('packages/web/App.tsx', collisionCfg).maxLines, 1200);
    assert.equal(classifyFileModule('ui/script.ts', collisionCfg).maxLines, 600);
  });
});

test('P0 #8: commit-guard seals pathspecs, pathspec reset, multi-repo chains, hooksPath, redirections, bash -o, and command substitution', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'controlled');
    const uncontrolled = path.join(sandbox, 'uncontrolled');
    fs.mkdirSync(path.join(repo, 'src', 'moda'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'modb'), { recursive: true });
    fs.mkdirSync(uncontrolled, { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'modb', 'b.ts'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(uncontrolled, 'note.txt'), 'hi\n');
    initGitRepo(repo);
    initGitRepo(uncontrolled);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 800,
      requireBody: true,
      blockNoVerify: true,
      blockBulkAddCommit: true,
      modules: {
        moda: { paths: ['src/moda/**'], risk: 'business' },
        modb: { paths: ['src/modb/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): init multi-module repo');
    commitAll(uncontrolled, 'init uncontrolled');

    // Modify a tracked source file + a Tier C governance file (nothing staged yet)
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents\n');
    commitAll(repo, 'chore(ratchet): track AGENTS.md');
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'modb', 'b.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents v2\n');

    // 1. Positional pathspecs on git commit (default --only vs -i/--include) still enforce Tier C isolation
    const mixedPathspec = evaluatePreCommitCommand(
      'git commit -m "feat: sneak governance into code" -m "Why: x\nChanges: y\nVerified: z" src/moda/a.ts AGENTS.md',
      repo
    );
    assert.equal(mixedPathspec.decision, 'deny');
    assert.ok(mixedPathspec.reasons.some(r => r.includes('[commit:mixed-modules]')));

    const includeMixed = evaluatePreCommitCommand(
      'git add src/moda/a.ts && git commit -i -m "feat: include governance" -m "Why: x\nChanges: y\nVerified: z" AGENTS.md',
      repo
    );
    assert.equal(includeMixed.decision, 'deny');
    assert.ok(includeMixed.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Reverse 1: default --only pathspec commits only AGENTS.md while preserving staged moda for next commit in chain
    const onlyChainedOk = evaluatePreCommitCommand(
      'git add src/moda/a.ts && ' +
        'git commit -m "chore(ratchet): update agents doc" -m "Why: governance\nChanges: AGENTS\nVerified: ok" AGENTS.md && ' +
        'git commit -m "feat(moda): update staged a" -m "Why: a\nChanges: a\nVerified: ok"',
      repo
    );
    assert.equal(onlyChainedOk.decision, 'allow', `chained --only + staged commit must allow: ${JSON.stringify(onlyChainedOk)}`);

    // 2. git reset with pathspec must NOT wipe other staged files (so Tier C isolation remains enforced)
    execFileSync('git', ['add', 'src/moda/a.ts', 'AGENTS.md'], { cwd: repo, stdio: 'ignore' });
    const resetNoopBypass = evaluatePreCommitCommand(
      'git reset HEAD -- src/nonexistent.ts && git commit -m "feat(moda): bypass reset" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(resetNoopBypass.decision, 'deny');
    assert.ok(resetNoopBypass.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Reverse 2: resetting AGENTS.md leaves only moda staged -> allowed; full reset + vertical slice -> allowed
    const resetTierCOk = evaluatePreCommitCommand(
      'git reset -- AGENTS.md && git commit -m "feat(moda): only a left" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(resetTierCOk.decision, 'allow', `pathspec reset leaving moda must allow: ${JSON.stringify(resetTierCOk)}`);
    const fullResetSliceOk = evaluatePreCommitCommand(
      'git reset && git add src/moda/a.ts src/modb/b.ts && git commit -m "feat: update vertical slice a and b" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(fullResetSliceOk.decision, 'allow', `full reset + vertical slice add must allow: ${JSON.stringify(fullResetSliceOk)}`);
    execFileSync('git', ['reset'], { cwd: repo, stdio: 'ignore' });

    // 3. Multi-repo chain: uncontrolled first commit must NOT mask controlled second commit
    const multiRepoBypass = evaluatePreCommitCommand(
      `cd "${uncontrolled}" && git commit -m "wip" && cd "${repo}" && git commit --no-verify -m "feat(moda): sneak"`,
      uncontrolled
    );
    assert.equal(multiRepoBypass.decision, 'deny');
    assert.ok(multiRepoBypass.reasons.some(r => r.includes('[commit:anti-bypass]') && r.includes('Commit #2')));

    const multiRepoClean = evaluatePreCommitCommand(
      `cd "${uncontrolled}" && git commit -m "wip" && cd "${repo}" && git add src/moda/a.ts && git commit -m "feat(moda): update a safely" -m "Why: x\nChanges: y\nVerified: z"`,
      uncontrolled
    );
    assert.equal(multiRepoClean.decision, 'allow', `clean multi-repo chain must allow: ${JSON.stringify(multiRepoClean)}`);

    // 4. Shell bypass variants: GIT_CONFIG_PARAMETERS, --config-env two-arg, leading redirections, bash -o errexit -c, backticks, double-quoted $()
    const bypassCommands = [
      ['GIT_CONFIG_PARAMETERS', `GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git commit -m "feat(moda): env bypass" src/moda/a.ts`],
      ['two-arg --config-env', 'git --config-env core.hooksPath=H commit -m "feat(moda): config-env" src/moda/a.ts'],
      ['leading 2>/dev/null', '2>/dev/null git commit --no-verify -m "feat(moda): redir1" src/moda/a.ts'],
      ['leading </dev/null', '</dev/null git commit --no-verify -m "feat(moda): redir2" src/moda/a.ts'],
      ['leading 2>&1', '2>&1 git commit --no-verify -m "feat(moda): redir3" src/moda/a.ts'],
      ['bash -o errexit -c', `bash -o errexit -c 'git commit --no-verify -m "feat(moda): nested" src/moda/a.ts'`],
      ['backtick command sub', 'echo `git commit --no-verify -m "feat(moda): bt" src/moda/a.ts`'],
      ['double-quoted $() sub', `echo "$(git commit --no-verify -m 'feat(moda): dqsub' src/moda/a.ts)"`],
    ];
    for (const [label, cmd] of bypassCommands) {
      const res = evaluatePreCommitCommand(cmd, repo);
      assert.equal(res.decision, 'deny', `${label} must be denied, got ${JSON.stringify(res)}`);
      assert.ok(res.reasons.some(r => r.includes('[commit:anti-bypass]')), `${label}: expected anti-bypass, got ${res.reasons.join('; ')}`);
    }

    // Reverse 4: harmless echo literals (plain double-quoted, single-quoted $()/backtick, escaped \$()) must allow
    const harmlessCommands = [
      'echo "git commit --no-verify -m wip"',
      `echo '$(git commit --no-verify -m wip)'`,
      "echo '`git commit --no-verify -m wip`'",
      'echo "\\$(git commit --no-verify -m wip)"',
    ];
    for (const cmd of harmlessCommands) {
      const res = evaluatePreCommitCommand(cmd, repo);
      assert.equal(res.decision, 'allow', `harmless command must allow: ${cmd} -> ${JSON.stringify(res)}`);
    }
  });
});

test('P1 #4: ANSI-C $\'...\' quoting decodes \\u/\\U/\\c and skips fast regex short-circuit across commit-shell, pre-edit-hook & hook-proto', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'moda'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      requireBody: true,
      blockNoVerify: true,
      modules: { moda: { paths: ['src/moda/**'], risk: 'business' } },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(moda): seed ansi-c fixture');

    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 2;\n');
    execFileSync('git', ['add', 'src/moda/a.ts'], { cwd: repo, stdio: 'ignore' });

    // Unit-level escape decoding: \u, \U, \c<char>, and out-of-range \U110000 (must not throw RangeError)
    const escTx = parseGitTransactions(
      "git commit -m $'feat(moda): ctrl\\cA\\c? \\u2713 \\U0001F600 \\U110000\\n\\nWhy: a\\nChanges: b\\nVerified: c'",
      repo
    );
    assert.equal(escTx?.[0]?.noVerify, false);
    assert.equal(escTx?.[0]?.message, 'feat(moda): ctrl\x01\x7f ✓ 😀 \\U110000\n\nWhy: a\nChanges: b\nVerified: c');

    const bypassCases = [
      "git commit $'\\u002dn' -m 'feat(moda): bypass u4' -m 'Why: a\nChanges: b\nVerified: c'",
      "git commit $'\\U0000002dn' -m 'feat(moda): bypass U8' -m 'Why: a\nChanges: b\nVerified: c'",
      "git $'com'$'mit' --no-verify -m 'wip'",
      "git $'\\x63ommit' -n -m 'wip'",
      "$'g'$'it' commit -n -m 'wip'",
    ];

    for (const cmd of bypassCases) {
      // 1. commit-shell / commit-guard path
      const direct = evaluatePreCommitCommand(cmd, repo);
      assert.equal(direct.decision, 'deny', `evaluatePreCommitCommand must deny: ${cmd}`);
      assert.ok(direct.reasons.some(r => r.includes('[commit:anti-bypass]')), `expected anti-bypass for ${cmd}, got ${direct.reasons.join('; ')}`);

      // 2. scripts/pre-edit-hook.mjs fast-path entrypoint
      const hookStdout = runPreEditScript(
        JSON.stringify({
          hookEventName: 'PreToolUse',
          cwd: repo,
          toolCall: { name: 'run_command', args: { CommandLine: cmd } },
        }),
        ['--harness', 'antigravity'],
        repo
      );
      const hookParsed = JSON.parse(hookStdout);
      assert.equal(hookParsed.decision, 'deny', `pre-edit-hook must deny: ${cmd}`);
      assert.match(hookParsed.reason, /\[commit:anti-bypass\]/);
    }

    // Reverse (anti-FP): harmless echo with $'...' and valid unicode commit message are both allowed
    const harmlessEcho = "echo $'hello\\u0020world'";
    assert.equal(evaluatePreCommitCommand(harmlessEcho, repo).decision, 'allow');
    const echoHook = JSON.parse(runPreEditScript(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: harmlessEcho } },
      }),
      ['--harness', 'antigravity'],
      repo
    ));
    assert.equal(echoHook.decision, 'allow');

    const validUnicodeCmd = "git commit -m $'feat(engine): unicode \\u2713\\n\\nWhy: a\\nChanges: b\\nVerified: c'";
    const validUnicodeDirect = evaluatePreCommitCommand(validUnicodeCmd, repo);
    assert.equal(validUnicodeDirect.decision, 'allow', `valid unicode commit must allow: ${JSON.stringify(validUnicodeDirect)}`);
    const validUnicodeHook = JSON.parse(runPreEditScript(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: repo,
        toolCall: { name: 'run_command', args: { CommandLine: validUnicodeCmd } },
      }),
      ['--harness', 'antigravity'],
      repo
    ));
    assert.equal(validUnicodeHook.decision, 'allow');
  });
});

test('Isolated .ratchet.json policy commit asks in interactive Claude/Antigravity, hands off consume-once ticket to pre-commit, and fails closed on all bypass edges', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src', 'moda'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    baseCfg.commit = {
      mode: 'strict',
      calibrated: true,
      requireBody: true,
      blockNoVerify: true,
      modules: { moda: { paths: ['src/moda/**'], risk: 'business' } },
    };
    baseCfg.deadExports = { ...(baseCfg.deadExports ?? {}), enabled: true, ignore: [] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(baseCfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): seed policy ask fixture');
    installGitHook(repo, { homeDir, binPath: path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs') });

    const writePolicyRelax = (extraMut = () => {}) => {
      const next = structuredClone(baseCfg);
      next.deadExports.ignore = ['src/moda/a.ts::a'];
      extraMut(next);
      fs.writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`);
    };
    const validCmd = 'git commit -m "chore(ratchet): allow contract export" -m "Why: public api\nChanges: add deadExports.ignore\nVerified: npm test"';
    const evalShell = (cmd, harness, extraPayload = {}, env = {}) => {
      const payload = harness === 'antigravity'
        ? { hookEventName: 'PreToolUse', cwd: repo, toolCall: { name: 'run_command', args: { CommandLine: cmd } }, ...extraPayload }
        : harness === 'codex'
          ? { cwd: repo, tool_name: 'shell', tool_input: { command: cmd }, ...extraPayload }
          : { hook_event_name: 'PreToolUse', cwd: repo, tool_name: 'Bash', tool_input: { command: cmd }, ...extraPayload };
      const out = evaluatePreEditResult(JSON.stringify(payload), { harness, runCheckFn: runCheck, homeDir, env });
      return out.stdout ? JSON.parse(out.stdout) : null;
    };

    // Positive 1: interactive Claude & Antigravity downgrade isolated .ratchet.json policy commit to ask + consume-once pre-commit handoff
    writePolicyRelax();
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir }).ok, false, 'pre-commit without ticket must fail closed');

    const agAsk = evalShell(validCmd, 'antigravity');
    assert.equal(agAsk.decision, 'ask', `Antigravity must ask, got ${JSON.stringify(agAsk)}`);
    assert.match(agAsk.reason, /\[anti-gaming\]/);

    const claudeAsk = evalShell(validCmd, 'claude');
    assert.equal(claudeAsk.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(claudeAsk.hookSpecificOutput.permissionDecisionReason, /\[anti-gaming\]/);

    // Ticket allows the matching pre-commit hook exactly once, then replay fails
    const gatePass = runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir });
    assert.equal(gatePass.ok, true, `pre-commit with matching ticket must pass, got ${gatePass.errors.join('; ')}`);
    const gateReplay = runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir });
    assert.equal(gateReplay.ok, false, 'replayed pre-commit after consume-once must fail');

    // Positive 2: chained `git add .ratchet.json && git commit ...` works + expired or tampered staged blob fails pre-commit
    execFileSync('git', ['reset', 'HEAD', '--', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    const addCommitAsk = evalShell(`git add .ratchet.json && ${validCmd}`, 'antigravity');
    assert.equal(addCommitAsk.decision, 'ask');
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(
      runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir, now: Date.now() + 180_000 }).ok,
      false,
      'expired ticket must fail pre-commit'
    );

    evalShell(validCmd, 'antigravity');
    writePolicyRelax(cfg => { cfg.deadExports.ignore.push('src/moda/b.ts::b'); });
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(
      runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir }).ok,
      false,
      'tampered staged .ratchet.json must not match prior ticket'
    );

    // Negative security matrix: every bypass/non-interactive/mixed/catastrophic edge must stay hard deny
    writePolicyRelax();
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });

    const codexDeny = evalShell(validCmd, 'codex');
    assert.equal(codexDeny.hookSpecificOutput.permissionDecision, 'deny', 'Codex must fail closed to deny');

    const nonInteractiveDeny = evalShell(validCmd, 'antigravity', {}, { CODE_RATCHET_NON_INTERACTIVE: '1' });
    assert.equal(nonInteractiveDeny.decision, 'deny');
    assert.match(nonInteractiveDeny.reason, /fail-closed/);

    const dontAskDeny = evalShell(validCmd, 'claude', { permission_mode: 'dontAsk' });
    assert.equal(dontAskDeny.hookSpecificOutput.permissionDecision, 'deny');

    // Index vs worktree mismatch must stay hard deny
    writePolicyRelax(cfg => { cfg.deadExports.ignore.push('src/moda/extra.ts::x'); });
    assert.equal(evalShell(validCmd, 'antigravity').decision, 'deny', 'staged-vs-worktree mismatch must deny');

    // Restore sync, then test bad message, amend, no-verify, mixed files, chained commits, disabling antiGaming, delete
    writePolicyRelax();
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evalShell('git commit -m "wip"', 'antigravity').decision, 'deny', 'invalid commit msg must deny');
    assert.equal(evalShell(`${validCmd} --amend`, 'antigravity').decision, 'deny', '--amend must deny');
    assert.equal(evalShell(`${validCmd} --no-verify`, 'antigravity').decision, 'deny', '--no-verify must deny');
    assert.equal(
      evalShell(`${validCmd} && git commit --allow-empty -m "chore(moda): second" -m "Why: a\nChanges: b\nVerified: c"`, 'antigravity').decision,
      'deny',
      'chained multi-commit must deny'
    );

    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 2;\n');
    execFileSync('git', ['add', 'src/moda/a.ts'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evalShell(validCmd, 'antigravity').decision, 'deny', 'mixed code + .ratchet.json must deny');
    execFileSync('git', ['checkout', '--', 'src/moda/a.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['reset', 'HEAD', '--', 'src/moda/a.ts'], { cwd: repo, stdio: 'ignore' });

    writePolicyRelax(cfg => { cfg.antiGaming = { enabled: false }; });
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evalShell(validCmd, 'antigravity').decision, 'deny', 'disabling antiGaming must stay hard deny');
  });
});

test('Policy commit ask security regressions: F1 truncation bypass, F2 worktree/hooksPath, F3 ticket failure, F4 rename/double-consume', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    const binPath = path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs');
    fs.mkdirSync(path.join(repo, 'src', 'moda'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    baseCfg.commit = {
      mode: 'strict',
      calibrated: true,
      requireBody: true,
      blockNoVerify: true,
      modules: { moda: { paths: ['src/moda/**'], risk: 'business' } },
    };
    baseCfg.deadExports = { ...(baseCfg.deadExports ?? {}), enabled: true, ignore: [] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(baseCfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): seed security regression fixture');
    installGitHook(repo, { homeDir, binPath });

    const validCmd = 'git commit -m "chore(ratchet): update policy caps" -m "Why: audit\nChanges: update .ratchet.json\nVerified: npm test"';
    const evalAg = (cwd, cmd, opts = {}) => {
      const payload = { hookEventName: 'PreToolUse', cwd, toolCall: { name: 'run_command', args: { CommandLine: cmd } } };
      const out = evaluatePreEditResult(JSON.stringify(payload), { harness: 'antigravity', runCheckFn: runCheck, ...opts });
      return out.stdout ? JSON.parse(out.stdout) : null;
    };

    // F1: 4+ relaxations pushing antiGaming disable past index 3 (+1 more) must stay hard deny in PreToolUse AND pre-commit
    for (const antiGamingPatch of [{ enabled: false }, { toolSuppressions: false }]) {
      const mutated = structuredClone(baseCfg);
      mutated.version = 2;
      mutated.engineGen = Math.max(1, (baseCfg.engineGen ?? 2) - 1);
      mutated.autoUpgrade = false;
      mutated.antiGaming = antiGamingPatch;
      const raw = `${JSON.stringify(mutated, null, 2)}\n`;
      fs.writeFileSync(cfgPath, raw);
      execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
      const stagedBuf = Buffer.from(raw, 'utf8');
      const sha = crypto.createHash('sha256').update(stagedBuf).digest('hex');
      assert.equal(recordPolicyCommitAskTicket(repo, sha, { homeDir }), true);
      assert.equal(
        evalAg(repo, validCmd, { homeDir }).decision,
        'deny',
        `F1 truncation bypass must deny for antiGaming=${JSON.stringify(antiGamingPatch)}`
      );
      const gate = runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir });
      assert.equal(gate.ok, false, `F1 pre-commit must reject even with pre-seeded ticket for ${JSON.stringify(antiGamingPatch)}`);
    }

    // F4: staged rename `git mv other.json .ratchet.json` stays hard deny + double-consume fails closed
    execFileSync('git', ['checkout', '--', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['reset', 'HEAD', '--', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    const renamedCfg = structuredClone(baseCfg);
    renamedCfg.deadExports.ignore = ['src/moda/a.ts::a'];
    fs.writeFileSync(path.join(repo, 'other.json'), `${JSON.stringify(renamedCfg, null, 2)}\n`);
    execFileSync('git', ['add', 'other.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '-qm', 'chore(ratchet): add rename source json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['rm', '-f', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['mv', 'other.json', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evalAg(repo, validCmd, { homeDir }).decision, 'deny', 'F4 rename onto .ratchet.json must stay hard deny');
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'ignore' });

    // Direct ticket consume-once atomicity check
    const relaxCfg = structuredClone(baseCfg);
    relaxCfg.deadExports.ignore = ['src/moda/a.ts::a'];
    const relaxBuf = Buffer.from(`${JSON.stringify(relaxCfg, null, 2)}\n`, 'utf8');
    const relaxSha = crypto.createHash('sha256').update(relaxBuf).digest('hex');
    assert.equal(recordPolicyCommitAskTicket(repo, relaxSha, { homeDir }), true);
    assert.equal(consumePolicyCommitAskTicket(repo, relaxBuf, { homeDir }), true);
    assert.equal(consumePolicyCommitAskTicket(repo, relaxBuf, { homeDir }), false, 'second consume must fail closed');

    // F3: ticket persistence failure (symlinked policy-commit-asks dir AND ephemeral tmp repo without homeDir) fails closed to deny
    fs.writeFileSync(cfgPath, relaxBuf);
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    const prevHomeEnv = process.env.CODE_RATCHET_HOME;
    delete process.env.CODE_RATCHET_HOME;
    try {
      const noHomeDeny = evalAg(repo, validCmd);
      assert.equal(noHomeDeny.decision, 'deny', 'F3 ephemeral tmp repo without homeDir must deny when hook exists');
      assert.match(noHomeDeny.reason, /pre-commit ticket handoff unavailable/);
    } finally {
      if (prevHomeEnv !== undefined) process.env.CODE_RATCHET_HOME = prevHomeEnv;
    }
    const symHome = path.join(sandbox, 'sym-home');
    const symCache = path.join(symHome, '.code-ratchet', 'cache');
    const realTarget = path.join(sandbox, 'real-asks');
    fs.mkdirSync(symCache, { recursive: true });
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, path.join(symCache, 'policy-commit-asks'));
    const symDeny = evalAg(repo, validCmd, { homeDir: symHome });
    assert.equal(symDeny.decision, 'deny', 'F3 symlinked ticket dir must deny');
    assert.match(symDeny.reason, /pre-commit ticket handoff unavailable/);

    // F2: linked git worktree resolves <common-dir>/hooks and completes one-shot ticket handoff
    const wt = path.join(sandbox, 'wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat-wt', wt, 'HEAD'], { cwd: repo, stdio: 'ignore' });
    try {
      fs.writeFileSync(path.join(wt, '.ratchet.json'), relaxBuf);
      execFileSync('git', ['add', '.ratchet.json'], { cwd: wt, stdio: 'ignore' });
      const wtAsk = evalAg(wt, validCmd, { homeDir });
      assert.equal(wtAsk.decision, 'ask', `F2 worktree must emit ask, got ${JSON.stringify(wtAsk)}`);
      const wtPass = runCommitGate('pre-commit', wt, null, { runCheckFn: runCheck, homeDir });
      assert.equal(wtPass.ok, true, `F2 worktree pre-commit must pass once, got ${wtPass.errors.join('; ')}`);
      const wtReplay = runCommitGate('pre-commit', wt, null, { runCheckFn: runCheck, homeDir });
      assert.equal(wtReplay.ok, false, 'F2 worktree replayed pre-commit must fail');
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: repo, stdio: 'ignore' });
    }

    // F2b: core.hooksPath resolves configured hooks directory and enforces ticket handoff
    const customHooks = path.join(repo, '.githooks');
    fs.mkdirSync(customHooks, { recursive: true });
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repo, stdio: 'ignore' });
    installGitHook(repo, { homeDir, binPath });
    fs.writeFileSync(cfgPath, relaxBuf);
    execFileSync('git', ['add', '.ratchet.json'], { cwd: repo, stdio: 'ignore' });
    const hpAsk = evalAg(repo, validCmd, { homeDir });
    assert.equal(hpAsk.decision, 'ask', `F2b core.hooksPath must emit ask, got ${JSON.stringify(hpAsk)}`);
    const hpPass = runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir });
    assert.equal(hpPass.ok, true, `F2b core.hooksPath pre-commit must pass once, got ${hpPass.errors.join('; ')}`);
    const hpReplay = runCommitGate('pre-commit', repo, null, { runCheckFn: runCheck, homeDir });
    assert.equal(hpReplay.ok, false, 'F2b core.hooksPath replayed pre-commit must fail');
  });
});
