import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LOCK_NAME,
  defaultCapForFile,
  discoverRatchetProjects,
  initConfig,
  isSizeExemptPath,
  runCheck,
  scanFunctions,
  tightenConfig,
  upgradeConfig,
  withConfigLock,
} from '../src/core.mjs';
import { parseArgs } from '../bin/code-ratchet.mjs';
import { detectHarness, evaluateHookResult } from '../src/hook.mjs';
import {
  GLOBAL_HARNESSES,
  detectInstalledHarnesses,
  installCopilotRepoHook,
  installGitHook,
  installHarness,
  uninstallCopilotRepoHook,
  uninstallGitHook,
  uninstallHarness,
} from '../src/installer.mjs';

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
    fs.writeFileSync(path.join(root, 'src', 'job.py'), 'def ok():\n    return True\n');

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
    installGitHook(repo);
    assert.ok(fs.existsSync(path.join(repo, '.github', 'hooks', 'code-ratchet.json')));
    assert.ok(fs.existsSync(path.join(repo, '.github', 'prompts', 'ratchet.prompt.md')));
    assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
    uninstallCopilotRepoHook(repo);
    uninstallGitHook(repo);
    assert.ok(!fs.existsSync(path.join(repo, '.github', 'hooks', 'code-ratchet.json')));
    assert.ok(!fs.existsSync(path.join(repo, '.github', 'prompts', 'ratchet.prompt.md')));
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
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
    // 1. Tiered caps: UI 450, TS 600, Rust/Go/Py 900
    assert.equal(defaultCapForFile('src/features/App.tsx'), 450);
    assert.equal(defaultCapForFile('src/lib/store.ts'), 600);
    assert.equal(defaultCapForFile('src-tauri/src/engine.rs'), 900);

    // 2. DTO, contracts, schema, generated, and frontend test files are auto-exempt
    assert.equal(isSizeExemptPath('src-tauri/src/commands/dto.rs'), true);
    assert.equal(isSizeExemptPath('src/lib/contracts.ts'), true);
    assert.equal(isSizeExemptPath('src/store/chat.test.mjs'), true);
    assert.equal(isSizeExemptPath('api/service.pb.go'), true);
    assert.equal(isSizeExemptPath('src/features/chat.tsx'), false);

    // 3. Function-size ratchet blocks newly added >120-line mega-functions
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'svc.ts'), 'export function small() {\n  return 1;\n}\n');
    initConfig(root);
    assert.equal(runCheck(root).ok, true);

    const megaBody = Array.from({ length: 130 }, (_, i) => `  const v${i} = ${i};`).join('\n');
    fs.writeFileSync(path.join(root, 'src', 'svc.ts'), `export function megaFn() {\n${megaBody}\n  return v0;\n}\n`);
    const res = runCheck(root);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('[function-size] src/svc.ts::megaFn')));

    // Function-level escape hatch allows intentional cohesive function
    fs.writeFileSync(
      path.join(root, 'src', 'svc.ts'),
      `// ratchet-max-fn-lines: 160\nexport function megaFn() {\n${megaBody}\n  return v0;\n}\n`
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

    // tighten (allowRaise=false) must NOT grant new exemptions to violating files
    tightenConfig(root, false);
    assert.equal(runCheck(root).ok, false);
  });
});

test('--json CLI output, boolean flag ordering, --dry-run tighten, and .ratchet.json.lock recovery work cleanly', () => {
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

    // --dry-run reports changes without modifying .ratchet.json on disk
    const beforeText = fs.readFileSync(cfgPath, 'utf8');
    const dryJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'tighten', '--dry-run', '--json', root], { encoding: 'utf8' })
    );
    assert.equal(dryJson.dryRun, true);
    assert.ok(dryJson.changes.some(c => c.kind === 'pattern' && c.ruleId === 'rust-unwrap' && c.from === 1 && c.to === 0));
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), beforeText, '--dry-run must not write .ratchet.json');

    // Real tighten writes .ratchet.json and preserves unknown fields
    const tightenJson = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'tighten', '--json', root], { encoding: 'utf8' })
    );
    assert.equal(tightenJson.dryRun, false);
    assert.equal(tightenJson.tightenHints.length, 0);
    const afterCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.deepEqual(afterCfg.customMetadata, { owner: 'keylo' });
  });
});

test('upgrade command non-destructively backfills v1.2 rules & functionSize across single and batch workspace projects', () => {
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

    // Project B: legacy TS/React project with 500-line .tsx (under old flat 800 cap, over new 450 .tsx tier cap) and empty catch
    const projB = path.join(workspace, 'proj-b');
    fs.mkdirSync(path.join(projB, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projB, 'tsconfig.json'), '{}');
    const tsxLines = Array.from({ length: 500 }, (_, i) => `export const v${i} = ${i};`).join('\n');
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
          fileSize: { defaultMaxLines: 800, roots: ['src'], maxLines: {} },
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

    const discovered = discoverRatchetProjects(workspace);
    assert.equal(discovered.length, 2);

    // 1. Batch --dry-run across parent workspace directory touches nothing on disk
    const beforeA = fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8');
    const dryBatch = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'upgrade', workspace, '--dry-run', '--json'], { encoding: 'utf8' })
    );
    assert.equal(dryBatch.dryRun, true);
    assert.equal(dryBatch.upgradedCount, 2);
    assert.equal(fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8'), beforeA);

    // 2. Real batch upgrade across parent workspace directory
    const liveBatch = JSON.parse(
      execFileSync(process.execPath, [cliPath, 'upgrade', workspace, '--json'], { encoding: 'utf8' })
    );
    assert.equal(liveBatch.ok, true);
    assert.equal(liveBatch.upgradedCount, 2);

    // Verify Project A preserved custom ignore/extraChecks, tightened rust-unwrap (3 -> 0), removed stale file watermark, and froze rust-silent-discard + long-line!
    const cfgA = JSON.parse(fs.readFileSync(path.join(projA, '.ratchet.json'), 'utf8'));
    assert.deepEqual(cfgA.ignore, ['custom-ignore']);
    assert.equal(cfgA.extraChecks.length, 1);
    assert.ok(cfgA.functionSize.enabled);
    assert.deepEqual(cfgA.fileSize.maxLines, {});
    assert.deepEqual(cfgA.patterns.find(p => p.id === 'rust-unwrap').budget, {});
    assert.equal(cfgA.patterns.find(p => p.id === 'rust-silent-discard').budget['src/lib.rs'], 1);
    assert.equal(cfgA.patterns.find(p => p.id === 'long-line').budget['src/lib.rs'], 1);
    assert.equal(runCheck(projA).ok, true);

    // Verify Project B froze 502-line View.tsx under new .tsx=450 tier cap AND froze ts-empty-catch=1 so check passes 100%!
    const cfgB = JSON.parse(fs.readFileSync(path.join(projB, '.ratchet.json'), 'utf8'));
    assert.equal(cfgB.fileSize.maxLines['src/View.tsx'], 502);
    assert.equal(cfgB.patterns.find(p => p.id === 'ts-empty-catch').budget['src/View.tsx'], 1);
    assert.equal(runCheck(projB).ok, true);

    // Confirm upgradeConfig direct API also stays idempotent on second run
    const secondRun = upgradeConfig(projA);
    assert.deepEqual(secondRun.addedRules, []);
    assert.deepEqual(secondRun.changes, []);
  });
});

test('scripts/ratchet.mjs forwards CLI args, CLI caps output by default, supports --out, and syncs templates', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const cliPath = path.join(rootDir, 'bin', 'code-ratchet.mjs');
  const scriptRunner = path.join(rootDir, 'scripts', 'ratchet.mjs');

  // 1. scripts/ratchet.mjs forwards CLI invocation instead of silently exiting
  const helpOut = execFileSync(process.execPath, [scriptRunner, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage:\s+code-ratchet init/);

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

    // 3. Installed slash command auto-selects init vs check and excludes repo dev files from Antigravity plugin copy
    const fakeHome = path.join(root, 'home');
    installHarness('claude', { homeDir: fakeHome });
    installHarness('antigravity', { homeDir: fakeHome });
    const claudeCmd = fs.readFileSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md'), 'utf8');
    assert.ok(claudeCmd.includes('[ -f .ratchet.json ]'));
    assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'test')));
    assert.ok(!fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'AGENTS.md')));
  });
});
