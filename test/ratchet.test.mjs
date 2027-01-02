import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  installGitHook,
  installHarness,
  uninstallGitHook,
  uninstallHarness,
} from '../src/hooks/installer.mjs';
import {
  buildGitHookCommandBlock,
  buildHookCommand,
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
    fs.writeFileSync(path.join(root, 'src', 'job.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(path.join(root, 'src', '__init__.py'), 'from .job import ok, bad\n');

    const { stackTags, config } = initConfig(root);
    assert.ok(stackTags.includes('rust'));
    assert.ok(!stackTags.includes('go'));
    assert.ok(stackTags.includes('python'));

    const rustRule = config.patterns.find(p => p.id === 'rust-unwrap');
    assert.equal(rustRule.budget['src/lib.rs'], 1);
    assert.equal(runCheck(root).ok, true);

    const rsBefore = fs.readFileSync(path.join(root, 'src', 'lib.rs'), 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), `pub fn extra() -> i32 { Some(2).unwrap() }\n${rsBefore}`);
    fs.appendFileSync(path.join(root, 'src', 'job.py'), 'def bad():\n  try:\n    pass\n  except:\n    pass\n');
    const failed = runCheck(root);
    assert.equal(failed.ok, false);
    assert.equal(failed.errors.length, 2);

    fs.writeFileSync(path.join(root, 'src', 'job.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), 'pub fn clean() -> i32 { 1 }\n');
    const { config: tightened } = tightenConfig(root);
    assert.deepEqual(tightened.patterns.find(p => p.id === 'rust-unwrap').budget, {});
  });
});

test('multi-harness adapter speaks Antigravity, Claude, Codex, and Cursor protocols', () => {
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
  });
});

test('installer idempotently installs and cleanly uninstalls all 4 global harnesses + Git hooks and rejects removed targets', () => {
  withTempDir(fakeHome => {
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } }, null, 2)
    );
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');
    fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });

    for (const target of GLOBAL_HARNESSES) {
      installHarness(target, { homeDir: fakeHome });
      installHarness(target, { homeDir: fakeHome });
    }

    const removedTargets = ['opencode', 'droid', 'cline', 'copilot', 'windsurf', 'kiro', 't3code', 'gemini'];
    const statuses = detectInstalledHarnesses({ homeDir: fakeHome });
    assert.deepEqual(statuses.map(s => s.target), ['claude', 'codex', 'cursor', 'antigravity']);
    for (const removed of removedTargets) {
      assert.ok(!statuses.some(s => s.target === removed), `${removed} must not be present`);
      assert.throws(() => installHarness(removed, { homeDir: fakeHome }), /Unsupported global harness target/);
      assert.throws(() => uninstallHarness(removed, { homeDir: fakeHome }), /Unsupported global harness target/);
    }
    assert.ok(statuses.every(s => s.configured), 'All 4 global harnesses should be configured');

    for (const target of GLOBAL_HARNESSES) {
      uninstallHarness(target, { homeDir: fakeHome });
    }

    const after = detectInstalledHarnesses({ homeDir: fakeHome });
    assert.ok(after.every(s => !s.configured), 'All 4 global harnesses should be cleanly uninstalled');

    const repo = path.join(fakeHome, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    installGitHook(repo, { homeDir: fakeHome });
    const gitHookBody = fs.readFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
    const commitMsgHookBody = fs.readFileSync(path.join(repo, '.git', 'hooks', 'commit-msg'), 'utf8');
    assert.ok(gitHookBody.includes('.code-ratchet'), 'Git pre-commit hook must reference managed runtime');
    assert.ok(commitMsgHookBody.includes('commit-gate commit-msg'), 'Git commit-msg hook must invoke commit-gate');
    assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
    assert.ok(fs.existsSync(path.join(repo, '.git', 'hooks', 'commit-msg')));
    uninstallGitHook(repo);
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'hooks', 'commit-msg')));
  });
});

test('detectHarness handles explicit overrides and payload signatures for the 4 supported harnesses', () => {
  assert.equal(detectHarness({}, 'codex'), 'codex');
  assert.equal(detectHarness({ hook_event_name: 'stop' }), 'cursor');
  assert.equal(detectHarness({ hook_event_name: 'Stop' }), 'claude');
  assert.equal(detectHarness({ continuationActive: false }), 'antigravity');
  // Removed harness signatures must not resolve to removed names
  assert.equal(detectHarness({ clineVersion: '3.36.0' }), 'antigravity');
  assert.equal(detectHarness({ hook_event_name: 'pre_run_command' }), 'antigravity');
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
    assert.equal(claudeRes.slashCommand, '/ratchet');
    assert.equal(codexRes.slashCommand, '/ratchet');
    assert.match(fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8'), /matcher = "Edit\|Write\|MultiEdit\|apply_patch"/);
    const pluginHooks = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'));
    assert.match(pluginHooks.hooks.PreToolUse[0].matcher, /\bapply_patch\b/);
    assert.ok(fs.existsSync(path.join(fakeHome, '.code-ratchet', 'runtime', 'bin', 'code-ratchet.mjs')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.claude', 'commands', 'ratchet.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.codex', 'skills', 'ratchet', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(fakeHome, '.cursor', 'commands', 'ratchet.md')));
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
  const expectedLocal = path.resolve('/opt/code-ratchet', 'skills', 'ratchet', 'verify-playbook.md');

  // Positive: resolved absolute path present
  assert.ok(localMd.includes(expectedLocal), `local slash-command must include ${expectedLocal}`);

  // Negative: bare unprefixed `skills/ratchet/verify-playbook.md` must not appear
  assert.equal(localMd.includes('`skills/ratchet/verify-playbook.md`'), false);

  // Fast-route session-start to scripts/stop-hook.mjs; keep pre-edit routed to pre-edit-hook.mjs
  const repoBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet.mjs');
  const ssCmd = buildHookCommand('antigravity', repoBin, 'session-start');
  assert.ok(ssCmd.includes('stop-hook.mjs') && ssCmd.includes('--event session-start'), `unexpected session-start cmd: ${ssCmd}`);
  const preCmd = buildHookCommand('claude', repoBin, 'pre-edit');
  assert.ok(preCmd.includes('pre-edit-hook.mjs') && !preCmd.includes('--event'), `unexpected pre-edit cmd: ${preCmd}`);
});

test('extensionless bin/code-ratchet wrapper syncs across plugin/runtime/~/.local/bin and executes via PATH & symlinks', async () => {
  if (process.platform === 'win32') return;
  const repoWrapper = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-ratchet');
  const nodeDir = path.dirname(process.execPath);

  await withTempDir(tmp => {
    const repo = path.join(tmp, 'sample-repo');
    fs.mkdirSync(repo, { recursive: true });

    // 1. Direct & chained-symlink invocation of bin/code-ratchet works cleanly
    const directRes = spawnSync(repoWrapper, ['status', '--repo-only', '--json'], { cwd: repo, encoding: 'utf8' });
    assert.equal(directRes.status, 0, directRes.stderr);
    assert.equal(JSON.parse(directRes.stdout).enabled, false);

    const link1 = path.join(tmp, 'cr-link-1');
    const link2 = path.join(tmp, 'cr-link-2');
    fs.symlinkSync(repoWrapper, link1);
    fs.symlinkSync(link1, link2);
    const symRes = spawnSync(link2, ['status', '--repo-only', '--json'], { cwd: repo, encoding: 'utf8' });
    assert.equal(symRes.status, 0, symRes.stderr);
    assert.equal(JSON.parse(symRes.stdout).enabled, false);

    // 2. Fail-closed when sibling code-ratchet.mjs is missing
    const brokenDir = path.join(tmp, 'broken-bin');
    fs.mkdirSync(brokenDir, { recursive: true });
    const orphanWrapper = path.join(brokenDir, 'code-ratchet');
    fs.copyFileSync(repoWrapper, orphanWrapper);
    fs.chmodSync(orphanWrapper, 0o755);
    const brokenRes = spawnSync(orphanWrapper, ['status'], { cwd: repo, encoding: 'utf8' });
    assert.notEqual(brokenRes.status, 0, 'orphan wrapper without code-ratchet.mjs must fail closed');
    assert.match(brokenRes.stderr, /CLI entrypoint missing/);

    // 3. Antigravity plugin copy syncs executable bin/code-ratchet (even over stale 0644) + updates ~/.local/bin/code-ratchet
    const fakeHome = path.join(tmp, 'home');
    const pluginBinDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'bin');
    fs.mkdirSync(pluginBinDir, { recursive: true });
    const pluginWrapper = path.join(pluginBinDir, 'code-ratchet');
    fs.writeFileSync(pluginWrapper, 'stale\n', { mode: 0o644 });
    const localBin = path.join(fakeHome, '.local', 'bin', 'code-ratchet');
    fs.mkdirSync(path.dirname(localBin), { recursive: true });
    fs.symlinkSync(path.join(pluginBinDir, 'code-ratchet.mjs'), localBin);

    installHarness('antigravity', { homeDir: fakeHome, link: false });
    assert.ok((fs.statSync(pluginWrapper).mode & 0o111) !== 0, 'installed plugin bin/code-ratchet must be executable');
    assert.equal(fs.realpathSync(localBin), fs.realpathSync(pluginWrapper), 'old .mjs symlink should upgrade to bin/code-ratchet');

    const minimalPath = `${pluginBinDir}:${nodeDir}:/usr/bin:/bin`;
    const viaPath = spawnSync('sh', ['-c', 'command -v code-ratchet >/dev/null && code-ratchet status --repo-only --json'], {
      cwd: repo,
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: minimalPath },
    });
    assert.equal(viaPath.status, 0, viaPath.stderr);
    assert.equal(JSON.parse(viaPath.stdout).enabled, false);

    // 4. Managed runtime install also creates executable bin/code-ratchet; uninstalling antigravity re-points ~/.local/bin to runtime
    installHarness('claude', { homeDir: fakeHome, link: false });
    const runtimeWrapper = path.join(fakeHome, '.code-ratchet', 'runtime', 'bin', 'code-ratchet');
    assert.ok((fs.statSync(runtimeWrapper).mode & 0o111) !== 0, 'managed runtime bin/code-ratchet must be executable');
    installHarness('antigravity', { homeDir: fakeHome, link: false });
    uninstallHarness('antigravity', { homeDir: fakeHome });
    assert.equal(fs.realpathSync(localBin), fs.realpathSync(runtimeWrapper), 'uninstall antigravity must fall back ~/.local/bin to runtime');

    // 5. Uninstalling sole antigravity cleans up dangling managed symlink; custom regular file at ~/.local/bin/code-ratchet is preserved
    const soloHome = path.join(tmp, 'solo-home');
    installHarness('antigravity', { homeDir: soloHome, link: false });
    const soloLocalBin = path.join(soloHome, '.local', 'bin', 'code-ratchet');
    assert.ok(fs.existsSync(soloLocalBin));
    uninstallHarness('antigravity', { homeDir: soloHome });
    assert.equal(fs.existsSync(soloLocalBin), false, 'dangling managed ~/.local/bin/code-ratchet must be cleaned up');

    const customHome = path.join(tmp, 'custom-home');
    const customLocalBin = path.join(customHome, '.local', 'bin', 'code-ratchet');
    fs.mkdirSync(path.dirname(customLocalBin), { recursive: true });
    fs.writeFileSync(customLocalBin, '#!/bin/sh\necho custom\n', { mode: 0o755 });
    installHarness('antigravity', { homeDir: customHome, link: false });
    assert.equal(fs.readFileSync(customLocalBin, 'utf8'), '#!/bin/sh\necho custom\n', 'custom user file must not be clobbered');

    // 6. Relative symlink through a symlinked parent directory resolves physically (cd -P / pwd -P)
    const relTargetDir = path.join(tmp, 'real', 'bin-target');
    const relSubDir = path.join(tmp, 'real', 'sub', 'dir');
    const parentLink = path.join(tmp, 'dir-link');
    fs.mkdirSync(relTargetDir, { recursive: true });
    fs.mkdirSync(relSubDir, { recursive: true });
    fs.copyFileSync(repoWrapper, path.join(relTargetDir, 'code-ratchet'));
    fs.chmodSync(path.join(relTargetDir, 'code-ratchet'), 0o755);
    const repoCliMjs = path.resolve(path.dirname(repoWrapper), 'code-ratchet.mjs');
    fs.writeFileSync(
      path.join(relTargetDir, 'code-ratchet.mjs'),
      `import ${JSON.stringify(repoCliMjs)};\n`
    );
    fs.symlinkSync(path.join('..', '..', 'bin-target', 'code-ratchet'), path.join(relSubDir, 'rel-link'));
    fs.symlinkSync(relSubDir, parentLink);
    const relSymRes = spawnSync(path.join(parentLink, 'rel-link'), ['status', '--repo-only', '--json'], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(relSymRes.status, 0, relSymRes.stderr);
    assert.equal(JSON.parse(relSymRes.stdout).enabled, false);

    // 7. Custom user symlink containing "code-ratchet" & unrelated dangling symlink survive install + uninstall
    const customSymHome = path.join(tmp, 'custom-sym-home');
    const customWrapper = path.join(tmp, 'custom', 'my-code-ratchet-wrapper');
    fs.mkdirSync(path.dirname(customWrapper), { recursive: true });
    fs.writeFileSync(customWrapper, '#!/bin/sh\necho wrapper\n', { mode: 0o755 });
    const customSymBin = path.join(customSymHome, '.local', 'bin', 'code-ratchet');
    fs.mkdirSync(path.dirname(customSymBin), { recursive: true });
    fs.symlinkSync(customWrapper, customSymBin);
    installHarness('antigravity', { homeDir: customSymHome, link: false });
    installHarness('claude', { homeDir: customSymHome, link: false });
    uninstallHarness('antigravity', { homeDir: customSymHome });
    assert.equal(fs.lstatSync(customSymBin).isSymbolicLink(), true, 'custom symlink must remain a symlink');
    assert.equal(fs.readlinkSync(customSymBin), customWrapper, 'custom symlink containing marker must never be clobbered or deleted');

    const danglingHome = path.join(tmp, 'dangling-home');
    const missingTarget = path.join(tmp, 'missing', 'custom-tool');
    const danglingBin = path.join(danglingHome, '.local', 'bin', 'code-ratchet');
    fs.mkdirSync(path.dirname(danglingBin), { recursive: true });
    fs.symlinkSync(missingTarget, danglingBin);
    installHarness('antigravity', { homeDir: danglingHome, link: false });
    installHarness('claude', { homeDir: danglingHome, link: false });
    uninstallHarness('antigravity', { homeDir: danglingHome });
    assert.equal(fs.lstatSync(danglingBin).isSymbolicLink(), true, 'unrelated dangling symlink must remain a symlink');
    assert.equal(fs.readlinkSync(danglingBin), missingTarget, 'unrelated dangling symlink must never be clobbered or deleted');
  });
});

test('pre-commit hook prefers code-ratchet on PATH, falls back cleanly, blocks cycles/oversized files, and fails closed when missing', async () => {
  if (process.platform === 'win32') return;
  const nodeDir = path.dirname(process.execPath);

  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'hook-test', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 2;\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.fileSize.defaultMaxLines = 10;
    cfg.fileSize.tierMaxLines = { '.mjs': 10 };
    cfg.boundaries = { mode: 'error', includeTests: false, exclude: [], aliases: {}, noCycles: { enabled: true, mode: 'error' }, rules: [], baseline: { edges: {}, cycles: [] } };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "chore: init"', { cwd: repo, stdio: 'ignore' });

    installHarness('antigravity', { homeDir: fakeHome, link: false });
    installGitHook(repo, { homeDir: fakeHome, link: false });
    const hookFile = path.join(repo, '.git', 'hooks', 'pre-commit');
    const hookText = fs.readFileSync(hookFile, 'utf8');
    assert.ok(hookText.includes('command -v code-ratchet'), 'pre-commit hook must check PATH code-ratchet first');
    assert.ok(hookText.includes('fail-closed'), 'pre-commit hook must include fail-closed error guidance');

    // 1. Oversized file staged -> blocked via PATH code-ratchet (antigravity plugin bin)
    const oversized = Array.from({ length: 15 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), oversized);
    execSync('git add src/a.mjs', { cwd: repo, stdio: 'ignore' });
    const pluginBinDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'bin');
    const oversizedRes = spawnSync('sh', [hookFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: `${pluginBinDir}:${nodeDir}:/usr/bin:/bin` },
    });
    assert.notEqual(oversizedRes.status, 0, 'pre-commit must block oversized file via PATH code-ratchet');
    assert.match(`${oversizedRes.stdout}\n${oversizedRes.stderr}`, /\[file-size\]/);

    // 2. Circular dependency staged -> blocked via fallback managed runtime even when code-ratchet is absent from PATH
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), "import { b } from './b.mjs';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), "import { a } from './a.mjs';\nexport const b = a + 1;\n");
    execSync('git add src/a.mjs src/b.mjs', { cwd: repo, stdio: 'ignore' });
    const cycleRes = spawnSync('sh', [hookFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: `${nodeDir}:/usr/bin:/bin` },
    });
    assert.notEqual(cycleRes.status, 0, 'pre-commit must block circular dependency via fallback path');
    assert.match(`${cycleRes.stdout}\n${cycleRes.stderr}`, /\[boundaries:cycle\]/);

    // 3. Fail-closed when code-ratchet is completely unavailable (no PATH, no runtime, no plugin, no ~/.local/bin)
    fs.rmSync(path.join(fakeHome, '.code-ratchet'), { recursive: true, force: true });
    fs.rmSync(path.join(fakeHome, '.gemini'), { recursive: true, force: true });
    fs.rmSync(path.join(fakeHome, '.local'), { recursive: true, force: true });
    const missingRes = spawnSync('sh', [hookFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: `${nodeDir}:/usr/bin:/bin` },
    });
    assert.notEqual(missingRes.status, 0, 'pre-commit must fail closed when code-ratchet CLI cannot be found');
    assert.match(missingRes.stderr, /fail-closed/i);
    assert.match(missingRes.stderr, /install --all --copy/);

    // 4. Unset HOME under `sh -u` fails closed cleanly (no unbound variable)
    const unsetHomeRes = spawnSync('sh', ['-u', hookFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: `${nodeDir}:/usr/bin:/bin` },
    });
    assert.notEqual(unsetHomeRes.status, 0, 'pre-commit with unset HOME must fail closed');
    assert.match(unsetHomeRes.stderr, /\[code-ratchet\] Error:/);
    assert.doesNotMatch(unsetHomeRes.stderr, /unbound variable/i);

    // 5. Directory at ~/.local/bin/code-ratchet is skipped (Branch 3 -> Branch 5 Antigravity plugin fallback)
    installHarness('antigravity', { homeDir: fakeHome, link: false });
    assert.equal(fs.existsSync(path.join(fakeHome, '.code-ratchet')), false, 'runtime must stay absent so Branch 2/4 cannot short-circuit Branch 3');
    fs.rmSync(path.join(fakeHome, '.local', 'bin', 'code-ratchet'), { recursive: true, force: true });
    fs.mkdirSync(path.join(fakeHome, '.local', 'bin', 'code-ratchet'), { recursive: true });
    const dirFallbackRes = spawnSync('sh', [hookFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: `${nodeDir}:/usr/bin:/bin` },
    });
    assert.notEqual(dirFallbackRes.status, 0, 'pre-commit must skip directory, fall back to Antigravity plugin, and block cycle');
    assert.match(`${dirFallbackRes.stdout}\n${dirFallbackRes.stderr}`, /\[boundaries:cycle\]/);
  });
});

test('commit-msg hook forwards $1 through bin/code-ratchet and buildGitHookCommandBlock POSIX single-quotes paths', async () => {
  if (process.platform === 'win32') return;
  const nodeDir = path.dirname(process.execPath);

  // 1. POSIX single-quoting contract (prevents $()/backtick expansion and escapes single quotes)
  const trickyBin = "/opt/dir's/$(touch /tmp/pwn)/code-ratchet";
  const block = buildGitHookCommandBlock('pre-commit', trickyBin, { preferPinnedBin: true });
  const expectedQuoted = "'/opt/dir'\\''s/$(touch /tmp/pwn)/code-ratchet'";
  assert.ok(block.includes(`[ -f ${expectedQuoted} ] && [ -x ${expectedQuoted} ]`), block);
  assert.ok(block.includes(`${expectedQuoted} commit-gate pre-commit "$_cr_root"`), block);
  assert.ok(block.includes('[ -n "${HOME:-}" ] && [ -f "$HOME/.local/bin/code-ratchet" ] && [ -x "$HOME/.local/bin/code-ratchet" ]'), block);
  assert.equal(block.includes('"$HOME/.local/bin/code-ratchet" ') && !block.includes('[ -f "$HOME/.local/bin/code-ratchet" ]'), false);

  await withTempDir(tmp => {
    const fakeHome = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'msg-test', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n');
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.commit = { mode: 'strict', calibrated: true, maxFiles: 15, maxLines: 1000, requireBody: false };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git -c user.name="t" -c user.email="t@t" commit -m "chore: init"', { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 2;\n');
    execSync('git add src/a.mjs', { cwd: repo, stdio: 'ignore' });

    installHarness('antigravity', { homeDir: fakeHome, link: false });
    installGitHook(repo, { homeDir: fakeHome, link: false });
    const commitMsgHook = path.join(repo, '.git', 'hooks', 'commit-msg');
    const pluginBinDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'code-ratchet', 'bin');
    const env = { HOME: fakeHome, PATH: `${pluginBinDir}:${nodeDir}:/usr/bin:/bin` };

    const badEmpty = path.join(tmp, 'EMPTY_MSG');
    const badNonConv = path.join(tmp, 'BAD_MSG');
    const goodMsg = path.join(tmp, 'GOOD_MSG');
    fs.writeFileSync(badEmpty, '\n');
    fs.writeFileSync(badNonConv, 'updated stuff\n');
    fs.writeFileSync(goodMsg, 'feat(core): add sample module\n');

    const emptyRes = spawnSync('sh', [commitMsgHook, badEmpty], { cwd: repo, encoding: 'utf8', env });
    assert.notEqual(emptyRes.status, 0, 'empty commit message must be blocked');
    assert.match(`${emptyRes.stdout}\n${emptyRes.stderr}`, /\[commit:msg\]/);

    const badRes = spawnSync('sh', [commitMsgHook, badNonConv], { cwd: repo, encoding: 'utf8', env });
    assert.notEqual(badRes.status, 0, 'non-conventional commit message must be blocked');
    assert.match(`${badRes.stdout}\n${badRes.stderr}`, /\[commit:msg\]/);

    const goodRes = spawnSync('sh', [commitMsgHook, goodMsg], { cwd: repo, encoding: 'utf8', env });
    assert.equal(goodRes.status, 0, `valid commit message must pass, got: ${goodRes.stderr}`);
  });
});
