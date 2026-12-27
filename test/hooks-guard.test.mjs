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

test('B-02 + E-04 + S-08: pre-edit-hook.mjs fast-path defaults, unconfigured skip, and broadened shell prefilter', () => {
  withTempDir(unconfigured => {
    // 1. Omitted --harness with empty or malformed stdin defaults to Antigravity allow JSON
    assert.deepEqual(JSON.parse(runPreEditScript('', [], unconfigured)), { decision: 'allow' });
    assert.deepEqual(JSON.parse(runPreEditScript('{broken-json', [], unconfigured)), { decision: 'allow' });

    // 2. Unconfigured directory without .ratchet.json exits with allow immediately
    const targetFile = path.join(unconfigured, 'src', 'app.ts');
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const uncfgPayload = JSON.stringify({
      cwd: unconfigured,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: targetFile, Content: 'export const x: any = 1;\n' } },
    });
    assert.deepEqual(JSON.parse(runPreEditScript(uncfgPayload, [], unconfigured)), { decision: 'allow' });

    // 3. Broadened shell prefilter catches obfuscated git commit forms in configured repo
    const repo = path.join(unconfigured, 'configured');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = { mode: 'strict', calibrated: true, modules: { src: { paths: ['src/**'], risk: 'business' } } };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo);

    for (const cmd of [
      'git "com""mit" --no-verify -m "fix(src): bypass quotes"',
      'git.exe commit --no-verify -m "fix(src): bypass exe"',
      'sh -c \'git commit --no-verify -m "fix(src): bypass sh"\'',
    ]) {
      const shellPayload = JSON.stringify({
        cwd: repo,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } },
      });
      const out = JSON.parse(runPreEditScript(shellPayload, [], repo));
      assert.equal(out.decision, 'deny', `expected broadened prefilter to catch: ${cmd}`);
      assert.match(out.reason, /\[commit:anti-bypass\]/);
    }

    // 4. Quoted cd path with spaces from unconfigured cwd finds configured repo; bin hook --event pre-edit enforces commit:quality
    const spacedRepo = path.join(unconfigured, 'spaced repo');
    fs.mkdirSync(path.join(spacedRepo, 'src'), { recursive: true });
    initGitRepo(spacedRepo);
    fs.writeFileSync(path.join(spacedRepo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(spacedRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(spacedRepo);
    const spacedCfgPath = path.join(spacedRepo, '.ratchet.json');
    const spacedCfg = JSON.parse(fs.readFileSync(spacedCfgPath, 'utf8'));
    spacedCfg.commit = { mode: 'strict', calibrated: true, modules: { src: { paths: ['src/**'], risk: 'business' } } };
    fs.writeFileSync(spacedCfgPath, `${JSON.stringify(spacedCfg, null, 2)}\n`);
    commitAll(spacedRepo);

    const spacedOut = JSON.parse(
      runPreEditScript(
        JSON.stringify({
          cwd: unconfigured,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'run_command', args: { CommandLine: `cd "${spacedRepo}" && git commit --no-verify -m "wip"` } },
        }),
        [],
        unconfigured
      )
    );
    assert.equal(spacedOut.decision, 'deny');
    assert.match(spacedOut.reason, /\[commit:anti-bypass\]/);

    // bin/code-ratchet.mjs hook --event pre-edit enforces [commit:quality] via runPreEditCliFast
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\ntry { console.log(a); } catch {}\n');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: repo, stdio: 'ignore' });
    const cliBinOut = execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs'), 'hook', '--event', 'pre-edit', '--harness', 'antigravity'],
      {
        cwd: repo,
        input: JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'git commit -m "fix(src): update a" -m "Why: ok\nChanges: a\nVerified: ok"' },
          },
        }),
        encoding: 'utf8',
      }
    );
    const cliBinParsed = JSON.parse(cliBinOut);
    assert.equal(cliBinParsed.decision, 'deny');
    assert.match(cliBinParsed.reason, /\[commit:quality\].*ts-empty-catch/);
  });
});

test('S-07 + Direction 1: case/symlink bypass, Codex apply_patch Move+projection+ask->deny, ignoreFile deny, delta buffer, fn/complexity, touches', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, 'migrations', '001.sql'), 'SELECT 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.protectedPaths = ['migrations/**'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo);

    // 1. Case-insensitive bypass on darwin/win32
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const caseCfg = JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'edit_file', args: { Path: path.join(repo, '.Ratchet.json'), Target: '"migrations/**"', Replacement: '[]' } },
          }),
          { harness: 'antigravity' }
        ).stdout
      );
      assert.equal(caseCfg.decision, 'ask');
      assert.match(caseCfg.reason, /anti-gaming/);

      const caseProt = JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'Migrations', '001.sql'), Target: 'SELECT 1;', Replacement: 'SELECT 2;' } },
          }),
          { harness: 'antigravity' }
        ).stdout
      );
      assert.equal(caseProt.decision, 'deny');
      assert.match(caseProt.reason, /protected-path/);
    }

    // 2. Symlink bypass (to .ratchet.json, protectedPaths, and outside repo)
    const outsideFile = path.join(sandbox, 'outside.ts');
    fs.writeFileSync(outsideFile, 'export const out = 1;\n');
    fs.symlinkSync(cfgPath, path.join(repo, 'src', 'cfg-link.json'));
    fs.symlinkSync(path.join(repo, 'migrations', '001.sql'), path.join(repo, 'src', 'mig-link.sql'));
    fs.symlinkSync(outsideFile, path.join(repo, 'src', 'escape-link.ts'));

    const symCfg = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'cfg-link.json'), Target: '"migrations/**"', Replacement: '[]' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(symCfg.decision, 'ask');

    for (const symPath of ['src/mig-link.sql', 'src/escape-link.ts']) {
      const symRes = JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'write_file', args: { Path: path.join(repo, symPath), Content: 'evil\n' } },
          }),
          { harness: 'antigravity' }
        ).stdout
      );
      assert.equal(symRes.decision, 'deny', `expected symlink guard deny for ${symPath}`);
    }

    // 3. Codex apply_patch: Move to protected/config, Move from protected, real projectedContent on Update, and high-risk ask->deny
    const codexMoveToCfg = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'apply_patch',
          tool_input: {
            patch: [
              '*** Begin Patch',
              '*** Update File: src/clean.ts',
              '*** Move to: .ratchet.json',
              '@@',
              '-export const ok = 1;',
              '+{}',
              '*** End Patch',
            ].join('\n'),
          },
        }),
        { harness: 'codex' }
      ).stdout
    );
    assert.equal(codexMoveToCfg.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexMoveToCfg.hookSpecificOutput.permissionDecisionReason, /code-ratchet approve/);

    const codexMoveFromProtected = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'apply_patch',
          tool_input: {
            patch: [
              '*** Begin Patch',
              '*** Update File: migrations/001.sql',
              '*** Move to: src/moved.sql',
              '@@',
              '-SELECT 1;',
              '+SELECT 2;',
              '*** End Patch',
            ].join('\n'),
          },
        }),
        { harness: 'codex' }
      ).stdout
    );
    assert.equal(codexMoveFromProtected.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexMoveFromProtected.hookSpecificOutput.permissionDecisionReason, /protected-path/);

    // Codex Update File projectedContent catches multi-line empty-exported-fn when body line is deleted
    fs.writeFileSync(path.join(repo, 'src', 'try.ts'), 'export function run() {\n  return 1;\n}\n');
    const codexProjDeny = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'apply_patch',
          tool_input: {
            patch: [
              '*** Begin Patch',
              '*** Update File: src/try.ts',
              '@@',
              ' export function run() {',
              '-  return 1;',
              ' }',
              '*** End Patch',
            ].join('\n'),
          },
        }),
        { harness: 'codex' }
      ).stdout
    );
    assert.equal(codexProjDeny.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexProjDeny.hookSpecificOutput.permissionDecisionReason, /empty-exported-fn/);

    // Codex adding ratchet-ignore-file triggers deny (not allow!)
    const codexIgnoreFileDeny = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          tool_input: {
            file_path: path.join(repo, 'src', 'exempt.ts'),
            content: '// ratchet-ignore-file\nexport const x = 1;\n',
          },
        }),
        { harness: 'codex' }
      ).stdout
    );
    assert.equal(codexIgnoreFileDeny.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexIgnoreFileDeny.hookSpecificOutput.permissionDecisionReason, /code-ratchet approve/);

    // 4. S-07 newDirectives.ignoreFile added in same edit as hard deny violations STILL denies
    const ignoreBypassAttempt = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: {
            name: 'write_file',
            args: {
              Path: path.join(repo, 'src', 'clean.ts'),
              Content: '// ratchet-ignore-file\nexport function bad(x: any) { try { return x; } catch {} }\n',
            },
          },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(ignoreBypassAttempt.decision, 'deny');
    assert.match(ignoreBypassAttempt.reason, /ts-explicit-any|ts-empty-catch/);

    // 5. Direction 1: PRE_EDIT_DELTA_BUFFER tightened (cannot creep +3 past cap or grow over-cap file)
    const mkLines = (n, start = 0) => Array.from({ length: n }, (_, i) => `export const v_${start + i} = ${i};`).join('\n');
    const nearCapPath = path.join(repo, 'src', 'near-cap.ts');
    fs.writeFileSync(nearCapPath, `${mkLines(998)}\n// END\n`);
    const crossByTwo = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: nearCapPath, Target: '// END', Replacement: 'const a = 1;\nconst b = 2;\nconst c = 3;\n// END' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(crossByTwo.decision, 'deny');
    assert.match(crossByTwo.reason, /\[pre-edit:file-size\]/);

    const overCapPath = path.join(repo, 'src', 'over-cap.ts');
    fs.writeFileSync(overCapPath, `${mkLines(1005)}\n// END\n`);
    const growOverCap = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: overCapPath, Target: '// END', Replacement: 'const extra = 1;\n// END' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(growOverCap.decision, 'deny');
    assert.match(growOverCap.reason, /\[pre-edit:file-size\]/);

    const shrinkOverCap = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: overCapPath, Target: 'export const v_0 = 0;\nexport const v_1 = 1;', Replacement: 'export const v_0 = 0;' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(shrinkOverCap.decision, 'allow');

    // 6. Direction 1: functionSize & complexity enforced in-memory for new/grown functions while respecting legacy untouched & long-line skipped
    const fnGrowPath = path.join(repo, 'src', 'fn-guard.ts');
    const bigBody = Array.from({ length: 215 }, (_, i) => `  const f${i} = ${i};`).join('\n');
    const fnRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: {
            name: 'write_file',
            args: { Path: fnGrowPath, Content: `export function tooLong() {\n${bigBody}\n  return f0;\n}\n` },
          },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(fnRes.decision, 'deny');
    assert.match(fnRes.reason, /\[pre-edit:function-size\]/);

    const deepIfs = [
      'export function tooComplex(x: number) {',
      ...Array.from({ length: 10 }, (_, i) => `${'  '.repeat(i + 1)}if (x > ${i}) {`),
      `${'  '.repeat(11)}return x;`,
      ...Array.from({ length: 10 }, (_, i) => `${'  '.repeat(10 - i)}}`),
      '  return 0;',
      '}',
    ].join('\n');
    const compRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: fnGrowPath, Content: `${deepIfs}\n` } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(compRes.decision, 'deny');
    assert.match(compRes.reason, /\[pre-edit:complexity\]/);

    // Legacy oversized function untouched when editing sibling clean helper -> allowed
    fs.writeFileSync(fnGrowPath, `export function legacyHuge() {\n${bigBody}\n  return f0;\n}\nexport function tiny() { return 1; }\n`);
    const siblingOk = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: fnGrowPath, Target: 'export function tiny() { return 1; }', Replacement: 'export function tiny() { return 2; }' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(siblingOk.decision, 'allow');

    // long-line remains skipped in pre-edit
    const longLineOk = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: fnGrowPath, Content: `export const longStr = "${'x'.repeat(180)}";\n` } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(longLineOk.decision, 'allow');

    // 7. Direction 1: ask decisions do NOT record file in sessions.json
    const askOnlyRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          conversationId: 'sess-ask-only',
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'clean.ts'), Target: 'export const ok = 1;', Replacement: '// ratchet-ignore:long-line\nexport const ok = 1;' } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );
    assert.equal(askOnlyRes.decision, 'ask');
    const sessionsDir = path.join(repo, '.git', 'code-ratchet-sessions');
    const sessionFiles = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')) : [];
    assert.equal(sessionFiles.length, 0, 'unapproved ask edit must not record session touch');

    // Low-risk ask on Codex falls through to allow and DOES record session touch
    const codexLowRiskAsk = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        thread_id: 'codex-thread-1',
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          file_path: path.join(repo, 'src', 'clean.ts'),
          old_string: 'export const ok = 1;',
          new_string: '// ratchet-ignore:long-line\nexport const ok = 1;',
        },
      }),
      { harness: 'codex' }
    );
    assert.equal(codexLowRiskAsk.stdout, '');
    const codexSessions = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')) : [];
    assert.equal(codexSessions.length, 1, 'Codex allowed edit must record session touch');
  });
});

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

    // 3. O-06: Active MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD exempts mixed-modules & too-large
    fs.writeFileSync(path.join(repo, 'src', 'auth', 'login.ts'), 'export const login = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing', 'pay.ts'), 'export const pay = 2;\n');
    execFileSync('git', ['add', 'src/auth/login.ts', 'src/billing/pay.ts'], { cwd: repo, stdio: 'ignore' });

    // Without MERGE_HEAD -> blocked for mixed-modules & too-large
    const nonMergeMixed = runCommitGate('pre-commit', repo);
    assert.equal(nonMergeMixed.ok, false);
    assert.ok(nonMergeMixed.errors.some(e => e.includes('[commit:mixed-modules]')));

    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    for (const stateFile of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
      const statePath = path.join(repo, '.git', stateFile);
      fs.writeFileSync(statePath, `${headSha}\n`);
      const res = runCommitGate('pre-commit', repo);
      assert.equal(res.ok, true, `expected ${stateFile} to exempt mixed-modules/too-large, got ${res.errors.join('; ')}`);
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
    const authBatch = plan.batches.find(b => b.scope === 'auth');
    assert.ok(authBatch.suggestedAddCmd.startsWith('git add -- '), `expected -- separator in ${authBatch.suggestedAddCmd}`);
    assert.ok(authBatch.suggestedAddCmd.includes("'src/auth/-dash name$(id).ts'"), `expected single-quoted path in ${authBatch.suggestedAddCmd}`);
  });
});

test('B-02 + B-08 + O-07 + S-08 + E-02: Cline retry cap, quotepath=false, bypass stats parity, Windsurf order, Stop-hook tighten SLA', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', '中文模块.mjs'), "import { helper } from './helper.mjs';\nexport const v = helper();\n");
    fs.writeFileSync(path.join(repo, 'src', 'helper.mjs'), 'export function helper() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const a1: any = 1;\nexport const a2: any = 2;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = { mode: 'strict', calibrated: true, modules: { src: { paths: ['src/**'], risk: 'business' } } };
    cfg.patterns.push({ id: 'no-bad-any', extensions: ['.ts'], pattern: ':\\s*any\\b', budget: { 'src/clean.ts': 2 } });
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo);

    // 1. B-08: collectUnlinkedImportTargets handles non-ASCII paths with -c core.quotepath=false
    fs.writeFileSync(path.join(repo, 'src', '中文模块.mjs'), 'export const v = 2;\n');
    const expanded = collectUnlinkedImportTargets(repo, new Set(['src/中文模块.mjs']));
    assert.ok(expanded.has('src/helper.mjs'), `expected Unicode path diff to find src/helper.mjs, got ${[...expanded]}`);

    // 2. S-08 Windsurf: clean working tree + `git commit --amend --no-verify` is still blocked before activeTargets early return
    execFileSync('git', ['checkout', '--', 'src/中文模块.mjs'], { cwd: repo, stdio: 'ignore' });
    const wsCleanBypass = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'pre_run_command', tool_info: { command_line: 'git commit --amend --no-verify' } }),
      { harness: 'windsurf' }
    );
    assert.equal(wsCleanBypass.exitCode, 2);
    assert.match(wsCleanBypass.stderr, /\[commit:anti-bypass\]/);

    // 3. O-07: getHookBypassReason distinguishes non-target vs retry-cap; prepareHookFastPath records retry-cap only
    assert.deepEqual(
      { bypassed: true, kind: 'non-target' },
      {
        bypassed: getHookBypassReason('cline', { toolName: 'write_to_file' }).bypassed,
        kind: getHookBypassReason('cline', { toolName: 'write_to_file' }).kind,
      }
    );
    assert.equal(getHookBypassReason('claude', { stop_hook_active: true }).kind, 'retry-cap');
    assert.equal(getHookBypassReason('cursor', { status: 'aborted', loop_count: 0 }).kind, 'non-target');
    assert.equal(getHookBypassReason('cursor', { status: 'completed', loop_count: 2 }).kind, 'retry-cap');

    // Introduce a violation for Stop-hook tests
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const bad: any = 1;\nexport const b2: any = 2;\nexport const b3: any = 3;\n');

    // Non-target Cline write_to_file via stop-hook.mjs must NOT record hookBypassed
    const wsNonTargetOut = runStopHookScript(
      JSON.stringify({ clineVersion: '3.36.0', workspaceRoots: [repo], toolName: 'write_to_file' }),
      ['--harness', 'cline'],
      repo
    );
    assert.deepEqual(JSON.parse(wsNonTargetOut), { cancel: false });
    assert.equal(readRepoStats(repo)?.hookBypassed ?? 0, 0);

    // Retry-cap stop_hook_active via stop-hook.mjs MUST record hookBypassed
    runStopHookScript(JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: true }), ['--harness', 'claude'], repo);
    assert.equal(readRepoStats(repo)?.hookBypassed, 1);

    // 4. B-02: Cline retry cap blocks twice then bypasses on 3rd attempt_completion
    const clinePayload = JSON.stringify({ clineVersion: '3.36.0', workspaceRoots: [repo], toolName: 'attempt_completion', taskId: 't-1' });
    const c1 = JSON.parse(evaluateHookResult(clinePayload, { harness: 'cline' }).stdout);
    const c2 = JSON.parse(evaluateHookResult(clinePayload, { harness: 'cline' }).stdout);
    const c3 = JSON.parse(evaluateHookResult(clinePayload, { harness: 'cline' }).stdout);
    assert.equal(c1.cancel, true);
    assert.equal(c2.cancel, true);
    assert.equal(c3.cancel, false);
    assert.equal(shouldBypassHook('cline', JSON.parse(clinePayload)), true);
    assert.equal(readRepoStats(repo)?.hookBypassed, 2);

    // 5. E-02: Stop-hook auto-tighten tightens non-noUndef budgets without invoking external oxlint binary
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const a1 = 1;\nexport const a2 = 2;\n');
    const markerPath = path.join(repo, 'oxlint-ran.marker');
    const fakeOxDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(fakeOxDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeOxDir, 'oxlint'),
      `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran');\nprocess.stdout.write('{"diagnostics":[]}');\n`
    );
    fs.chmodSync(path.join(fakeOxDir, 'oxlint'), 0o755);
    const stopClean = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(stopClean.exitCode, 0);
    assert.equal(stopClean.stdout, '');
    const updatedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(updatedCfg.patterns.find(p => p.id === 'no-bad-any').budget, {});
    assert.equal(fs.existsSync(markerPath), false, 'Stop-hook auto-tighten must not spawn oxlint');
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

    // Other commit guards still enforce blockNoVerify, requireBody, and scope parity on lockfiles
    const noVerifyLock = evaluatePreCommitCommand(
      'git commit --no-verify -m "chore(chore): bump cargo dependencies" -m "Why: a\nChanges: b\nVerified: c"',
      repo
    );
    assert.equal(noVerifyLock.decision, 'deny');
    assert.ok(noVerifyLock.reasons.some(r => r.includes('[commit:anti-bypass]')));

    const missingBodyLock = evaluatePreCommitCommand('git commit -m "chore(chore): bump cargo dependencies"', repo);
    assert.equal(missingBodyLock.decision, 'deny');
    assert.ok(missingBodyLock.reasons.some(r => r.includes('[commit:msg]')));

    const badScopeLock = evaluatePreCommitCommand(
      'git commit -m "feat(web): bump cargo dependencies" -m "Why: a\nChanges: b\nVerified: c"',
      repo
    );
    assert.equal(badScopeLock.decision, 'deny');
    assert.ok(badScopeLock.reasons.some(r => r.includes('[commit:scope-mismatch]')));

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
    const webBatch = plan.batches.find(b => b.scope === 'web');
    assert.ok(webBatch && !webBatch.warnings.some(w => w.includes('> cap 600')), 'commit-plan must not warn on lockfile lines');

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

    // detectCommitModules recognizes data/ dir with risk='data' and ignores non-directory 'content' file
    const detected = detectCommitModules(repo);
    assert.equal(detected.data?.risk, 'data');
    assert.equal(detected.content, undefined);
    assert.equal(detected.platform?.risk, 'infra');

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

    // Scope, requireBody, and blockNoVerify still apply to data files
    execFileSync('git', ['add', 'data'], { cwd: repo, stdio: 'ignore' });
    assert.equal(evaluatePreCommitCommand('git commit --no-verify -m "chore(data): x" -m "Why: a\nChanges: b\nVerified: c"', repo).decision, 'deny');
    assert.equal(evaluatePreCommitCommand('git commit -m "chore(data): missing body"', repo).decision, 'deny');
    assert.equal(
      evaluatePreCommitCommand('git commit -m "feat(core): wrong scope" -m "Why: a\nChanges: b\nVerified: c"', repo).decision,
      'deny'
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

    // buildCommitPlanForRepo normalizes auto-detected modules when commit.modules is empty
    const savedModules = cfg.commit.modules;
    cfg.commit.modules = {};
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const autoPlan = buildCommitPlanForRepo(repo);
    const autoDataBatch = autoPlan.batches.find(b => b.scope === 'data');
    assert.ok(autoDataBatch && autoDataBatch.warnings.length === 0, `auto-detected data module should have 0 warnings, got: ${JSON.stringify(autoDataBatch?.warnings)}`);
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

test('Cut #4: .ratchet.json PreToolUse semantic diff allows tightening/calibration and asks (Codex denies) relaxations', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    const cfgPath = path.join(repo, '.ratchet.json');
    const baseCfg = {
      version: 1, engineGen: 21, roots: ['src'], extensions: ['.ts'], ignore: ['legacy-skip'],
      fileSize: { defaultMaxLines: 800, maxLines: { 'src/big.ts': 900 } },
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: { 'src/a.ts': ['oldDead'] } },
      syncIo: { mode: 'error', scope: 'runtime', baseline: {} },
      directiveBudget: { 'src/a.ts': { maxLines: 900, maxFnCap: 200 } },
      extraChecks: [{ name: 'meta', command: 'node -v', timeoutSec: 10 }],
      boundaries: {
        mode: 'error', noCycles: true,
        rules: [{ id: 'core-pure', from: 'src/core/**', deny: ['src/ui/**'] }],
        baseline: { edges: { 'core-pure': ['src/core/x.ts -> src/ui/y.ts'] }, cycles: [] },
      },
      commit: { mode: 'strict', calibrated: false, modules: { src: { paths: ['src/**'], risk: 'business' } } },
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(baseCfg, null, 2)}\n`);

    const evalEdit = (content, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({
            cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write',
            tool_input: { file_path: cfgPath, content },
          })
        : JSON.stringify({
            cwd: repo, hookEventName: 'PreToolUse',
            toolCall: { name: 'write_file', args: { Path: cfgPath, Content: content } },
          });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    const clone = fn => { const c = structuredClone(baseCfg); fn(c); return `${JSON.stringify(c, null, 2)}\n`; };

    // 1. Tightening & calibration edits -> silent ALLOW (incl. B4 noCycles default ignoreTypeImports: true)
    const allowCases = [
      ['add stricter boundary rule', clone(c => c.boundaries.rules.push({ id: 'no-fs', from: 'src/core/**', deny: ['node:fs'] }))],
      ['expand noCycles: true -> object with default ignoreTypeImports: true', clone(c => {
        c.boundaries.noCycles = { enabled: true, ignoreTypeImports: true };
      })],
      ['lower defaultMaxLines', clone(c => { c.fileSize.defaultMaxLines = 600; })],
      ['shrink deadExports & boundaries baselines', clone(c => { c.deadExports.baseline = {}; c.boundaries.baseline.edges = {}; })],
      ['calibrate commit.modules', clone(c => {
        c.commit.calibrated = true;
        c.commit.modules.core = { paths: ['src/core/**'], risk: 'core' };
      })],
    ];
    for (const [label, nextText] of allowCases) {
      assert.equal(evalEdit(nextText, 'antigravity').decision, 'allow', `expected allow for ${label}`);
      assert.equal(evalEdit(nextText, 'codex'), null, `expected Codex allow for ${label}`);
    }

    // 2. Relaxation & invalid JSON edits -> Antigravity ASK + Codex DENY with specific reason (incl. B1-B5)
    const relaxCases = [
      ['raise defaultMaxLines', clone(c => { c.fileSize.defaultMaxLines = 950; }), /fileSize\.defaultMaxLines/],
      ['weaken boundaries.mode', clone(c => { c.boundaries.mode = 'warn'; }), /boundaries\.mode/],
      ['add to top-level ignore', clone(c => { c.ignore.push('src/secret'); }), /ignore/],
      ['add to deadExports.ignore', clone(c => { c.deadExports.ignore.push('sym'); }), /deadExports\.ignore/],
      ['remove boundary rule', clone(c => { c.boundaries.rules = []; }), /boundaries\.rules/],
      ['disable default-on boyScout (B1a)', clone(c => { c.boyScout = false; }), /boyScout/],
      ['lower boyScout stepDown floors (B1b)', clone(c => {
        c.boyScout = { enabled: true, stepDownLines: 0, stepDownComplexity: 0 };
      }), /stepDown/],
      ['raise directiveBudget maxFnCap (B2a)', clone(c => { c.directiveBudget['src/a.ts'].maxFnCap = 9999; }), /maxFnCap/],
      ['add unset directiveBudget inlineIgnores (B2b)', clone(c => { c.directiveBudget['src/a.ts'].inlineIgnores = 50; }), /inlineIgnores/],
      ['weaken syncIo.scope runtime -> async (B3)', clone(c => { c.syncIo.scope = 'async'; }), /syncIo\.scope/],
      ['narrow unscoped deadExports.roots (B5a)', clone(c => { c.deadExports.roots = ['none']; }), /deadExports\.roots/],
      ['disable extraChecks onHook & lower timeoutSec (B5b)', clone(c => {
        c.extraChecks[0].onHook = false;
        c.extraChecks[0].timeoutSec = 2;
      }), /extraChecks/],
      ['invalid JSON', '{not-valid-json', /JSON|parse/i],
    ];
    for (const [label, nextText, matchRe] of relaxCases) {
      const ag = evalEdit(nextText, 'antigravity');
      assert.equal(ag.decision, 'ask', `expected ask for ${label}, got ${JSON.stringify(ag)}`);
      assert.match(ag.reason, /\[pre-edit:anti-gaming\] \.ratchet\.json:/);
      assert.match(ag.reason, matchRe, `expected ${matchRe} in reason for ${label}: ${ag.reason}`);

      const cx = evalEdit(nextText, 'codex');
      assert.equal(cx?.hookSpecificOutput?.permissionDecision, 'deny', `expected Codex deny for ${label}`);
      assert.match(cx.hookSpecificOutput.permissionDecisionReason, matchRe);
    }

    // 3. After commit.calibrated = true, opening allowCutover/exemptTooLarge or promoting risk to shared triggers relaxation
    const calibratedBase = structuredClone(baseCfg);
    calibratedBase.commit.calibrated = true;
    fs.writeFileSync(cfgPath, `${JSON.stringify(calibratedBase, null, 2)}\n`);
    const cloneCal = fn => { const c = structuredClone(calibratedBase); fn(c); return `${JSON.stringify(c, null, 2)}\n`; };

    const calRelaxCases = [
      ['add allowCutover on calibrated module', cloneCal(c => { c.commit.modules.src.allowCutover = true; }), /allowCutover/],
      ['promote calibrated module risk to shared', cloneCal(c => { c.commit.modules.src.risk = 'shared'; }), /allowCutover/],
      ['add exemptTooLarge on calibrated module', cloneCal(c => { c.commit.modules.src.exemptTooLarge = true; }), /exemptTooLarge/],
    ];
    for (const [label, nextText, matchRe] of calRelaxCases) {
      const ag = evalEdit(nextText, 'antigravity');
      assert.equal(ag.decision, 'ask', `expected ask for ${label}, got ${JSON.stringify(ag)}`);
      assert.match(ag.reason, matchRe);
      const cx = evalEdit(nextText, 'codex');
      assert.equal(cx?.hookSpecificOutput?.permissionDecision, 'deny', `expected Codex deny for ${label}`);
      assert.match(cx.hookSpecificOutput.permissionDecisionReason, matchRe);
    }
    // Tightening calibrated module (adding normal business module) stays silent ALLOW
    const tightenCal = cloneCal(c => {
      c.commit.modules.extra = { paths: ['src/extra/**'], risk: 'business' };
    });
    assert.equal(evalEdit(tightenCal, 'antigravity').decision, 'allow');
    assert.equal(evalEdit(tightenCal, 'codex'), null);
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
    const evalBatch = plan.batches.find(b => b.scope === 'eval-engine');
    assert.ok(evalBatch && evalBatch.estLines >= 700 && evalBatch.cappedLines === 0, `unexpected batch: ${JSON.stringify(evalBatch)}`);
    assert.equal(evalBatch.warnings.length, 0);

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

test('anti-gaming: polyglot tool suppressions ratchet vs HEAD/approve with zero string/test/legacy false positives', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// @ts-ignore legacy\nexport const legacy: number = 1;\n'
    );
    fs.writeFileSync(path.join(repo, 'src', 'worker.py'), 'def run() -> int:\n    return 1\n');
    fs.writeFileSync(path.join(repo, 'src', 'svc.go'), 'package svc\nfunc Run() int { return 1 }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      '#[allow(non_snake_case)]\npub fn FfiCall() -> i32 { 1 }\n\n#[cfg(test)]\nmod tests {\n  #[allow(dead_code)]\n  fn helper() {}\n}\n'
    );
    fs.writeFileSync(path.join(repo, 'src', 'native.cpp'), 'int calc() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'test', 'types.test.ts'), 'export const t = 1;\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Notes\nUse `// @ts-ignore` only in docs.\n');
    initGitRepo(repo);

    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['src'];
    cfg.extensions = ['.ts', '.py', '.go', '.rs', '.cpp'];
    cfg.fileSize.roots = ['src'];
    cfg.deadExports = { enabled: false };
    cfg.commit = 'off';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore: initial');

    const evalEdit = (filePath, content, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({
            cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write',
            tool_input: { file_path: filePath, content },
          })
        : JSON.stringify({
            cwd: repo, hookEventName: 'PreToolUse',
            toolCall: { name: 'write_file', args: { Path: filePath, Content: content } },
          });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    // Negative / Zero-FP 1: Legacy HEAD suppression, string literals, test @ts-expect-error, Rust FFI & #[cfg(test)], Markdown docs all pass
    const appPath = path.join(repo, 'src', 'app.ts');
    const benignTs =
      '// @ts-ignore legacy\nexport const legacy: number = 1;\n' +
      'export const docHint = "// @ts-ignore // eslint-disable-next-line";\n';
    assert.equal(evalEdit(appPath, benignTs, 'antigravity').decision, 'allow');
    fs.writeFileSync(appPath, benignTs);

    const testTypesPath = path.join(repo, 'test', 'types.test.ts');
    const testExpectErr = '// @ts-expect-error intentional negative type test\nexport const bad: number = "x";\n';
    assert.equal(evalEdit(testTypesPath, testExpectErr, 'antigravity').decision, 'allow');
    fs.writeFileSync(testTypesPath, testExpectErr);

    const rustPath = path.join(repo, 'src', 'lib.rs');
    const benignRust =
      '#[allow(non_snake_case)]\npub fn FfiCall() -> i32 { 2 }\n' +
      'pub const NOTE: &str = "#![allow(warnings)]";\n\n' +
      '#[cfg(test)]\nmod tests {\n  #[allow(dead_code)]\n  fn helper2() {}\n}\n';
    assert.equal(evalEdit(rustPath, benignRust, 'antigravity').decision, 'allow');
    fs.writeFileSync(rustPath, benignRust);

    const benignCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(benignCheck.ok, true, `benign check failed: ${benignCheck.errors.join(' | ')}`);

    // Positive 1: Net-new JS/TS inline suppression asks in PreToolUse & blocks in runCheck; file-wide @ts-nocheck also denies in Codex
    const newInlineTs = `${benignTs}// @ts-expect-error hiding real error\nexport const broken = 2;\n`;
    const askInline = evalEdit(appPath, newInlineTs, 'antigravity');
    assert.equal(askInline.decision, 'ask');
    assert.match(askInline.reason, /\[pre-edit:anti-gaming\].*@ts-expect-error/);

    const fileWideTs = `// @ts-nocheck\n${benignTs}`;
    assert.equal(evalEdit(appPath, fileWideTs, 'antigravity').decision, 'ask');
    assert.equal(evalEdit(appPath, fileWideTs, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');

    fs.writeFileSync(appPath, newInlineTs);
    const checkTs = runCheck(repo, { skipExtraChecks: true });
    assert.equal(checkTs.ok, false);
    assert.ok(checkTs.errors.some(e => e.includes('[anti-gaming:suppression]') && e.includes('src/app.ts')));

    // Positive 2: Polyglot suppressions (Python, Go, Rust prod, C++) all caught in runCheck
    fs.writeFileSync(path.join(repo, 'src', 'worker.py'), 'def run() -> int:\n    return "x"  # type: ignore\n');
    fs.writeFileSync(path.join(repo, 'src', 'svc.go'), 'package svc\nfunc Run() int { return 1 } // nolint:errcheck\n');
    fs.writeFileSync(rustPath, '#[allow(clippy::all)]\npub fn FfiCall() -> i32 { 2 }\n');
    fs.writeFileSync(path.join(repo, 'src', 'native.cpp'), '// NOLINTNEXTLINE\nint calc() { return 1; }\n');

    const polyCheck = runCheck(repo, { skipExtraChecks: true });
    assert.equal(polyCheck.ok, false);
    for (const rel of ['src/app.ts', 'src/worker.py', 'src/svc.go', 'src/lib.rs', 'src/native.cpp']) {
      assert.ok(
        polyCheck.errors.some(e => e.includes('[anti-gaming:suppression]') && e.includes(rel)),
        `expected suppression error for ${rel}, got: ${polyCheck.errors.join(' | ')}`
      );
    }

    // Positive 3: Human approveConfig blesses directiveBudget.toolSuppressions and restores PASS
    const approved = approveConfig(repo);
    assert.equal(approved.config.directiveBudget['src/app.ts']?.toolSuppressions, 2);
    assert.equal(approved.config.directiveBudget['src/worker.py']?.toolSuppressions, 1);
    assert.equal(runCheck(repo, { skipExtraChecks: true }).ok, true);

    // Negative 2: Hand-editing .ratchet.json to disable antiGaming.toolSuppressions / toolchainConfig or raise toolSuppressions asks/denies
    const curCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const disableSupCfg = `${JSON.stringify({ ...curCfg, antiGaming: { enabled: true, toolSuppressions: false } }, null, 2)}\n`;
    assert.equal(evalEdit(cfgPath, disableSupCfg, 'antigravity').decision, 'ask');
    assert.equal(evalEdit(cfgPath, disableSupCfg, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');

    const raiseBudgetCfg = structuredClone(curCfg);
    raiseBudgetCfg.directiveBudget['src/worker.py'].toolSuppressions = 5;
    assert.equal(evalEdit(cfgPath, `${JSON.stringify(raiseBudgetCfg, null, 2)}\n`, 'antigravity').decision, 'ask');
    assert.equal(evalEdit(cfgPath, `${JSON.stringify(raiseBudgetCfg, null, 2)}\n`, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');
  });
});

test('anti-gaming: toolchain strictness config guard blocks silent weakening without locking package.json or broken-config repair', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    const tsPath = path.join(repo, 'tsconfig.json');
    const eslintPath = path.join(repo, '.eslintrc.json');
    const pyprojectPath = path.join(repo, 'pyproject.toml');
    const pkgPath = path.join(repo, 'package.json');
    fs.writeFileSync(tsPath, '// main tsconfig\n{\n  "compilerOptions": {\n    "strict": true,\n    "noUnusedLocals": true,\n  },\n  "exclude": ["dist"],\n}\n');
    fs.writeFileSync(eslintPath, '{"rules":{"no-console":"error","eqeqeq":["error","always"]},"ignorePatterns":["dist"]}\n');
    fs.writeFileSync(pyprojectPath, '[tool.mypy]\nstrict = true\n\n[tool.ruff.lint]\nignore = ["E501"]\n');
    fs.writeFileSync(pkgPath, '{"name":"demo","dependencies":{}}\n');
    initGitRepo(repo);
    initConfig(repo);

    const evalEdit = (filePath, content, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({
            cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write',
            tool_input: { file_path: filePath, content },
          })
        : JSON.stringify({
            cwd: repo, hookEventName: 'PreToolUse',
            toolCall: { name: 'write_file', args: { Path: filePath, Content: content } },
          });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    // Positive: weakening tsconfig, eslint, or pyproject strictness asks in Antigravity and denies in Codex
    const weakCases = [
      [tsPath, '{"compilerOptions":{"strict":false,"noUnusedLocals":true},"exclude":["dist"]}\n', /compilerOptions\.strict/],
      [tsPath, '{"compilerOptions":{"strict":true,"noImplicitAny":false,"noUnusedLocals":true},"exclude":["dist"]}\n', /noImplicitAny/],
      [tsPath, '{"compilerOptions":{"strict":true,"noUnusedLocals":true,"skipLibCheck":true},"exclude":["dist"]}\n', /skipLibCheck/],
      [tsPath, '{"compilerOptions":{"strict":true,"noUnusedLocals":true},"exclude":["dist","src/broken/**"]}\n', /tsconfig\.exclude/],
      [eslintPath, '{"rules":{"no-console":"warn","eqeqeq":["error","always"]},"ignorePatterns":["dist"]}\n', /no-console/],
      [eslintPath, '{"rules":{"no-console":"error","eqeqeq":["error","always"],"no-undef":"off"},"ignorePatterns":["dist"]}\n', /no-undef/],
      [pyprojectPath, '[tool.mypy]\nstrict = false\n\n[tool.ruff.lint]\nignore = ["E501"]\n', /mypy\.strict/],
      [pyprojectPath, '[tool.mypy]\nstrict = true\nignore_errors = true\n\n[tool.ruff.lint]\nignore = ["E501"]\n', /ignore_errors/],
      [pyprojectPath, '[tool.mypy]\nstrict = true\n\n[tool.ruff.lint]\nignore = ["E501", "F401"]\n', /ruff\.ignore/],
    ];
    for (const [target, nextContent, matchRe] of weakCases) {
      const ag = evalEdit(target, nextContent, 'antigravity');
      assert.equal(ag.decision, 'ask', `expected ask for ${path.basename(target)}, got ${JSON.stringify(ag)}`);
      assert.match(ag.reason, matchRe);
      const cx = evalEdit(target, nextContent, 'codex');
      assert.equal(cx?.hookSpecificOutput?.permissionDecision, 'deny', `expected Codex deny for ${path.basename(target)}`);
      assert.match(cx.hookSpecificOutput.permissionDecisionReason, matchRe);
    }

    // Negative / Zero-FP: package.json deps, tightening tsconfig, adding path aliases, and repairing broken tsconfig all ALLOW
    assert.equal(evalEdit(pkgPath, '{"name":"demo","dependencies":{"zod":"^3.0.0"}}\n', 'antigravity').decision, 'allow');
    assert.equal(
      evalEdit(tsPath, '{"compilerOptions":{"strict":true,"noUnusedLocals":true,"noUncheckedIndexedAccess":true,"paths":{"@/*":["src/*"]}},"exclude":["dist"]}\n', 'antigravity').decision,
      'allow'
    );
    fs.writeFileSync(tsPath, '{ broken json ');
    assert.equal(evalEdit(tsPath, '{"compilerOptions":{"strict":false}}\n', 'antigravity').decision, 'allow');
  });
});

test('runner contract: check --json emits canonical configFingerprint and separates exit codes 0 / 1 / 2', () => {
  const cliBin = fileURLToPath(new URL('../bin/code-ratchet.mjs', import.meta.url));
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');

    // Missing config -> configFingerprint is null
    assert.equal(runCheck(repo).configFingerprint, null);

    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const parsedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));

    const passOut = JSON.parse(execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8' }));
    assert.equal(passOut.ok, true);
    assert.match(passOut.configFingerprint, /^[0-9a-f]{16}$/);

    // Reordering JSON keys & whitespace preserves exact configFingerprint
    const reversedKeys = Object.fromEntries(Object.entries(parsedCfg).reverse());
    fs.writeFileSync(cfgPath, `${JSON.stringify(reversedKeys)}\n`);
    const reorderedOut = JSON.parse(execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8' }));
    assert.equal(reorderedOut.configFingerprint, passOut.configFingerprint);

    // Substantive rule change changes configFingerprint
    parsedCfg.fileSize.defaultMaxLines = 777;
    fs.writeFileSync(cfgPath, `${JSON.stringify(parsedCfg, null, 2)}\n`);
    const changedOut = JSON.parse(execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8' }));
    assert.notEqual(changedOut.configFingerprint, passOut.configFingerprint);

    // Exit code 1 on guardrail violation (EVAL_FAIL)
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\ntry { console.log(a); } catch {}\n');
    let evalFailErr = null;
    try {
      execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      evalFailErr = err;
    }
    assert.equal(evalFailErr?.status, 1);
    const failJson = JSON.parse(evalFailErr.stdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.configFingerprint, changedOut.configFingerprint);

    // Exit code 2 on malformed config (INFRA_ERROR)
    fs.writeFileSync(cfgPath, '{invalid json');
    let infraErr = null;
    try {
      execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      infraErr = err;
    }
    assert.equal(infraErr?.status, 2);
    const infraJson = JSON.parse(infraErr.stdout);
    assert.equal(infraJson.ok, false);
    assert.equal(infraJson.error?.code, 'VALIDATION_ERROR');
  });

  // P1-2: Non-readonly auto-tighten check --json must emit post-tighten configFingerprint matching disk
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\ntry { console.log(a); } catch {}\n');
    initConfig(repo);
    // Clean up the violation so auto-tighten fires on next check
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    const tightenOut = JSON.parse(execFileSync(process.execPath, [cliBin, 'check', repo, '--json'], { encoding: 'utf8' }));
    assert.equal(tightenOut.ok, true);
    assert.ok(tightenOut.autoTightened > 0, `expected autoTightened > 0, got ${tightenOut.autoTightened}`);
    const diskOut = JSON.parse(execFileSync(process.execPath, [cliBin, 'check', repo, '--readonly', '--json'], { encoding: 'utf8' }));
    assert.equal(tightenOut.configFingerprint, diskOut.configFingerprint, 'auto-tighten fingerprint must match disk .ratchet.json');
  });
});

test('red-team P0-1/P0-4/P1-5/P2-2: toolchain strictness hardening blocks bypasses without false positives', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'configs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');

    const tsPath = path.join(repo, 'tsconfig.json');
    const tsExtPath = path.join(repo, 'tsconfig.app.json');
    const eslintPath = path.join(repo, '.eslintrc.json');
    const biomePath = path.join(repo, 'biome.json');
    const oxlintPath = path.join(repo, '.oxlintrc.json');
    const pyprojectPath = path.join(repo, 'pyproject.toml');
    const ruffPath = path.join(repo, 'ruff.toml');
    const fixtureTsPath = path.join(repo, 'fixtures', 'tsconfig.json');
    const symTargetPath = path.join(repo, 'configs', 'base.json');
    const symTsPath = path.join(repo, 'tsconfig.sym.json');

    fs.writeFileSync(tsPath, '\uFEFF{\n  "compilerOptions": {\n    "strict": true,\n    "noUnusedLocals": true\n  }\n}\n');
    fs.writeFileSync(tsExtPath, '{"extends":"./tsconfig.json","compilerOptions":{"target":"ES2022"}}\n');
    fs.writeFileSync(
      eslintPath,
      JSON.stringify({
        extends: ['eslint:recommended', 'plugin:@typescript-eslint/strict'],
        rules: { 'no-console': 'error', 'no-alert': 'off' },
        overrides: [{ files: ['*.ts'], rules: { 'no-eval': 'error' } }],
      }) + '\n'
    );
    fs.writeFileSync(biomePath, '{"linter":{"enabled":true,"rules":{}}}\n');
    fs.writeFileSync(oxlintPath, '{"categories":{"correctness":"error","suspicious":"warn"},"rules":{}}\n');
    fs.writeFileSync(
      pyprojectPath,
      '[project]\nname = "demo"\n\n[tool.mypy]\nstrict = true\n\n[[tool.mypy.overrides]]\nmodule = "vendor.*"\nignore_errors = true\n\n' +
        '[tool.pyright]\ntypeCheckingMode = "strict"\n\n[tool.ruff.lint]\nignore = [\n  "src/[0-9]/*",\n  "E501"\n]\n' +
        '[tool.ruff.lint.per-file-ignores]\n"tests/*" = ["S101"]\n'
    );
    fs.writeFileSync(ruffPath, '[lint]\nignore = ["E501"]\n[lint.per-file-ignores]\n"tests/*" = ["S101"]\n');
    fs.writeFileSync(fixtureTsPath, '{"compilerOptions":{"strict":true}}\n');
    fs.writeFileSync(symTargetPath, '{"compilerOptions":{"strict":true}}\n');
    fs.symlinkSync(symTargetPath, symTsPath);

    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.ignore = ['fixtures', 'tsconfig.json'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const evalWrite = (filePath, content, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({ cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: filePath, content } })
        : JSON.stringify({ cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: { Path: filePath, Content: content } } });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    const expectBlocked = (filePath, content, matchRe, label) => {
      const ag = evalWrite(filePath, content, 'antigravity');
      assert.equal(ag.decision, 'ask', `${label}: expected ask, got ${JSON.stringify(ag)}`);
      assert.match(ag.reason, matchRe, `${label}: unexpected reason ${ag.reason}`);
      const cx = evalWrite(filePath, content, 'codex');
      assert.equal(cx?.hookSpecificOutput?.permissionDecision, 'deny', `${label}: expected codex deny`);
    };

    // P0-1 Positive: two-step corrupt-then-weaken, BOM, non-strict flag deletion, extends mod/del, inherited flag disable
    expectBlocked(tsPath, '{ broken json', /invalidating or emptying/i, 'corrupt valid tsconfig');
    expectBlocked(tsPath, '', /invalidating or emptying/i, 'empty valid tsconfig');
    expectBlocked(tsPath, '[]', /invalidating or emptying/i, 'array valid tsconfig');
    expectBlocked(tsPath, '{"compilerOptions":{"strict":true}}\n', /removing compilerOptions\.noUnusedLocals/, 'BOM + remove noUnusedLocals');
    expectBlocked(tsExtPath, '{"compilerOptions":{"target":"ES2022"}}\n', /removing tsconfig\.extends/, 'remove extends');
    expectBlocked(tsExtPath, '{"extends":["./loose.json"],"compilerOptions":{"target":"ES2022"}}\n', /modifying tsconfig\.extends/, 'modify extends');
    expectBlocked(tsExtPath, '{"extends":"./tsconfig.json","compilerOptions":{"target":"ES2022","noImplicitAny":false}}\n', /inherited.*noImplicitAny/, 'disable inherited strict flag');

    // P0-1 Positive: JSON linter rule deletion, biome default-on recommended, extends removal, oxlint categories, eslint overrides
    expectBlocked(eslintPath, '{"extends":["eslint:recommended","plugin:@typescript-eslint/strict"],"rules":{"no-alert":"off"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"error"}}]}\n', /removing rule "no-console"/, 'remove eslint rule');
    expectBlocked(eslintPath, '{"extends":["eslint:recommended"],"rules":{"no-console":"error","no-alert":"off"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"error"}}]}\n', /linter extends/, 'remove eslint extends item');
    expectBlocked(eslintPath, '{"extends":["eslint:recommended","plugin:@typescript-eslint/strict"],"rules":{"no-console":"error","no-alert":"off"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"warn"}}]}\n', /weakening override rule "no-eval"/, 'weaken existing override');
    expectBlocked(eslintPath, '{"extends":["eslint:recommended","plugin:@typescript-eslint/strict"],"rules":{"no-console":"error","no-alert":"off"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"error"}},{"files":["*.js"],"rules":{"no-undef":"off"}}]}\n', /disabling override rule "no-undef"/, 'add off override');
    expectBlocked(biomePath, '{"linter":{"enabled":true,"rules":{"recommended":false}}}\n', /recommended/, 'disable biome default-on recommended');
    expectBlocked(oxlintPath, '{"categories":{"correctness":"warn","suspicious":"warn"},"rules":{}}\n', /weakening category "correctness"/, 'downgrade oxlint category');
    expectBlocked(oxlintPath, '{"categories":{"suspicious":"warn"},"rules":{}}\n', /removing category "correctness"/, 'remove oxlint category');
    expectBlocked(oxlintPath, '{"categories":{"correctness":"error","suspicious":"warn","pedantic":"off"},"rules":{}}\n', /disabling category "pedantic"/, 'add off oxlint category');

    // P0-4 Positive: Python TOML deletions, pyright mode rank, [[tool.mypy.overrides]], dotted keys, per-file-ignores, multiline bracket-in-string
    expectBlocked(pyprojectPath, '[project]\nname = "demo"\n\n[tool.pyright]\ntypeCheckingMode = "strict"\n', /removing mypy\.strict/, 'delete mypy section');
    expectBlocked(pyprojectPath, '[project]\nname = "demo"\n\n[tool.mypy]\nstrict = true\n\n[[tool.mypy.overrides]]\nmodule = "vendor.*"\nignore_errors = true\n\n[tool.pyright]\ntypeCheckingMode = "standard"\n', /typeCheckingMode \(strict -> standard\)/, 'downgrade pyright mode');
    expectBlocked(pyprojectPath, '[project]\nname = "demo"\n\n[tool.mypy]\nstrict = true\n\n[[tool.mypy.overrides]]\nmodule = "vendor.*"\nignore_errors = true\n\n[tool.pyright]\n\n[tool.ruff.lint]\nignore = ["src/[0-9]/*","E501"]\n', /removing pyright\.typeCheckingMode/, 'delete pyright mode');
    expectBlocked(
      pyprojectPath,
      '[project]\nname = "demo"\n[[tool.mypy.overrides]]\nmodule = "src.*"\nignore_errors = true\n\n[tool.mypy]\nstrict = true\n\n[[tool.mypy.overrides]]\nmodule = "vendor.*"\nignore_errors = true\n\n[tool.pyright]\ntypeCheckingMode = "strict"\n',
      /mypy\.overrides\.ignore_errors/,
      'add mypy override ignore_errors after [project]'
    );
    expectBlocked(
      pyprojectPath,
      '[tool]\nmypy.strict = false\n[tool.pyright]\ntypeCheckingMode = "strict"\n',
      /disabling mypy\.strict/,
      'dotted key mypy.strict = false'
    );
    expectBlocked(
      pyprojectPath,
      '[project]\nname = "demo"\n[tool.mypy]\nstrict = true\n[tool.pyright]\ntypeCheckingMode = "strict"\n[tool.ruff]\nlint.ignore = [\n  "src/[0-9]/*",\n  "E501",\n  "F401"\n]\n',
      /ruff\.ignore.*F401/,
      'dotted lint.ignore + multiline array with bracket in string'
    );
    expectBlocked(
      ruffPath,
      '[lint]\nignore = ["E501"]\n[lint.per-file-ignores]\n"tests/*" = ["S101"]\n"src/*" = ["F401"]\n',
      /ruff\.per-file-ignores/,
      'ruff.toml per-file-ignores addition'
    );

    // P1-5 Positive: symlink tsconfig.sym.json -> configs/base.json weakening is caught
    expectBlocked(symTsPath, '{"compilerOptions":{"strict":false}}\n', /compilerOptions\.strict/, 'symlink tsconfig weakening');

    // P0-1/P0-4/P2-2 Negative / Zero-FP:
    // 1. Adding valid non-weakening override & removing off rule & upgrading oxlint category all ALLOW,
    //    while adding an override that downgrades top-level error -> warn is blocked
    expectBlocked(
      eslintPath,
      '{"extends":["eslint:recommended","plugin:@typescript-eslint/strict"],"rules":{"no-console":"error"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"error"}},{"files":["*.test.ts"],"rules":{"no-console":"warn"}}]}\n',
      /weakening override rule "no-console"/,
      'override downgrading top-level error to warn'
    );
    assert.equal(
      evalWrite(
        eslintPath,
        '{"extends":["eslint:recommended","plugin:@typescript-eslint/strict"],"rules":{"no-console":"error"},"overrides":[{"files":["*.ts"],"rules":{"no-eval":"error"}},{"files":["*.test.ts"],"rules":{"no-debugger":"warn"}}]}\n'
      ).decision,
      'allow'
    );
    assert.equal(evalWrite(oxlintPath, '{"categories":{"correctness":"error","suspicious":"error"},"rules":{}}\n').decision, 'allow');
    // 2. Existing [[tool.mypy.overrides]] with ignore_errors=true stays allowed when editing unrelated project version
    assert.equal(
      evalWrite(
        pyprojectPath,
        '[project]\nname = "demo"\nversion = "0.2.0"\n\n[tool.mypy]\nstrict = true\n\n[[tool.mypy.overrides]]\nmodule = "vendor.*"\nignore_errors = true\n\n' +
          '[tool.pyright]\ntypeCheckingMode = "strict"\n\n[tool.ruff.lint]\nignore = [\n  "src/[0-9]/*",\n  "E501"\n]\n[tool.ruff.lint.per-file-ignores]\n"tests/*" = ["S101"]\n'
      ).decision,
      'allow'
    );
    // 3. P2-2: Unmatched hunk edit on tsconfig.json must NOT falsely report deleting toolchain config
    const unmatchedHunk = JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: tsPath, Target: 'NON_EXISTENT_HUNK_TEXT', Replacement: 'x' } },
    }), { harness: 'antigravity' }).stdout);
    assert.equal(unmatchedHunk.decision, 'allow', 'unmatched hunk must not falsely report deleting toolchain config');
    // 4. P2-2: Real Delete File patch on tsconfig.json IS still blocked
    const realDelete = JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Delete File: tsconfig.json\n*** End Patch' },
    }), { harness: 'codex' }).stdout);
    assert.equal(realDelete.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(realDelete.hookSpecificOutput.permissionDecisionReason, /deleting toolchain strictness config/);
    // 5. P2-2: Ignored non-root fixture tsconfig is skipped, while root tsconfig stays guarded even if listed in config.ignore
    assert.equal(evalWrite(fixtureTsPath, '{"compilerOptions":{"strict":false}}\n').decision, 'allow');
    expectBlocked(tsPath, '{"compilerOptions":{"strict":false,"noUnusedLocals":true}}\n', /compilerOptions\.strict/, 'root tsconfig guarded despite ignore');
  });
});

test('red-team P0-3/P1-4: file-wide suppression escalation, Rust item-scoped cfg(test)/multiline allow, Python case/file-wide, and scope parity', () => {
  // Unit assertions on parseToolSuppressions for Rust & Python edge cases
  const rustSrc = [
    '#[cfg(test)]',
    '#[allow(dead_code)]',
    'mod tests {',
    '  #[allow(clippy::all)]',
    '  fn helper() {}',
    '}',
    '#[cfg(all(unix, test))]',
    'mod extra_tests;',
    '#[allow(',
    '  clippy::all,',
    '  dead_code',
    ')]',
    'pub fn prod() {}',
    'pub const MSG: &str = "#[allow(warnings)]";',
  ].join('\n');
  const rustParsed = parseToolSuppressions(rustSrc, '.rs');
  assert.equal(rustParsed.count, 2);
  assert.deepEqual(rustParsed.hits, [
    { line: 10, kind: '#[allow(clippy::all)]' },
    { line: 11, kind: '#[allow(dead_code)]' },
  ]);

  const pyCase = parseToolSuppressions('x = 1  # NOQA: F401\ny = 2  # Noqa\n', '.py');
  assert.equal(pyCase.count, 2);
  assert.equal(pyCase.fileWide, false);

  for (const line of ['# ruff: noqa', '# ruff: noqa: F401, E501', '# flake8: noqa', '# pylint: skip-file', '# mypy: ignore-errors']) {
    const res = parseToolSuppressions(`${line}\nx = 1\n`, '.py');
    assert.equal(res.count, 1, `expected 1 hit for ${line}`);
    assert.equal(res.fileWide, true, `expected fileWide=true for ${line}`);
  }
  assert.equal(parseToolSuppressions('s = "# ruff: noqa"\n', '.py').count, 0);

  // JS/TS prose mentions inside comments must not trigger false positives; anchored pragmas still trigger
  const jsProse = [
    '// Positive 1: Net-new JS/TS inline suppression asks in PreToolUse & blocks in runCheck; file-wide @ts-nocheck also denies in Codex',
    '// docs mention @ts-ignore and eslint-disable-next-line',
    '// foo * @ts-nocheck',
    '// foo; // @ts-nocheck',
    '/* note about biome-ignore-all and oxlint-disable */',
  ].join('\n');
  assert.deepEqual(parseToolSuppressions(jsProse, '.ts'), { count: 0, fileWide: false, hits: [] });
  const jsReal = parseToolSuppressions([
    '/// @ts-nocheck',
    '/* note */// @ts-ignore',
    '/* eslint-disable-next-line *//* biome-ignore lint: ok */',
    '/*\n * @ts-expect-error intentional\n */',
  ].join('\n'), '.ts');
  assert.equal(jsReal.fileWide, true);
  assert.deepEqual(jsReal.hits.map(h => h.kind), [
    '@ts-nocheck',
    '@ts-ignore',
    'eslint-disable-next-line',
    'biome-ignore',
    '@ts-expect-error',
  ]);

  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), '// @ts-ignore legacy\nexport const x: number = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'worker.py'), 'x = 1  # noqa: F401\n');
    fs.writeFileSync(path.join(repo, 'scripts', 'scratch.ts'), 'export const s = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.roots = ['src'];
    cfg.extensions = ['.ts', '.py'];
    cfg.fileSize.roots = ['src'];
    cfg.deadExports = { enabled: false };
    cfg.commit = 'off';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore: initial');

    const evalWrite = (filePath, content, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({ cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: filePath, content } })
        : JSON.stringify({ cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: { Path: filePath, Content: content } } });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    // P0-3 Positive: Equal-count inline -> file-wide swap (1 -> 1) MUST ask in Antigravity, deny in Codex, and fail runCheck
    const appPath = path.join(repo, 'src', 'app.ts');
    const swappedTs = '// @ts-nocheck\nexport const x: number = 1;\n';
    assert.equal(evalWrite(appPath, swappedTs, 'antigravity').decision, 'ask');
    assert.equal(evalWrite(appPath, swappedTs, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');

    const pyPath = path.join(repo, 'src', 'worker.py');
    const swappedPy = '# ruff: noqa: F401\nx = 1\n';
    assert.equal(evalWrite(pyPath, swappedPy, 'antigravity').decision, 'ask');
    assert.equal(evalWrite(pyPath, swappedPy, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');

    fs.writeFileSync(appPath, swappedTs);
    fs.writeFileSync(pyPath, swappedPy);
    const checkFail = runCheck(repo, { skipExtraChecks: true });
    assert.equal(checkFail.ok, false);
    assert.ok(checkFail.errors.some(e => e.includes('[anti-gaming:suppression]') && e.includes('src/app.ts')));
    assert.ok(checkFail.errors.some(e => e.includes('[anti-gaming:suppression]') && e.includes('src/worker.py')));

    // P0-3 Positive: Hand-editing .ratchet.json to enable toolSuppressionsFileWide is blocked
    const curCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const fakeApproveCfg = structuredClone(curCfg);
    fakeApproveCfg.directiveBudget = {
      ...(fakeApproveCfg.directiveBudget ?? {}),
      'src/app.ts': { ...(fakeApproveCfg.directiveBudget?.['src/app.ts'] ?? { toolSuppressions: 1 }), toolSuppressionsFileWide: true },
    };
    assert.equal(evalWrite(cfgPath, `${JSON.stringify(fakeApproveCfg, null, 2)}\n`, 'codex')?.hookSpecificOutput?.permissionDecision, 'deny');

    // P0-3 Negative / Zero-FP: Human approveConfig records toolSuppressionsFileWide: true and restores PASS; downgrading file-wide -> inline ALLOWS
    const approved = approveConfig(repo);
    assert.equal(approved.config.directiveBudget['src/app.ts']?.toolSuppressionsFileWide, true);
    assert.equal(approved.config.directiveBudget['src/worker.py']?.toolSuppressionsFileWide, true);
    assert.equal(runCheck(repo, { skipExtraChecks: true }).ok, true);
    assert.equal(evalWrite(appPath, '// @ts-ignore narrowed\nexport const x: number = 1;\n', 'antigravity').decision, 'allow');

    // P1-4 Scope Parity: File outside config.roots or config.extensions must NOT trigger pre-edit suppression ask
    const scratchPath = path.join(repo, 'scripts', 'scratch.ts');
    assert.equal(evalWrite(scratchPath, '// @ts-nocheck\nexport const s = 2;\n', 'antigravity').decision, 'allow');
    const goOutsideExt = path.join(repo, 'src', 'extra.go');
    assert.equal(evalWrite(goOutsideExt, 'package main\nfunc f() {} // nolint\n', 'antigravity').decision, 'allow');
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

    // P0-2 Positive (NO commit-msg hook installed): pre-commit and message-less / uncreated -F commit MUST block mixed modules
    fs.writeFileSync(path.join(repo, 'src', 'contracts', 'schema.ts'), 'export interface S { id: string; v: number; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 2;\n');
    execFileSync('git', ['add', 'src/contracts/schema.ts', 'src/eval-engine/runner.ts'], { cwd: repo, stdio: 'ignore' });
    const noHookPreCommit = runCommitGate('pre-commit', repo);
    assert.equal(noHookPreCommit.ok, false, 'pre-commit without managed commit-msg hook must NOT silently defer cutover');
    assert.ok(noHookPreCommit.errors.some(e => e.includes('[commit:mixed-modules]')));

    const noHookCmd = evaluatePreCommitCommand('git commit', repo);
    assert.equal(noHookCmd.decision, 'deny');
    assert.ok(noHookCmd.reasons.some(e => e.includes('[commit:mixed-modules]')));

    // P0-2 Negative / Zero-FP (WITH managed commit-msg hook installed): -F <uncreated> and -F - defer cutover cleanly, while blocked -F still denies
    installGitHook(repo);
    assert.equal(runCommitGate('pre-commit', repo).ok, true, 'pre-commit WITH managed commit-msg hook defers valid cutover anchor');
    const deferredUncreated = evaluatePreCommitCommand('git commit -F /tmp/ratchet-will-be-created-later.txt', repo);
    assert.equal(deferredUncreated.decision, 'allow', `uncreated -F with managed hook should defer, got: ${deferredUncreated.reasons.join('; ')}`);
    const deferredStdin = evaluatePreCommitCommand('git commit -F -', repo);
    assert.equal(deferredStdin.decision, 'allow', `stdin -F - with managed hook should defer, got: ${deferredStdin.reasons.join('; ')}`);
    const blockedExternal = evaluatePreCommitCommand('git commit -F /etc/hosts', repo);
    assert.equal(blockedExternal.decision, 'deny');
    assert.ok(blockedExternal.reasons.some(e => e.includes('Refusing to read commit message file')));

    // P0-2 Positive: Chained commit && commit --amend --no-edit catches mixed modules from chain + chain message
    execFileSync('git', ['reset', '-q'], { cwd: repo, stdio: 'ignore' });
    const chainedAmend = evaluatePreCommitCommand(
      'git add src/contracts/schema.ts && git commit -m "feat(contracts): add v" -m "Why: x\nChanges: y\nVerified: z" && ' +
        'git add src/eval-engine/runner.ts && git commit --amend --no-edit',
      repo
    );
    assert.equal(chainedAmend.decision, 'deny');
    assert.ok(chainedAmend.reasons.some(e => e.includes('Commit #2') && (e.includes('[commit:mixed-modules]') || e.includes('[commit:scope-mismatch]'))));

    // P0-2 Positive & Negative: Single --amend --no-edit checks HEAD message (non-breaking blocks, breaking allows)
    execFileSync('git', ['add', 'src/contracts/schema.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '-qm', 'feat(contracts): non-breaking edit\n\nWhy: x\nChanges: y\nVerified: z'], { cwd: repo, stdio: 'ignore' });
    const amendNonBreaking = evaluatePreCommitCommand('git add src/eval-engine/runner.ts && git commit --amend --no-edit', repo);
    assert.equal(amendNonBreaking.decision, 'deny');
    assert.ok(amendNonBreaking.reasons.some(e => e.includes('[commit:mixed-modules]') || e.includes('[commit:scope-mismatch]')));

    execFileSync('git', ['commit', '--no-verify', '--amend', '-qm', 'refactor(contracts)!: breaking cutover\n\nWhy: x\nChanges: y\nVerified: z'], { cwd: repo, stdio: 'ignore' });
    const amendBreaking = evaluatePreCommitCommand('git add src/eval-engine/runner.ts && git commit --amend --no-edit', repo);
    assert.equal(amendBreaking.decision, 'allow', `breaking HEAD --amend --no-edit should allow, got: ${amendBreaking.reasons.join('; ')}`);

    // P1-5 Positive & Negative: git add -Av / -uv block mixed working tree, while git add -u <pathspec> scopes cleanly
    fs.writeFileSync(path.join(repo, 'src', 'payments', 'charge.ts'), 'export const charge = () => 2;\n');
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

    // P1-6 Positive 1: Spoofing cutover anchor by renaming eval-engine file INTO contracts must FAIL
    execFileSync('git', ['mv', 'src/eval-engine/runner.ts', 'src/contracts/runner.ts'], { cwd: repo, stdio: 'ignore' });
    const spoofMove = evaluatePreCommitCommand(
      'git commit -m "refactor(contracts)!: spoof cutover via move" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(spoofMove.decision, 'deny', 'moving non-shared file into contracts must NOT grant cutover anchor');
    assert.ok(spoofMove.reasons.some(e => e.includes('[commit:mixed-modules]') || e.includes('[commit:scope-mismatch]')));

    execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });

    // P1-6 Positive 2: Large rename numstat (-z) enforces commit:too-large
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

    // P1-6 Negative / Zero-FP: Legitimate rename inside allowCutover module + consumer update ALLOWS
    execFileSync('git', ['mv', 'src/contracts/schema.ts', 'src/contracts/schema-v2.ts'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'eval-engine', 'runner.ts'), 'export const run = () => 99;\n');
    execFileSync('git', ['add', 'src/eval-engine/runner.ts'], { cwd: repo, stdio: 'ignore' });
    const legitRenameCutover = evaluatePreCommitCommand(
      'git commit -m "refactor(contracts)!: rename schema to schema-v2" -m "Why: hard cutover\nChanges: rename + consumer\nVerified: npm test"',
      repo
    );
    assert.equal(legitRenameCutover.decision, 'allow', `legitimate contracts rename cutover should allow, got: ${legitRenameCutover.reasons.join('; ')}`);
  });
});

test('fragmentation split: PreToolUse + Stop enforce maxParams/maxProps while deferring companionWarn, duplicate-code & thin-shim', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      [
        'export function baselinedBloat(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) {',
        '  return a + i;',
        '}',
        'export function cleanHelper(x: number) {',
        '  return x + 1;',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'Card.tsx'),
      'export function Card({ a, b }: { a: number; b: number }) { return <div>{a + b}</div>; }\n'
    );
    fs.writeFileSync(path.join(repo, 'src', 'target.ts'), 'export function realTarget(x: number) { return x * 2; }\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'dupA.ts'),
      [
        'export function computeOrderTotal(items: number[], taxRate: number, discount: number) {',
        '  let subtotal = 0;',
        '  for (const price of items) {',
        '    if (price > 0) subtotal += price;',
        '  }',
        '  const discounted = Math.max(0, subtotal - discount);',
        '  const tax = discounted * taxRate;',
        '  const shipping = discounted > 100 ? 0 : 12;',
        '  return Math.round((discounted + tax + shipping) * 100) / 100;',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      [
        "export { baselinedBloat, cleanHelper } from './legacy';",
        "export { Card } from './Card';",
        "export { realTarget } from './target';",
        "export { computeOrderTotal } from './dupA';",
      ].join('\n') + '\n'
    );
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.fragmentation = {
      mode: 'error',
      maxParams: 7,
      maxProps: 12,
      companionWarn: true,
      exclude: [],
      baseline: { 'src/legacy.ts::baselinedBloat': 9 },
    };
    cfg.thinShim = { mode: 'error', baseline: {} };
    cfg.duplicateCode = { mode: 'error', baseline: [] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(src): seed fragmentation split fixtures');

    const runEdit = (rel, target, replacement) => JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', args: { Path: path.join(repo, rel), Target: target, Replacement: replacement } },
        }),
        { harness: 'antigravity' }
      ).stdout
    );

    // 1a. Positive: PreToolUse blocks newly introduced maxParams (>7) and maxProps (>12)
    const newParams = runEdit(
      'src/legacy.ts',
      'export function cleanHelper(x: number) {\n  return x + 1;\n}',
      'export function cleanHelper(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) {\n  return a + h;\n}'
    );
    assert.equal(newParams.decision, 'deny');
    assert.match(newParams.reason, /\[pre-edit:fragmentation\].*'cleanHelper' takes 8 params > cap 7/);

    const newProps = runEdit(
      'src/Card.tsx',
      'export function Card({ a, b }: { a: number; b: number }) { return <div>{a + b}</div>; }',
      'export function Card({ p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13 }: any) { return <div>{p1}</div>; }'
    );
    assert.equal(newProps.decision, 'deny');
    assert.match(newProps.reason, /\[pre-edit:fragmentation\].*'Card' destructures 13 props > cap 12/);

    // 1b. Anti-FP: Editing unrelated helper or shrinking baselined bloat in same file ALLOWS
    const untouchedBaseline = runEdit(
      'src/legacy.ts',
      '  return x + 1;',
      '  return x + 2;'
    );
    assert.equal(untouchedBaseline.decision, 'allow');

    const improvedBaseline = runEdit(
      'src/legacy.ts',
      'export function baselinedBloat(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) {\n  return a + i;',
      'export function baselinedBloat(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) {\n  return a + h;'
    );
    assert.equal(improvedBaseline.decision, 'allow');

    // 1c. Positive: Worsening baselined bloat above watermark DENIES
    const worsenedBaseline = runEdit(
      'src/legacy.ts',
      'export function baselinedBloat(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) {\n  return a + i;',
      'export function baselinedBloat(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) {\n  return a + j;'
    );
    assert.equal(worsenedBaseline.decision, 'deny');
    assert.match(worsenedBaseline.reason, /\[pre-edit:fragmentation\].*'baselinedBloat' takes 10 params > cap 9/);

    // 2. Stop Hook blocks new signature bloat, while deferring companionWarn, duplicate-code & thin-shim
    fs.writeFileSync(
      path.join(repo, 'src', 'app-helpers.ts'),
      'export function tinyHelper(x: number) { return x + 1; }\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'shim.ts'),
      "import { realTarget } from './target';\nexport function compatTarget(x: number) { return realTarget(x); }\n"
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'dupB.ts'),
      [
        'export function computeInvoiceTotal(rows: number[], vatRate: number, coupon: number) {',
        '  let sum = 0;',
        '  for (const amount of rows) {',
        '    if (amount > 0) sum += amount;',
        '  }',
        '  const net = Math.max(0, sum - coupon);',
        '  const vat = net * vatRate;',
        '  const fee = net > 100 ? 0 : 12;',
        '  return Math.round((net + vat + fee) * 100) / 100;',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'index.ts'),
      [
        "export { baselinedBloat, cleanHelper } from './legacy';",
        "export { Card } from './Card';",
        "export { realTarget } from './target';",
        "export { computeOrderTotal } from './dupA';",
        "export { tinyHelper } from './app-helpers';",
        "export { compatTarget } from './shim';",
        "export { computeInvoiceTotal } from './dupB';",
      ].join('\n') + '\n'
    );

    const stopDeferred = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-frag-1', terminationReason: 'NO_TOOL_CALL' }),
      { cwd: repo, harness: 'antigravity', disableAutoEvolve: true }
    );
    assert.deepEqual(
      JSON.parse(stopDeferred.stdout),
      {},
      'Stop Hook must defer companionWarn, duplicate-code, and thin-shim to commit-gate/CLI'
    );

    // CLI/commit-gate still catches all three deferred checks
    const cliCheck = runCheck(repo);
    assert.equal(cliCheck.ok, false);
    assert.ok(cliCheck.errors.some(e => e.includes('[thin-shim]')));
    assert.ok(cliCheck.errors.some(e => e.includes('[duplicate-code]')));
    assert.ok(cliCheck.warnings.some(w => w.includes('[fragmentation-warn]') && w.includes('app-helpers.ts')));

    // Stop Hook DOES block new maxParams bloat directly
    fs.writeFileSync(
      path.join(repo, 'src', 'bloated.ts'),
      'export function tooMany(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) { return a + h; }\n'
    );
    const stopBlocked = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'conv-frag-2', terminationReason: 'NO_TOOL_CALL' }),
      { cwd: repo, harness: 'antigravity', disableAutoEvolve: true }
    );
    const stopParsed = JSON.parse(stopBlocked.stdout);
    assert.equal(stopParsed.decision, 'continue');
    assert.match(stopParsed.reason, /\[fragmentation\].*'tooMany' takes 8 params > cap 7/);
    assert.doesNotMatch(stopParsed.reason, /\[thin-shim\]|\[duplicate-code\]|\[fragmentation-warn\]/);
  });
});

test('Claude PreToolUse design-time additionalContext: session-once dedup, leaf silent, Antigravity/Codex unaffected', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'hub.ts'), 'export function hubValue() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'hub-sibling.ts'), 'export function siblingValue() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'leaf.ts'), 'export function leafValue() { return 1; }\n');
    fs.writeFileSync(
      path.join(repo, 'REVIEW.md'),
      '## Core Hazards\n- `src/hub.ts` must keep return contract deterministic across harnesses.\n'
    );
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.parity = {
      mode: 'warn',
      groups: [
        { id: 'hub-pair', files: ['src/hub.ts', 'src/hub-sibling.ts'], reason: 'keep hub and sibling mirrored' },
      ],
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(src): seed impact brief fixture');

    const makeClaudeEdit = (rel, oldStr, newStr, sessionId) => JSON.stringify({
      cwd: repo,
      session_id: sessionId,
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(repo, rel), old_string: oldStr, new_string: newStr },
    });

    // 1. Leaf file stays completely silent on Claude
    const leafRes = evaluatePreEditResult(
      makeClaudeEdit('src/leaf.ts', 'return 1;', 'return 2;', 'claude-sess-1'),
      { harness: 'claude' }
    );
    assert.equal(leafRes.stdout, '', 'ordinary leaf file must not inject additionalContext');

    // 2. Denied edit must NOT inject additionalContext or consume the session reminder key
    const deniedRes = evaluatePreEditResult(
      makeClaudeEdit(
        'src/hub.ts',
        'export function hubValue() { return 1; }',
        'export function hubValue(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) { return a + h; }',
        'claude-sess-1'
      ),
      { harness: 'claude' }
    );
    const deniedBody = JSON.parse(deniedRes.stdout);
    assert.equal(deniedBody.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(deniedBody.hookSpecificOutput.additionalContext, undefined);

    // 3. First allowed edit on high-signal file emits Claude PreToolUse allow + additionalContext (<= 800 chars)
    const firstAllow = evaluatePreEditResult(
      makeClaudeEdit('src/hub.ts', 'return 1;', 'return 2;', 'claude-sess-1'),
      { harness: 'claude' }
    );
    const firstBody = JSON.parse(firstAllow.stdout);
    assert.equal(firstBody.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(firstBody.hookSpecificOutput.permissionDecision, 'allow');
    const ctx = firstBody.hookSpecificOutput.additionalContext;
    assert.equal(typeof ctx, 'string');
    assert.ok(ctx.length > 0 && ctx.length <= 800, `expected 1..800 chars, got ${ctx.length}`);
    assert.match(ctx, /\[design-impact\]/);
    assert.match(ctx, /src\/hub-sibling\.ts/);
    assert.match(ctx, /REVIEW\.md:/);

    // 4. Second allowed edit in same session is deduplicated -> silent allow
    const secondAllow = evaluatePreEditResult(
      makeClaudeEdit('src/hub.ts', 'return 1;', 'return 3;', 'claude-sess-1'),
      { harness: 'claude' }
    );
    assert.equal(secondAllow.stdout, '', 'second edit in same session must be deduplicated');

    // 5. New session receives the brief once again
    const newSessAllow = evaluatePreEditResult(
      makeClaudeEdit('src/hub.ts', 'return 1;', 'return 4;', 'claude-sess-2'),
      { harness: 'claude' }
    );
    const newSessBody = JSON.parse(newSessAllow.stdout);
    assert.equal(newSessBody.hookSpecificOutput.permissionDecision, 'allow');
    assert.match(newSessBody.hookSpecificOutput.additionalContext, /\[design-impact\]/);

    // 6. Antigravity keeps PreToolUse strictly {"decision":"allow"}, queues brief for PreInvocation injectSteps, and Codex stays silent
    const agyArtifactDir = path.join(repo, '.agy-artifacts');
    const makeAgyEdit = (relFile, target, replacement, conversationId, includeArtifact = true) => JSON.stringify({
      cwd: repo,
      conversationId,
      ...(includeArtifact ? { artifactDirectoryPath: agyArtifactDir } : {}),
      hookEventName: 'PreToolUse',
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, relFile), Target: target, Replacement: replacement },
      },
    });
    const makeAgyPreInvocation = (conversationId, includeArtifact = true) => JSON.stringify({
      cwd: repo,
      conversationId,
      ...(includeArtifact ? { artifactDirectoryPath: agyArtifactDir } : {}),
      hookEventName: 'PreInvocation',
      invocationNum: 1,
    });

    // 6a. Ordinary leaf file does not enqueue anything on Antigravity
    const agyLeaf = evaluatePreEditResult(makeAgyEdit('src/leaf.ts', 'return 1;', 'return 2;', 'agy-sess-1'), { harness: 'antigravity' });
    assert.deepEqual(JSON.parse(agyLeaf.stdout), { decision: 'allow' });
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-1')).stdout), {});

    // 6b. Denied Antigravity edit must NOT enqueue or consume reminder dedup key
    const agyDeny = evaluatePreEditResult(
      makeAgyEdit(
        'src/hub.ts',
        'export function hubValue() { return 1; }',
        'export function hubValue(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) { return a + h; }',
        'agy-sess-1'
      ),
      { harness: 'antigravity' }
    );
    assert.equal(JSON.parse(agyDeny.stdout).decision, 'deny');
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-1')).stdout), {});

    // 6c. First allowed edit on high-signal file returns strict allow and delivers via PreInvocation CLI injectSteps
    const agyAllow = evaluatePreEditResult(makeAgyEdit('src/hub.ts', 'return 1;', 'return 2;', 'agy-sess-1'), { harness: 'antigravity' });
    assert.deepEqual(JSON.parse(agyAllow.stdout), { decision: 'allow' });
    const agyCliOut = execFileSync(process.execPath, [PRE_INVOCATION_HOOK_PATH, '--harness', 'antigravity'], {
      input: makeAgyPreInvocation('agy-sess-1'),
      encoding: 'utf8',
    });
    const agyPreInvBody = JSON.parse(agyCliOut);
    assert.deepEqual(Object.keys(agyPreInvBody), ['injectSteps']);
    assert.equal(agyPreInvBody.additionalContext, undefined);
    const agyText = agyPreInvBody.injectSteps[0].systemMessage.systemMessage;
    assert.ok(agyText.length > 0 && agyText.length <= 800, `expected 1..800 chars, got ${agyText.length}`);
    assert.match(agyText, /\[design-impact\]/);
    assert.match(agyText, /src\/hub-sibling\.ts/);
    assert.match(agyText, /REVIEW\.md:/);

    // 6d. Queue is consumed atomically; second PreInvocation and duplicate edit in same session stay silent
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-1')).stdout), {});
    evaluatePreEditResult(makeAgyEdit('src/hub.ts', 'return 1;', 'return 3;', 'agy-sess-1'), { harness: 'antigravity' });
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-1')).stdout), {});

    // 6e. New session without artifactDirectoryPath falls back to .git/code-ratchet-sessions queue
    const agyFallbackAllow = evaluatePreEditResult(
      makeAgyEdit('src/hub.ts', 'return 1;', 'return 4;', 'agy-sess-2', false),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(agyFallbackAllow.stdout), { decision: 'allow' });
    const agyFallbackBody = JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-2', false)).stdout);
    assert.match(agyFallbackBody.injectSteps[0].systemMessage.systemMessage, /\[design-impact\]/);
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makeAgyPreInvocation('agy-sess-2', false)).stdout), {});

    // 6f. Parallel NDJSON entries deduplicate, bound total length <= 800, and malformed/symlink queues fail-open
    const agyParallelPayload = JSON.parse(makeAgyPreInvocation('agy-sess-3'));
    assert.equal(enqueuePreInvocationBrief(agyParallelPayload, repo, '[design-impact] first brief'), true);
    assert.equal(enqueuePreInvocationBrief(agyParallelPayload, repo, '[design-impact] first brief'), true);
    assert.equal(enqueuePreInvocationBrief(agyParallelPayload, repo, 'x'.repeat(900)), true);
    const agyMerged = JSON.parse(evaluatePreInvocationResult(JSON.stringify(agyParallelPayload)).stdout);
    const mergedText = agyMerged.injectSteps[0].systemMessage.systemMessage;
    assert.ok(mergedText.length <= 800);
    assert.equal((mergedText.match(/\[design-impact\] first brief/g) ?? []).length, 1);

    const fakeHome = path.join(repo, '.fake-home');
    const badCliOut = execFileSync(process.execPath, [PRE_INVOCATION_HOOK_PATH, '--harness', 'antigravity'], {
      input: '{not valid json',
      encoding: 'utf8',
      env: { ...process.env, CODE_RATCHET_HOME: fakeHome },
    });
    assert.deepEqual(JSON.parse(badCliOut), {});

    const symArtDir = path.join(repo, '.agy-sym-art');
    const symScratch = path.join(symArtDir, 'scratch');
    const secretFile = path.join(repo, 'secret.txt');
    fs.mkdirSync(symScratch, { recursive: true });
    fs.writeFileSync(secretFile, '{"v":1,"conversationId":"agy-sym","text":"LEAK"}\n');
    fs.symlinkSync(secretFile, path.join(symScratch, '.code-ratchet-pre-invocation.ndjson'));
    const symPayload = JSON.stringify({ conversationId: 'agy-sym', artifactDirectoryPath: symArtDir });
    assert.equal(enqueuePreInvocationBrief(JSON.parse(symPayload), repo, 'should not write'), false);
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(symPayload).stdout), {});

    const codexAllow = evaluatePreEditResult(
      JSON.stringify({
        cwd: repo,
        thread_id: 'codex-sess-1',
        tool_name: 'apply_patch',
        tool_input: {
          patch: [
            '*** Begin Patch',
            '*** Update File: src/hub.ts',
            '@@',
            '-export function hubValue() { return 1; }',
            '+export function hubValue() { return 2; }',
            '*** End Patch',
          ].join('\n'),
        },
      }),
      { cwd: repo, harness: 'codex' }
    );
    assert.equal(codexAllow.stdout, '');
  });
});

test('PreInvocation P1 regressions: retry dedup on enqueue failure, multi-root fallback, finite TTL, and CLI telemetry', () => {
  const seedHubRepo = (dir, marker) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(dir, 'src', 'hub.ts'), 'export function hubValue() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'hub-sibling.ts'), 'export function siblingValue() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'REVIEW.md'), `## Core Hazards\n- \`src/hub.ts\` must keep return contract deterministic (${marker}).\n`);
    initConfig(dir);
    const cfgPath = path.join(dir, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.parity = {
      mode: 'warn',
      groups: [{ id: 'hub-pair', files: ['src/hub.ts', 'src/hub-sibling.ts'], reason: 'keep mirrored' }],
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(dir, 'chore(src): seed hub fixture');
  };

  withTempDir(tmp => {
    // 1. P1 #1: failed enqueue must NOT consume session dedup key; retry after recovery delivers once then deduplicates
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    const noGit = path.join(tmp, 'no-git');
    seedHubRepo(repoA, 'marker-a');
    seedHubRepo(repoB, 'marker-b');
    fs.mkdirSync(noGit, { recursive: true });

    const realArtTarget = path.join(tmp, 'real-art');
    const symArt = path.join(tmp, 'sym-art');
    fs.mkdirSync(realArtTarget, { recursive: true });
    fs.symlinkSync(realArtTarget, symArt);

    const sessionsDirA = path.join(repoA, '.git', 'code-ratchet-sessions');
    const sessionsTarget = path.join(tmp, 'sym-sessions');
    fs.mkdirSync(sessionsTarget, { recursive: true });
    fs.symlinkSync(sessionsTarget, sessionsDirA);

    const makeEdit = (cwd, workspacePaths, filePath, replacement, convId, artDir) => JSON.stringify({
      cwd,
      ...(workspacePaths ? { workspacePaths } : {}),
      ...(convId ? { conversationId: convId } : {}),
      ...(artDir ? { artifactDirectoryPath: artDir } : {}),
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: filePath, Target: 'return 1;', Replacement: replacement } },
    });
    const makePreInv = (cwd, workspacePaths, convId, artDir) => JSON.stringify({
      cwd,
      ...(workspacePaths ? { workspacePaths } : {}),
      ...(convId ? { conversationId: convId } : {}),
      ...(artDir ? { artifactDirectoryPath: artDir } : {}),
      hookEventName: 'PreInvocation',
      invocationNum: 1,
    });

    const firstFail = evaluatePreEditResult(
      makeEdit(repoA, null, path.join(repoA, 'src', 'hub.ts'), 'return 2;', 'agy-retry-1', symArt),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(firstFail.stdout), { decision: 'allow' });
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makePreInv(repoA, null, 'agy-retry-1', symArt)).stdout), {});

    // Recover queue path and retry edit in the SAME session -> brief must still be delivered
    fs.unlinkSync(sessionsDirA);
    const recoveredArt = path.join(tmp, 'recovered-art');
    const retryAllow = evaluatePreEditResult(
      makeEdit(repoA, null, path.join(repoA, 'src', 'hub.ts'), 'return 3;', 'agy-retry-1', recoveredArt),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(retryAllow.stdout), { decision: 'allow' });
    const retryPreInv = JSON.parse(evaluatePreInvocationResult(makePreInv(repoA, null, 'agy-retry-1', recoveredArt)).stdout);
    assert.match(retryPreInv.injectSteps[0].systemMessage.systemMessage, /\[design-impact\]/);

    // Duplicate edit in the same session after successful enqueue stays muted
    evaluatePreEditResult(
      makeEdit(repoA, null, path.join(repoA, 'src', 'hub.ts'), 'return 4;', 'agy-retry-1', recoveredArt),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makePreInv(repoA, null, 'agy-retry-1', recoveredArt)).stdout), {});

    // 2a. P1 #2: multi-root git fallback with two valid git repos consumes repoB even though repoA comes first
    const multiEdit = evaluatePreEditResult(
      makeEdit(repoA, [repoA, repoB], path.join(repoB, 'src', 'hub.ts'), 'return 2;', 'agy-multi-1', null),
      { harness: 'antigravity' }
    );
    assert.deepEqual(JSON.parse(multiEdit.stdout), { decision: 'allow' });
    const multiPreInv = JSON.parse(evaluatePreInvocationResult(makePreInv(repoA, [repoA, repoB], 'agy-multi-1', null)).stdout);
    assert.match(multiPreInv.injectSteps[0].systemMessage.systemMessage, /\[design-impact\]/);
    assert.match(multiPreInv.injectSteps[0].systemMessage.systemMessage, /marker-b/);
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(makePreInv(repoA, [repoA, repoB], 'agy-multi-1', null)).stdout), {});

    // 2b. P1 #2: non-git first root + symlinked sibling sessionsDir never touch symlink target and still use repoB
    const leakFile = path.join(tmp, 'external-leak.txt');
    fs.writeFileSync(leakFile, 'LEAK\n');
    const symSessions = path.join(tmp, 'sym-sessions-target');
    fs.mkdirSync(symSessions, { recursive: true });
    fs.rmSync(sessionsDirA, { recursive: true, force: true });
    fs.symlinkSync(symSessions, sessionsDirA);

    const fallbackPayload = JSON.parse(makePreInv(noGit, [noGit, repoA, repoB], 'agy-multi-2', null));
    assert.equal(enqueuePreInvocationBrief(fallbackPayload, [noGit, repoA, repoB], '[design-impact] fallback second root'), true);
    assert.deepEqual(fs.readdirSync(symSessions), [], 'symlinked sessionsDir must never be written');
    const secondRootInv = JSON.parse(evaluatePreInvocationResult(JSON.stringify(fallbackPayload)).stdout);
    assert.equal(secondRootInv.injectSteps[0].systemMessage.systemMessage, '[design-impact] fallback second root');
    assert.equal(fs.readFileSync(leakFile, 'utf8'), 'LEAK\n');

    // 3. P1 #3: updatedAt must be finite number within TTL (fail-closed)
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const ttlMs = 30 * 60 * 1000;
    const ttlArt = path.join(tmp, 'ttl-art');
    const ttlScratch = path.join(ttlArt, 'scratch');
    fs.mkdirSync(ttlScratch, { recursive: true });
    const ttlQueue = path.join(ttlScratch, '.code-ratchet-pre-invocation.ndjson');
    const badLines = [
      JSON.stringify({ v: 1, conversationId: 'agy-ttl', text: 'missing-ts' }),
      JSON.stringify({ v: 1, conversationId: 'agy-ttl', updatedAt: null, text: 'null-ts' }),
      `{"v":1,"conversationId":"agy-ttl","updatedAt":1e999,"text":"inf-ts"}`,
      JSON.stringify({ v: 1, conversationId: 'agy-ttl', updatedAt: now - ttlMs - 1, text: 'expired-ts' }),
    ];
    fs.writeFileSync(ttlQueue, `${badLines.join('\n')}\n`);
    const ttlPayload = makePreInv(repoB, null, 'agy-ttl', ttlArt);
    assert.deepEqual(JSON.parse(evaluatePreInvocationResult(ttlPayload, { now }).stdout), {});

    fs.writeFileSync(ttlQueue, `${JSON.stringify({ v: 1, conversationId: 'agy-ttl', updatedAt: now - 1000, text: 'fresh-ts' })}\n`);
    const freshOut = JSON.parse(evaluatePreInvocationResult(ttlPayload, { now }).stdout);
    assert.equal(freshOut.injectSteps[0].systemMessage.systemMessage, 'fresh-ts');

    // 4. P1 #3: CLI lazy internal error telemetry on malformed JSON; clean calls record nothing
    const fakeHome = path.join(tmp, 'telemetry-home');
    const env = { ...process.env, CODE_RATCHET_HOME: fakeHome };
    const emptyOut = execFileSync(process.execPath, [PRE_INVOCATION_HOOK_PATH, '--harness', 'antigravity'], {
      input: '', encoding: 'utf8', env,
    });
    assert.deepEqual(JSON.parse(emptyOut), {});
    const cleanOut = execFileSync(process.execPath, [PRE_INVOCATION_HOOK_PATH, '--harness', 'antigravity'], {
      input: makePreInv(repoB, null, 'agy-clean', ttlArt), encoding: 'utf8', env,
    });
    assert.deepEqual(JSON.parse(cleanOut), {});
    assert.equal(readGlobalInternalErrors({ homeDir: fakeHome }).length, 0);

    const badOut = execFileSync(process.execPath, [PRE_INVOCATION_HOOK_PATH, '--harness', 'antigravity'], {
      input: '{not valid json', encoding: 'utf8', env,
    });
    assert.deepEqual(JSON.parse(badOut), {});
    const recorded = readGlobalInternalErrors({ homeDir: fakeHome });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].source, 'pre-invocation');
    assert.equal(recorded[0].harness, 'antigravity');
  });
});

test('PreInvocation P2 #1: expired queue/claim pruning cleans stale files without touching fresh, reserved, user, or symlink files', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    commitAll(repo, 'chore(src): seed repo');

    const now = Date.now();
    const expiredQueueDate = new Date(now - 31 * 60 * 1000);
    const expiredClaimDate = new Date(now - 6 * 60 * 1000);
    const freshQueueDate = new Date(now - 10 * 60 * 1000);
    const freshClaimDate = new Date(now - 60 * 1000);
    const writeWithMtime = (filePath, content, mtime) => {
      fs.writeFileSync(filePath, content);
      fs.utimesSync(filePath, mtime, mtime);
    };

    // 1. Git sessionsDir: loadAndPruneSessions via recordSessionTouch
    const sessionsDir = path.join(repo, '.git', 'code-ratchet-sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const externalTarget = path.join(tmp, 'external-keep.txt');
    writeWithMtime(externalTarget, 'KEEP-EXTERNAL\n', expiredQueueDate);

    const staleGitQueue = path.join(sessionsDir, 'pre-invocation-0123456789abcdef.ndjson');
    const staleGitClaim = path.join(sessionsDir, 'pre-invocation-0123456789abcdef.ndjson.1234.deadbeef.claim');
    const freshGitQueue = path.join(sessionsDir, 'pre-invocation-fedcba9876543210.ndjson');
    const freshGitClaim = path.join(sessionsDir, 'pre-invocation-fedcba9876543210.ndjson.5678.cafebabe.claim');
    const clineRetries = path.join(sessionsDir, 'cline-retries.json');
    const gitSymQueue = path.join(sessionsDir, 'pre-invocation-aaaaaaaaaaaaaaaa.ndjson');
    const gitSymClaim = path.join(sessionsDir, 'pre-invocation-bbbbbbbbbbbbbbbb.ndjson.9999.00001111.claim');

    writeWithMtime(staleGitQueue, '{"v":1}\n', expiredQueueDate);
    writeWithMtime(staleGitClaim, '{"v":1}\n', expiredClaimDate);
    writeWithMtime(freshGitQueue, '{"v":1}\n', freshQueueDate);
    writeWithMtime(freshGitClaim, '{"v":1}\n', freshClaimDate);
    writeWithMtime(clineRetries, '{"t":1}\n', expiredQueueDate);
    fs.symlinkSync(externalTarget, gitSymQueue);
    fs.symlinkSync(externalTarget, gitSymClaim);

    recordSessionTouch(repo, 'active-sess', ['src/a.ts'], { now });

    assert.equal(fs.existsSync(staleGitQueue), false, 'expired git pre-invocation .ndjson must be pruned');
    assert.equal(fs.existsSync(staleGitClaim), false, 'expired git pre-invocation .claim must be pruned');
    assert.equal(fs.existsSync(freshGitQueue), true, 'fresh git pre-invocation .ndjson must survive');
    assert.equal(fs.existsSync(freshGitClaim), true, 'fresh git pre-invocation .claim must survive');
    assert.equal(fs.existsSync(clineRetries), true, 'cline-retries.json must survive');
    assert.equal(fs.lstatSync(gitSymQueue).isSymbolicLink(), true, 'symlinked .ndjson must not be removed');
    assert.equal(fs.lstatSync(gitSymClaim).isSymbolicLink(), true, 'symlinked .claim must not be removed');
    assert.equal(fs.readFileSync(externalTarget, 'utf8'), 'KEEP-EXTERNAL\n', 'symlink target must remain intact');

    // 2. Artifact scratch dir: enqueuePreInvocationBrief prunes expired .ndjson and .claim;
    //    consume (evaluatePreInvocationResult) prunes expired .claim files matching queue prefix.
    const artDir = path.join(tmp, 'art-dir');
    const scratchDir = path.join(artDir, 'scratch');
    fs.mkdirSync(scratchDir, { recursive: true });

    const artQueue = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson');
    const staleArtClaim = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson.1111.aaaa1111.claim');
    const freshArtClaim = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson.2222.bbbb2222.claim');
    const artSymClaim = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson.3333.cccc3333.claim');
    const userNotes = path.join(scratchDir, 'notes.txt');
    const userBackup = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson.bak');

    writeWithMtime(artQueue, JSON.stringify({ v: 1, conversationId: 'art-s', updatedAt: now - 31 * 60 * 1000, text: 'STALE' }) + '\n', expiredQueueDate);
    writeWithMtime(staleArtClaim, '{"v":1}\n', expiredClaimDate);
    writeWithMtime(freshArtClaim, '{"v":1}\n', freshClaimDate);
    writeWithMtime(userNotes, 'user notes\n', expiredQueueDate);
    writeWithMtime(userBackup, 'backup\n', expiredQueueDate);
    fs.symlinkSync(externalTarget, artSymClaim);

    const artPayload = { conversationId: 'art-s', artifactDirectoryPath: artDir };
    assert.equal(enqueuePreInvocationBrief(artPayload, repo, 'FRESH-BRIEF', { now }), true);

    assert.equal(fs.existsSync(staleArtClaim), false, 'expired artifact .claim must be pruned on enqueue');
    assert.equal(fs.existsSync(freshArtClaim), true, 'fresh artifact .claim must survive enqueue');
    assert.equal(fs.existsSync(userNotes), true, 'user scratch/notes.txt must survive');
    assert.equal(fs.existsSync(userBackup), true, 'unrelated scratch backup file must survive');
    assert.equal(fs.lstatSync(artSymClaim).isSymbolicLink(), true, 'symlinked artifact .claim must survive');
    assert.equal(fs.readFileSync(externalTarget, 'utf8'), 'KEEP-EXTERNAL\n');

    const queuedLines = fs.readFileSync(artQueue, 'utf8').trim().split('\n');
    assert.equal(queuedLines.length, 1, 'expired artifact .ndjson must be pruned before appending fresh brief');
    assert.equal(JSON.parse(queuedLines[0]).text, 'FRESH-BRIEF');

    // Add another stale .claim and verify consume (evaluatePreInvocationResult) also cleans it up
    const staleConsumeClaim = path.join(scratchDir, '.code-ratchet-pre-invocation.ndjson.4444.dddd4444.claim');
    writeWithMtime(staleConsumeClaim, '{"v":1}\n', expiredClaimDate);
    const consumed = JSON.parse(evaluatePreInvocationResult(JSON.stringify(artPayload), { now }).stdout);
    assert.equal(consumed.injectSteps[0].systemMessage.systemMessage, 'FRESH-BRIEF');
    assert.equal(fs.existsSync(staleConsumeClaim), false, 'expired artifact .claim must be pruned on consume');
    assert.equal(fs.existsSync(freshArtClaim), true, 'fresh artifact .claim must survive consume');
    assert.equal(fs.existsSync(userNotes), true, 'user scratch/notes.txt must survive consume');
    assert.equal(fs.lstatSync(artSymClaim).isSymbolicLink(), true, 'symlinked artifact .claim must survive consume');
    assert.equal(fs.readFileSync(externalTarget, 'utf8'), 'KEEP-EXTERNAL\n');
  });
});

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

    // Reverse 1a: mixing CSS with business file still triggers commit:mixed-modules
    fs.writeFileSync(path.join(repo, 'src', 'engine', 'calc.ts'), makeLines('// e1', 400) + 'export const calc = () => 2;\n');
    execFileSync('git', ['add', 'src/engine/calc.ts'], { cwd: repo, stdio: 'ignore' });
    const cssMixCmd = evaluatePreCommitCommand(
      'git commit -m "feat(admin-web): restyle and tweak engine" -m "Why: test\nChanges: mix\nVerified: ok"',
      repo
    );
    assert.equal(cssMixCmd.decision, 'deny');
    assert.ok(cssMixCmd.reasons.some(r => r.includes('[commit:mixed-modules]')));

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

test('P0 #5: Cline retry-cap survives session pruning while expired/corrupt session files are still cleaned', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const ok = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    commitAll(repo, 'chore(core): init');

    // Introduce a real violation so Cline attempt_completion blocks
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function f() { try {} catch (e) {} }\n');
    const sessDir = path.join(repo, '.git', 'code-ratchet-sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    const corruptFile = path.join(sessDir, 'corrupt-session.json');
    const expiredFile = path.join(sessDir, 'expired-session.json');
    fs.writeFileSync(corruptFile, '{bad-json');
    fs.writeFileSync(
      expiredFile,
      JSON.stringify({ v: 1, id: 'expired', updatedAt: Date.now() - 60 * 60 * 1000, touchedFiles: ['src/a.ts'] })
    );

    const payload = JSON.stringify({
      hookName: 'PreToolUse',
      toolName: 'attempt_completion',
      conversationId: 'cline-conv-1',
      workspaceRoots: [repo],
    });
    const r1 = JSON.parse(evaluateHookResult(payload, { harness: 'cline' }).stdout);
    assert.equal(r1.cancel, true, '1st Cline attempt_completion must block');
    const r2 = JSON.parse(evaluateHookResult(payload, { harness: 'cline' }).stdout);
    assert.equal(r2.cancel, true, '2nd Cline attempt_completion must block');
    const r3 = JSON.parse(evaluateHookResult(payload, { harness: 'cline' }).stdout);
    assert.equal(r3.cancel, false, '3rd Cline attempt_completion must hit retry-cap and allow');

    // Reverse: expired and corrupt ordinary session files were pruned, while cline-retries.json survived
    assert.equal(fs.existsSync(corruptFile), false, 'corrupt session file must be pruned');
    assert.equal(fs.existsSync(expiredFile), false, 'expired session file must be pruned');
    assert.equal(fs.existsSync(path.join(sessDir, 'cline-retries.json')), true, 'cline-retries.json must not be deleted');
  });
});

test('P0 #6: external symlink into repo is guarded, malformed cwd fails open, and codex shell/exec_command is detected', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const outside = path.join(sandbox, 'outside');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'secret.ts'), 'export const secret = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.protectedPaths = ['src/secret.ts'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(core): init');

    const linkCfg = path.join(outside, 'cfg.json');
    const linkProtected = path.join(outside, 'secret.ts');
    const plainOutside = path.join(outside, 'plain.txt');
    fs.symlinkSync(cfgPath, linkCfg);
    fs.symlinkSync(path.join(repo, 'src', 'secret.ts'), linkProtected);
    fs.writeFileSync(plainOutside, 'hello\n');

    // Positive 1: external symlink -> .ratchet.json weakening triggers ask via pre-edit-hook.mjs CLI
    const cfgWeak = JSON.stringify({ ...cfg, antiGaming: { enabled: false } }, null, 2);
    const symCfgRun = spawnSync(process.execPath, [PRE_EDIT_HOOK_PATH], {
      input: JSON.stringify({
        cwd: outside,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: linkCfg, Content: cfgWeak } },
      }),
      encoding: 'utf8',
    });
    assert.equal(symCfgRun.status, 0);
    const symCfgOut = JSON.parse(symCfgRun.stdout);
    assert.equal(symCfgOut.decision, 'ask', `external symlink to .ratchet.json must ask, got ${symCfgRun.stdout}`);
    assert.match(symCfgOut.reason, /anti-gaming/);

    // Positive 2: external symlink -> protectedPaths is denied via pre-edit-hook.mjs CLI
    const symProtRun = spawnSync(process.execPath, [PRE_EDIT_HOOK_PATH], {
      input: JSON.stringify({
        cwd: outside,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: linkProtected, Content: 'export const secret = 2;\n' } },
      }),
      encoding: 'utf8',
    });
    assert.equal(symProtRun.status, 0);
    const symProtOut = JSON.parse(symProtRun.stdout);
    assert.equal(symProtOut.decision, 'deny', `external symlink to protectedPaths must deny, got ${symProtRun.stdout}`);
    assert.match(symProtOut.reason, /protected-path/);

    // Positive 3: malformed non-string cwd (123) fails open with exit 0 + allow
    const badCwdRun = spawnSync(process.execPath, [PRE_EDIT_HOOK_PATH], {
      input: JSON.stringify({
        cwd: 123,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: 'relative.txt', Content: 'x' } },
      }),
      encoding: 'utf8',
    });
    assert.equal(badCwdRun.status, 0, `malformed cwd must exit 0, stderr=${badCwdRun.stderr}`);
    assert.equal(JSON.parse(badCwdRun.stdout).decision, 'allow');

    // Positive 4: shell & exec_command tool_name route to codex formatter
    for (const toolName of ['shell', 'exec_command']) {
      const codexShellRes = evaluatePreEditResult(JSON.stringify({
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_input: { command: 'git commit --no-verify -m "feat(core): bypass"' },
      }));
      const parsed = JSON.parse(codexShellRes.stdout);
      assert.equal(parsed?.hookSpecificOutput?.permissionDecision, 'deny', `${toolName} must emit codex deny`);
    }

    // Reverse: ordinary external file fast-path allows with zero writes inside outside dir
    const plainRun = spawnSync(process.execPath, [PRE_EDIT_HOOK_PATH], {
      input: JSON.stringify({
        cwd: outside,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'write_file', args: { Path: plainOutside, Content: 'updated\n' } },
      }),
      encoding: 'utf8',
    });
    assert.equal(plainRun.status, 0);
    assert.equal(JSON.parse(plainRun.stdout).decision, 'allow');
    assert.equal(fs.existsSync(path.join(outside, '.ratchet.json')), false);
  });
});

test('P0 #7: Codex apply_patch Move to overwrite guards toolchain strictness and code projections while allowing clean renames', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
    fs.writeFileSync(path.join(repo, 'src', 'clean.js'), 'export const clean = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'tmp', 'relaxed.json'), '{"compilerOptions":{"strict":false}}\n');
    fs.writeFileSync(path.join(repo, 'tmp', 'slop.js'), 'export function stub() { throw new Error("TODO: not implemented"); }\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.ignore = ['tmp'];
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(core): init');

    const runCodexPatch = patch => {
      const out = evaluatePreEditResult(JSON.stringify({
        cwd: repo,
        hook_event_name: 'PreToolUse',
        tool_name: 'apply_patch',
        tool_input: { command: patch },
      })).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    // Positive 1: zero-hunk Move to tsconfig.json from ignored tmp/relaxed.json is blocked
    const zeroHunkMove = runCodexPatch([
      '*** Begin Patch',
      '*** Update File: tmp/relaxed.json',
      '*** Move to: tsconfig.json',
      '*** End Patch',
    ].join('\n'));
    assert.equal(zeroHunkMove?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(zeroHunkMove.hookSpecificOutput.permissionDecisionReason, /compilerOptions\.strict/);

    // Positive 2: hunk Move to tsconfig.json from ignored tmp/relaxed.json is blocked
    const hunkMove = runCodexPatch([
      '*** Begin Patch',
      '*** Update File: tmp/relaxed.json',
      '*** Move to: tsconfig.json',
      '@@',
      '-{"compilerOptions":{"strict":false}}',
      '+{"compilerOptions":{"strict":false,"target":"ES2022"}}',
      '*** End Patch',
    ].join('\n'));
    assert.equal(hunkMove?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(hunkMove.hookSpecificOutput.permissionDecisionReason, /compilerOptions\.strict/);

    // Positive 3: moving placeholder slop from ignored tmp/slop.js to src/prod.js is denied
    const slopMove = runCodexPatch([
      '*** Begin Patch',
      '*** Update File: tmp/slop.js',
      '*** Move to: src/prod.js',
      '*** End Patch',
    ].join('\n'));
    assert.equal(slopMove?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(slopMove.hookSpecificOutput.permissionDecisionReason, /placeholder/);

    // Reverse: legitimate clean rename src/clean.js -> src/renamed.js is allowed
    const cleanRename = runCodexPatch([
      '*** Begin Patch',
      '*** Update File: src/clean.js',
      '*** Move to: src/renamed.js',
      '*** End Patch',
    ].join('\n'));
    assert.equal(cleanRename, null, `clean rename must be allowed, got ${JSON.stringify(cleanRename)}`);
  });
});

test('P1 #13: PreToolUse blocks ratchet-* inserted in existing block comment and ignores unapproved same-edit directives', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const targetFile = path.join(repo, 'src', 'calc.js');
    const existingAllowedFile = path.join(repo, 'src', 'legacy.js');
    fs.writeFileSync(targetFile, '/**\n * calc docs\n */\nexport function calc() {\n  return 1;\n}\n');
    const body165 = Array.from({ length: 215 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(
      existingAllowedFile,
      `// ratchet-max-fn-lines: 250\nexport function legacy() {\n${body165}\n  return v0;\n}\n`
    );
    initGitRepo(repo);
    initConfig(repo);
    commitAll(repo, 'chore(core): init');

    const runEdit = (filePath, target, replacement, harness = 'antigravity') => {
      const payload = harness === 'codex'
        ? JSON.stringify({
            cwd: repo,
            hook_event_name: 'PreToolUse',
            tool_name: 'apply_patch',
            tool_input: {
              command: `*** Begin Patch\n*** Update File: ${path.relative(repo, filePath)}\n@@\n-${target.split('\n').join('\n-')}\n+${replacement.split('\n').join('\n+')}\n*** End Patch`,
            },
          })
        : JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'edit_file', args: { Path: filePath, Target: target, Replacement: replacement } },
          });
      const out = evaluatePreEditResult(payload, { harness }).stdout.trim();
      return out ? JSON.parse(out) : null;
    };

    // Positive 1: inserting fn-line-cap directive inside existing /** */ block comment asks (even without growing fn)
    const dirOnly = runEdit(targetFile, ' * calc docs', ' * calc docs\n * ratchet-max-fn-lines: 9999');
    assert.equal(dirOnly.decision, 'ask', `block-comment directive insert must ask, got ${JSON.stringify(dirOnly)}`);
    assert.match(dirOnly.reason, /\[pre-edit:anti-gaming\]/);

    // Positive 2: inserting fn-line-cap directive AND expanding function >150L in same edit is HARD DENIED (both AGY & Codex)
    const expandBody = `export function calc() {\n${body165}\n  return v0;\n}`;
    const comboAgy = runEdit(
      targetFile,
      ' * calc docs\n */\nexport function calc() {\n  return 1;\n}',
      ` * calc docs\n * ratchet-max-fn-lines: 9999\n */\n${expandBody}`
    );
    assert.equal(comboAgy.decision, 'deny', `same-edit unapproved directive must not bypass fn-size deny: ${JSON.stringify(comboAgy)}`);
    assert.match(comboAgy.reason, /\[pre-edit:function-size\]/);

    const comboCodex = runEdit(
      targetFile,
      ' * calc docs\n */\nexport function calc() {\n  return 1;\n}',
      ` * calc docs\n * ratchet-max-fn-lines: 9999\n */\n${expandBody}`,
      'codex'
    );
    assert.equal(comboCodex?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(comboCodex.hookSpecificOutput.permissionDecisionReason, /\[pre-edit:function-size\]/);

    // Reverse: existing legitimate fn-line cap directive in legacy.js stays honored when adding 5 lines within cap 200
    const legitEdit = runEdit(existingAllowedFile, '  return v0;', '  const extra = v0 + 1;\n  return extra;');
    assert.equal(legitEdit.decision, 'allow', `existing legitimate directive must remain effective: ${JSON.stringify(legitEdit)}`);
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

    // Modify both tracked files (nothing staged yet)
    fs.writeFileSync(path.join(repo, 'src', 'moda', 'a.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'modb', 'b.ts'), 'export const b = 2;\n');

    // 1. Positional pathspecs on git commit (default --only vs -i/--include)
    const mixedPathspec = evaluatePreCommitCommand(
      'git commit -m "feat(moda): sneak both modules" -m "Why: x\nChanges: y\nVerified: z" src/moda/a.ts src/modb/b.ts',
      repo
    );
    assert.equal(mixedPathspec.decision, 'deny');
    assert.ok(mixedPathspec.reasons.some(r => r.includes('[commit:mixed-modules]')));

    const includeMixed = evaluatePreCommitCommand(
      'git add src/moda/a.ts && git commit -i -m "feat(moda): include b" -m "Why: x\nChanges: y\nVerified: z" src/modb/b.ts',
      repo
    );
    assert.equal(includeMixed.decision, 'deny');
    assert.ok(includeMixed.reasons.some(r => r.includes('[commit:mixed-modules]')));

    // Reverse 1: default --only pathspec commits only modb while preserving staged moda for next commit in chain
    const onlyChainedOk = evaluatePreCommitCommand(
      'git add src/moda/a.ts && ' +
        'git commit -m "feat(modb): update b only" -m "Why: only b\nChanges: b\nVerified: ok" src/modb/b.ts && ' +
        'git commit -m "feat(moda): update staged a" -m "Why: a\nChanges: a\nVerified: ok"',
      repo
    );
    assert.equal(onlyChainedOk.decision, 'allow', `chained --only + staged commit must allow: ${JSON.stringify(onlyChainedOk)}`);

    // 2. git reset with pathspec must NOT wipe other staged files
    execFileSync('git', ['add', 'src/moda/a.ts', 'src/modb/b.ts'], { cwd: repo, stdio: 'ignore' });
    const resetNoopBypass = evaluatePreCommitCommand(
      'git reset HEAD -- src/nonexistent.ts && git commit -m "feat(moda): bypass reset" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(resetNoopBypass.decision, 'deny');
    assert.ok(resetNoopBypass.reasons.some(r => r.includes('[commit:mixed-modules]')));

    const resetWrongScope = evaluatePreCommitCommand(
      'git reset -- src/moda/a.ts && git commit -m "feat(moda): wrong scope" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(resetWrongScope.decision, 'deny');
    assert.ok(resetWrongScope.reasons.some(r => r.includes('[commit:scope-mismatch]')));

    // Reverse 2: resetting modb leaves only moda staged -> allowed; full reset + add moda -> allowed
    const resetModBOk = evaluatePreCommitCommand(
      'git reset -- src/modb/b.ts && git commit -m "feat(moda): only a left" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(resetModBOk.decision, 'allow', `pathspec reset leaving moda must allow: ${JSON.stringify(resetModBOk)}`);
    const fullResetOk = evaluatePreCommitCommand(
      'git reset && git add src/moda/a.ts && git commit -m "feat(moda): clean reset" -m "Why: x\nChanges: y\nVerified: z"',
      repo
    );
    assert.equal(fullResetOk.decision, 'allow', `full reset + single module add must allow: ${JSON.stringify(fullResetOk)}`);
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

test('Hook discovery: monorepo subdir Stop Hook, Windsurf cd/git -C, pre-edit CLI await, and Codex plugin matcher', () => {
  withTempDir(tmp => {
    const parentDir = path.join(tmp, 'workspace');
    const repo = path.join(parentDir, 'mono-repo');
    const subDir = path.join(repo, 'packages', 'web', 'src');
    const externalDir = path.join(tmp, 'unconfigured');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    initGitRepo(repo);
    fs.writeFileSync(path.join(subDir, 'app.ts'), 'export const ok = 1;\n');
    const { config } = initConfig(repo);
    config.commit = {
      mode: 'strict', calibrated: true, blockNoVerify: true, blockBulkAddCommit: true, requireBody: false,
      modules: { web: { paths: ['packages/**'], risk: 'business' } },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(config, null, 2)}\n`);
    commitAll(repo, 'chore(web): initial');

    // Introduce a real Stop-hook violation (ts-empty-catch)
    fs.writeFileSync(path.join(subDir, 'app.ts'), 'export function boom() { try { return 1; } catch {} }\n');

    // 1. Subdirectory Stop Hook (in-process & real stop-hook.mjs subprocess) discovers ancestor .ratchet.json and blocks
    const subPayload = JSON.stringify({ cwd: subDir, hook_event_name: 'Stop', stop_hook_active: false });
    const inProcSub = evaluateHookResult(subPayload, { harness: 'claude', disableAutoEvolve: true });
    assert.equal(inProcSub.exitCode, 0);
    assert.equal(JSON.parse(inProcSub.stdout).decision, 'block', `subdir Stop Hook must block, got ${inProcSub.stdout}`);

    const cliSub = spawnSync(process.execPath, [STOP_HOOK_PATH, '--harness', 'claude'], {
      input: subPayload, encoding: 'utf8',
    });
    assert.equal(cliSub.status, 0);
    assert.equal(JSON.parse(cliSub.stdout).decision, 'block', `stop-hook.mjs from subdir must block, got ${cliSub.stdout}`);

    // 2. Windsurf from parent directory (no .ratchet.json) executing cd/relative cd/git -C into repo blocks --no-verify
    const windsurfCmds = [
      `cd "${repo}" && git commit --no-verify -m "feat(web): sneak"`,
      'cd mono-repo && git commit --no-verify -m "feat(web): sneak rel"',
      `git -C "${repo}" commit --no-verify -m "feat(web): sneak -C"`,
    ];
    for (const cmdLine of windsurfCmds) {
      const wsPayload = JSON.stringify({
        cwd: parentDir,
        hook_event_name: 'pre_run_command',
        tool_info: { command_line: cmdLine },
      });
      const wsCli = spawnSync(process.execPath, [STOP_HOOK_PATH, '--harness', 'windsurf'], {
        input: wsPayload, encoding: 'utf8',
      });
      assert.equal(wsCli.status, 2, `Windsurf stop-hook.mjs must block '${cmdLine}', stderr=${wsCli.stderr}`);
      assert.match(wsCli.stderr, /\[commit:anti-bypass\]/);
    }

    // 3. Reverse: unconfigured external dir fast-path allows for both Claude Stop Hook and Windsurf cd
    const extClaude = spawnSync(process.execPath, [STOP_HOOK_PATH, '--harness', 'claude'], {
      input: JSON.stringify({ cwd: externalDir, hook_event_name: 'Stop', stop_hook_active: false }),
      encoding: 'utf8',
    });
    assert.equal(extClaude.status, 0);
    assert.equal(extClaude.stdout, '');

    const extWs = spawnSync(process.execPath, [STOP_HOOK_PATH, '--harness', 'windsurf'], {
      input: JSON.stringify({
        cwd: tmp,
        hook_event_name: 'pre_run_command',
        tool_info: { command_line: `cd "${externalDir}" && git commit --no-verify -m "wip"` },
      }),
      encoding: 'utf8',
    });
    assert.equal(extWs.status, 0);
    assert.equal(extWs.stderr, '');

    // 4. bin/code-ratchet.mjs hook --event pre-edit awaits runPreEditCliFast cleanly
    const binPath = path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs');
    const preEditCli = spawnSync(process.execPath, [binPath, 'hook', '--event', 'pre-edit', '--harness', 'antigravity'], {
      input: JSON.stringify({
        cwd: externalDir,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'edit_file', args: { TargetFile: path.join(externalDir, 'a.ts') } },
      }),
      encoding: 'utf8',
    });
    assert.equal(preEditCli.status, 0, `bin hook --event pre-edit failed: ${preEditCli.stderr}`);
    assert.equal(JSON.parse(preEditCli.stdout).decision, 'allow');

    // 5. hooks/hooks.json includes Codex shell|exec_command tools in PreToolUse matcher
    const pluginHooks = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'hooks', 'hooks.json'), 'utf8'));
    const matcher = pluginHooks.hooks.PreToolUse[0].matcher;
    assert.match(matcher, /\bshell\b/);
    assert.match(matcher, /\bexec_command\b/);
    assert.match(matcher, /\bapply_patch\b/);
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

test('session reminder TTL rejects non-finite/far-future timestamps and refuses symlinks', () => {
  withTempDir(repo => {
    initGitRepo(repo);
    const remindersPath = path.join(repo, '.git', 'code-ratchet-reminders.json');
    const now = 1_700_000_000_000;
    const ttlMs = 6 * 60 * 60 * 1000;

    // Reverse: normal legal timestamps (exact now, mild NTP rollback, within TTL) hit; expired misses
    recordSessionReminderKey(repo, 's-exact', 'k-exact', { now, ttlMs });
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now, ttlMs }), true);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now: now + ttlMs, ttlMs }), true);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now: now + ttlMs + 1, ttlMs }), false);
    const [exactId] = Object.keys(JSON.parse(fs.readFileSync(remindersPath, 'utf8')));

    recordSessionReminderKey(repo, 's-skew', 'k-skew', { now: now + 60_000, ttlMs });
    assert.equal(hasSessionReminderKey(repo, 's-skew', 'k-skew', { now, ttlMs }), true);

    // Positive 1: Infinity (1e309), non-number, and far-future updatedAt fail closed and are pruned on write
    recordSessionReminderKey(repo, 's-inf', 'k-inf', { now, ttlMs });
    recordSessionReminderKey(repo, 's-bad', 'k-bad', { now, ttlMs });
    recordSessionReminderKey(repo, 's-fut', 'k-fut', { now, ttlMs });
    const populated = JSON.parse(fs.readFileSync(remindersPath, 'utf8'));
    const findIdForKey = key => Object.keys(populated).find(id => populated[id].keys.includes(key));
    const infId = findIdForKey('k-inf');
    const badId = findIdForKey('k-bad');
    const futId = findIdForKey('k-fut');
    const rawInjected =
      `{"${infId}":{"updatedAt":1e309,"keys":["k-inf"]},` +
      `"${badId}":{"updatedAt":"bad","keys":["k-bad"]},` +
      `"${futId}":{"updatedAt":${now + 1e12},"keys":["k-fut"]},` +
      `"${exactId}":{"updatedAt":${now},"keys":["k-exact"]}}`;
    fs.writeFileSync(remindersPath, rawInjected);

    assert.equal(hasSessionReminderKey(repo, 's-inf', 'k-inf', { now, ttlMs }), false);
    assert.equal(hasSessionReminderKey(repo, 's-bad', 'k-bad', { now, ttlMs }), false);
    assert.equal(hasSessionReminderKey(repo, 's-fut', 'k-fut', { now, ttlMs }), false);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now, ttlMs }), true);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now: Number.NaN, ttlMs }), false);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now, ttlMs: Number.POSITIVE_INFINITY }), false);
    assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-exact', { now, ttlMs: -1 }), false);

    recordSessionReminderKey(repo, 's-fresh', 'k-fresh', { now, ttlMs });
    const afterPrune = JSON.parse(fs.readFileSync(remindersPath, 'utf8'));
    assert.equal(afterPrune[infId], undefined, 'Infinity entry must be pruned');
    assert.equal(afterPrune[badId], undefined, 'non-number entry must be pruned');
    assert.equal(afterPrune[futId], undefined, 'far-future entry must be pruned');
    assert.ok(afterPrune[exactId], 'valid entry must survive prune');

    // Positive 2: symlinked code-ratchet-reminders.json must never be followed or overwritten
    withTempDir(extDir => {
      const extFile = path.join(extDir, 'external-reminders.json');
      const extContent = JSON.stringify({ [exactId]: { updatedAt: now, keys: ['k-ext'] } });
      fs.writeFileSync(extFile, extContent);
      fs.rmSync(remindersPath, { force: true });
      fs.symlinkSync(extFile, remindersPath);

      assert.equal(hasSessionReminderKey(repo, 's-exact', 'k-ext', { now, ttlMs }), false);
      recordSessionReminderKey(repo, 's-exact', 'k-new', { now, ttlMs });
      assert.equal(fs.lstatSync(remindersPath).isSymbolicLink(), true, 'symlink must not be replaced');
      assert.equal(fs.readFileSync(extFile, 'utf8'), extContent, 'external target must not be modified');
    });
  });
});

test('pre-edit auto/non-interactive mode fails closed on ask reasons without regressing interactive or tightening edits', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, 'test', 'sample.test.ts'), 'test("works", () => { assert.equal(1, 1); });\n');
    initGitRepo(repo);
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.fileSize.defaultMaxLines = 1000;
    cfg.docSync = { ...cfg.docSync, mode: 'error', maxAgentDocLines: 10 };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    commitAll(repo, 'chore(core): seed auto-mode fixture');

    const cfgRaw = fs.readFileSync(cfgPath, 'utf8');
    const relaxedCfgRaw = cfgRaw.replace('"defaultMaxLines": 1000', '"defaultMaxLines": 2000');
    const tightenedCfgRaw = cfgRaw.replace('"defaultMaxLines": 1000', '"defaultMaxLines": 500');

    const makeClaudeWrite = (filePath, content, extraPayload = {}) => JSON.stringify({
      cwd: repo,
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: filePath, content },
      ...extraPayload,
    });
    const makeAgWrite = (filePath, content, extraPayload = {}) => JSON.stringify({
      cwd: repo,
      hookEventName: 'PreToolUse',
      toolCall: { name: 'write_file', args: { Path: filePath, Content: content } },
      ...extraPayload,
    });

    const cases = [
      {
        label: 'ratchet-config relaxation (highRisk)',
        file: cfgPath,
        content: relaxedCfgRaw,
        match: /\[pre-edit:anti-gaming\].*\.ratchet\.json/,
      },
      {
        label: 'inline ratchet-ignore directive (ask)',
        file: path.join(repo, 'src', 'clean.ts'),
        content: '// ratchet-ignore:long-line\nexport const ok = 1;\n',
        match: /\[pre-edit:anti-gaming\].*ratchet-\*/,
      },
      {
        label: 'tool suppression @ts-expect-error (ask)',
        file: path.join(repo, 'src', 'clean.ts'),
        content: '// @ts-expect-error temporary\nexport const ok = 1;\n',
        match: /\[pre-edit:anti-gaming\].*tool suppression/,
      },
      {
        label: 'skipped test .skip (ask)',
        file: path.join(repo, 'test', 'sample.test.ts'),
        content: 'test.skip("works", () => { assert.equal(1, 1); });\n',
        match: /\[pre-edit:test-integrity\].*skipped\/disabled/,
      },
    ];

    // Positive 1: Claude permission_mode / permissionMode variants upgrade all ask & high-risk ask to deny
    const autoPayloads = [
      { permission_mode: 'auto' },
      { permission_mode: 'dontAsk' },
      { permission_mode: 'bypassPermissions' },
      { permissionMode: 'auto' },
      { permission_mode: ' DontAsk ' },
    ];
    for (const extra of autoPayloads) {
      for (const c of cases) {
        const res = evaluatePreEditResult(
          makeClaudeWrite(c.file, c.content, extra),
          { harness: 'claude', env: {} }
        );
        const out = JSON.parse(res.stdout);
        assert.equal(out.hookSpecificOutput.permissionDecision, 'deny', `${JSON.stringify(extra)} ${c.label}`);
        assert.match(out.hookSpecificOutput.permissionDecisionReason, /auto\/non-interactive mode/i);
        assert.match(out.hookSpecificOutput.permissionDecisionReason, /code-ratchet approve/);
        assert.match(out.hookSpecificOutput.permissionDecisionReason, c.match);
      }
    }

    // Positive 2: CODE_RATCHET_NON_INTERACTIVE truthy values ('1', 'true', 'yes') upgrade ask to deny on Claude & Antigravity
    for (const val of ['1', 'true', 'yes', ' YES ']) {
      const claudeRes = JSON.parse(
        evaluatePreEditResult(
          makeClaudeWrite(cases[1].file, cases[1].content),
          { harness: 'claude', env: { CODE_RATCHET_NON_INTERACTIVE: val } }
        ).stdout
      );
      assert.equal(claudeRes.hookSpecificOutput.permissionDecision, 'deny', `claude env=${val}`);
      assert.match(claudeRes.hookSpecificOutput.permissionDecisionReason, /auto\/non-interactive mode/i);

      const agRes = JSON.parse(
        evaluatePreEditResult(
          makeAgWrite(cases[0].file, cases[0].content),
          { harness: 'antigravity', env: { CODE_RATCHET_NON_INTERACTIVE: val } }
        ).stdout
      );
      assert.equal(agRes.decision, 'deny', `antigravity env=${val}`);
      assert.match(agRes.reason, /auto\/non-interactive mode/i);
    }

    // Positive 3: Codex in auto/non-interactive mode also denies low-risk askReasons without recording session touch
    const sessionsDir = path.join(repo, '.git', 'code-ratchet-sessions');
    const codexAutoRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          thread_id: 'codex-auto-1',
          hook_event_name: 'PreToolUse',
          permission_mode: 'auto',
          tool_name: 'Edit',
          tool_input: {
            file_path: path.join(repo, 'src', 'clean.ts'),
            old_string: 'export const ok = 1;',
            new_string: '// ratchet-ignore:long-line\nexport const ok = 1;',
          },
        }),
        { harness: 'codex', env: {} }
      ).stdout
    );
    assert.equal(codexAutoRes.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexAutoRes.hookSpecificOutput.permissionDecisionReason, /auto\/non-interactive mode/i);
    assert.equal(fs.existsSync(sessionsDir), false, 'denied auto-mode Codex edit must not record session touch');

    // Negative 1: interactive Claude & Antigravity (including bare CI=true and non-string mode) still emit ask
    const interactiveCases = [
      { label: 'no permission_mode', extra: {}, env: {} },
      { label: 'default', extra: { permission_mode: 'default' }, env: {} },
      { label: 'plan', extra: { permission_mode: 'plan' }, env: {} },
      { label: 'acceptEdits', extra: { permission_mode: 'acceptEdits' }, env: {} },
      { label: 'non-string mode', extra: { permission_mode: 123 }, env: {} },
      { label: 'bare CI=true', extra: {}, env: { CI: 'true' } },
      { label: 'false env', extra: {}, env: { CODE_RATCHET_NON_INTERACTIVE: '0' } },
    ];
    for (const ic of interactiveCases) {
      const claudeAsk = JSON.parse(
        evaluatePreEditResult(
          makeClaudeWrite(cases[1].file, cases[1].content, ic.extra),
          { harness: 'claude', env: ic.env }
        ).stdout
      );
      assert.equal(claudeAsk.hookSpecificOutput.permissionDecision, 'ask', `interactive claude: ${ic.label}`);

      const agAsk = JSON.parse(
        evaluatePreEditResult(
          makeAgWrite(cases[0].file, cases[0].content, ic.extra),
          { harness: 'antigravity', env: ic.env }
        ).stdout
      );
      assert.equal(agAsk.decision, 'ask', `interactive antigravity: ${ic.label}`);
    }

    // Negative 2: benign .ratchet.json tightening still allows in auto mode and CODE_RATCHET_NON_INTERACTIVE=1
    const claudeTighten = evaluatePreEditResult(
      makeClaudeWrite(cfgPath, tightenedCfgRaw, { permission_mode: 'auto' }),
      { harness: 'claude', env: { CODE_RATCHET_NON_INTERACTIVE: '1' } }
    );
    assert.equal(claudeTighten.stdout, '');

    const agTighten = JSON.parse(
      evaluatePreEditResult(
        makeAgWrite(cfgPath, tightenedCfgRaw, { permission_mode: 'bypassPermissions' }),
        { harness: 'antigravity', env: { CODE_RATCHET_NON_INTERACTIVE: 'yes' } }
      ).stdout
    );
    assert.equal(agTighten.decision, 'allow');

    // Positive 4: commit-guard accepts CODE_RATCHET_NON_INTERACTIVE=yes consistently with pre-edit
    fs.writeFileSync(path.join(repo, 'src', 'sibling.ts'), 'export const sib = 1;\n');
    const cfgParity = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgParity.commit = { mode: 'strict', calibrated: true, modules: { src: { paths: ['src/**'], risk: 'business' } } };
    cfgParity.parity = {
      mode: 'warn',
      groups: [{ id: 'pair', files: ['src/clean.ts', 'src/sibling.ts'], reason: 'keep in sync' }],
    };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfgParity, null, 2)}\n`);
    commitAll(repo, 'chore(core): add parity group');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 2;\n');
    execFileSync('git', ['add', 'src/clean.ts'], { cwd: repo, stdio: 'ignore' });
    const cgYes = evaluatePreCommitCommand(
      'git commit -m "fix(src): bump ok" -m "Why: test\nChanges: clean.ts\nVerified: ok"',
      repo,
      { sessionId: 'sess-cg-yes', env: { CODE_RATCHET_NON_INTERACTIVE: 'yes' } }
    );
    assert.equal(cgYes.decision, 'allow');
    assert.equal(cgYes.parityReminder?.downgraded, true);

    const cgInteractive = evaluatePreCommitCommand(
      'git commit -m "fix(src): bump ok" -m "Why: test\nChanges: clean.ts\nVerified: ok"',
      repo,
      { sessionId: 'sess-cg-int', env: {} }
    );
    assert.equal(cgInteractive.decision, 'deny');
    assert.equal(cgInteractive.parityReminder?.downgraded, false);

    // Positive 5: doc-sync bloat hint directs oversized agent docs to skills/ or docs/
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), `${Array.from({ length: 14 }, (_, i) => `line ${i}`).join('\n')}\n`);
    const bloatRes = runCheck(repo, { readOnly: true });
    assert.equal(bloatRes.ok, false);
    const bloatErr = bloatRes.errors.find(e => e.includes('[doc-sync:bloat]'));
    assert.ok(bloatErr, `expected doc-sync:bloat error, got ${bloatRes.errors.join('; ')}`);
    assert.match(bloatErr, /skills\/ or docs\//);
  });
});

test('pre-edit blocks direct forgery of code-ratchet-approved.json across harnesses, modes, symlinks, and worktree gitdirs', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const ok = 1;\n');
    initGitRepo(repo);
    initConfig(repo);
    commitAll(repo, 'chore(core): seed marker guard repo');

    const markerPath = path.join(repo, '.git', 'code-ratchet-approved.json');
    const forgedContent = JSON.stringify({ v: 1, baseHead: 'deadbeef', approvedRaw: '{}' });

    // Positive 1: direct Write to .git/code-ratchet-approved.json denied in interactive AND auto modes across Claude, Antigravity, Codex
    for (const extra of [{}, { permission_mode: 'auto' }]) {
      const claudeRes = JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hook_event_name: 'PreToolUse',
            tool_name: 'Write',
            tool_input: { file_path: markerPath, content: forgedContent },
            ...extra,
          }),
          { harness: 'claude', env: {} }
        ).stdout
      );
      assert.equal(claudeRes.hookSpecificOutput.permissionDecision, 'deny', `claude ${JSON.stringify(extra)}`);
      assert.match(claudeRes.hookSpecificOutput.permissionDecisionReason, /code-ratchet-approved\.json/);

      const agRes = JSON.parse(
        evaluatePreEditResult(
          JSON.stringify({
            cwd: repo,
            hookEventName: 'PreToolUse',
            toolCall: { name: 'write_file', args: { Path: markerPath, Content: forgedContent } },
            ...extra,
          }),
          { harness: 'antigravity', env: {} }
        ).stdout
      );
      assert.equal(agRes.decision, 'deny', `antigravity ${JSON.stringify(extra)}`);
      assert.match(agRes.reason, /code-ratchet-approved\.json/);
    }

    const codexPatchRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'PreToolUse',
          tool_name: 'apply_patch',
          tool_input: {
            patch: [
              '*** Begin Patch',
              '*** Add File: .git/code-ratchet-approved.json',
              `+${forgedContent}`,
              '*** End Patch',
            ].join('\n'),
          },
        }),
        { harness: 'codex', env: {} }
      ).stdout
    );
    assert.equal(codexPatchRes.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(codexPatchRes.hookSpecificOutput.permissionDecisionReason, /code-ratchet-approved\.json/);

    // Positive 2: symlink inside repo pointing to .git/code-ratchet-approved.json is denied
    const linkPath = path.join(repo, 'src', 'innocent.json');
    fs.symlinkSync(markerPath, linkPath);
    const symRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: linkPath, Content: forgedContent } },
        }),
        { harness: 'antigravity', env: {} }
      ).stdout
    );
    assert.equal(symRes.decision, 'deny');
    assert.match(symRes.reason, /code-ratchet-approved\.json/);
    fs.rmSync(linkPath, { force: true });

    // Positive 3: linked worktree with external custom gitdir (no '.git' path segment) is denied
    const wt = path.join(sandbox, 'wt');
    const customGitDir = path.join(sandbox, 'custom-gitdir');
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.mkdirSync(customGitDir, { recursive: true });
    fs.writeFileSync(path.join(customGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(customGitDir, 'commondir'), `${path.join(repo, '.git')}\n`);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${customGitDir}\n`);
    fs.writeFileSync(path.join(wt, '.ratchet.json'), fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    const wtMarker = path.join(customGitDir, 'code-ratchet-approved.json');
    const wtRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: wt,
          hook_event_name: 'PreToolUse',
          tool_name: 'Write',
          tool_input: { file_path: wtMarker, content: forgedContent },
        }),
        { harness: 'claude', env: {} }
      ).stdout
    );
    assert.equal(wtRes.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(wtRes.hookSpecificOutput.permissionDecisionReason, /code-ratchet-approved\.json/);

    // Negative: normal source edits and non-gitdir file sharing the basename remain allowed
    const normalRes = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'clean.ts'), Content: 'export const ok = 2;\n' } },
        }),
        { harness: 'antigravity', env: {} }
      ).stdout
    );
    assert.equal(normalRes.decision, 'allow');

    const nonGitMarker = JSON.parse(
      evaluatePreEditResult(
        JSON.stringify({
          cwd: repo,
          hookEventName: 'PreToolUse',
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'code-ratchet-approved.json'), Content: '{}' } },
        }),
        { harness: 'antigravity', env: {} }
      ).stdout
    );
    assert.equal(nonGitMarker.decision, 'allow');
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

test('Stop hook session baseline & once-only manual-review reminders (cache stays outside repo)', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'plugin-home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
    initConfig(repo);
    commitAll(repo, 'init');

    const cfgPath = path.join(repo, '.ratchet.json');
    const relaxConfig = (cap) => {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.fileSize.defaultMaxLines = cap;
      fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    };

    const table = [
      {
        name: 'SessionStart baseline ignores pre-existing anti-gaming .ratchet.json across turns',
        run: () => {
          const sid = 'sess-start-preexisting';
          relaxConfig(1500);
          const start = evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'SessionStart' }),
            { harness: 'claude', homeDir, event: 'session-start' }
          );
          assert.equal(start.stdout, '');
          for (let i = 0; i < 3; i++) {
            const stop = evaluateHookResult(
              JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
              { harness: 'claude', homeDir }
            );
            assert.equal(stop.stdout, '', `turn ${i + 1} must not block pre-existing .ratchet.json`);
          }
          // New ordinary code issue introduced during the session MUST still block every turn
          fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function bad() { try { return 1; } catch {} }\n');
          const blocked1 = JSON.parse(evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          ).stdout);
          assert.equal(blocked1.decision, 'block');
          assert.match(blocked1.reason, /ts-empty-catch/);
        },
      },
      {
        name: 'Lazy baseline (no SessionStart) ignores untouched pre-existing .ratchet.json',
        run: () => {
          const sid = 'sess-lazy-preexisting';
          relaxConfig(1500);
          for (let i = 0; i < 3; i++) {
            const stop = evaluateHookResult(
              JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
              { harness: 'claude', homeDir }
            );
            assert.equal(stop.stdout, '', `lazy turn ${i + 1} must allow untouched .ratchet.json`);
          }
        },
      },
      {
        name: 'New anti-gaming fingerprint introduced mid-session reminds once then stops blocking',
        run: () => {
          const sid = 'sess-new-antigaming';
          // Start clean
          const start = evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'SessionStart' }),
            { harness: 'claude', homeDir, event: 'session-start' }
          );
          assert.equal(start.stdout, '');
          // Introduce relaxation A -> blocks ONCE
          relaxConfig(1500);
          const first = JSON.parse(evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          ).stdout);
          assert.equal(first.decision, 'block');
          assert.match(first.reason, /\[anti-gaming\]/);
          // Same fingerprint repeated -> allowed
          const second = evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          );
          assert.equal(second.stdout, '', 'same anti-gaming fingerprint must not block twice');
          // Different relaxation B -> new fingerprint reminds ONCE, then allows
          relaxConfig(1800);
          const third = JSON.parse(evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          ).stdout);
          assert.equal(third.decision, 'block');
          assert.match(third.reason, /1800/);
          const fourth = evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          );
          assert.equal(fourth.stdout, '', 'second anti-gaming fingerprint must not block twice');
        },
      },
      {
        name: 'PreToolUse touch of .ratchet.json prevents lazy baseline from swallowing later relaxation',
        run: () => {
          const sid = 'sess-preedit-then-lazy';
          const origCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          const tightened = structuredClone(origCfg);
          tightened.fileSize.defaultMaxLines = 950;
          const allowEdit = evaluatePreEditResult(
            JSON.stringify({
              cwd: repo,
              session_id: sid,
              tool_name: 'Write',
              tool_input: { file_path: cfgPath, content: `${JSON.stringify(tightened, null, 2)}\n` },
            }),
            { harness: 'claude', homeDir }
          );
          assert.equal(allowEdit.stdout, '', 'tightening .ratchet.json should be allowed and recorded');
          // Subsequently relax .ratchet.json without SessionStart
          relaxConfig(1600);
          const first = JSON.parse(evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          ).stdout);
          assert.equal(first.decision, 'block', 'lazy baseline must not swallow touched .ratchet.json');
          assert.match(first.reason, /\[anti-gaming\]/);
          const second = evaluateHookResult(
            JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: 'Stop', stop_hook_active: false }),
            { harness: 'claude', homeDir }
          );
          assert.equal(second.stdout, '', 'same touched anti-gaming fingerprint must remind once then allow');
        },
      },
      {
        name: 'PreToolUse still asks/denies .ratchet.json relaxation (anti-gaming intact)',
        run: () => {
          const origRaw = fs.readFileSync(cfgPath, 'utf8');
          const relaxed = JSON.parse(origRaw);
          relaxed.fileSize.defaultMaxLines = 9999;
          const res = evaluatePreEditResult(
            JSON.stringify({
              cwd: repo,
              session_id: 'sess-preedit-ag',
              tool_name: 'Write',
              tool_input: { file_path: cfgPath, content: `${JSON.stringify(relaxed, null, 2)}\n` },
            }),
            { harness: 'claude', homeDir }
          );
          const out = JSON.parse(res.stdout);
          assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
          assert.match(out.hookSpecificOutput.permissionDecisionReason, /\[pre-edit:anti-gaming\]/);
        },
      },
    ];

    for (const tc of table) {
      execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: repo, stdio: 'ignore' });
      tc.run();
    }

    // Verify cache lives inside plugin home cache dir, never inside target repo or .git
    const cacheDir = path.join(homeDir, '.code-ratchet', 'cache', 'stop-baselines');
    assert.ok(fs.existsSync(cacheDir), 'stop-baseline cache dir must exist under plugin home');
    assert.ok(fs.readdirSync(cacheDir).some(f => f.endsWith('.json')));
    assert.equal(fs.existsSync(path.join(repo, '.git', 'stop-baselines')), false);
    assert.equal(fs.existsSync(path.join(repo, 'stop-baselines')), false);
  });
});
