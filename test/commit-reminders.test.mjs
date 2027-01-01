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

test('commit-gate parity reminder: partial blocks once, retry passes, full group passes, combines with doc-sync, non-interactive downgrade & Windsurf', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'alpha.ts'), 'export const alpha = 1;\nexport const alphaBeta = 2;\nexport const alphaGamma = 3;\n');
    fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), 'export const beta = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'gamma.ts'), 'export const gamma = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'delta.ts'), 'export const delta = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      "export { alpha } from './alpha';\nexport { beta } from './beta';\nexport { gamma } from './gamma';\nexport { delta } from './delta';\n"
    );
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Guide\n- Core entry: `src/alpha.ts`\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      modules: {
        src: { paths: ['src/**'], risk: 'business' },
        docs: { paths: ['AGENTS.md'], risk: 'docs' },
      },
    };
    cfg.docSync = { mode: 'error', checkPaths: true, checkScripts: false, blockHandoff: true, maxAgentDocLines: 150, exclude: [], baseline: {} };
    cfg.parity = {
      mode: 'warn',
      groups: [
        { id: 'ab-pair', files: ['src/alpha.ts', 'src/beta.ts'], reason: 'keep alpha & beta in sync' },
        { id: 'gd-pair', files: ['src/gamma.ts', 'src/delta.ts'], reason: 'keep gamma & delta in sync' },
      ],
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(src): seed parity commit-gate fixture');

    const makeCommitPayload = (cmd, convId) => JSON.stringify({
      conversationId: convId,
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });
    const validCmd = 'git commit -m "fix(src): update parity target" -m "Why: test\nChanges: update\nVerified: ok"';

    // 1. Partial parity group: hard error does not consume reminder; valid commit blocks once without inflating preEditBlocked; retry allows
    fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), 'export const beta = 2;\n');
    execFileSync('git', ['add', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });

    const badMsg = evaluatePreEditResult(
      makeCommitPayload('git commit -m "wip"', 'conv-parity-1'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(badMsg.stdout).decision, 'deny');
    assert.match(JSON.parse(badMsg.stdout).reason, /\[commit:msg\]/);

    const blockedBefore = readRepoStats(repo)?.preEditBlocked ?? 0;
    const firstPartial = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-1'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    const firstBody = JSON.parse(firstPartial.stdout);
    assert.equal(firstBody.decision, 'deny');
    assert.match(firstBody.reason, /\[parity:ab-pair\]/);
    assert.match(firstBody.reason, /src\/alpha\.ts/);
    assert.equal(readRepoStats(repo)?.preEditBlocked ?? 0, blockedBefore, 'parity reminder must not inflate preEditBlocked');
    assert.ok((readRepoStats(repo)?.parityReminders ?? 0) >= 1, 'parity reminder must be counted in repo stats');

    const retryPartial = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-1'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(retryPartial.stdout).decision, 'allow', 'immediate retry must pass without deadlock');

    // Re-editing & re-staging changes mtime/size fingerprint -> reminds once more
    fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), 'export const beta = 2000;\n');
    execFileSync('git', ['add', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });
    const rearmed = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-1'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(rearmed.stdout).decision, 'deny');
    assert.match(JSON.parse(rearmed.stdout).reason, /\[parity:ab-pair\]/);

    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });

    // 2. Full parity group staged passes on the very first try
    fs.writeFileSync(path.join(repo, 'src', 'gamma.ts'), 'export const gamma = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'delta.ts'), 'export const delta = 2;\n');
    execFileSync('git', ['add', 'src/gamma.ts', 'src/delta.ts'], { cwd: repo, stdio: 'ignore' });
    const fullGroup = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-full'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(fullGroup.stdout).decision, 'allow');
    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/gamma.ts', 'src/delta.ts'], { cwd: repo, stdio: 'ignore' });

    // 3. Combined docSyncReminder (default advisory warn -> stderr, structural export change) + parityReminder (default deny once), retry allows both
    fs.writeFileSync(path.join(repo, 'src', 'alpha.ts'), 'export const alpha = 2;\nexport const alphaGamma = 3;\n');
    execFileSync('git', ['add', 'src/alpha.ts'], { cwd: repo, stdio: 'ignore' });
    const combinedFirst = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-combined'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    const combinedBody = JSON.parse(combinedFirst.stdout);
    assert.equal(combinedBody.decision, 'deny');
    assert.match(combinedFirst.stderr, /\[doc-sync:ref\]/);
    assert.match(combinedBody.reason, /\[parity:ab-pair\]/);
    assert.doesNotMatch(combinedBody.reason, /\[doc-sync:ref\]/);
    const combinedRetry = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-combined'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(combinedRetry.stdout).decision, 'allow');

    // 4. Non-interactive env and CODE_RATCHET_PARITY_REMINDER=warn downgrade to allow + stderr warning
    const nonIntRes = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-nonint'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_NON_INTERACTIVE: '1' } }
    );
    assert.equal(JSON.parse(nonIntRes.stdout).decision, 'allow');
    assert.match(nonIntRes.stderr, /\[doc-sync:ref\]/);
    assert.match(nonIntRes.stderr, /\[parity:ab-pair\]/);

    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/alpha.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), 'export const beta = 3;\n');
    execFileSync('git', ['add', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });

    const parityWarnEnv = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-warn-env'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_PARITY_REMINDER: 'warn' } }
    );
    assert.equal(JSON.parse(parityWarnEnv.stdout).decision, 'allow');
    assert.match(parityWarnEnv.stderr, /\[parity:ab-pair\]/);

    // 5. Windsurf gate surfaces parityReminder once, then allows immediate retry
    const windsurfPayload = JSON.stringify({
      cwd: repo,
      session_id: 'windsurf-parity-1',
      agent_action_name: 'pre_run_command',
      tool_info: { command_line: validCmd },
    });
    const wsFirst = evaluateHookResult(windsurfPayload, { cwd: repo, harness: 'windsurf', disableAutoEvolve: true });
    assert.equal(wsFirst.exitCode, 2);
    assert.match(wsFirst.stderr, /\[parity:ab-pair\]/);
    const wsRetry = evaluateHookResult(windsurfPayload, { cwd: repo, harness: 'windsurf', disableAutoEvolve: true });
    assert.equal(wsRetry.exitCode, 0);

    // 6. Mixed downgrade: CODE_RATCHET_DOC_SYNC_REMINDER=error denies while CODE_RATCHET_PARITY_REMINDER=warn downgrades parity to stderr (not deny reason)
    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'alpha.ts'), 'export const alpha = 99;\n');
    execFileSync('git', ['add', 'src/alpha.ts'], { cwd: repo, stdio: 'ignore' });
    const mixedDowngrade = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-mixed-downgrade'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_DOC_SYNC_REMINDER: 'error', CODE_RATCHET_PARITY_REMINDER: 'warn' } }
    );
    const mixedBody = JSON.parse(mixedDowngrade.stdout);
    assert.equal(mixedBody.decision, 'deny');
    assert.match(mixedBody.reason, /\[doc-sync:ref\]/);
    assert.doesNotMatch(mixedBody.reason, /commit allowed/i, 'downgraded parity warning must not leak into deny reason');
    assert.match(mixedDowngrade.stderr, /\[parity:ab-pair\]/);

    // 7. parity.mode === 'error' hard-blocks in both PreToolUse (retry still denies, env cannot downgrade) and git pre-commit
    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '--', 'src/alpha.ts'], { cwd: repo, stdio: 'ignore' });
    cfg.parity.mode = 'error';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(ratchet): upgrade parity mode to error');

    fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), 'export const beta = 10;\n');
    execFileSync('git', ['add', 'src/beta.ts'], { cwd: repo, stdio: 'ignore' });
    const errFirst = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-err'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck, env: { CODE_RATCHET_PARITY_REMINDER: 'warn' } }
    );
    assert.equal(JSON.parse(errFirst.stdout).decision, 'deny');
    assert.match(JSON.parse(errFirst.stdout).reason, /\[commit:parity\]/);
    const errRetry = evaluatePreEditResult(
      makeCommitPayload(validCmd, 'conv-parity-err'),
      { cwd: repo, harness: 'antigravity', runCheckFn: runCheck }
    );
    assert.equal(JSON.parse(errRetry.stdout).decision, 'deny', 'parity.mode=error must NOT bypass on retry');
    const gitHookErr = runCommitGate('pre-commit', repo);
    assert.equal(gitHookErr.ok, false);
    assert.ok(gitHookErr.errors.some(e => e.includes('[commit:parity]')));

    fs.writeFileSync(path.join(repo, 'src', 'alpha.ts'), 'export const alpha = 10;\n');
    execFileSync('git', ['add', 'src/alpha.ts'], { cwd: repo, stdio: 'ignore' });
    const errFullOk = runCommitGate('pre-commit', repo);
    assert.equal(errFullOk.ok, true, `full parity group must pass parity.mode=error, got: ${errFullOk.errors.join('; ')}`);
  });
});

test('commit-gate surfaces file-size yellow-zone warnings and offsets cross-file refactor moves without weakening guards', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'engine'), { recursive: true });
    const makeBlock = (prefix, count) => Array.from({ length: count }, (_, i) => `export const ${prefix}_${i} = ${i};`).join('\n') + '\n';
    const movedChunk = makeBlock('moved', 350);
    // src/engine/from.ts starts with 400 lines (350 to be moved + 50 kept)
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'from.ts'), movedChunk + makeBlock('kept', 50));
    // src/engine/to.ts already exists with 50 lines
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'to.ts'), makeBlock('existing', 50));
    // src/engine/rewrite.ts starts with 400 lines for single-file rewrite anti-gaming check
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'rewrite.ts'), makeBlock('old_rw', 400));
    // src/engine/near.ts starts at 910L (non-exported) and grows by 10L to 920L (92% of 1000L cap)
    const makeLocalBlock = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'near.ts'), makeLocalBlock('near', 910));

    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 10,
      maxLines: 600,
      requireBody: true,
      blockNoVerify: true,
      blockBulkAddCommit: true,
      modules: {
        engine: { paths: ['src/engine/**'], risk: 'business' },
      },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(engine): baseline');

    // 1. commit-gate pre-commit keeps skipWarnings: true (no wasted warn scans) while still surfacing file-size yellow-zone warnings
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'near.ts'), makeLocalBlock('near', 920));
    execFileSync('git', ['add', 'src/engine/near.ts'], { cwd: repo, stdio: 'ignore' });
    let capturedRunCheckOpts = null;
    const nearGate = runCommitGate('pre-commit', repo, undefined, {
      runCheckFn: (r, opts) => {
        capturedRunCheckOpts = opts;
        return runCheck(r, opts);
      },
    });
    assert.equal(nearGate.ok, true, `920L staged file must remain non-blocking, got: ${nearGate.errors.join('; ')}`);
    assert.equal(capturedRunCheckOpts?.skipWarnings, true, 'pre-commit must keep skipWarnings: true to avoid extra warn scans');
    assert.ok(
      nearGate.warnings.some(w => w.includes('[yellow-zone] src/engine/near.ts: 921/1000 lines (92%)') && w.includes('high density')),
      `expected yellow-zone high-density warning from commit-gate, got: ${nearGate.warnings.join('; ')}`
    );

    // 2. Cross-file move: from.ts deletes 350L, to.ts adds 350L (raw 700L > cap 600L, net cross-file move 350L -> effective 350L)
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'from.ts'), makeBlock('kept', 50));
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'to.ts'), makeBlock('existing', 50) + movedChunk);
    execFileSync('git', ['add', 'src/engine/from.ts', 'src/engine/to.ts'], { cwd: repo, stdio: 'ignore' });

    // 2a. PreToolUse allows refactor: with cross-file offset
    const refactorCmd = evaluatePreCommitCommand(
      'git commit -m "refactor(engine): move helpers to to.ts" -m "Why: split file\nChanges: move 350L\nVerified: ok"',
      repo
    );
    assert.equal(refactorCmd.decision, 'allow', `refactor cross-file move should pass, got: ${refactorCmd.reasons.join('; ')}`);

    // 2b. Reverse: feat: with identical diff is still blocked by commit:too-large
    const featCmd = evaluatePreCommitCommand(
      'git commit -m "feat(engine): move helpers to to.ts" -m "Why: feature\nChanges: move 350L\nVerified: ok"',
      repo
    );
    assert.equal(featCmd.decision, 'deny');
    assert.ok(featCmd.reasons.some(r => r.includes('[commit:too-large]') && r.includes('700')));

    // 2c. Reverse: without managed commit-msg hook, pre-commit blocks conservatively
    const noHookPre = runCommitGate('pre-commit', repo);
    assert.equal(noHookPre.ok, false);
    assert.ok(noHookPre.errors.some(e => e.includes('[commit:too-large]')));

    // 2d. With managed commit-msg hook, pre-commit defers to commit-msg; commit-msg allows refactor: and blocks feat:
    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'commit-msg'), '#!/bin/sh\ncode-ratchet commit-gate commit-msg "$@"\n');
    const deferredPre = runCommitGate('pre-commit', repo);
    assert.equal(deferredPre.ok, true, `expected pre-commit deferral with managed commit-msg hook, got: ${deferredPre.errors.join('; ')}`);

    const msgRefactor = path.join(repo, '.git', 'MSG_REFACTOR');
    fs.writeFileSync(msgRefactor, 'refactor(engine): move helpers to to.ts\n\nWhy: split file\nChanges: move 350L\nVerified: ok\n');
    assert.equal(runCommitGate('commit-msg', repo, msgRefactor).ok, true);

    const msgFeat = path.join(repo, '.git', 'MSG_FEAT');
    fs.writeFileSync(msgFeat, 'feat(engine): move helpers to to.ts\n\nWhy: feature\nChanges: move 350L\nVerified: ok\n');
    const featMsgGate = runCommitGate('commit-msg', repo, msgFeat);
    assert.equal(featMsgGate.ok, false);
    assert.ok(featMsgGate.errors.some(e => e.includes('[commit:too-large]')));

    // 3. Reverse anti-gaming: single-file rewrite (400L del + 400L add = 800L, net move 0) MUST remain blocked even with refactor:
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'rewrite.ts'), makeBlock('new_rw', 400));
    execFileSync('git', ['add', 'src/engine/rewrite.ts'], { cwd: repo, stdio: 'ignore' });
    const rewriteCmd = evaluatePreCommitCommand(
      'git commit -m "refactor(engine): rewrite module in place" -m "Why: rewrite\nChanges: 400L\nVerified: ok"',
      repo
    );
    assert.equal(rewriteCmd.decision, 'deny', 'in-place single-file rewrite must NOT get cross-file move offset');
    assert.ok(rewriteCmd.reasons.some(r => r.includes('[commit:too-large]') && r.includes('800')));

    // 4. D -> M cross-file move (delete old 650L file, merge into existing target M file): refactor: offsets, feat: & excess still block
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    const deletedChunk = makeBlock('del_moved', 650);
    const targetFile = path.join(repo, 'src', 'engine', 'target.ts');
    const oldFile = path.join(repo, 'src', 'engine', 'old_mod.ts');
    fs.writeFileSync(oldFile, deletedChunk);
    fs.writeFileSync(targetFile, makeBlock('tgt_keep', 20));
    commitAll(repo, 'chore(engine): seed D->M files');

    fs.rmSync(oldFile);
    fs.writeFileSync(targetFile, makeBlock('tgt_keep', 20) + deletedChunk);
    execFileSync('git', ['add', '-A', 'src/engine/old_mod.ts', 'src/engine/target.ts'], { cwd: repo, stdio: 'ignore' });
    const dmRefactor = evaluatePreCommitCommand(
      'git commit -m "refactor(engine): fold old_mod into target" -m "Why: consolidate\nChanges: move 650L\nVerified: ok"',
      repo
    );
    assert.equal(dmRefactor.decision, 'allow', `D->M refactor move should pass, got: ${dmRefactor.reasons.join('; ')}`);
    const dmFeat = evaluatePreCommitCommand(
      'git commit -m "feat(engine): fold old_mod into target" -m "Why: feature\nChanges: move 650L\nVerified: ok"',
      repo
    );
    assert.equal(dmFeat.decision, 'deny', 'D->M move must NOT offset non-refactor commits');
    assert.ok(dmFeat.reasons.some(r => r.includes('[commit:too-large]')));

    // Excess additions beyond deleted lines (650L del + 1300L add = net +650L > cap 600L) remain blocked even with refactor:
    fs.writeFileSync(targetFile, makeBlock('tgt_keep', 20) + deletedChunk + makeBlock('extra_feat', 650));
    execFileSync('git', ['add', 'src/engine/target.ts'], { cwd: repo, stdio: 'ignore' });
    const dmExcess = evaluatePreCommitCommand(
      'git commit -m "refactor(engine): fold and add 650L extra" -m "Why: mixed\nChanges: D+M+extra\nVerified: ok"',
      repo
    );
    assert.equal(dmExcess.decision, 'deny', 'net excess beyond deleted lines must remain blocked');
    assert.ok(dmExcess.reasons.some(r => r.includes('[commit:too-large]')));
  });
});

test('commit-gate emits session-once [refactor-hint] only for near-cap churn hotspots', async () => {
  await withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'engine'), { recursive: true });
    initGitRepo(repo);
    const makeLocal = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}_${i} = ${i};`).join('\n') + '\n';
    const hotPath = path.join(repo, 'src', 'engine', 'hot.ts');
    const calmPath = path.join(repo, 'src', 'engine', 'calm.ts');
    fs.writeFileSync(hotPath, makeLocal('hot', 910));
    fs.writeFileSync(calmPath, makeLocal('calm', 910));
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 10,
      maxLines: 600,
      requireBody: true,
      modules: { engine: { paths: ['src/engine/**'], risk: 'business' } },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(engine): seed');

    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 1; i <= 5; i++) {
      const prefix = i <= 3 ? 'fix(engine)' : 'perf(engine)';
      fs.writeFileSync(hotPath, makeLocal('hot', 910) + `// patch ${i}\n`);
      execFileSync('git', ['add', 'src/engine/hot.ts'], { cwd: repo, stdio: 'ignore' });
      const dateStr = new Date((nowSec - (6 - i) * 86400) * 1000).toISOString();
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', `${prefix}: hot round ${i}`], {
        cwd: repo,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_DATE: dateStr, GIT_COMMITTER_DATE: dateStr },
      });
    }

    // 1. Calm near-cap file emits yellow-zone WITHOUT [refactor-hint]
    fs.writeFileSync(calmPath, makeLocal('calm', 920));
    execFileSync('git', ['add', 'src/engine/calm.ts'], { cwd: repo, stdio: 'ignore' });
    const calmRes = runCommitGate('pre-commit', repo, undefined, {
      runCheckFn: runCheck,
      sessionId: 'sess-hint',
      churnOptions: { nowSec },
    });
    assert.equal(calmRes.ok, true);
    assert.ok(calmRes.warnings.some(w => w.includes('[yellow-zone] src/engine/calm.ts')));
    assert.equal(calmRes.warnings.some(w => w.includes('[refactor-hint]')), false, 'calm near-cap file must not emit [refactor-hint]');

    // 2. Near-cap churn hotspot emits [refactor-hint] once per session, then deduplicates
    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(hotPath, makeLocal('hot', 920));
    execFileSync('git', ['add', 'src/engine/hot.ts'], { cwd: repo, stdio: 'ignore' });
    const firstHot = runCommitGate('pre-commit', repo, undefined, {
      runCheckFn: runCheck,
      sessionId: 'sess-hint',
      churnOptions: { nowSec },
    });
    assert.equal(firstHot.ok, true);
    assert.ok(
      firstHot.warnings.some(w => w.includes('[refactor-hint] src/engine/hot.ts') && w.includes('churn hotspot')),
      `expected [refactor-hint], got: ${firstHot.warnings.join('; ')}`
    );

    const secondHot = runCommitGate('pre-commit', repo, undefined, {
      runCheckFn: runCheck,
      sessionId: 'sess-hint',
      churnOptions: { nowSec },
    });
    assert.equal(secondHot.ok, true);
    assert.equal(
      secondHot.warnings.some(w => w.includes('[refactor-hint]')),
      false,
      'same session must deduplicate [refactor-hint]'
    );
  });
});

test('commit-gate matches spaced yellow-zone paths, ignores non-file warnings, and bounds churn timeout', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'engine'), { recursive: true });
    initGitRepo(repo);
    const makeLocal = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}_${i} = ${i};`).join('\n') + '\n';
    const spacedRel = 'src/engine/my file.ts';
    const spacedPath = path.join(repo, spacedRel);
    fs.writeFileSync(spacedPath, makeLocal('spaced', 910));
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = {
      mode: 'strict',
      calibrated: true,
      maxFiles: 10,
      maxLines: 600,
      requireBody: true,
      modules: { engine: { paths: ['src/engine/**'], risk: 'business' } },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(engine): seed spaced path');

    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 1; i <= 5; i++) {
      const prefix = i <= 3 ? 'fix(engine)' : 'perf(engine)';
      fs.writeFileSync(spacedPath, makeLocal('spaced', 910) + `// patch ${i}\n`);
      execFileSync('git', ['add', spacedRel], { cwd: repo, stdio: 'ignore' });
      const dateStr = new Date((nowSec - (6 - i) * 86400) * 1000).toISOString();
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', `${prefix}: spaced round ${i}`], {
        cwd: repo,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_DATE: dateStr, GIT_COMMITTER_DATE: dateStr },
      });
    }

    // 1. Spaced file path matches FILE_SIZE_YELLOW_RE and triggers [refactor-hint]
    fs.writeFileSync(spacedPath, makeLocal('spaced', 920));
    execFileSync('git', ['add', spacedRel], { cwd: repo, stdio: 'ignore' });
    const spacedRes = runCommitGate('pre-commit', repo, undefined, {
      runCheckFn: runCheck,
      sessionId: 'sess-spaced',
      churnOptions: { nowSec },
    });
    assert.equal(spacedRes.ok, true);
    assert.ok(
      spacedRes.warnings.some(w => w.includes(`[yellow-zone] ${spacedRel}: 921/1000 lines (92%)`)),
      `expected yellow-zone warning for spaced path, got: ${spacedRes.warnings.join('; ')}`
    );
    assert.ok(
      spacedRes.warnings.some(w => w.includes(`[refactor-hint] ${spacedRel}`)),
      `expected [refactor-hint] for spaced hotspot path, got: ${spacedRes.warnings.join('; ')}`
    );

    // 2. Non-file-size [yellow-zone] warnings (boy-scout, test-only-export, fn cap) must NOT match or emit [refactor-hint]
    const nonFileRes = runCommitGate('pre-commit', repo, undefined, {
      sessionId: 'sess-non-file',
      churnOptions: { nowSec },
      runCheckFn: () => ({
        ok: true,
        errors: [],
        warnings: [
          '[yellow-zone] [boy-scout] complexity src/engine/my file.ts::run: score=45 vs default 40',
          '[yellow-zone] [test-only-export] src/engine/my file.ts:1 \'helper\' has 0 non-test references',
          '[yellow-zone] fn src/engine/my file.ts::run: 140/150 lines (93%) — approaching function-size ceiling',
        ],
      }),
    });
    assert.equal(nonFileRes.ok, true);
    assert.deepEqual(nonFileRes.warnings, []);

    // 3. Default commit-gate churn timeout cuts off slow git log well before 10s and stays non-blocking
    const mockBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-cg-slowgit-'));
    const doneMarker = path.join(mockBinDir, 'log-completed');
    const prevPath = process.env.PATH ?? '';
    try {
      const fakeGit = path.join(mockBinDir, 'git');
      fs.writeFileSync(
        fakeGit,
        [
          '#!/usr/bin/env node',
          'const { spawnSync } = require("node:child_process");',
          'const fs = require("node:fs");',
          'const args = process.argv.slice(2);',
          'if (args[0] === "log") {',
          `  setTimeout(() => { fs.writeFileSync(${JSON.stringify(doneMarker)}, "done"); process.exit(0); }, 3500);`,
          '} else {',
          `  const env = { ...process.env, PATH: ${JSON.stringify(prevPath)} };`,
          '  const r = spawnSync("git", args, { stdio: "inherit", env });',
          '  process.exit(r.status ?? 1);',
          '}',
        ].join('\n')
      );
      fs.chmodSync(fakeGit, 0o755);
      process.env.PATH = `${mockBinDir}${path.delimiter}${prevPath}`;
      const started = Date.now();
      const timedOutRes = runCommitGate('pre-commit', repo, undefined, {
        runCheckFn: runCheck,
        sessionId: 'sess-timeout',
        churnOptions: { nowSec },
      });
      const elapsedMs = Date.now() - started;
      assert.equal(timedOutRes.ok, true);
      assert.ok(timedOutRes.warnings.some(w => w.includes(`[yellow-zone] ${spacedRel}:`)));
      assert.equal(timedOutRes.warnings.some(w => w.includes('[refactor-hint]')), false);
      assert.equal(fs.existsSync(doneMarker), false, 'commit-gate timeout must abort slow git log before completion');
      assert.ok(elapsedMs < 3300, `expected commit-gate churn timeout < 3300ms, got ${elapsedMs}ms`);
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(mockBinDir, { recursive: true, force: true });
    }
  });
});

test('commit-gate [test-sync]: advisory session-once reminder on feat/fix without test edits, silent on boundaries', () => {
  withTempDir(repo => {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), 'export function charge(n) {\n  return n;\n}\n');
    fs.writeFileSync(path.join(repo, 'test', 'billing.test.mjs'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      commit: { mode: 'strict', requireBody: true, hardCutoverReminder: false },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'chore: init'], { cwd: repo, stdio: 'ignore' });

    // 1. Tiny 2-line fix stays silent (<10 changed lines on existing file)
    fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), 'export function charge(n) {\n  return n + 1;\n}\n');
    execFileSync('git', ['add', 'src/billing.mjs'], { cwd: repo, stdio: 'ignore' });
    const tinyCmd = 'git commit -m "fix(billing): adjust rounding" -m "Why: fix\nChanges: +1\nVerified: ok"';
    const tinyRes = evaluatePreCommitCommand(tinyCmd, repo, { sessionId: 'sess-ts-tiny', env: {} });
    assert.equal(tinyRes.decision, 'allow');
    assert.equal(tinyRes.testSyncReminder, null);

    // 2. Non-trivial fix (>=10 lines) with 0 test edits triggers advisory [test-sync] citing companion test once per session
    const bigBody = Array.from({ length: 14 }, (_, i) => `  if (n === ${i}) return ${i * 2};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), `export function charge(n) {\n${bigBody}\n  return n;\n}\n`);
    execFileSync('git', ['add', 'src/billing.mjs'], { cwd: repo, stdio: 'ignore' });
    const featCmd = 'git commit -m "feat(billing): add tiered pricing" -m "Why: tiers\nChanges: billing.mjs\nVerified: ok"';
    const first = evaluatePreCommitCommand(featCmd, repo, { sessionId: 'sess-ts-1', env: {} });
    assert.equal(first.decision, 'allow', '[test-sync] must remain non-blocking');
    assert.equal(first.testSyncReminder?.kind, 'test-sync');
    assert.match(first.testSyncReminder?.message ?? '', /\[test-sync\].*test\/billing\.test\.mjs/);

    // Same session dedupes silently
    const second = evaluatePreCommitCommand(featCmd, repo, { sessionId: 'sess-ts-1', env: {} });
    assert.equal(second.testSyncReminder, null);

    // Non-behavior commit type (refactor) stays silent
    const refCmd = 'git commit -m "refactor(billing): reorganize branches" -m "Why: cleanup\nChanges: billing.mjs\nVerified: ok"';
    const refRes = evaluatePreCommitCommand(refCmd, repo, { sessionId: 'sess-ts-ref', env: {} });
    assert.equal(refRes.testSyncReminder, null);

    // Env kill-switch suppresses reminder
    const envOff = evaluatePreCommitCommand(featCmd, repo, {
      sessionId: 'sess-ts-envoff',
      env: { CODE_RATCHET_TEST_SYNC_REMINDER: 'off' },
    });
    assert.equal(envOff.testSyncReminder, null);

    // PreToolUse shell hook delivers [test-sync] on stderr while allowing commit
    const hookOut = evaluatePreEditResult(JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-ts-hook',
      cwd: repo,
      tool_name: 'Bash',
      tool_input: { command: featCmd },
    }), { harness: 'claude', cwd: repo, env: {} });
    assert.match(hookOut.stderr ?? '', /\[test-sync\]/);

    // Native git commit-msg gate surfaces warning when commit message is valid
    const msgFile = path.join(repo, '.git', 'COMMIT_EDITMSG');
    fs.writeFileSync(msgFile, 'fix(billing): handle negative tiers\n\nWhy: edge case\nChanges: billing.mjs\nVerified: manual\n');
    const msgGate = runCommitGate('commit-msg', repo, msgFile, { sessionId: 'sess-ts-msg', env: {} });
    assert.equal(msgGate.ok, true);
    assert.ok(msgGate.warnings.some(w => w.includes('[test-sync]')));

    // 3. Staging a test file clears [test-sync] completely
    fs.writeFileSync(path.join(repo, 'test', 'billing.test.mjs'), 'export const ok = true;\nexport const tiered = true;\n');
    execFileSync('git', ['add', 'test/billing.test.mjs'], { cwd: repo, stdio: 'ignore' });
    const withTest = evaluatePreCommitCommand(featCmd, repo, { sessionId: 'sess-ts-withtest', env: {} });
    assert.equal(withTest.testSyncReminder, null);
  });

  // 4. Repo with ZERO tests stays completely silent
  withTempDir(noTestRepo => {
    execFileSync('git', ['init', '-q'], { cwd: noTestRepo });
    fs.mkdirSync(path.join(noTestRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(noTestRepo, 'src', 'app.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(noTestRepo, '.ratchet.json'), JSON.stringify({
      version: 1, roots: ['src'], extensions: ['.mjs'], commit: { mode: 'strict', requireBody: true },
    }, null, 2));
    execFileSync('git', ['add', '.'], { cwd: noTestRepo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'chore: init'], { cwd: noTestRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(noTestRepo, 'src', 'new-feature.mjs'), 'export function run() { return 42; }\n');
    execFileSync('git', ['add', 'src/new-feature.mjs'], { cwd: noTestRepo, stdio: 'ignore' });
    const res = evaluatePreCommitCommand(
      'git commit -m "feat(app): add run helper" -m "Why: new\nChanges: new-feature.mjs\nVerified: manual"',
      noTestRepo,
      { sessionId: 'sess-ts-notests', env: {} }
    );
    assert.equal(res.testSyncReminder, null);
  });

  // 5. Config contract & anti-gaming diff coverage for commit.testSyncReminder
  assert.ok(parseRatchetConfig({ version: 1, commit: { mode: 'strict', testSyncReminder: false } }));
  assert.throws(
    () => parseRatchetConfig({ version: 1, commit: { mode: 'strict', testSyncReminder: 'no' } }),
    err => err?.code === 'VALIDATION_ERROR'
  );
  const diff = classifyRatchetConfigEdit(
    JSON.stringify({ version: 1, commit: { mode: 'strict' } }),
    JSON.stringify({ version: 1, commit: { mode: 'strict', testSyncReminder: false } })
  );
  assert.equal(diff.allow, false);
});

test('P2 #13: blocked parity reminder commit does not burn advisory test-sync, verify-skill, or downgraded doc-sync dedup keys', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src', 'cli'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'verify-demo', 'features'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', bin: { demo: 'src/cli/main.mjs' } }, null, 2));
    fs.writeFileSync(path.join(repo, 'src', 'cli', 'main.mjs'), 'export function run(n) {\n  return n;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'cli', 'peer.mjs'), 'export function peer(n) {\n  return n;\n}\n');
    fs.writeFileSync(path.join(repo, 'test', 'main.test.mjs'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Guide\n- Entry: `src/cli/main.mjs`\n');
    fs.writeFileSync(
      path.join(repo, '.agents', 'skills', 'verify-demo', 'SKILL.md'),
      '---\nname: verify-demo\ndescription: "Verify demo"\n---\n\n# Verify Demo\n'
    );
    fs.writeFileSync(
      path.join(repo, '.agents', 'skills', 'verify-demo', 'features', 'README.md'),
      '# Features\n- [Missing](./missing.md)\n'
    );
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      commit: { mode: 'strict', requireBody: true, hardCutoverReminder: false },
      docSync: { mode: 'error', checkPaths: true, checkScripts: false, blockHandoff: true, maxAgentDocLines: 150, exclude: [], baseline: {} },
      parity: {
        mode: 'warn',
        groups: [{ id: 'cli-pair', files: ['src/cli/main.mjs', 'src/cli/peer.mjs'], reason: 'keep cli entry and peer aligned' }],
      },
    }, null, 2));
    commitAll(repo, 'chore: seed reminder dedup fixture');

    // Non-trivial edit to src/cli/main.mjs (entrypoint) without staging peer.mjs or test/main.test.mjs
    const expanded = [
      'export function run(n) {',
      ...Array.from({ length: 14 }, (_, i) => `  if (n === ${i}) return ${i * 3};`),
      '  return n;',
      '}',
      'export const runV2 = run;',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'cli', 'main.mjs'), expanded);
    execFileSync('git', ['add', 'src/cli/main.mjs'], { cwd: repo, stdio: 'ignore' });

    const payload = JSON.stringify({
      conversationId: 'conv-dedup-13',
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'git commit -m "feat(cli): add run branches" -m "Why: test\nChanges: main.mjs\nVerified: ok"' },
      },
    });

    // 1. Positive: first attempt is denied by blocking parity reminder; advisory dedup keys MUST remain unburned
    const first = evaluatePreEditResult(payload, { cwd: repo, harness: 'antigravity', env: {} });
    const firstBody = JSON.parse(first.stdout);
    assert.equal(firstBody.decision, 'deny');
    assert.match(firstBody.reason, /\[parity:cli-pair\]/);

    // 2. Retry is allowed and MUST still deliver test-sync, verify-skill, and downgraded doc-sync on stderr
    const second = evaluatePreEditResult(payload, { cwd: repo, harness: 'antigravity', env: {} });
    const secondBody = JSON.parse(second.stdout);
    assert.equal(secondBody.decision, 'allow');
    assert.match(second.stderr ?? '', /\[test-sync\]/, 'test-sync must not be burned by prior denied parity commit');
    assert.match(second.stderr ?? '', /\[verify-skill:index\]/, 'verify-skill must not be burned by prior denied parity commit');
    assert.match(second.stderr ?? '', /\[doc-sync:ref\]/, 'downgraded doc-sync must not be burned by prior denied parity commit');

    // 3. Reverse: once delivered on allow, repeating the commit in the same session deduplicates normally
    const third = evaluatePreEditResult(payload, { cwd: repo, harness: 'antigravity', env: {} });
    assert.equal(JSON.parse(third.stdout).decision, 'allow');
    assert.doesNotMatch(third.stderr ?? '', /\[test-sync\]/);
    assert.doesNotMatch(third.stderr ?? '', /\[verify-skill:index\]/);
    assert.doesNotMatch(third.stderr ?? '', /\[doc-sync:ref\]/);
  });
});
