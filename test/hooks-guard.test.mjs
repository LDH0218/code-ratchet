import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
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
import { captureSessionStartBaseline, filterStopHookErrors, recordStopSessionTouch } from '../src/hooks/stop-baseline.mjs';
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
      ['remove legacy commit.modules and calibrated fields', clone(c => {
        delete c.commit.calibrated;
        delete c.commit.modules;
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

    // 3. Raising effective module maxLines or opening exemptTooLarge triggers relaxation, while removing unused calibrated/modules allows
    const calibratedBase = structuredClone(baseCfg);
    calibratedBase.commit.calibrated = true;
    fs.writeFileSync(cfgPath, `${JSON.stringify(calibratedBase, null, 2)}\n`);
    const cloneCal = fn => { const c = structuredClone(calibratedBase); fn(c); return `${JSON.stringify(c, null, 2)}\n`; };

    const calRelaxCases = [
      ['add exemptTooLarge on legacy module', cloneCal(c => { c.commit.modules.src.exemptTooLarge = true; }), /exemptTooLarge/],
      ['promote legacy module risk to ui (2x maxLines)', cloneCal(c => { c.commit.modules.src.risk = 'ui'; }), /maxLines/],
    ];
    for (const [label, nextText, matchRe] of calRelaxCases) {
      const ag = evalEdit(nextText, 'antigravity');
      assert.equal(ag.decision, 'ask', `expected ask for ${label}, got ${JSON.stringify(ag)}`);
      assert.match(ag.reason, matchRe);
      const cx = evalEdit(nextText, 'codex');
      assert.equal(cx?.hookSpecificOutput?.permissionDecision, 'deny', `expected Codex deny for ${label}`);
      assert.match(cx.hookSpecificOutput.permissionDecisionReason, matchRe);
    }
    // Tightening or cleaning up legacy commit.modules stays silent ALLOW
    const tightenCal = cloneCal(c => {
      c.commit.modules.extra = { paths: ['src/extra/**'], risk: 'business' };
    });
    assert.equal(evalEdit(tightenCal, 'antigravity').decision, 'allow');
    assert.equal(evalEdit(tightenCal, 'codex'), null);
    const cleanupLegacy = cloneCal(c => {
      delete c.commit.calibrated;
      delete c.commit.modules;
    });
    assert.equal(evalEdit(cleanupLegacy, 'antigravity').decision, 'allow');
    assert.equal(evalEdit(cleanupLegacy, 'codex'), null);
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

test('stop-baseline rejects and unlinks expired, non-finite, and future snapshots while honoring valid TTL snapshots', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
    initConfig(repo);
    commitAll(repo, 'init');

    const now = 1_800_000_000_000;
    const ttlMs = 24 * 60 * 60 * 1000;
    const errMsg = '[ts-empty-catch] src/app.ts:1: empty catch';
    const fp = crypto.createHash('sha256').update(errMsg).digest('hex').slice(0, 16);
    const realRepo = (fs.realpathSync.native ?? fs.realpathSync)(repo);
    const cacheDir = path.join(homeDir, '.code-ratchet', 'cache', 'stop-baselines');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

    const snapPathFor = (sid) => {
      const repoHash = crypto.createHash('sha256').update(realRepo).digest('hex').slice(0, 12);
      const sidHash = crypto.createHash('sha256').update(sid).digest('hex').slice(0, 16);
      return { path: path.join(cacheDir, `${repoHash}_${sidHash}.json`), sidHash };
    };

    const makeSnap = (sidHash, overrides = {}) => ({
      v: 1,
      repo: realRepo,
      sessionId: sidHash,
      source: 'session-start',
      createdAt: now - 1000,
      updatedAt: now - 1000,
      changedFiles: ['src/app.ts'],
      configDigest: null,
      sessionTouchedFiles: [],
      baselineIssueFingerprints: [fp],
      notifiedHumanFingerprints: [],
      ...overrides,
    });

    // Reject & unlink: expired, null updatedAt, non-finite string updatedAt, future beyond clock skew
    const rejectCases = [
      { label: 'expired', sid: 's-expired', updatedAt: now - ttlMs - 1000 },
      { label: 'null', sid: 's-null', updatedAt: null },
      { label: 'NaN-string', sid: 's-nan', updatedAt: 'NaN' },
      { label: 'future', sid: 's-future', updatedAt: now + 10 * 60 * 1000 },
    ];
    for (const tc of rejectCases) {
      const { path: snapPath, sidHash } = snapPathFor(tc.sid);
      fs.writeFileSync(snapPath, `${JSON.stringify(makeSnap(sidHash, { updatedAt: tc.updatedAt }))}\n`);
      const res = filterStopHookErrors(repo, tc.sid, new Set(['src/app.ts']), [errMsg], { homeDir, now });
      assert.deepEqual(res.blockingErrors, [errMsg], `${tc.label} snapshot must not suppress errors`);
      assert.equal(res.suppressedBaseline.length, 0, `${tc.label} snapshot must not populate suppressedBaseline`);
      const rewritten = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      assert.equal(rewritten.source, 'lazy-stop', `${tc.label} snapshot must be unlinked and replaced cleanly`);
      assert.equal(rewritten.updatedAt, now);
    }

    // Mismatched repo/session hash -> rejected without suppressing errors or inheriting sessionTouchedFiles
    {
      const mismatchCases = [
        { label: 'repo-mismatch', sid: 's-mismatch-repo', overrides: { repo: '/other/repo', sessionTouchedFiles: ['src/leaked.ts'] } },
        {
          label: 'session-mismatch',
          sid: 's-mismatch-sid',
          overrides: { sessionId: '0000000000000000', sessionTouchedFiles: ['src/leaked.ts'] },
        },
      ];
      for (const tc of mismatchCases) {
        const { path: snapPath, sidHash } = snapPathFor(tc.sid);
        const badSnap = `${JSON.stringify(makeSnap(sidHash, tc.overrides))}\n`;
        fs.writeFileSync(snapPath, badSnap);
        const res = filterStopHookErrors(repo, tc.sid, new Set(['src/app.ts']), [errMsg], { homeDir, now });
        assert.deepEqual(res.blockingErrors, [errMsg], `${tc.label} snapshot must not suppress errors`);
        assert.deepEqual(res.suppressedBaseline, [], `${tc.label} snapshot must leave suppressedBaseline empty`);

        fs.writeFileSync(snapPath, badSnap);
        const snap = captureSessionStartBaseline(repo, tc.sid, new Set(), { homeDir, now });
        assert.equal(snap.repo, realRepo);
        assert.equal(snap.sessionId, sidHash);
        assert.deepEqual(snap.sessionTouchedFiles, [], `${tc.label} must not inherit sessionTouchedFiles`);
      }
      const { path: snapPath2, sidHash: sidHash2 } = snapPathFor('s-symlink');
      const target = path.join(tmp, 'external.json');
      const targetContent = `${JSON.stringify(makeSnap(sidHash2))}\n`;
      fs.writeFileSync(target, targetContent);
      fs.symlinkSync(target, snapPath2);
      const symRes = filterStopHookErrors(repo, 's-symlink', new Set(['src/app.ts']), [errMsg], { homeDir, now });
      assert.deepEqual(symRes.blockingErrors, [errMsg], 'symlink snapshot must be rejected');
      assert.equal(fs.lstatSync(snapPath2).isSymbolicLink(), true, 'symlink itself must not be removed');
      assert.equal(fs.readFileSync(target, 'utf8'), targetContent, 'symlink target must stay untouched');
    }

    // Reverse: valid TTL snapshots (recent past & within clock skew) still suppress baseline errors
    for (const tc of [
      { label: 'within-ttl', sid: 's-valid', updatedAt: now - 60_000 },
      { label: 'within-skew', sid: 's-skew', updatedAt: now + 60_000 },
    ]) {
      const { path: snapPath, sidHash } = snapPathFor(tc.sid);
      fs.writeFileSync(snapPath, `${JSON.stringify(makeSnap(sidHash, { updatedAt: tc.updatedAt }))}\n`);
      const res = filterStopHookErrors(repo, tc.sid, new Set(['src/app.ts']), [errMsg], { homeDir, now });
      assert.deepEqual(res.blockingErrors, [], `${tc.label} snapshot must suppress baseline issue`);
      assert.deepEqual(res.suppressedBaseline, [errMsg]);
    }

    // Non-finite now fails closed without crashing
    const nanNowRes = filterStopHookErrors(repo, 's-valid', new Set(['src/app.ts']), [errMsg], { homeDir, now: Number.NaN });
    assert.deepEqual(nanNowRes.blockingErrors, [errMsg]);
  });
});

test('recordStopSessionTouch appends concurrently without losing .ratchet.json and rejects symlink sidecars', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-hg-touch-'));
  try {
    const repo = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
    initConfig(repo);
    commitAll(repo, 'init');

    const realRepo = (fs.realpathSync.native ?? fs.realpathSync)(repo);
    const cacheDir = path.join(homeDir, '.code-ratchet', 'cache', 'stop-baselines');
    const moduleUrl = new URL('../src/hooks/stop-baseline.mjs', import.meta.url).href;
    const runChild = (sid, relFile) =>
      new Promise((resolve, reject) => {
        const script = `import { recordStopSessionTouch } from ${JSON.stringify(moduleUrl)}; recordStopSessionTouch(${JSON.stringify(repo)}, ${JSON.stringify(sid)}, [${JSON.stringify(path.join(repo, relFile))}], { homeDir: ${JSON.stringify(homeDir)} });`;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
      });

    // Positive: concurrent edits to .ratchet.json and src/app.ts are both preserved
    const sid = 'sess-concurrent';
    await Promise.all([
      runChild(sid, '.ratchet.json'),
      runChild(sid, 'src/app.ts'),
      runChild(sid, 'src/other.ts'),
    ]);
    const antiGamingErr = '[anti-gaming] .ratchet.json: fileSize.defaultMaxLines relaxed 1000 -> 1500';
    const res = filterStopHookErrors(
      repo,
      sid,
      new Set(['.ratchet.json', 'src/app.ts', 'src/other.ts']),
      [antiGamingErr],
      { homeDir }
    );
    assert.deepEqual(res.blockingErrors, [antiGamingErr], 'concurrent touch of .ratchet.json must not be swallowed');
    assert.ok(res.snapshot.sessionTouchedFiles.includes('.ratchet.json'));
    assert.ok(res.snapshot.sessionTouchedFiles.includes('src/app.ts'));
    assert.ok(res.snapshot.sessionTouchedFiles.includes('src/other.ts'));

    // Negative 1: untouched .ratchet.json is still suppressed by buildLazyBaseline
    const untouchedRes = filterStopHookErrors(
      repo,
      'sess-untouched',
      new Set(['.ratchet.json']),
      [antiGamingErr],
      { homeDir }
    );
    assert.deepEqual(untouchedRes.blockingErrors, []);
    assert.deepEqual(untouchedRes.suppressedBaseline, [antiGamingErr]);

    // Negative 2: symlink sidecar is safely rejected (target untouched, touches ignored)
    const symSid = 'sess-symlink-sidecar';
    const repoHash = crypto.createHash('sha256').update(realRepo).digest('hex').slice(0, 12);
    const sidHash = crypto.createHash('sha256').update(symSid).digest('hex').slice(0, 16);
    const sidecarPath = path.join(cacheDir, `${repoHash}_${sidHash}.touches.ndjson`);
    const targetPath = path.join(tmp, 'victim.ndjson');
    fs.writeFileSync(targetPath, 'SENTINEL\n');
    fs.symlinkSync(targetPath, sidecarPath);
    recordStopSessionTouch(repo, symSid, [path.join(repo, '.ratchet.json')], { homeDir });
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'SENTINEL\n', 'symlink sidecar target must stay untouched');
    const symRead = filterStopHookErrors(repo, symSid, new Set(['.ratchet.json']), [antiGamingErr], { homeDir });
    assert.deepEqual(symRead.blockingErrors, [], 'symlink sidecar must be ignored when merging touches');

    // Negative 3: expired sidecar record is ignored during merge
    const expSid = 'sess-expired-sidecar';
    const now = 1_800_000_000_000;
    recordStopSessionTouch(repo, expSid, [path.join(repo, '.ratchet.json')], { homeDir, now: now - 25 * 3600 * 1000 });
    const expRes = filterStopHookErrors(repo, expSid, new Set(['.ratchet.json']), [antiGamingErr], { homeDir, now });
    assert.deepEqual(expRes.blockingErrors, [], 'expired touch sidecar record must not leak into lazy baseline');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI hook --event session-start and Antigravity camelCase SessionStart return {} and capture baseline snapshot', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
    initConfig(repo);
    commitAll(repo, 'init');

    // Dirty repo with pre-existing violation
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function bad() { try { return 1; } catch {} }\n');
    const cliPath = path.join(ROOT_DIR, 'bin', 'code-ratchet.mjs');
    const env = { ...process.env, HOME: homeDir, CODE_RATCHET_HOME: homeDir };

    // Positive 1: CLI hook --event session-start --harness antigravity with camelCase hookEventName
    const cliOut = spawnSync(
      process.execPath,
      [cliPath, 'hook', '--event', 'session-start', '--harness', 'antigravity'],
      {
        cwd: repo,
        env,
        input: JSON.stringify({ cwd: repo, conversationId: 'c-agy-cli', hookEventName: 'SessionStart' }),
        encoding: 'utf8',
      }
    );
    assert.equal(cliOut.status, 0, cliOut.stderr);
    assert.equal(cliOut.stdout, '{}\n', 'Antigravity SessionStart must output strictly {}');

    const cacheDir = path.join(homeDir, '.code-ratchet', 'cache', 'stop-baselines');
    const snaps = fs.readdirSync(cacheDir).filter(f => f.endsWith('.json'));
    assert.equal(snaps.length, 1);
    const snap = JSON.parse(fs.readFileSync(path.join(cacheDir, snaps[0]), 'utf8'));
    assert.equal(snap.source, 'session-start');
    assert.ok(snap.baselineIssueFingerprints.length > 0, 'session-start snapshot must record pre-existing violation');

    // Positive 2: evaluateHookResult recognizes camelCase hookEventName without options.event
    const directOut = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'c-agy-direct', hookEventName: 'SessionStart' }),
      { harness: 'antigravity', homeDir }
    );
    assert.equal(directOut.stdout, '{}\n');
    assert.equal(directOut.exitCode, 0);
    assert.equal(fs.readdirSync(cacheDir).filter(f => f.endsWith('.json')).length, 2);

    // Positive 3: stop-hook.mjs fast path skips Stop bypass on SessionStart even with non-target terminationReason
    const fastOut = spawnSync(
      process.execPath,
      [STOP_HOOK_PATH, '--harness', 'antigravity', '--event', 'session-start'],
      {
        cwd: repo,
        env,
        input: JSON.stringify({ cwd: repo, conversationId: 'c-agy-fast', hookEventName: 'SessionStart', terminationReason: 'OTHER' }),
        encoding: 'utf8',
      }
    );
    assert.equal(fastOut.status, 0, fastOut.stderr);
    assert.equal(fastOut.stdout, '{}\n');
    assert.equal(fs.readdirSync(cacheDir).filter(f => f.endsWith('.json')).length, 3);

    // Negative: Antigravity Stop still blocks a new regression introduced after SessionStart
    fs.writeFileSync(path.join(repo, 'src', 'new.ts'), 'export function b() { try { return 2; } catch {} }\n');
    const stopOut = evaluateHookResult(
      JSON.stringify({ cwd: repo, conversationId: 'c-agy-cli', hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }),
      { harness: 'antigravity', homeDir }
    );
    const parsedStop = JSON.parse(stopOut.stdout);
    assert.equal(parsedStop.decision, 'continue');
    assert.match(parsedStop.reason, /src\/new\.ts/);
  });
});

test('Windsurf pre_run_command allows non-commit ANSI-C commands on dirty repos while blocking real git commit', () => {
  withTempDir(tmp => {
    const repo = path.join(tmp, 'repo');
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
    initConfig(repo);
    commitAll(repo, 'init');

    // Dirty repo with a violation that Stop checks would block
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function bad() { try { return 1; } catch {} }\n');

    // Positive: non-commit ANSI-C command must return allow immediately without running evaluateTargetRepo
    const echoOut = evaluateHookResult(
      JSON.stringify({
        cwd: repo,
        hook_event_name: 'pre_run_command',
        tool_info: { command_line: "echo $'hello\\u0020world'" },
      }),
      { harness: 'windsurf', homeDir }
    );
    assert.equal(echoOut.exitCode, 0);
    assert.equal(echoOut.stdout, '');
    assert.equal(echoOut.stderr, '');

    // Negative: real git commit on dirty repo with violation must still block with exitCode 2
    const commitOut = evaluateHookResult(
      JSON.stringify({
        cwd: repo,
        hook_event_name: 'pre_run_command',
        tool_info: { command_line: 'git commit -m "feat: bad"' },
      }),
      { harness: 'windsurf', homeDir }
    );
    assert.equal(commitOut.exitCode, 2);
    assert.match(commitOut.stderr, /ts-empty-catch/);
  });
});

test('Windsurf pre_run_command enforces quality gates when commit.mode is off or omitted', () => {
  const cases = [
    { label: 'commit-mode-off', commitConfig: { mode: 'off' } },
    { label: 'commit-omitted', commitConfig: undefined },
  ];
  for (const tc of cases) {
    withTempDir(tmp => {
      const repo = path.join(tmp, 'repo');
      const homeDir = path.join(tmp, 'home');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function ok() { return 1; }\n');
      initConfig(repo);
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (tc.commitConfig === undefined) delete cfg.commit;
      else cfg.commit = tc.commitConfig;
      fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
      commitAll(repo, 'init');

      // Dirty repo with a ts-empty-catch violation
      fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function bad() { try { return 1; } catch {} }\n');

      // Positive: real git commit must NOT bypass Stop quality checks even when commit-gate is off/omitted
      const commitOut = evaluateHookResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'pre_run_command',
          tool_info: { command_line: 'git commit -m "feat: bad"' },
        }),
        { harness: 'windsurf', homeDir }
      );
      assert.equal(commitOut.exitCode, 2, `${tc.label}: git commit must be blocked`);
      assert.match(commitOut.stderr, /ts-empty-catch/, `${tc.label}: stderr must report ts-empty-catch`);

      // Reverse: non-commit ANSI-C command on the same dirty repo must still be allowed silently
      const echoOut = evaluateHookResult(
        JSON.stringify({
          cwd: repo,
          hook_event_name: 'pre_run_command',
          tool_info: { command_line: "echo $'hello\\u0020world'" },
        }),
        { harness: 'windsurf', homeDir }
      );
      assert.equal(echoOut.exitCode, 0, `${tc.label}: echo must pass`);
      assert.equal(echoOut.stdout, '', `${tc.label}: echo stdout must be empty`);
      assert.equal(echoOut.stderr, '', `${tc.label}: echo stderr must be empty`);
    });
  }
});
