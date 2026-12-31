import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCommitPlanForRepo, evaluatePreCommitCommand, runCommitGate } from '../src/hooks/commit-guard.mjs';
import { classifyFileModule, formatCommitPlanText, resolveCommitConfig } from '../src/hooks/commit-plan.mjs';
import { installGitHook } from '../src/hooks/installer.mjs';
import { parseRatchetConfig, parseToolSuppressions } from '../src/contracts.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { detectCommitModules } from '../src/profiles.mjs';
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

test('breaking contract hard cutover (<type>(<anchor>)!:) allows compile-green cross-module commits while blocking abuse', () => {
  const repeatLines = (prefix, count) =>
    Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n') + '\n';

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'contracts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'eval-engine'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'platform'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'blind-anchor.ts'), 'export interface BlindAnchor { id: string; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'blind-anchor.test.ts'), 'export const t = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'platform', 'env.ts'), 'export const ENV = "dev";\n');
    fs.writeFileSync(path.join(repo, 'fixtures', 'anchors.txt'), 'anchor-1\n');
    initGitRepo(repo);

    // detectCommitModules auto-classifies src/contracts as risk:'shared'
    const detected = detectCommitModules(repo);
    assert.equal(detected.contracts?.risk, 'shared');

    // Contract validation rejects non-boolean allowCutover
    assert.throws(
      () => parseRatchetConfig({
        version: 1,
        commit: { mode: 'strict', modules: { contracts: { paths: ['src/contracts/**'], allowCutover: 'yes' } } },
      }),
      err => err.code === 'VALIDATION_ERROR' && /allowCutover/.test(err.message)
    );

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
        contracts: { paths: ['src/contracts/**'], risk: 'shared' },
        fixtures: { paths: ['fixtures/**'], risk: 'business' },
        'eval-engine': { paths: ['src/eval-engine/**'], risk: 'business' },
        platform: { paths: ['src/platform/**'], risk: 'infra', allowCutover: true },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(contracts): initial');

    const cliBin = fileURLToPath(new URL('../bin/code-ratchet.mjs', import.meta.url));
    installGitHook(repo, { binPath: cliBin });

    // Single-module Conventional Commits breaking header is supported
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 2;\n');
    const singleBreaking = evaluatePreCommitCommand(
      'git add src/eval-engine/runner.ts && git commit -m "feat(eval-engine)!: drop legacy runner mode" -m "Why: hard cutover\nChanges: simplify run\nVerified: npm test"',
      repo
    );
    assert.equal(singleBreaking.decision, 'allow', `single-module breaking header should allow, got: ${singleBreaking.reasons.join('; ')}`);

    // Negative 1: Parallel business modules without a contract anchor stay blocked even with '!'
    fs.writeFileSync(path.join(repo, 'fixtures', 'anchors.txt'), 'anchor-2\n');
    const parallelMixed = evaluatePreCommitCommand(
      'git add src/eval-engine/runner.ts fixtures/anchors.txt && git commit -m "refactor(eval-engine)!: mixed parallel" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(parallelMixed.decision, 'deny');
    assert.ok(parallelMixed.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Negative 2: Purely added (A) file in contracts is NOT a breaking change and stays blocked
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'new-schema.ts'), 'export interface Extra { ok: boolean; }\n');
    const pureAddAnchor = evaluatePreCommitCommand(
      'git add src/contracts/new-schema.ts src/eval-engine/runner.ts && git commit -m "feat(contracts)!: add new schema + caller" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(pureAddAnchor.decision, 'deny');
    assert.ok(pureAddAnchor.reasons.some(r => r.includes('[commit:mixed-modules]')));
    fs.rmSync(path.join(repo, 'src', 'contracts', 'new-schema.ts'), { force: true });

    // Negative 3: Modifying only a test file inside contracts does NOT authorize a cross-module cutover
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'blind-anchor.test.ts'), 'export const t = 2;\n');
    const testOnlyAnchor = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.test.ts src/eval-engine/runner.ts && git commit -m "refactor(contracts)!: fake anchor via test" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(testOnlyAnchor.decision, 'deny');
    assert.ok(testOnlyAnchor.reasons.some(r => r.includes('[commit:mixed-modules]')));
    execFileSync('git', ['checkout', '--', 'src/contracts/blind-anchor.test.ts'], { cwd: repo, stdio: 'ignore' });

    // Real breaking contract hard cutover: modify existing contracts + fixtures + eval-engine
    fs.writeFileSync(
      path.join(repo, 'src', 'contracts', 'blind-anchor.ts'),
      'export interface BlindAnchor { id: string; split: "dev" | "holdout"; }\n'
    );

    const plan = buildCommitPlanForRepo(repo);
    assert.deepEqual(plan.cutoverAnchors, ['contracts']);
    assert.ok(formatCommitPlanText(plan).some(l => l.includes('contracts)!:')));

    // Negative 4: Missing '!' marker blocks in PreToolUse (with cutover FIX hint) AND in real git commit-msg hook
    const missingBang = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(contracts): require split field" -m "Why: hard cutover\nChanges: 3 modules\nVerified: tsc"',
      repo
    );
    assert.equal(missingBang.decision, 'deny');
    assert.ok(missingBang.reasons.some(r => r.includes('[commit:mixed-modules]') && r.includes('(contracts)!:')));

    // Negative 5: Downstream scope with '!' blocks
    const wrongScopeBang = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(eval-engine)!: require split field" -m "Why: hard cutover\nChanges: 3 modules\nVerified: tsc"',
      repo
    );
    assert.equal(wrongScopeBang.decision, 'deny');
    assert.ok(wrongScopeBang.reasons.some(r => r.includes('[commit:mixed-modules]') || r.includes('[commit:scope-mismatch]')));

    // Negative 6: Bulk git add -A still blocked for cross-module cutover
    const bulkCutover = evaluatePreCommitCommand(
      'git add -A && git commit -m "refactor(contracts)!: require split field" -m "Why: hard cutover\nChanges: 3 modules\nVerified: tsc"',
      repo
    );
    assert.equal(bulkCutover.decision, 'deny');
    assert.ok(bulkCutover.reasons.some(r => r.includes('[commit:bulk-add]')));

    // Negative 7: Missing body still blocked even with valid '<type>(<anchor>)!:'
    const noBodyCutover = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(contracts)!: require split field"',
      repo
    );
    assert.equal(noBodyCutover.decision, 'deny');
    assert.ok(noBodyCutover.reasons.some(r => r.includes('[commit:msg]')));

    // Negative 8: Prod maxLines cap still enforced on cutover commits
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), repeatLines('export const bloat_', 650));
    const oversizedCutover = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(contracts)!: require split field" -m "Why: hard cutover\nChanges: 3 modules\nVerified: tsc"',
      repo
    );
    assert.equal(oversizedCutover.decision, 'deny');
    assert.ok(oversizedCutover.reasons.some(r => r.includes('[commit:too-large]')));
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 3;\n');

    // Negative 9: Explicit allowCutover: false disables cutover even on risk:'shared'
    cfg.commit.modules.contracts.allowCutover = false;
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const optOutCutover = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(contracts)!: require split field" -m "Why: hard cutover\nChanges: 3 modules\nVerified: tsc"',
      repo
    );
    assert.equal(optOutCutover.decision, 'deny');
    assert.ok(optOutCutover.reasons.some(r => r.includes('[commit:mixed-modules]')));
    delete cfg.commit.modules.contracts.allowCutover;
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    // Positive 1: PreToolUse allows valid breaking contract hard cutover across contracts + fixtures + eval-engine
    const validCutover = evaluatePreCommitCommand(
      'git add src/contracts/blind-anchor.ts fixtures/anchors.txt src/eval-engine/runner.ts && ' +
      'git commit -m "refactor(contracts)!: require split field on BlindAnchor" -m "Why: atomic compile-green hard cutover\nChanges: schema + fixtures + eval-engine\nVerified: tsc && npm test"',
      repo
    );
    assert.equal(validCutover.decision, 'allow', `valid breaking contract cutover should allow, got: ${validCutover.reasons.join('; ')}`);

    // Positive 2 & Negative 4b: End-to-end real Git hooks (pre-commit defers to commit-msg; missing '!' rejected, valid '!' succeeds)
    execFileSync('git', ['add', 'src/contracts/blind-anchor.ts', 'fixtures/anchors.txt', 'src/eval-engine/runner.ts'], { cwd: repo, stdio: 'ignore' });
    assert.throws(
      () => execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'refactor(contracts): forgot bang', '-m', 'Why: x\nChanges: y\nVerified: z'],
        { cwd: repo, stdio: 'pipe' }
      ),
      err => /\[commit:mixed-modules\]/.test(String(err.stderr ?? ''))
    );
    execFileSync(
      'git',
      [
        '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit',
        '-m', 'refactor(contracts)!: require split field on BlindAnchor',
        '-m', 'Why: atomic compile-green hard cutover\nChanges: schema + fixtures + eval-engine\nVerified: tsc && npm test',
      ],
      { cwd: repo, stdio: 'pipe' }
    );

    // Positive 3: Explicit allowCutover: true on an infra module also authorizes breaking cutover
    fs.writeFileSync(path.join(repo, 'src', 'platform', 'env.ts'), 'export const ENV = "prod";\n');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 4;\n');
    const explicitAnchorCutover = evaluatePreCommitCommand(
      'git add src/platform/env.ts src/eval-engine/runner.ts && ' +
      'git commit -m "harden(platform)!: change ENV contract" -m "Why: hard cutover\nChanges: env + runner\nVerified: npm test"',
      repo
    );
    assert.equal(explicitAnchorCutover.decision, 'allow', `explicit allowCutover:true should allow, got: ${explicitAnchorCutover.reasons.join('; ')}`);
  });
});

test('pure R100 renames exempt maxFiles & directory moves while blocking mixed refactors and preserving single-file renames', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'dev-wallet'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'admin'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    for (let i = 0; i < 18; i++) {
      fs.writeFileSync(path.join(repo, 'src', 'dev-wallet', `mod-${i}.ts`), `export const w${i} = ${i};\n`);
    }
    fs.writeFileSync(path.join(repo, 'src', 'admin', 'panel.ts'), 'export const panel = 1;\n');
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
        'dev-wallet': { paths: ['src/dev-wallet/**'], risk: 'business' },
        wallet: { paths: ['src/wallet/**'], risk: 'business' },
        admin: { paths: ['src/admin/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(dev-wallet): initial seed');

    // 1. Chained `git mv <dir> <newDir> && git commit` preview allows 18 pure R100 files across dev-wallet -> wallet
    const chainedMvOk = evaluatePreCommitCommand(
      'git mv src/dev-wallet src/wallet && git commit -m "refactor(wallet): rename dev-wallet to wallet" -m "Why: drop dev prefix\nChanges: move 18 files\nVerified: npm test"',
      repo
    );
    assert.equal(chainedMvOk.decision, 'allow', `chained pure dir mv should allow, got: ${chainedMvOk.reasons.join('; ')}`);

    // 2. Real git mv of 18 files (> maxFiles=15) across dev-wallet -> wallet passes pre-commit, commit-msg & bulk-add
    execFileSync('git', ['mv', 'src/dev-wallet', 'src/wallet'], { cwd: repo, stdio: 'ignore' });
    const dirMvPreCommit = runCommitGate('pre-commit', repo);
    assert.equal(dirMvPreCommit.ok, true, `18 pure R100 dir moves should pass pre-commit, got: ${dirMvPreCommit.errors.join('; ')}`);

    const dirMvCommitCmd = evaluatePreCommitCommand(
      'git commit -m "refactor(wallet): rename dev-wallet to wallet" -m "Why: drop dev prefix\nChanges: pure git mv\nVerified: npm test"',
      repo
    );
    assert.equal(dirMvCommitCmd.decision, 'allow', `expected pure dir mv allow, got: ${dirMvCommitCmd.reasons.join('; ')}`);

    const dirMvBulkCmd = evaluatePreCommitCommand(
      'git add -A && git commit -m "refactor(wallet): rename dev-wallet to wallet" -m "Why: drop dev prefix\nChanges: pure git mv\nVerified: npm test"',
      repo
    );
    assert.equal(dirMvBulkCmd.decision, 'allow', `bulk-add of pure dir mv should allow, got: ${dirMvBulkCmd.reasons.join('; ')}`);

    // 3. Negative: bulk pure rename with non-structural type (feat/fix) or wrong scope is blocked
    const dirMvFeatDenied = evaluatePreCommitCommand(
      'git commit -m "feat(wallet): rename dev-wallet and ship feature" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(dirMvFeatDenied.decision, 'deny');
    assert.ok(dirMvFeatDenied.reasons.some(r => r.includes('[commit:mixed-refactor]')));

    const dirMvWrongScope = evaluatePreCommitCommand(
      'git commit -m "refactor(dev-wallet): wrong old scope" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(dirMvWrongScope.decision, 'deny');
    assert.ok(dirMvWrongScope.reasons.some(r => r.includes('[commit:scope-mismatch]') && r.includes('wallet')));

    // 4. Negative: mixing a third unrelated module (admin) into pure dir rename still triggers mixed-modules
    fs.writeFileSync(path.join(repo, 'src', 'admin', 'panel.ts'), 'export const panel = 2;\n');
    execFileSync('git', ['add', 'src/admin/panel.ts'], { cwd: repo, stdio: 'ignore' });
    const thirdModMixed = runCommitGate('pre-commit', repo);
    assert.equal(thirdModMixed.ok, false);
    assert.ok(thirdModMixed.errors.some(e => e.includes('[commit:mixed-modules]')));
    execFileSync('git', ['reset', '-q', 'HEAD', '--', 'src/admin/panel.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/admin/panel.ts'], { cwd: repo, stdio: 'ignore' });

    // Commit the clean directory rename so subsequent tests run inside single scope `wallet`
    execFileSync(
      'git',
      ['commit', '-qm', 'refactor(wallet): rename dev-wallet to wallet\n\nWhy: clean move\nChanges: 18 R100\nVerified: ok'],
      { cwd: repo, stdio: 'ignore' }
    );

    // 5. Same-module bulk R100 (18 files > maxFiles=15) + small import tweak (2 lines) passes,
    //    while mixing substantive logic (>80L) blocks with [commit:mixed-refactor] and splits commit-plan into 2 batches
    fs.mkdirSync(path.join(repo, 'src', 'wallet', 'core'), { recursive: true });
    for (let i = 0; i < 16; i++) {
      execFileSync('git', ['mv', `src/wallet/mod-${i}.ts`, `src/wallet/core/mod-${i}.ts`], { cwd: repo, stdio: 'ignore' });
    }
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'mod-16.ts'), 'export const w16 = 16;\nexport const moved = true;\n');
    execFileSync('git', ['add', 'src/wallet/mod-16.ts'], { cwd: repo, stdio: 'ignore' });
    const smallImportTweakOk = evaluatePreCommitCommand(
      'git commit -m "refactor(wallet): group core modules" -m "Why: organize\nChanges: 16 R100 + import fix\nVerified: ok"',
      repo
    );
    assert.equal(smallImportTweakOk.decision, 'allow', `16 R100 + 1-line tweak should allow, got: ${smallImportTweakOk.reasons.join('; ')}`);

    const bigLogic = Array.from({ length: 95 }, (_, i) => `export const logic_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'mod-16.ts'), bigLogic);
    execFileSync('git', ['add', 'src/wallet/mod-16.ts'], { cwd: repo, stdio: 'ignore' });
    const mixedBulkRename = runCommitGate('pre-commit', repo);
    assert.equal(mixedBulkRename.ok, false);
    assert.ok(mixedBulkRename.errors.some(e => e.includes('[commit:mixed-refactor]')));

    const splitPlan = buildCommitPlanForRepo(repo);
    assert.equal(splitPlan.batches.length, 2, `mixed bulk rename + logic must split into 2 batches, got ${splitPlan.batches.length}`);
    assert.equal(splitPlan.batches[0].suggestedType, 'refactor');

    // 6. Reverse zero-FP: everyday 1-file rename alongside a normal feat change (95L) is NOT blocked
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['mv', 'src/wallet/mod-0.ts', 'src/wallet/entry-0.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'mod-16.ts'), bigLogic);
    execFileSync('git', ['add', 'src/wallet/mod-16.ts'], { cwd: repo, stdio: 'ignore' });
    const singleRenameFeat = evaluatePreCommitCommand(
      'git commit -m "feat(wallet): add balance tracker" -m "Why: new feature\nChanges: add tracker + rename helper\nVerified: ok"',
      repo
    );
    assert.equal(singleRenameFeat.decision, 'allow', `single rename in normal feat must not false-positive, got: ${singleRenameFeat.reasons.join('; ')}`);

    // 7. Negative: pureDirRename must NOT allow piggybacking substantive edits in toScope or moving files out of shared anchors
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['mv', 'src/admin/panel.ts', 'src/wallet/panel.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'mod-16.ts'), bigLogic);
    execFileSync('git', ['add', 'src/wallet/mod-16.ts'], { cwd: repo, stdio: 'ignore' });
    const piggybackDirMv = evaluatePreCommitCommand(
      'git commit -m "refactor(wallet): move panel and rewrite mod-16" -m "Why: mix\nChanges: move + 95L\nVerified: ok"',
      repo
    );
    assert.equal(piggybackDirMv.decision, 'deny', 'cross-scope R100 + unrelated edit in toScope must NOT bypass mixed-modules');
    assert.ok(piggybackDirMv.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // 8. Negative: chained `git mv` on a dirty modified file preserves line count (does not launder into 0L R100), and `-n` is ignored
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    const hugeLines = Array.from({ length: 650 }, (_, i) => `export const dirty_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'mod-16.ts'), hugeLines);
    const dirtyChainedMv = evaluatePreCommitCommand(
      'git mv src/wallet/mod-16.ts src/wallet/mod-16-renamed.ts && git commit -m "refactor(wallet): move mod-16" -m "Why: move\nChanges: rename\nVerified: ok"',
      repo
    );
    assert.equal(dirtyChainedMv.decision, 'deny', 'dirty file chained git mv must preserve changed lines and hit commit:too-large');
    assert.ok(dirtyChainedMv.reasons.some(r => r.includes('[commit:too-large]')));

    const dryRunMv = evaluatePreCommitCommand(
      'git mv -n src/admin/panel.ts src/wallet/panel.ts && git add src/wallet/mod-16.ts && git commit -m "refactor(wallet): dry run mv" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(dryRunMv.reasons.some(r => r.includes('[commit:mixed-modules]')), false, 'git mv -n dry-run must not invent a cross-module move');

    // Moving a file OUT of an allowCutover (risk: 'shared') module must NOT be exempted by pureDirRename
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    cfg.commit.modules.admin.risk = 'shared';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): mark admin as shared anchor');
    execFileSync('git', ['mv', 'src/admin/panel.ts', 'src/wallet/panel.ts'], { cwd: repo, stdio: 'ignore' });
    const sharedMoveOut = evaluatePreCommitCommand(
      'git commit -m "refactor(wallet): move shared panel out" -m "Why: move\nChanges: move\nVerified: ok"',
      repo
    );
    assert.equal(sharedMoveOut.decision, 'deny', 'moving file out of shared anchor must require breaking cutover, not pureDirRename');
  });
});

test('commit.opsPaths and commit.requireOpsOnBreaking enforce OPS: line and config-diff anti-relaxation', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'contracts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'wallet'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'schema.ts'), 'export const V = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'data-paths.ts'), 'export const DATA_DIR = "data/v1";\n');
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'calc.ts'), 'export const calc = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'deploy', 'service.env'), 'PORT=3000\n');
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
      opsPaths: ['**/data-paths*', 'deploy/**'],
      requireOpsOnBreaking: true,
      modules: {
        contracts: { paths: ['src/contracts/**'], risk: 'shared' },
        wallet: { paths: ['src/wallet/**'], risk: 'business' },
        deploy: { paths: ['deploy/**'], risk: 'infra' },
      },
    };
    const strictCfgRaw = `${JSON.stringify(cfg, null, 2)}\n`;
    fs.writeFileSync(cfgPath, strictCfgRaw);
    commitAll(repo, 'chore(wallet): initial seed');

    // Schema validates opsPaths and requireOpsOnBreaking cleanly, rejects invalid types
    assert.ok(parseRatchetConfig(cfg));
    assert.throws(() => parseRatchetConfig({ ...cfg, commit: { ...cfg.commit, opsPaths: 'deploy/**' } }));
    assert.throws(() => parseRatchetConfig({ ...cfg, commit: { ...cfg.commit, requireOpsOnBreaking: 'yes' } }));

    // 1. Editing an opsPaths file without OPS: line (or with blank OPS:) is denied in both PreToolUse and commit-msg
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'data-paths.ts'), 'export const DATA_DIR = "data/v2";\n');
    execFileSync('git', ['add', 'src/wallet/data-paths.ts'], { cwd: repo, stdio: 'ignore' });

    const planText = formatCommitPlanText(buildCommitPlanForRepo(repo)).join('\n');
    assert.match(planText, /Ops\s+:/);
    assert.match(planText, /data-paths\.ts/);

    const missingOps = evaluatePreCommitCommand(
      'git commit -m "fix(wallet): switch data dir" -m "Why: migrate\nChanges: v2 path\nVerified: npm test"',
      repo
    );
    assert.equal(missingOps.decision, 'deny');
    assert.ok(missingOps.reasons.some(r => r.includes('[commit:ops]') && r.includes('data-paths.ts')));

    const blankOps = evaluatePreCommitCommand(
      'git commit -m "fix(wallet): switch data dir" -m "Why: migrate\nChanges: v2 path\nVerified: npm test\nOPS:   "',
      repo
    );
    assert.equal(blankOps.decision, 'deny');
    assert.ok(blankOps.reasons.some(r => r.includes('[commit:ops]')));

    const msgFile = path.join(repo, '.git', 'COMMIT_EDITMSG');
    fs.writeFileSync(msgFile, 'fix(wallet): switch data dir\n\nWhy: migrate\nChanges: v2 path\nVerified: npm test\n');
    const gateNoOps = runCommitGate('commit-msg', repo, msgFile);
    assert.equal(gateNoOps.ok, false);
    assert.ok(gateNoOps.errors.some(e => e.includes('[commit:ops]')));

    // 2. Explicit `OPS: <action>` or `OPS: none` passes both PreToolUse and commit-msg
    const withOpsAction = evaluatePreCommitCommand(
      'git commit -m "fix(wallet): switch data dir" -m "Why: migrate\nChanges: v2 path\nVerified: npm test\nOPS: stop dashboard and mv data/v1 data/v2"',
      repo
    );
    assert.equal(withOpsAction.decision, 'allow', `expected OPS action allow, got: ${withOpsAction.reasons.join('; ')}`);

    fs.writeFileSync(msgFile, 'fix(wallet): switch data dir\n\nWhy: migrate\nChanges: v2 path\nVerified: npm test\nOPS: none\n');
    const gateOpsNone = runCommitGate('commit-msg', repo, msgFile);
    assert.equal(gateOpsNone.ok, true, `expected OPS: none allow, got: ${gateOpsNone.errors.join('; ')}`);

    // 3. Renaming an opsPaths file away from the pattern still triggers OPS via oldFile
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['mv', 'src/wallet/data-paths.ts', 'src/wallet/paths.ts'], { cwd: repo, stdio: 'ignore' });
    const renameOpsDenied = evaluatePreCommitCommand(
      'git commit -m "refactor(wallet): rename paths helper" -m "Why: clean\nChanges: rename\nVerified: ok"',
      repo
    );
    assert.equal(renameOpsDenied.decision, 'deny');
    assert.ok(renameOpsDenied.reasons.some(r => r.includes('[commit:ops]') && r.includes('data-paths.ts')));

    // 4. Breaking commit (!) with requireOpsOnBreaking: true requires OPS even for non-opsPaths files
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'schema.ts'), 'export const V = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'calc.ts'), 'export const calc = () => 2;\n');
    execFileSync('git', ['add', 'src/contracts/schema.ts', 'src/wallet/calc.ts'], { cwd: repo, stdio: 'ignore' });

    const breakingNoOps = evaluatePreCommitCommand(
      'git commit -m "refactor(contracts)!: bump schema V2" -m "Why: hard cutover\nChanges: V2\nVerified: ok"',
      repo
    );
    assert.equal(breakingNoOps.decision, 'deny');
    assert.ok(breakingNoOps.reasons.some(r => r.includes('[commit:ops]')));

    const breakingWithOps = evaluatePreCommitCommand(
      'git commit -m "refactor(contracts)!: bump schema V2" -m "Why: hard cutover\nChanges: V2\nVerified: ok\nOPS: none"',
      repo
    );
    assert.equal(breakingWithOps.decision, 'allow', `expected breaking commit with OPS: none allow, got: ${breakingWithOps.reasons.join('; ')}`);

    // 5. Reverse compatibility: normal non-ops file without ! does NOT ask for OPS,
    //    and disabling requireOpsOnBreaking allows ! without OPS
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'wallet', 'calc.ts'), 'export const calc = () => 3;\n');
    execFileSync('git', ['add', 'src/wallet/calc.ts'], { cwd: repo, stdio: 'ignore' });
    const normalEdit = evaluatePreCommitCommand(
      'git commit -m "fix(wallet): adjust calc" -m "Why: fix\nChanges: calc=3\nVerified: ok"',
      repo
    );
    assert.equal(normalEdit.decision, 'allow');

    // 6. config-diff anti-relaxation: tightening opsPaths/requireOpsOnBreaking allows; loosening is flagged
    const baseCfg = JSON.parse(strictCfgRaw);
    delete baseCfg.commit.opsPaths;
    delete baseCfg.commit.requireOpsOnBreaking;
    const tightenDiff = classifyRatchetConfigEdit(JSON.stringify(baseCfg), strictCfgRaw);
    assert.equal(tightenDiff.allow, true, `tightening opsPaths/requireOpsOnBreaking should allow, got: ${tightenDiff.relaxations.join('; ')}`);

    const loosenOpsPaths = JSON.parse(strictCfgRaw);
    loosenOpsPaths.commit.opsPaths = ['deploy/**'];
    const diffRemovedPath = classifyRatchetConfigEdit(strictCfgRaw, JSON.stringify(loosenOpsPaths));
    assert.equal(diffRemovedPath.allow, false);
    assert.ok(diffRemovedPath.relaxations.some(r => r.includes('commit.opsPaths')));

    const loosenBreakingOps = JSON.parse(strictCfgRaw);
    loosenBreakingOps.commit.requireOpsOnBreaking = false;
    const diffDisabledBreaking = classifyRatchetConfigEdit(strictCfgRaw, JSON.stringify(loosenBreakingOps));
    assert.equal(diffDisabledBreaking.allow, false);
    assert.ok(diffDisabledBreaking.relaxations.some(r => r.includes('commit.requireOpsOnBreaking')));
  });
});

test('commit-gate generalized [hard-cutover] reminder: additive-only / compat markers warn once, retries & clean cutovers allow', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'engine.mjs'),
      [
        'export function evaluate(input) {',
        '  if (!input) return 0;',
        '  return input.value;',
        '}',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(repo, 'test', 'engine.test.mjs'),
      'import { evaluate } from "../src/engine.mjs";\nexport const ok = evaluate({ value: 1 });\n'
    );
    fs.writeFileSync(
      path.join(repo, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        roots: ['src'],
        extensions: ['.mjs'],
        commit: {
          mode: 'strict',
          calibrated: true,
          modules: { src: { paths: ['src/**'] }, test: { paths: ['test/**'] } },
        },
      }, null, 2)
    );
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('add', '.');
    git('commit', '-qm', 'chore(src): init');

    const commitCmd = 'git commit -m "refactor(src): update evaluate flow" -m "Why: clean\nChanges: engine\nVerified: ok"';
    const makePayload = (cmd, convId) => JSON.stringify({
      conversationId: convId,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });

    // Negative 1: brand-new source file (status A) must NOT trigger [hard-cutover]
    fs.writeFileSync(
      path.join(repo, 'src', 'fresh.mjs'),
      Array.from({ length: 28 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n'
    );
    git('add', 'src/fresh.mjs');
    const freshRes = JSON.parse(evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-1'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(freshRes.decision, 'allow', 'new file creation should not trigger hard-cutover reminder');
    git('reset');
    fs.rmSync(path.join(repo, 'src', 'fresh.mjs'), { force: true });

    // Negative 2: small normal edit (<20 added lines, no compat markers) must NOT trigger
    fs.writeFileSync(
      path.join(repo, 'src', 'engine.mjs'),
      'export function evaluate(input) {\n  if (!input) return 0;\n  return input.value + 1;\n}\n'
    );
    git('add', 'src/engine.mjs');
    const smallRes = JSON.parse(evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-1'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(smallRes.decision, 'allow', 'small bugfix edit should not trigger hard-cutover reminder');
    git('reset');
    git('checkout', '--', 'src/engine.mjs');

    // Positive 1: additive-only growth (>=20 added, 0 deleted, 0 test deletions) fires one-shot reminder, then retry allows
    const expanded = [
      'export function evaluate(input) {',
      '  if (!input) return 0;',
      ...Array.from({ length: 22 }, (_, i) => `  if (input.kind === 'k${i}') return input.value + ${i};`),
      '  return input.value;',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'engine.mjs'), expanded);
    git('add', 'src/engine.mjs');

    const firstAdditive = JSON.parse(evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-2'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(firstAdditive.decision, 'deny');
    assert.match(firstAdditive.reason, /\[hard-cutover\]/);

    // Reverse zero-deadlock check: immediate retry in same session allows
    const retryAdditive = JSON.parse(evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-2'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(retryAdditive.decision, 'allow', 'retry in same session must allow without deadlocking');

    // Negative 3: non-interactive / warn env downgrades to warning & allows immediately
    const warnOut = evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-warn'), {
      cwd: repo,
      harness: 'antigravity',
      env: { CODE_RATCHET_HARD_CUTOVER_REMINDER: 'warn' },
    });
    assert.equal(JSON.parse(warnOut.stdout).decision, 'allow');
    assert.match(warnOut.stderr ?? '', /\[hard-cutover\]/);

    // Negative 4: explicit off env suppresses reminder completely
    const offOut = evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-off'), {
      cwd: repo,
      harness: 'antigravity',
      env: { CODE_RATCHET_HARD_CUTOVER_REMINDER: 'off' },
    });
    assert.equal(JSON.parse(offOut.stdout).decision, 'allow');
    assert.doesNotMatch(offOut.stderr ?? '', /\[hard-cutover\]/);

    // Negative 5: migrating/deleting old test lines suppresses additive-only trigger
    fs.writeFileSync(path.join(repo, 'test', 'engine.test.mjs'), 'export const migrated = true;\n');
    git('add', 'test/engine.test.mjs');
    const withMigratedTest = evaluatePreCommitCommand(commitCmd, repo, { sessionId: 'hc-conv-test-del', env: {} });
    assert.equal(withMigratedTest.hardCutoverReminder, null, 'deleting old test lines should clear additive-only heuristic');
    git('reset');
    git('checkout', '--', 'src/engine.mjs', 'test/engine.test.mjs');

    // Positive 2: explicit compat marker added in small diff triggers [hard-cutover] regardless of file name or size
    fs.writeFileSync(
      path.join(repo, 'src', 'engine.mjs'),
      'export function evaluate(input) {\n  if (input?.legacy_format) return input.old;\n  if (!input) return 0;\n  return input.value;\n}\n'
    );
    git('add', 'src/engine.mjs');
    const compatHit = JSON.parse(evaluatePreEditResult(makePayload(commitCmd, 'hc-conv-compat'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(compatHit.decision, 'deny');
    assert.match(compatHit.reason, /\[hard-cutover\].*added compat marker/);

    // Positive 3: feat(src)!: breaking additive-only commit still triggers [hard-cutover]
    git('reset');
    git('checkout', '--', 'src/engine.mjs');
    fs.writeFileSync(path.join(repo, 'src', 'engine.mjs'), expanded);
    git('add', 'src/engine.mjs');
    const breakingCmd = 'git commit -m "feat(src)!: change evaluate contract" -m "Why: cutover\nChanges: engine\nVerified: ok"';
    const breakingHit = JSON.parse(evaluatePreEditResult(makePayload(breakingCmd, 'hc-conv-breaking'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(breakingHit.decision, 'deny');
    assert.match(breakingHit.reason, /\[hard-cutover\]/);

    // Negative 6: ordinary feat(src): +22L with no compat markers must NOT trigger additive-only hard-cutover deny
    const featCmd = 'git commit -m "feat(src): add evaluate variants" -m "Why: feature\nChanges: engine\nVerified: ok"';
    const featAllow = JSON.parse(evaluatePreEditResult(makePayload(featCmd, 'hc-conv-feat-add'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(featAllow.decision, 'allow', 'ordinary feat additive growth without compat marker must not trigger hard-cutover');

    // Negative 7: cross-file refactor move (-40/+40L, 0 test deletions) must NOT trigger additive-only heuristic
    git('reset');
    git('checkout', '--', 'src/engine.mjs');
    const movedHelpers = Array.from({ length: 40 }, (_, i) => `export const helper_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'from.mjs'), 'export const keepFrom = 1;\n' + movedHelpers);
    fs.writeFileSync(path.join(repo, 'src', 'to.mjs'), 'export const keepTo = 1;\n');
    git('add', 'src/from.mjs', 'src/to.mjs');
    git('commit', '-qm', 'chore(src): seed move files');

    fs.writeFileSync(path.join(repo, 'src', 'from.mjs'), 'export const keepFrom = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'to.mjs'), 'export const keepTo = 1;\n' + movedHelpers);
    git('add', 'src/from.mjs', 'src/to.mjs');
    const moveRes = evaluatePreCommitCommand(commitCmd, repo, { sessionId: 'hc-conv-move', env: {} });
    assert.equal(moveRes.decision, 'allow');
    assert.equal(moveRes.hardCutoverReminder, null, 'cross-file refactor move with equal deletions must not trigger additive-only');

    // Positive 4: feat: with explicit legacy_format compat marker STILL triggers [hard-cutover]
    git('reset');
    git('checkout', '--', 'src/from.mjs', 'src/to.mjs');
    const legacySrc =
      'export function evaluate(input) {\n  if (input?.legacy_format) return input.old;\n  if (!input) return 0;\n  return input.value;\n}\n';
    fs.writeFileSync(path.join(repo, 'src', 'engine.mjs'), legacySrc);
    git('add', 'src/engine.mjs');
    const featCompatHit = JSON.parse(evaluatePreEditResult(makePayload(featCmd, 'hc-conv-feat-compat'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(featCompatHit.decision, 'deny');
    assert.match(featCompatHit.reason, /\[hard-cutover\].*added compat marker/);

    // Positive 5: chained `git add src/engine.mjs && git commit` & `git commit -am` scan working tree compat markers
    git('reset');
    const chainedAddCmd = 'git add src/engine.mjs && git commit -m "feat(src): keep old mode" -m "Why: x\nChanges: y\nVerified: z"';
    const chainedHit = JSON.parse(evaluatePreEditResult(makePayload(chainedAddCmd, 'hc-conv-chain-add'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(chainedHit.decision, 'deny');
    assert.match(chainedHit.reason, /\[hard-cutover\].*added compat marker/);

    const commitAllCmd = 'git commit -am "feat(src): keep old mode" -m "Why: x\nChanges: y\nVerified: z"';
    const commitAllHit = JSON.parse(evaluatePreEditResult(makePayload(commitAllCmd, 'hc-conv-commit-a'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(commitAllHit.decision, 'deny');
    assert.match(commitAllHit.reason, /\[hard-cutover\].*added compat marker/);

    // Positive 6: non-ASCII path (src/模块.mjs) detects compat marker with core.quotepath=false
    git('checkout', '--', 'src/engine.mjs');
    const nonAsciiRel = 'src/模块.mjs';
    fs.writeFileSync(path.join(repo, nonAsciiRel), 'export function calc(x) {\n  return x;\n}\n');
    git('add', nonAsciiRel);
    git('commit', '-qm', 'chore(src): seed non-ascii file');
    fs.writeFileSync(path.join(repo, nonAsciiRel), 'export function calc(x) {\n  if (x?.legacy_format) return 0;\n  return x;\n}\n');
    const nonAsciiChained = `git add ${nonAsciiRel} && git commit -m "feat(src): update module" -m "Why: x\nChanges: y\nVerified: z"`;
    const nonAsciiHit = JSON.parse(evaluatePreEditResult(makePayload(nonAsciiChained, 'hc-conv-nonascii'), { cwd: repo, harness: 'antigravity', env: {} }).stdout);
    assert.equal(nonAsciiHit.decision, 'deny');
    assert.match(nonAsciiHit.reason, /\[hard-cutover\].*模块\.mjs.*added compat marker/);

    // Negative 8: clean staged change + unstaged legacy_format residue must NOT false-positive on plain `git commit`
    git('checkout', '--', nonAsciiRel);
    fs.writeFileSync(path.join(repo, 'src', 'engine.mjs'), 'export function evaluate(input) {\n  if (!input) return 0;\n  return input.value + 2;\n}\n');
    git('add', 'src/engine.mjs');
    fs.writeFileSync(
      path.join(repo, 'src', 'engine.mjs'),
      'export function evaluate(input) {\n  if (input?.legacy_format) return 0;\n  if (!input) return 0;\n  return input.value + 2;\n}\n'
    );
    const plainCommitRes = evaluatePreCommitCommand(featCmd, repo, { sessionId: 'hc-conv-staged-clean', env: {} });
    assert.equal(plainCommitRes.decision, 'allow');
    assert.equal(plainCommitRes.hardCutoverReminder, null, 'unstaged legacy_format must not leak into plain git commit scan');
  });
});

test('commit-friction: allow 1 code module + docs pairing and accurate non-colliding sub-scopes', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    const write = (rel, content) => {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    write('src/telemetry/fleet.mjs', 'export const fleet = 1;\n');
    write('src/hooks/a.mjs', 'export const a = 1;\n');
    write('src/hooks/b.mjs', 'export const b = 1;\n');
    write('src/hooks/index.mjs', 'export const idx = 1;\n');
    write('src/guards/sync-io.mjs', 'export const syncIo = 1;\n');
    write('src/lexer.mjs', 'export const lex = 1;\n');
    write('src/billing.mjs', 'export const shadowBilling = 1;\n');
    write('src/docs/helper.mjs', 'export const docHelper = 1;\n');
    write('test/hooks-guard.test.mjs', 'export const t = 1;\n');
    write('billing/pay.mjs', 'export const pay = 1;\n');
    write('ops/deploy.mjs', 'export const deploy = 1;\n');
    write('README.md', '# Repo\n');
    write('docs/guide.md', '# Guide\n');
    write('docs/engine.md', '# Engine Doc\n');

    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 800,
      requireBody: true,
      allowMixedPaths: ['.ratchet.json'],
      modules: {
        engine: { paths: ['src/**'], risk: 'business', testPaths: ['test/**'] },
        billing: { paths: ['billing/**'], risk: 'business' },
        ops: { paths: ['ops/**'], risk: 'infra' },
        docs: { paths: ['README.md', 'docs/**'], risk: 'docs' },
      },
    };
    write('.ratchet.json', `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(engine): seed commit-friction fixture');

    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    const reset = () => git('reset', '--hard', '-q', 'HEAD');
    const body = 'Why: test\nChanges: update\nVerified: ok';
    const checkCmd = (files, header) =>
      evaluatePreCommitCommand(
        `git add -- ${files.join(' ')} && git commit -m "${header}" -m "${body}"`,
        repo,
        { env: {} }
      );

    // 1. Positive: 1 code module + docs allowed with code module scope (pre-commit + commit-msg)
    write('ops/deploy.mjs', 'export const deploy = 2;\n');
    write('README.md', '# Repo v2\n');
    const opsDocsAllow = checkCmd(['ops/deploy.mjs', 'README.md'], 'fix(ops): update deploy and docs');
    assert.equal(opsDocsAllow.decision, 'allow', `expected ops+docs allow, got ${JSON.stringify(opsDocsAllow)}`);
    git('add', 'ops/deploy.mjs', 'README.md');
    assert.equal(runCommitGate('pre-commit', repo).ok, true);

    // Negative: ops+docs with (docs) scope or another module scope (billing) stays blocked
    const opsDocsAsDocs = checkCmd(['ops/deploy.mjs', 'README.md'], 'docs(docs): sneak ops under docs');
    assert.equal(opsDocsAsDocs.decision, 'deny');
    assert.ok(opsDocsAsDocs.reasons.some(r => r.includes('[commit:scope-mismatch]')));

    const opsDocsWrongMod = checkCmd(['ops/deploy.mjs', 'README.md'], 'fix(billing): wrong scope for ops+docs');
    assert.equal(opsDocsWrongMod.decision, 'deny');
    assert.ok(opsDocsWrongMod.reasons.some(r => r.includes('[commit:scope-mismatch]')));

    // Negative: 2 code modules + docs STILL blocked as commit:mixed-modules
    write('billing/pay.mjs', 'export const pay = 2;\n');
    const twoCodeWithDocs = checkCmd(['ops/deploy.mjs', 'billing/pay.mjs', 'README.md'], 'fix(ops): mixed two code mods + docs');
    assert.equal(twoCodeWithDocs.decision, 'deny');
    assert.ok(twoCodeWithDocs.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Negative: 2 code modules without docs STILL blocked as commit:mixed-modules
    const twoCodeOnly = checkCmd(['ops/deploy.mjs', 'billing/pay.mjs'], 'fix(ops): mixed two code mods');
    assert.equal(twoCodeOnly.decision, 'deny');
    assert.ok(twoCodeOnly.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Negative: pure dir rename into docs still enforced as pureDirRename (not bypassed as code+docs)
    reset();
    const mvToDocs = evaluatePreCommitCommand(
      `git mv ops/deploy.mjs docs/deploy.mjs && git commit -m "fix(ops): move ops to docs" -m "${body}"`,
      repo,
      { env: {} }
    );
    assert.equal(mvToDocs.decision, 'deny');
    assert.ok(mvToDocs.reasons.some(r => r.includes('[commit:mixed-refactor]')));
    assert.ok(mvToDocs.reasons.some(r => r.includes('[commit:scope-mismatch]')));

    // 2. Positive: accurate sub-directory / stem scopes under coarse 'engine' module
    reset();
    write('src/telemetry/fleet.mjs', 'export const fleet = 2;\n');
    write('src/hooks/a.mjs', 'export const a = 2;\n');
    write('src/hooks/b.mjs', 'export const b = 2;\n');
    write('src/hooks/index.mjs', 'export const idx = 2;\n');
    write('src/guards/sync-io.mjs', 'export const syncIo = 2;\n');
    write('src/lexer.mjs', 'export const lex = 2;\n');
    write('src/billing.mjs', 'export const shadowBilling = 2;\n');
    write('src/docs/helper.mjs', 'export const docHelper = 2;\n');
    write('test/hooks-guard.test.mjs', 'export const t = 2;\n');
    write('README.md', '# Repo v3\n');
    write('docs/engine.md', '# Engine Doc v2\n');

    const subScopeAllowCases = [
      [['src/telemetry/fleet.mjs'], 'fix(telemetry): update fleet telemetry'],
      [['src/telemetry/fleet.mjs'], 'fix(fleet): update fleet telemetry'],
      [['src/hooks/a.mjs'], 'fix(hooks): update hook a'],
      [['src/hooks/a.mjs', 'src/hooks/b.mjs', 'test/hooks-guard.test.mjs'], 'fix(hooks): update hooks and test'],
      [['src/hooks/a.mjs', 'README.md'], 'fix(hooks): update hook and readme'],
      [['src/guards/sync-io.mjs'], 'fix(guards): harden sync-io guard'],
      [['src/guards/sync-io.mjs'], 'fix(sync-io): harden sync-io guard'],
      [['src/lexer.mjs'], 'fix(lexer): handle edge token'],
      [['src/telemetry/fleet.mjs', 'src/hooks/a.mjs'], 'fix(engine): update engine subsystems'],
    ];
    for (const [files, header] of subScopeAllowCases) {
      const res = checkCmd(files, header);
      assert.equal(res.decision, 'allow', `expected allow for '${header}' on [${files.join(', ')}], got ${JSON.stringify(res)}`);
    }

    // Negative: wrong scope, mismatched sibling sub-scope, colliding configured module, reserved/generic scopes
    const subScopeDenyCases = [
      [['src/telemetry/fleet.mjs'], 'fix(unrelated): wrong scope'],
      [['src/telemetry/fleet.mjs', 'src/hooks/a.mjs'], 'fix(telemetry): spans hooks too'],
      [['src/telemetry/fleet.mjs'], 'fix(billing): spoof another configured module'],
      [['src/billing.mjs'], 'fix(billing): filename collides with configured module'],
      [['src/docs/helper.mjs'], 'fix(docs): dir collides with docs module'],
      [['src/hooks/index.mjs'], 'fix(index): generic stem rejected'],
      [['docs/engine.md'], 'docs(engine): doc-only commit cannot use code scope'],
      [['.ratchet.json'], 'fix(ops): config-only scope mismatch'],
    ];
    write('.ratchet.json', `${JSON.stringify({ ...cfg, commit: { ...cfg.commit, maxLines: 750 } }, null, 2)}\n`);
    for (const [files, header] of subScopeDenyCases) {
      const res = checkCmd(files, header);
      assert.equal(res.decision, 'deny', `expected deny for '${header}' on [${files.join(', ')}]`);
      assert.ok(
        res.reasons.some(r => r.includes('[commit:scope-mismatch]')),
        `expected [commit:scope-mismatch] for '${header}', got ${res.reasons.join('; ')}`
      );
    }
  });
});

test('commit policy 3-tier table-driven matrix: companion allow, Cross-module warn, Tier C hard block', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'atomic-repo');
    const write = (rel, content) => {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    const reset = () => {
      git('reset', '--hard', '-q', 'HEAD');
      git('clean', '-fd', '-q');
    };

    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    write('src/perp-arb/strategy-profile.ts', 'export const DEFAULT_BAND_BPS = 10;\n');
    write('src/perp-arb/order.service.ts', 'export const orderService = () => 1;\n');
    write('.env.perp-arb.example', 'PERP_ARB_MODE=paper\n');
    write('docs/perp-arb.md', '# Perp Arb\n');
    write('ops/arb-window-forensics.ts', 'export const readProfile = () => 1;\n');
    write('test/perp-arb/profile.test.ts', 'export const t = 1;\n');
    write('apps/admin-web/Banner.tsx', 'export const Banner = () => ({ config: 1 });\n');
    write('AGENTS.md', '# Agents\n');
    write('REVIEW.md', '# Review\n');
    write('.agents/skills/demo/SKILL.md', '# Skill\n');
    write('package.json', '{ "name": "demo", "version": "1.0.0" }\n');
    write('package-lock.json', '{ "lockfileVersion": 3 }\n');
    write('Cargo.toml', '[package]\nname = "demo"\n');
    write('Cargo.lock', 'version = 3\n');
    write('ops/vps/deploy.sh', '#!/bin/sh\necho deploy\n');
    write('deploy/bot.service', '[Unit]\nDescription=bot\n');
    write('ops/allowed_signers', 'user ssh-ed25519 AAAA\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 15,
      maxLines: 800,
      requireBody: true,
      allowMixedPaths: ['.ratchet.json'],
      modules: {
        'perp-arb': { paths: ['src/perp-arb/**'], risk: 'business' },
        'admin-web': { paths: ['apps/admin-web/**'], risk: 'ui' },
        ops: { paths: ['ops/**'], risk: 'infra' },
        docs: { paths: ['docs/**'], risk: 'docs' },
      },
    };
    write('.ratchet.json', `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): seed 3-tier fixture');

    const runCase = ({ setup, files, header, body = 'Why: test\nChanges: update\nVerified: ok' }) => {
      reset();
      setup();
      git('add', '--', ...files);
      return evaluatePreCommitCommand(
        `git commit -m "${header}" -m "${body}"`,
        repo,
        { env: {} }
      );
    };

    const touchPerpArbWithKey = () => {
      write(
        'src/perp-arb/strategy-profile.ts',
        'export const DEFAULT_BAND_BPS = 12;\nexport const twinClosedTailBandEntryBps = 25;\n'
      );
    };

    const cases = [
      {
        name: 'Tier A: perp-arb + module test + env example + docs + ops referencing changed config key -> allow',
        setup: () => {
          touchPerpArbWithKey();
          write('test/perp-arb/profile.test.ts', 'export const t = 2;\n');
          write('.env.perp-arb.example', 'PERP_ARB_MODE=live\nTWIN_CLOSED_TAIL_BAND=25\n');
          write('docs/perp-arb.md', '# Perp Arb v2\n');
          write('ops/arb-window-forensics.ts', 'export const band = twinClosedTailBandEntryBps;\n');
        },
        files: [
          'src/perp-arb/strategy-profile.ts',
          'test/perp-arb/profile.test.ts',
          '.env.perp-arb.example',
          'docs/perp-arb.md',
          'ops/arb-window-forensics.ts',
        ],
        header: 'fix(perp-arb): tune twin tail band and sync template',
        expectDecision: 'allow',
        expectWarn: false,
      },
      {
        name: 'Tier A negative: wrong scope (ops instead of primary perp-arb) -> scope-mismatch',
        setup: () => {
          touchPerpArbWithKey();
          write('ops/arb-window-forensics.ts', 'export const band = twinClosedTailBandEntryBps;\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'ops/arb-window-forensics.ts'],
        header: 'fix(ops): wrong primary scope',
        expectDecision: 'deny',
        expectTag: '[commit:scope-mismatch]',
      },
      {
        name: 'Tier B negative: perp-arb + unrelated admin-web (generic word config only, no Cross-module) -> deny',
        setup: () => {
          write('src/perp-arb/strategy-profile.ts', 'export const config = 2;\nexport const twinClosedTailBandEntryBps = 25;\n');
          write('apps/admin-web/Banner.tsx', 'export const Banner = () => ({ config: 2 });\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'apps/admin-web/Banner.tsx'],
        header: 'fix(perp-arb): mix unrelated admin banner',
        expectDecision: 'deny',
        expectTag: '[commit:mixed-modules]',
      },
      {
        name: 'Tier B negative: empty Cross-module declaration -> still deny',
        setup: () => {
          touchPerpArbWithKey();
          write('apps/admin-web/Banner.tsx', 'export const Banner = () => ({ config: 2 });\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'apps/admin-web/Banner.tsx'],
        header: 'fix(perp-arb): mix with blank reason',
        body: 'Why: test\nCross-module:   \nVerified: ok',
        expectDecision: 'deny',
        expectTag: '[commit:mixed-modules]',
      },
      {
        name: 'Tier B positive: perp-arb + unrelated admin-web with Cross-module reason -> warn & allow',
        setup: () => {
          touchPerpArbWithKey();
          write('apps/admin-web/Banner.tsx', 'export const Banner = () => ({ config: 2 });\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'apps/admin-web/Banner.tsx'],
        header: 'fix(perp-arb): update profile and banner copy',
        body: 'Why: atomic UX rollout\nCross-module: keep banner label aligned\nVerified: ok',
        expectDecision: 'allow',
        expectWarn: true,
        expectTag: '[commit:mixed-modules]',
      },
      {
        name: 'Tier B negative: Cross-module reason with wrong scope -> scope-mismatch',
        setup: () => {
          touchPerpArbWithKey();
          write('apps/admin-web/Banner.tsx', 'export const Banner = () => ({ config: 2 });\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'apps/admin-web/Banner.tsx'],
        header: 'fix(admin-web): wrong scope with cross-module',
        body: 'Why: test\nCross-module: aligned\nVerified: ok',
        expectDecision: 'deny',
        expectTag: '[commit:scope-mismatch]',
      },
      {
        name: 'Tier C: .ratchet.json + code -> hard block even with Cross-module',
        setup: () => {
          touchPerpArbWithKey();
          write('.ratchet.json', `${JSON.stringify({ ...cfg, commit: { ...cfg.commit, maxLines: 750 } }, null, 2)}\n`);
        },
        files: ['src/perp-arb/strategy-profile.ts', '.ratchet.json'],
        header: 'fix(perp-arb): mix ratchet config',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'referee/governance',
      },
      {
        name: 'Tier C: AGENTS.md + code -> hard block (not treated as docs)',
        setup: () => {
          touchPerpArbWithKey();
          write('AGENTS.md', '# Agents v2\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'AGENTS.md'],
        header: 'fix(perp-arb): mix agents doc',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'referee/governance',
      },
      {
        name: 'Tier C: REVIEW.md + code -> hard block',
        setup: () => {
          touchPerpArbWithKey();
          write('REVIEW.md', '# Review v2\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'REVIEW.md'],
        header: 'fix(perp-arb): mix review doc',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'referee/governance',
      },
      {
        name: 'Tier C: .agents/skills/** + code -> hard block',
        setup: () => {
          touchPerpArbWithKey();
          write('.agents/skills/demo/SKILL.md', '# Skill v2\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', '.agents/skills/demo/SKILL.md'],
        header: 'fix(perp-arb): mix skill file',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'referee/governance',
      },
      {
        name: 'Tier C: package-lock.json + code -> hard block even with Cross-module',
        setup: () => {
          touchPerpArbWithKey();
          write('package-lock.json', '{ "lockfileVersion": 3, "requires": true }\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'package-lock.json'],
        header: 'fix(perp-arb): mix lockfile',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'dependency/lockfile',
      },
      {
        name: 'Tier C: ops/vps/* + code -> hard block even with Cross-module',
        setup: () => {
          touchPerpArbWithKey();
          write('ops/vps/deploy.sh', '#!/bin/sh\necho deploy v2\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'ops/vps/deploy.sh'],
        header: 'fix(perp-arb): mix vps script',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'privileged-ops/deploy',
      },
      {
        name: 'Tier C: systemd unit + code -> hard block',
        setup: () => {
          touchPerpArbWithKey();
          write('deploy/bot.service', '[Unit]\nDescription=bot v2\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'deploy/bot.service'],
        header: 'fix(perp-arb): mix systemd unit',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'privileged-ops/deploy',
      },
      {
        name: 'Tier C: allowed_signers + code -> hard block',
        setup: () => {
          touchPerpArbWithKey();
          write('ops/allowed_signers', 'user ssh-ed25519 BBBB\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'ops/allowed_signers'],
        header: 'fix(perp-arb): mix allowed_signers',
        body: 'Why: test\nCross-module: try bypass\nVerified: ok',
        expectDecision: 'deny',
        expectTag: 'privileged-ops/deploy',
      },
      {
        name: 'Tier C negative (anti-FP): standalone package.json + package-lock.json -> allow',
        setup: () => {
          write('package.json', '{ "name": "demo", "version": "1.0.1" }\n');
          write('package-lock.json', '{ "lockfileVersion": 3, "requires": true }\n');
        },
        files: ['package.json', 'package-lock.json'],
        header: 'chore(deps): bump version lockfile',
        expectDecision: 'allow',
        expectWarn: false,
      },
      {
        name: 'Tier C negative (anti-FP): standalone ops/vps + systemd unit -> allow',
        setup: () => {
          write('ops/vps/deploy.sh', '#!/bin/sh\necho v2\n');
          write('deploy/bot.service', '[Unit]\nDescription=bot v2\n');
        },
        files: ['ops/vps/deploy.sh', 'deploy/bot.service'],
        header: 'chore(ops): update vps deploy unit',
        expectDecision: 'allow',
        expectWarn: false,
      },
      {
        name: 'Tier C negative (anti-FP): *.service.ts is not misclassified as systemd unit',
        setup: () => {
          touchPerpArbWithKey();
          write('src/perp-arb/order.service.ts', 'export const orderService = () => 2;\n');
        },
        files: ['src/perp-arb/strategy-profile.ts', 'src/perp-arb/order.service.ts'],
        header: 'fix(perp-arb): update order service',
        expectDecision: 'allow',
        expectWarn: false,
      },
    ];

    for (const tc of cases) {
      const res = runCase(tc);
      assert.equal(res.decision, tc.expectDecision, `${tc.name}: got ${JSON.stringify(res)}`);
      if (tc.expectTag) {
        assert.ok(res.reasons.some(r => r.includes(tc.expectTag)), `${tc.name}: missing '${tc.expectTag}' in ${res.reasons.join('; ')}`);
      }
      if (tc.expectWarn === false) {
        assert.equal(res.reasons.length, 0, `${tc.name}: expected no warnings, got ${res.reasons.join('; ')}`);
      }
      if (tc.expectWarn === true) {
        assert.ok(res.reasons.length > 0, `${tc.name}: expected warning reason`);
      }
    }
  });
});
