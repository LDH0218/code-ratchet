import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CURRENT_ENGINE_GEN,
  LOCK_NAME,
  approveConfig,
  defaultCapForFile,
  initConfig,
  isSizeExemptPath,
  maybeAutoEvolveRepo,
  runCheck,
  tightenConfig,
  withConfigLock,
} from '../src/core.mjs';
import { scanFunctions } from '../src/scanner.mjs';
import { parseArgs } from '../bin/code-ratchet.mjs';
import { detectHarness, evaluateHookResult } from '../src/hooks/hook.mjs';
import {
  GLOBAL_HARNESSES,
  detectInstalledHarnesses,
  installCopilotRepoHook,
  installGitHook,
  installHarness,
  uninstallCopilotRepoHook,
  uninstallGitHook,
  uninstallHarness,
} from '../src/hooks/installer.mjs';
import {
  buildHookCommand,
  buildPortableSlashCommandMarkdown,
  buildSlashCommandMarkdown,
} from '../src/hooks/installer-templates.mjs';

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('polyglot init freezes legacy debt, blocks new violations, and respects Rust #[cfg(all(test, unix))]', () => {
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.writeFileSync(path.join(root, 'go.mod'), 'module demo\n');
    fs.writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname = "demo"\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(root, 'src', 'lib.rs'),
      [
        'pub fn legacy() -> i32 { Some(1).unwrap() }',
        '#[cfg(all(test, unix))]',
        'mod tests {',
        '  fn t() { Some(1).unwrap(); Some(2).unwrap(); }',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(path.join(root, 'src', 'svc.go'), 'package src\nfunc Ok() error { return nil }\n');
    fs.writeFileSync(path.join(root, 'src', 'main.go'), 'package src\nfunc main() { _ = Ok(); Boom() }\n');
    fs.writeFileSync(path.join(root, 'src', 'job.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(path.join(root, 'src', '__init__.py'), 'from .job import ok, bad\n');

    const { stackTags, config } = initConfig(root);
    assert.ok(stackTags.includes('rust'));
    assert.ok(stackTags.includes('go'));
    assert.ok(stackTags.includes('python'));

    const rustRule = config.patterns.find(p => p.id === 'rust-unwrap');
    assert.equal(rustRule.budget['src/lib.rs'], 1);
    assert.equal(runCheck(root).ok, true);

    fs.appendFileSync(path.join(root, 'src', 'svc.go'), 'func Boom() { panic("x") }\n');
    fs.appendFileSync(path.join(root, 'src', 'job.py'), 'def bad():\n  try:\n    pass\n  except:\n    pass\n');
    const failed = runCheck(root);
    assert.equal(failed.ok, false);
    assert.equal(failed.errors.length, 2);

    fs.writeFileSync(path.join(root, 'src', 'svc.go'), 'package src\nfunc Ok() error { return nil }\n');
    fs.writeFileSync(path.join(root, 'src', 'job.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), 'pub fn clean() -> i32 { 1 }\n');
    const { config: tightened } = tightenConfig(root);
    assert.deepEqual(tightened.patterns.find(p => p.id === 'rust-unwrap').budget, {});
  });
});

test('multi-harness adapter speaks Claude, Codex, Cursor, Cline, Copilot, Windsurf, and Antigravity protocols', () => {
  withTempDir(repo => {
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const x = 1;\n');
    initConfig(repo);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "init"', { cwd: repo, stdio: 'ignore' });

    // Introduce explicit any violation
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export const x: any = 1;\n');

    // 1. Antigravity
    const agy = evaluateHookResult(JSON.stringify({ cwd: repo, terminationReason: 'NO_TOOL_CALL' }));
    assert.equal(agy.exitCode, 0);
    assert.equal(JSON.parse(agy.stdout).decision, 'continue');

    // 2. Claude Code & loop guard
    const claude = evaluateHookResult(JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }));
    assert.equal(JSON.parse(claude.stdout).decision, 'block');
    assert.equal(
      evaluateHookResult(JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: true })).stdout,
      ''
    );

    // 3. Codex CLI
    const codex = evaluateHookResult(JSON.stringify({ cwd: repo }), { harness: 'codex' });
    assert.equal(JSON.parse(codex.stdout).decision, 'block');

    // 4. Cursor
    const cursor = evaluateHookResult(
      JSON.stringify({ workspace_roots: [repo], hook_event_name: 'stop', status: 'completed', loop_count: 0 })
    );
    assert.match(JSON.parse(cursor.stdout).followup_message, /ts-explicit-any/);

    // 5. Cline PreToolUse: passes write_to_file, blocks attempt_completion
    const clineWrite = evaluateHookResult(
      JSON.stringify({ clineVersion: '3.36.0', workspaceRoots: [repo], toolName: 'write_to_file' })
    );
    assert.deepEqual(JSON.parse(clineWrite.stdout), { cancel: false });

    const clineComplete = evaluateHookResult(
      JSON.stringify({ clineVersion: '3.36.0', workspaceRoots: [repo], toolName: 'attempt_completion' })
    );
    const clineCompleteJson = JSON.parse(clineComplete.stdout);
    assert.equal(clineCompleteJson.cancel, true);
    assert.match(clineCompleteJson.errorMessage, /ts-explicit-any/);

    // 6. GitHub Copilot / VS Code Agent Stop hook: exitCode 2 + stderr
    const copilot = evaluateHookResult(JSON.stringify({ cwd: repo }), { harness: 'copilot' });
    assert.equal(copilot.exitCode, 2);
    assert.match(copilot.stderr, /ts-explicit-any/);

    // 7. Windsurf Cascade pre_run_command: ignores npm test, blocks git commit
    const wsTest = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'pre_run_command', tool_info: { command_line: 'npm test' } })
    );
    assert.equal(wsTest.exitCode, 0);
    const wsCommit = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'pre_run_command', tool_info: { command_line: 'git commit -m "wip"' } })
    );
    assert.equal(wsCommit.exitCode, 2);
    assert.match(wsCommit.stderr, /ts-explicit-any/);
  });
});

test('OpenCode native plugin prompts session on session.idle when regressions exist and stops after max retries', async () => {
  await withTempDir(async tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    initConfig(repo);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "init"', { cwd: repo, stdio: 'ignore' });

    const { path: pluginPath } = installHarness('opencode', { homeDir: fakeHome });
    const mod = await import(pathToFileURL(pluginPath).href);
    const prompts = [];
    const pluginInstance = await mod.CodeRatchetPlugin({
      directory: repo,
      client: {
        session: {
          prompt: async req => {
            prompts.push(req);
          },
        },
      },
    });

    // Clean state -> 0 prompts
    await pluginInstance.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
    assert.equal(prompts.length, 0);

    // Violating state -> prompts up to 2 times, then stops looping on 3rd
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a: any = 1;\n');
    await pluginInstance.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
    await pluginInstance.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
    await pluginInstance.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].path.id, 's1');
    assert.match(prompts[0].body.parts[0].text, /ts-explicit-any/);

    // Corrupt .ratchet.json fails open without throwing or prompting
    fs.writeFileSync(path.join(repo, '.ratchet.json'), '{broken json');
    await pluginInstance.event({ event: { type: 'session.idle', properties: { sessionID: 's2' } } });
    assert.equal(prompts.length, 2);
  });
});

test('installer idempotently installs and cleanly uninstalls all 9 global harnesses + Copilot + Git hooks', () => {
  withTempDir(fakeHome => {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }, null, 2)
    );
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');
    fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.factory'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Documents', 'Cline'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codeium', 'windsurf'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.kiro'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });

    for (const target of GLOBAL_HARNESSES) {
      installHarness(target, { homeDir: fakeHome });
      installHarness(target, { homeDir: fakeHome });
    }

    const statuses = detectInstalledHarnesses({ homeDir: fakeHome });
    assert.equal(statuses.length, 9);
    assert.ok(!statuses.some(s => s.target === 'gemini'), 'Gemini CLI must not be present');
    assert.ok(statuses.every(s => s.configured), 'All 9 global harnesses should be configured');

    for (const target of GLOBAL_HARNESSES) {
      uninstallHarness(target, { homeDir: fakeHome });
    }

    const after = detectInstalledHarnesses({ homeDir: fakeHome });
    assert.ok(after.every(s => !s.configured), 'All 9 global harnesses should be cleanly uninstalled');

    const repo = path.join(fakeHome, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    installCopilotRepoHook(repo, { homeDir: fakeHome });
    installGitHook(repo, { homeDir: fakeHome });
    const gitHookBody = fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
    const commitMsgHookBody = fs.readFileSync(path.join(repo, '.git', 'hooks', 'commit-msg'), 'utf8');
    assert.ok(gitHookBody.includes('.code-ratchet'), 'Git pre-commit hook must reference managed runtime');
    assert.ok(commitMsgHookBody.includes('commit-gate commit-msg'), 'Git commit-msg hook must invoke commit-gate');
    assert.ok(fs.existsSync(path.join(repo, '.github', 'hooks', 'code-ratchet.json')));
    assert.ok(fs.existsSync(path.join(repo, '.github', 'prompts', 'ratchet.prompt.md')));
    assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
    assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'commit-msg')));
    uninstallCopilotRepoHook(repo);
    uninstallGitHook(repo);
    assert.ok(!fs.existsSync(path.join(repo, '.github', 'hooks', 'code-ratchet.json')));
    assert.ok(!fs.existsSync(path.join(repo, '.github', 'prompts', 'ratchet.prompt.md')));
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'commit-msg')));
  });
});

test('detectHarness handles explicit overrides and payload signatures without gemini', () => {
  assert.equal(detectHarness({}, 'codex'), 'codex');
  assert.equal(detectHarness({ clineVersion: '3.36.0' }), 'cline');
  assert.equal(detectHarness({ hook_event_name: 'pre_run_command' }), 'windsurf');
  assert.equal(detectHarness({ hook_event_name: 'stop' }), 'cursor');
  assert.equal(detectHarness({ hook_event_name: 'Stop' }), 'claude');
  assert.equal(detectHarness({ continuationActive: false }), 'antigravity');
});

test('tiered caps, DTO/test exemptions, function-size ratchet, and /ratchet slash commands work end-to-end', async () => {
  await withTempDir(async root => {
    // 1. Deep-module tiered caps: UI/TS 1000, Rust/Go/Py 1100
    assert.equal(defaultCapForFile('src/features/App.tsx'), 1000);
    assert.equal(defaultCapForFile('src/lib/store.ts'), 1000);
    assert.equal(defaultCapForFile('src-tauri/src/engine.rs'), 1100);

    // 2. DTO, contracts, schema, generated, and frontend test files are auto-exempt
    assert.equal(isSizeExemptPath('src-tauri/src/commands/dto.rs'), true);
    assert.equal(isSizeExemptPath('src/lib/contracts.ts'), true);
    assert.equal(isSizeExemptPath('src/store/chat.test.mjs'), true);
    assert.equal(isSizeExemptPath('api/service.pb.go'), true);
    assert.equal(isSizeExemptPath('src/features/chat.tsx'), false);

    // 3. Function-size ratchet blocks newly added >180-line mega-functions
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'svc.ts'), 'export function small() {\n  return 1;\n}\n');
    initConfig(root);
    assert.equal(runCheck(root).ok, true);

    const megaBody = Array.from({ length: 210 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(root, 'src', 'svc.ts'), `function megaFn() {\n${megaBody}\n  return v0;\n}\n`);
    const res = runCheck(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('[function-size] src/svc.ts::megaFn')));

    // Function-level escape hatch allows intentional cohesive function
    fs.writeFileSync(
      path.join(root, 'src', 'svc.ts'),
      `// ratchet-max-fn-lines: 220\nfunction megaFn() {\n${megaBody}\n  return v0;\n}\n`
    );
    assert.equal(runCheck(root).ok, true);
    assert.equal(scanFunctions('def py_fn():\n  a = 1\n  return a\n', '.py')[0].lines, 3);

    // 4. Slash command /ratchet installed & removed cleanly (including Codex native skill + persistent runtime)
    const fakeHome = path.join(root, 'home');
    const claudeRes = installHarness('claude', { homeDir: fakeHome });
    const codexRes = installHarness('codex', { homeDir: fakeHome });
    installHarness('cursor', { homeDir: fakeHome });
    installHarness('opencode', { homeDir: fakeHome });
    assert.equal(claudeRes.slashCommand, '/ratchet');
    assert.equal(codexRes.slashCommand, '/ratchet');
    assert.match(fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8'), /matcher = "Edit\|Write\|MultiEdit\|apply_patch"/);
    const pluginHooks = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'));
    assert.match(pluginHooks.hooks.PreToolUse[0].matcher, /\bapply_patch\b/);
    assert.ok(fs.existsSync(path.join(fakeHome, '.code-ratchet', 'runtime', 'bin', 'code-ratchet.mjs')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'ratchet', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.config', 'opencode', 'commands', 'ratchet.md')));
    uninstallHarness('claude', { homeDir: fakeHome });
    uninstallHarness('codex', { homeDir: fakeHome });
    assert.ok(!fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')));
    assert.ok(!fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'ratchet', 'SKILL.md')));
  });
});

test('rust-silent-discard, ts-empty-catch, and long-line rules freeze baselines and block regressions', () => {
  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(root, 'src', 'lib.rs'),
      [
        'pub fn legacy() {',
        '    let _ = std::fs::remove_file("/tmp/nonexistent");',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    fn t() { let _ = Some(1); }',
        '}',
      ].join('\n') + '\n'
    );
    fs.writeFileSync(
      path.join(root, 'src', 'app.ts'),
      'export function run(p: Promise<void>) {\n  p.catch(() => {});\n}\n'
    );

    const { config } = initConfig(root);
    const discardRule = config.patterns.find(p => p.id === 'rust-silent-discard');
    const catchRule = config.patterns.find(p => p.id === 'ts-empty-catch');
    const longRule = config.patterns.find(p => p.id === 'long-line');
    assert.ok(discardRule && catchRule && longRule);
    assert.equal(discardRule.budget['src/lib.rs'], 1);
    assert.equal(catchRule.budget['src/app.ts'], 1);
    assert.deepEqual(longRule.budget, {});
    assert.equal(runCheck(root).ok, true);

    // Introduce new violations for all 3 rules
    fs.writeFileSync(
      path.join(root, 'src', 'lib.rs'),
      [
        'pub fn legacy() {',
        '    let _ = std::fs::remove_file("/tmp/a");',
        '    let _ = std::fs::remove_file("/tmp/b");',
        '}',
      ].join('\n') + '\n'
    );
    const longExpr = `export const packed = "${'x'.repeat(170)}";`;
    fs.writeFileSync(
      path.join(root, 'src', 'app.ts'),
      `export function run(p: Promise<void>) {\n  p.catch(() => {});\n  try { JSON.parse("{}"); } catch {}\n}\n${longExpr}\n`
    );

    const failed = runCheck(root);
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some(e => e.includes('[rust-silent-discard]')));
    assert.ok(failed.errors.some(e => e.includes('[ts-empty-catch]')));
    assert.ok(failed.errors.some(e => e.includes('[long-line]') && e.includes('chars)')));

    // tighten must NOT grant new exemptions to violating files
    tightenConfig(root);
    assert.equal(runCheck(root).ok, false);
  });
});

test('--json CLI output, boolean flag ordering, --readonly check, and .ratchet.json.lock recovery work cleanly', () => {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');

  // Boolean flags before positional dir must NOT swallow the directory
  const parsed = parseArgs(['check', '--json', '--changed', '/tmp/demo-repo']);
  assert.deepEqual(parsed.positional, ['check', '/tmp/demo-repo']);
  assert.equal(parsed.flags.json, true);
  assert.equal(parsed.flags.changed, true);

  withTempDir(root => {
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), 'pub fn a() -> i32 { Some(1).unwrap() }\n');

    // Stale lockfile from dead PID is automatically recovered
    fs.writeFileSync(
      path.join(root, LOCK_NAME),
      JSON.stringify({ pid: 99999999, createdAt: Date.now() - 60_000 })
    );
    const lockResult = withConfigLock(root, () => {
      assert.ok(fs.existsSync(path.join(root, LOCK_NAME)), 'lockfile exists while held');
      return 42;
    });
    assert.equal(lockResult, 42);
    assert.ok(!fs.existsSync(path.join(root, LOCK_NAME)), 'lockfile removed after release');

    // CLI init --json
    const initJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'init', '--json', root], { encoding: 'utf8' })
    );
    assert.equal(initJson.enabled, true);
    assert.equal(initJson.ok, true);
    assert.ok(initJson.activeRules.includes('rust-unwrap'));
    assert.ok(initJson.activeRules.includes('rust-silent-discard'));
    assert.ok(initJson.activeRules.includes('long-line'));

    // Preserve unknown top-level fields and test --dry-run vs real tighten
    const cfgPath = path.join(root, '.ratchet.json');
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    rawCfg.customMetadata = { owner: 'keylo' };
    fs.writeFileSync(cfgPath, `${JSON.stringify(rawCfg, null, 2)}\n`);

    // Clean legacy unwrap -> status --repo-only --json shows tightenHints
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), 'pub fn a() -> i32 { 1 }\n');
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'status', root, '--repo-only', '--json'], { encoding: 'utf8' })
    );
    assert.equal(statusJson.enabled, true);
    assert.equal(statusJson.ok, true);
    assert.ok(statusJson.tightenHints.length >= 1);

    // --readonly check reports tightenHints without modifying .ratchet.json on disk
    const beforeText = fs.readFileSync(cfgPath, 'utf8');
    const roJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'check', '--readonly', '--json', root], { encoding: 'utf8' })
    );
    assert.equal(roJson.ok, true);
    assert.equal(roJson.autoTightened, 0);
    assert.ok(roJson.tightenHints.length >= 1);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeText, '--readonly must not write .ratchet.json');

    // Normal check auto-tightens .ratchet.json and preserves unknown fields
    const autoJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'check', '--json', root], { encoding: 'utf8' })
    );
    assert.equal(autoJson.ok, true);
    assert.ok(autoJson.autoTightened >= 1);
    const afterCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(afterCfg.customMetadata, { owner: 'keylo' });
    assert.deepEqual(afterCfg.patterns.find(p => p.id === 'rust-unwrap').budget, {});
  });
});

test('auto-upgrade non-destructively backfills v1.2+/complexity rules & functionSize across legacy projects', () => {
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');

  withTempDir(workspace => {
    // Project A: legacy v1.0 config (no functionSize, no tierMaxLines, only rust-unwrap; has legacy silent discard + long line + custom extraChecks)
    const projA = path.join(workspace, 'proj-a');
    fs.mkdirSync(path.join(projA, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projA, 'Cargo.toml'), '[package]\nname = "a"\n');
    const longLine = `pub fn legacy() -> i32 { let _ = Some(1); let msg = "${'a'.repeat(165)}"; msg.len() as i32 }`;
    fs.writeFileSync(path.join(projA, 'src', 'lib.rs'), `${longLine}\n`);
    fs.writeFileSync(
      path.join(projA, '.ratchet.json'),
      JSON.stringify(
        {
          version: 1,
          roots: ['src'],
          extensions: ['.rs'],
          ignore: ['custom-ignore'],
          fileSize: {
            defaultMaxLines: 800,
            roots: ['src'],
            exclude: ['_tests.rs'],
            maxLines: { 'src/old_removed.rs': 950 },
          },
          patterns: [
            {
              id: 'rust-unwrap',
              roots: ['src'],
              extensions: ['.rs'],
              pattern: '\\.unwrap\\s*\\(\\s*\\)',
              budget: { 'src/lib.rs': 3 },
            },
          ],
          extraChecks: [{ name: 'echo', command: 'node -e "process.exit(0)"' }],
        },
        null,
        2
      )
    );

    // Project B: legacy TS/React project with 1050-line .tsx (under old flat 1200 cap, over new 1000 .tsx tier cap) and empty catch
    const projB = path.join(workspace, 'proj-b');
    fs.mkdirSync(path.join(projB, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projB, 'tsconfig.json'), '{}');
    const tsxLines = Array.from({ length: 1050 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    fs.writeFileSync(
      path.join(projB, 'src', 'View.tsx'),
      `${tsxLines}\nexport function swallow(p: Promise<void>) { p.catch(() => {}); }\n`
    );
    fs.writeFileSync(
      path.join(projB, '.ratchet.json'),
      JSON.stringify(
        {
          version: 1,
          roots: ['src'],
          extensions: ['.ts', '.tsx'],
          fileSize: { defaultMaxLines: 1200, roots: ['src'], maxLines: {} },
          patterns: [
            {
              id: 'ts-explicit-any',
              roots: ['src'],
              extensions: ['.ts', '.tsx'],
              pattern: '(?::\\s*any\\b|\\bas\\s+any\\b)',
              budget: {},
            },
          ],
        },
        null,
        2
      )
    );


    // 1. Readonly CLI check touches nothing on disk while reporting auto-upgrade is not applied
    const beforeA = fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8');
    const roRes = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'check', projA, '--readonly', '--json'], { encoding: 'utf8' })
    );
    assert.equal(roRes.autoUpgraded, false);
    assert.equal(fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8'), beforeA);

    // 2. Running standard `code-ratchet check` auto-upgrades both legacy projects non-destructively
    const liveA = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'check', projA, '--json'], { encoding: 'utf8' })
    );
    const liveB = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'check', projB, '--json'], { encoding: 'utf8' })
    );
    assert.equal(liveA.ok, true);
    assert.equal(liveA.autoUpgraded, true);
    assert.equal(liveB.ok, true);
    assert.equal(liveB.autoUpgraded, true);

    // Verify Project A preserved custom ignore/extraChecks, tightened rust-unwrap (3 -> 0), removed stale file watermark, and froze rust-silent-discard + long-line!
    const cfgA = JSON.parse(fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8'));
    assert.deepEqual(cfgA.ignore, ['custom-ignore']);
    assert.equal(cfgA.extraChecks.length, 1);
    assert.ok(cfgA.functionSize.enabled);
    assert.ok(cfgA.complexity.enabled);
    assert.deepEqual(cfgA.fileSize.maxLines, {});
    assert.deepEqual(cfgA.patterns.find(p => p.id === 'rust-unwrap').budget, {});
    assert.equal(cfgA.patterns.find(p => p.id === 'rust-silent-discard').budget['src/lib.rs'], 1);
    assert.equal(cfgA.patterns.find(p => p.id === 'long-line').budget['src/lib.rs'], 1);
    assert.equal(runCheck(projA).ok, true);

    // Verify Project B froze 1052-line View.tsx under new .tsx=1000 tier cap AND froze ts-empty-catch=1 so check passes 100%!
    const cfgB = JSON.parse(fs.readFileSync(path.join(projB, '.ratchet.json'), 'utf8'));
    assert.equal(cfgB.fileSize.maxLines['src/View.tsx'], 1052);
    assert.equal(cfgB.patterns.find(p => p.id === 'ts-empty-catch').budget['src/View.tsx'], 1);
    assert.equal(runCheck(projB).ok, true);

    // Confirm maybeAutoEvolveRepo stays idempotent on second run
    const secondRun = maybeAutoEvolveRepo(projA);
    assert.equal(secondRun.autoUpgraded, false);
  });
});

test('scripts/ratchet.mjs forwards CLI args, CLI caps output by default, supports --out, and syncs templates', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cliPath = path.join(rootDir, 'bin', 'code-ratchet.mjs');
  const scriptRunner = path.join(rootDir, 'scripts', 'ratchet.mjs');

  // 1. scripts/ratchet.mjs forwards CLI invocation instead of silently exiting
  const helpOut = execFileSync(process.execPath, [scriptRunner, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage:\s+code-ratchet \[check\]/);

  withTempDir(root => {
    // 2. Output truncation (>15 violations) + --verbose + --out <file>
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(root, 'src', `f${i}.ts`), 'export const v = 1;\n');
    }
    initConfig(root);
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(root, 'src', `f${i}.ts`), 'export const v: any = 1;\n');
    }

    let defaultStderr = '';
    try {
      execFileSync(process.execPath, [cliPath, 'check', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.fail('check should exit non-zero on violations');
    } catch (err) {
      defaultStderr = err.stderr;
    }
    assert.match(defaultStderr, /\.\.\. and 5 more violation\(s\) omitted/);

    let verboseStderr = '';
    try {
      execFileSync(process.execPath, [cliPath, 'check', root, '--verbose'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      verboseStderr = err.stderr;
    }
    assert.ok(!verboseStderr.includes('more violation(s) omitted'));

    const reportPath = path.join(root, 'reports', 'ratchet-report.json');
    let outStdout = '';
    try {
      execFileSync(process.execPath, [cliPath, 'check', root, '--json', '--out', reportPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      outStdout = err.stdout;
    }
    const summaryJson = JSON.parse(outStdout);
    assert.equal(summaryJson.ok, false);
    assert.equal(summaryJson.errorCount, 20);
    const savedReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(savedReport.errors.length, 20);

    // 3. Installed slash command defaults to auto-evolving check and excludes repo dev files from Antigravity plugin copy
    const fakeHome = path.join(root, 'home');
    installHarness('claude', { homeDir: fakeHome });
    installHarness('antigravity', { homeDir: fakeHome });
    const claudeCmd = fs.readFileSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md'), 'utf8');
    assert.ok(claudeCmd.includes('${ARGUMENTS:-check}'));
    assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'test')));
    assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'AGENTS.md')));
  });
});

test('Gate A: installHarness (--link vs copy) + Stop-hook default auto-upgrade & auto-tighten', async () => {
  const realHome = os.homedir();
  const realClaudeCfg = path.join(realHome, '.claude', 'settings.json');
  const realMtimeBefore = fs.existsSync(realClaudeCfg) ? fs.statSync(realClaudeCfg).mtimeMs : null;

  await withTempDir(sandbox => {
    const fakeHome = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });

    // Live-link runtime & Antigravity plugin, then switch cleanly back to copy mode without touching source
    installHarness('claude', { homeDir: fakeHome, link: true });
    installHarness('antigravity', { homeDir: fakeHome, link: true });
    assert.ok(fs.lstatSync(path.join(fakeHome, '.code-ratchet', 'runtime')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet')).isSymbolicLink());

    installHarness('claude', { homeDir: fakeHome, link: false });
    assert.ok(!fs.lstatSync(path.join(fakeHome, '.code-ratchet', 'runtime')).isSymbolicLink());
    uninstallHarness('antigravity', { homeDir: fakeHome });

    // Legacy v1.0 repo (WITHOUT explicit autoTighten: true) -> Stop hook auto-upgrades AND auto-tightens by default
    const repoLazy = path.join(sandbox, 'isolated-lazy-repo');
    fs.mkdirSync(path.join(repoLazy, 'src'), { recursive: true });
    execSync('git init', { cwd: repoLazy, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoLazy, 'Cargo.toml'), '[package]\nname = "lazy"\n');
    fs.writeFileSync(path.join(repoLazy, 'src', 'lib.rs'), 'pub fn clean() -> i32 { 1 }\n');
    fs.writeFileSync(
      path.join(repoLazy, '.ratchet.json'),
      JSON.stringify({
        version: 1,
        roots: ['src'],
        extensions: ['.rs'],
        fileSize: { defaultMaxLines: 800, roots: ['src'], maxLines: {} },
        patterns: [{ id: 'rust-unwrap', roots: ['src'], extensions: ['.rs'], pattern: '\\.unwrap\\s*\\(\\s*\\)', budget: { 'src/lib.rs': 2 } }],
      })
    );
    execSync('git add .', { cwd: repoLazy, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "init"', { cwd: repoLazy, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoLazy, 'src', 'lib.rs'), 'pub fn clean() -> i32 { 2 }\n');

    const hookOut = evaluateHookResult(
      JSON.stringify({ cwd: repoLazy, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(hookOut.exitCode, 0);
    assert.equal(hookOut.stdout, '');
    const evolvedLazy = JSON.parse(fs.readFileSync(path.join(repoLazy, '.ratchet.json'), 'utf8'));
    assert.equal(evolvedLazy.engineGen, CURRENT_ENGINE_GEN);
    assert.ok(evolvedLazy.patterns.some(p => p.id === 'rust-silent-discard'));
    assert.deepEqual(evolvedLazy.patterns.find(p => p.id === 'rust-unwrap').budget, {});

    // Verify real $HOME was never touched
    const realMtimeAfter = fs.existsSync(realClaudeCfg) ? fs.statSync(realClaudeCfg).mtimeMs : null;
    assert.equal(realMtimeAfter, realMtimeBefore);
  });
});

test('Gate B: surgical split call-graph cluster hints, mega-function phase hints, yellow-zone warnings, and anti-gaming defense', async () => {
  await withTempDir(repo => {
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export function ok() {\n  return 1;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'warn.ts'), 'export const w = 1;\n');
    initConfig(repo);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "baseline"', { cwd: repo, stdio: 'ignore' });

    // 1. Yellow-zone warning at >=90% of 1000-line .ts cap (910 lines)
    const yellowBody = Array.from({ length: 909 }, (_, i) => `const c${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'warn.ts'), `${yellowBody}\n`);
    const yellowCheck = runCheck(repo);
    assert.equal(yellowCheck.ok, true);
    assert.ok(yellowCheck.warnings.some(w => w.includes('[yellow-zone] src/warn.ts: 910/1000')));

    // 2. Synthetic 740-line monolith with a cohesive 3-fn invoice cluster + 190-line phased mega-function
    const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `  const ${prefix}_${i} = ${i};`).join('\n');
    const invoiceCluster = [
      'function formatInvoiceRow(n: number) {',
      mkLines('row', 28),
      '  return String(n);',
      '}',
      'function calculateInvoiceTax(n: number) {',
      mkLines('tax', 28),
      '  return n * 2;',
      '}',
      'export function renderInvoiceBundle(n: number) {',
      '  const a = formatInvoiceRow(n);',
      '  const b = calculateInvoiceTax(n);',
      mkLines('bundle', 32),
      '  return a + String(b);',
      '}',
    ].join('\n');

    const megaPipeline = [
      'export function settleOrderPipeline(step: string) {',
      '  // 1. Validate cart payload',
      mkLines('val', 72),
      '  // 2. Reserve warehouse stock',
      mkLines('res', 72),
      '  // 3. Dispatch payment capture',
      mkLines('pay', 72),
      '  return step;',
      '}',
    ].join('\n');

    const fillerFns = Array.from({ length: 15 }, (_, idx) =>
      `export function miscTask${idx}() {\n${mkLines(`m${idx}`, 48)}\n  return ${idx};\n}`
    ).join('\n');

    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), `${invoiceCluster}\n${megaPipeline}\n${fillerFns}\n`);
    const bloated = runCheck(repo);
    assert.equal(bloated.ok, false);
    const fileSizeErr = bloated.errors.find(e => e.startsWith('[file-size] src/billing.ts'));
    const fnSizeErr = bloated.errors.find(e => e.startsWith('[function-size] src/billing.ts::settleOrderPipeline'));
    assert.ok(fileSizeErr, 'Expected file-size violation');
    assert.match(fileSizeErr, /surgical split hint: extract \[formatInvoiceRow, calculateInvoiceTax, renderInvoiceBundle\]/);
    assert.match(fileSizeErr, /invoice.*\.ts/);
    assert.ok(fnSizeErr, 'Expected function-size violation');
    assert.match(fnSizeErr, /surgical fn hint: extract largest internal phase block\(s\)/);

    // 3. Adversarial Anti-Gaming Attacks: AI sneaks header/inline directives onto uncommitted files
    fs.writeFileSync(
      path.join(repo, 'src', 'billing.ts'),
      `// ratchet-max-lines: 9999\n// ratchet-max-fn-lines: 999\n${invoiceCluster}\n${megaPipeline}\n${fillerFns}\n`
    );
    const cheatHeader = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(JSON.parse(cheatHeader.stdout).decision, 'block');
    assert.match(JSON.parse(cheatHeader.stdout).reason, /\[anti-gaming\].*ratchet-max-lines: 9999/);

    // Sneaky inline ratchet-ignore on explicit any
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export const sneaky: any = 1; // ratchet-ignore\n');
    const cheatInline = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(JSON.parse(cheatInline.stdout).decision, 'block');
    assert.match(JSON.parse(cheatInline.stdout).reason, /\[anti-gaming\].*ratchet-ignore/);

    // String literal mentioning ratchet-ignore must NOT false-positive
    fs.writeFileSync(
      path.join(repo, 'src', 'billing.ts'),
      'const note = "do not add ratchet-ignore comments";\nexport function ok() { return note.length; }\n'
    );
    assert.equal(runCheck(repo).ok, true);

    // Explicit human blessing via approveConfig authorizes directive
    fs.writeFileSync(path.join(repo, 'src', 'billing.ts'), 'export const approved: any = 1; // ratchet-ignore\n');
    approveConfig(repo);
    const blessedHook = evaluateHookResult(
      JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(blessedHook.stdout, '');
  });
});

test('file-size yellow-zone density warning surfaces in CLI check and commit-gate but stays silent in Stop Hook', async () => {
  await withTempDir(repo => {
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'dense.ts'), 'export const d = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'airy.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'small.ts'), 'export const s = 1;\n');
    initConfig(repo);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "baseline"', { cwd: repo, stdio: 'ignore' });

    // 920L compact file (0% blank lines) -> triggers yellow-zone WITH high-density hint
    const denseLines = Array.from({ length: 919 }, (_, i) => `const d${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'dense.ts'), `${denseLines}\n`);
    // 920L airy file (10% blank lines, short lines) -> triggers base yellow-zone WITHOUT high-density hint
    const airyLines = Array.from({ length: 919 }, (_, i) => (i % 10 === 0 ? '' : `const a${i} = ${i};`)).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'airy.ts'), `${airyLines}\n`);
    // 400L file (<90%) -> must NOT trigger yellow-zone warning
    const smallLines = Array.from({ length: 399 }, (_, i) => `const s${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'small.ts'), `${smallLines}\n`);

    // 1. CLI check surfaces both yellow-zone warnings accurately
    const cliRes = runCheck(repo);
    assert.equal(cliRes.ok, true);
    const denseWarn = cliRes.warnings.find(w => w.includes('[yellow-zone] src/dense.ts: 920/1000 lines (92%)'));
    const airyWarn = cliRes.warnings.find(w => w.includes('[yellow-zone] src/airy.ts: 920/1000 lines (92%)'));
    assert.ok(
      denseWarn && denseWarn.includes('high density') && denseWarn.includes("'refactor:'"),
      `expected high-density warning with refactor guidance, got: ${denseWarn}`
    );
    assert.ok(airyWarn && !airyWarn.includes('high density'), `airy file must not flag high density, got: ${airyWarn}`);
    assert.equal(cliRes.warnings.some(w => w.includes('src/small.ts')), false, 'file <90% must not warn');

    // 2. Reverse: Stop Hook mode omits file-size yellow-zone warnings
    const stopRes = runCheck(repo, {
      changedOnly: true,
      changedRelSet: new Set(['src/dense.ts', 'src/airy.ts']),
      isHook: true,
      isCommitGate: false,
      isPreEdit: false,
    });
    assert.equal(stopRes.ok, true);
    assert.equal(
      stopRes.warnings.some(w => w.includes('src/dense.ts') || w.includes('src/airy.ts')),
      false,
      `Stop Hook must skip file-size yellow-zone warnings, got: ${stopRes.warnings.join('; ')}`
    );
  });
});

test('slash-command templates resolve verify-playbook.md path and buildHookCommand fast-routes session-start', () => {
  const localMd = buildSlashCommandMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs');
  const portableMd = buildPortableSlashCommandMarkdown();
  const expectedLocal = path.resolve('/opt/code-ratchet', 'skills', 'ratchet', 'verify-playbook.md');
  const expectedPortable = '$HOME/.code-ratchet/runtime/skills/ratchet/verify-playbook.md';

  // Positive: resolved absolute / $HOME paths present
  assert.ok(localMd.includes(expectedLocal), `local slash-command must include ${expectedLocal}`);
  assert.ok(portableMd.includes(expectedPortable), `portable slash-command must include ${expectedPortable}`);

  // Negative: bare unprefixed `skills/ratchet/verify-playbook.md` must not appear
  assert.equal(localMd.includes('`skills/ratchet/verify-playbook.md`'), false);
  assert.equal(portableMd.includes('`skills/ratchet/verify-playbook.md`'), false);

  // Fast-route session-start to scripts/stop-hook.mjs; keep pre-edit routed to pre-edit-hook.mjs
  const repoBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');
  const ssCmd = buildHookCommand('antigravity', repoBin, 'session-start');
  assert.ok(ssCmd.includes('stop-hook.mjs') && ssCmd.includes('--event session-start'), `unexpected session-start cmd: ${ssCmd}`);
  const preCmd = buildHookCommand('claude', repoBin, 'pre-edit');
  assert.ok(preCmd.includes('pre-edit-hook.mjs') && !preCmd.includes('--event'), `unexpected pre-edit cmd: ${preCmd}`);
});
