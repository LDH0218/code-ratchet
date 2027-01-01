import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { parseRatchetConfig } from '../src/contracts.mjs';
import { initConfig, runCheck } from '../src/core.mjs';
import { analyzeVerifySkillHealth, collectVerifySkillReminder, formatVerifySkillLines } from '../src/guards/verify-skill.mjs';
import { evaluatePreCommitCommand, runCommitGate } from '../src/hooks/commit-guard.mjs';
import { installHarness } from '../src/hooks/installer.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(root) {
  git(root, ['init']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test User']);
}

const VALID_SKILL_MD = `---
name: verify-demo
description: "Verify Demo app end to end"
---

# Verify Demo

## Launch
Start via \`npm run dev\`.
`;

const VALID_FEATURES_README = `# Demo features

- [Home](./home.md)
`;

const VALID_FEATURE_HOME = `# Home

Verify home screen.
`;

test('verify-skill probe: pure library stays silent (not-applicable) while runnable apps report missing', () => {
  const libDir = makeTempDir('ratchet-vs-lib-');
  const appDir = makeTempDir('ratchet-vs-app-');
  try {
    writeFiles(libDir, {
      'package.json': JSON.stringify({ name: 'pure-math', version: '1.0.0', exports: './src/index.mjs' }),
      'src/index.mjs': 'export function add(a, b) { return a + b; }\n',
    });
    initConfig(libDir);
    const libHealth = analyzeVerifySkillHealth(libDir);
    assert.equal(libHealth.status, 'not-applicable');
    assert.deepEqual(formatVerifySkillLines(libHealth), []);
    const libDebt = analyzeDebt(libDir, { skipArch: true });
    assert.equal(libDebt.verifySkill.status, 'not-applicable');
    assert.ok(!formatDebtReport(libDebt).join('\n').includes('[verify-skill:'));

    writeFiles(appDir, {
      'package.json': JSON.stringify({ name: 'web-app', version: '1.0.0', scripts: { dev: 'vite' }, dependencies: { vite: '^5.0.0' } }),
      'src/routes/home.mjs': 'export function renderHome() { return "home"; }\n',
    });
    initConfig(appDir);
    const appHealth = analyzeVerifySkillHealth(appDir);
    assert.equal(appHealth.status, 'missing');
    assert.equal(appHealth.recommendedAction, 'create');
    assert.ok(appHealth.surfaces.includes('app') || appHealth.surfaces.includes('web'));
    const appDebt = analyzeDebt(appDir, { skipArch: true });
    const appDebtText = formatDebtReport(appDebt).join('\n');
    assert.ok(appDebtText.includes('[verify-skill:missing]'));
    assert.ok(appDebtText.includes('$HOME/.code-ratchet/runtime/skills/ratchet/verify-playbook.md'));
    assert.ok(appDebtText.includes('skills/ratchet/verify-playbook.md'));

    // Missing verify skill must never nag during commits
    assert.equal(collectVerifySkillReminder(appDir, [{ file: 'src/routes/home.mjs', status: 'A' }]), null);
  } finally {
    fs.rmSync(libDir, { recursive: true, force: true });
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('verify-skill probe: detects frontmatter, dead feature links, unindexed features, and clean ok state', () => {
  const repo = makeTempDir('ratchet-vs-index-');
  try {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { dev: 'node server.mjs' } }),
      '.agents/skills/verify-demo/SKILL.md': '# Missing frontmatter\n',
      '.agents/skills/verify-demo/features/README.md': '# Features\n\n- [Home](./home.md)\n- [Ghost](./ghost.md)\n',
      '.agents/skills/verify-demo/features/home.md': VALID_FEATURE_HOME,
      '.agents/skills/verify-demo/features/billing.md': '# Billing\n',
    });
    const drifted = analyzeVerifySkillHealth(repo, { skipGit: true });
    assert.equal(drifted.status, 'index-drift');
    assert.equal(drifted.skills[0].missingFrontmatter, true);
    assert.deepEqual(drifted.skills[0].indexIssues.deadLinks, ['./ghost.md']);
    assert.deepEqual(drifted.skills[0].indexIssues.unindexedFiles, ['billing.md']);
    assert.ok(formatVerifySkillLines(drifted).join('\n').includes('[verify-skill:index]'));

    // Fix frontmatter, dead link, and index billing.md -> clean ok
    writeFiles(repo, {
      '.agents/skills/verify-demo/SKILL.md': VALID_SKILL_MD,
      '.agents/skills/verify-demo/features/README.md': '# Features\n\n- [Home](./home.md)\n- [Billing](./billing.md)\n',
    });
    const ok = analyzeVerifySkillHealth(repo, { skipGit: true });
    assert.equal(ok.status, 'ok');
    assert.deepEqual(formatVerifySkillLines(ok), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('verify-skill staleness & commit-gate reminder: uncommitted skill stays quiet, new/churned entrypoints warn once non-blocking', () => {
  const repo = makeTempDir('ratchet-vs-stale-');
  try {
    initGitRepo(repo);
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'demo-cli', version: '1.0.0', bin: { demo: './bin/demo.mjs' } }),
      'bin/demo.mjs': 'export function main() { return 0; }\n',
      'src/routes/home.mjs': 'export function home() { return "home"; }\n',
      '.agents/skills/verify-demo/SKILL.md': VALID_SKILL_MD,
      '.agents/skills/verify-demo/features/README.md': VALID_FEATURES_README,
      '.agents/skills/verify-demo/features/home.md': VALID_FEATURE_HOME,
    });
    initConfig(repo);

    // Brand-new uncommitted verify skill must not false-alarm on git staleness
    const preCommitHealth = analyzeVerifySkillHealth(repo);
    assert.equal(preCommitHealth.status, 'ok');
    assert.equal(preCommitHealth.skills[0].staleness.committed, false);

    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: initial baseline with verify-demo']);
    assert.equal(analyzeVerifySkillHealth(repo).status, 'ok');

    // Add a brand-new entrypoint route and stage it -> triggers non-blocking session-once reminder
    writeFiles(repo, {
      'src/routes/checkout.mjs': 'export function checkout() { return "ok"; }\n',
    });
    git(repo, ['add', 'src/routes/checkout.mjs']);

    const firstCmd = 'git commit -m "feat(routes): add checkout route\n\nWhy: checkout flow\nChanges: add checkout.mjs\nVerified: unit test"';
    const firstRes = evaluatePreCommitCommand(firstCmd, repo, { sessionId: 'sess-vs-1', env: {} });
    assert.equal(firstRes.decision, 'allow', 'verify-skill reminder must remain non-blocking to avoid referee isolation deadlock');
    assert.equal(firstRes.verifySkillReminder?.status, 'stale');
    assert.match(firstRes.verifySkillReminder?.message ?? '', /\[verify-skill:stale\]/);

    // Same session dedupes silently
    const secondRes = evaluatePreCommitCommand(firstCmd, repo, { sessionId: 'sess-vs-1', env: {} });
    assert.equal(secondRes.decision, 'allow');
    assert.equal(secondRes.verifySkillReminder, null);

    // Env kill-switch suppresses reminder in fresh session
    const disabledRes = evaluatePreCommitCommand(firstCmd, repo, {
      sessionId: 'sess-vs-2',
      env: { CODE_RATCHET_VERIFY_SKILL_REMINDER: 'off' },
    });
    assert.equal(disabledRes.verifySkillReminder, null);

    // PreToolUse shell hook delivers warning on stderr while allowing commit
    const hookPayload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-vs-hook',
      cwd: repo,
      tool_name: 'Bash',
      tool_input: { command: firstCmd },
    });
    const hookOut = evaluatePreEditResult(hookPayload, { harness: 'claude', cwd: repo, env: {} });
    assert.match(hookOut.stderr ?? '', /\[verify-skill:stale\]/);

    // Commit checkout route -> now committed git diff makes analyzeVerifySkillHealth report stale
    git(repo, ['commit', '-m', 'feat(routes): add checkout route\n\nWhy: checkout\nChanges: add route\nVerified: test']);
    const staleHealth = analyzeVerifySkillHealth(repo);
    assert.equal(staleHealth.status, 'stale');
    assert.deepEqual(staleHealth.skills[0].staleness.newEntrypointFiles, ['src/routes/checkout.mjs']);

    // Native git pre-commit gate surfaces advisory warning without blocking
    writeFiles(repo, { 'src/routes/checkout.mjs': 'export function checkout() { return "v2"; }\n' });
    git(repo, ['add', 'src/routes/checkout.mjs']);
    const gateRes = runCommitGate('pre-commit', repo, undefined, { sessionId: 'sess-vs-native', env: {} });
    assert.equal(gateRes.ok, true);
    assert.ok(gateRes.warnings.some(w => w.includes('[verify-skill:stale]')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('doc-sync covers .cursor/skills verify skill dead path references', () => {
  const repo = makeTempDir('ratchet-vs-cursor-');
  try {
    writeFiles(repo, {
      'src/app.mjs': 'export const app = 1;\n',
      '.cursor/skills/verify-app/SKILL.md': `${VALID_SKILL_MD}\nCheck \`src/app.mjs\`.\n`,
    });
    initConfig(repo);
    assert.equal(runCheck(repo).ok, true);

    writeFiles(repo, {
      '.cursor/skills/verify-app/SKILL.md': `${VALID_SKILL_MD}\nCheck \`src/nonexistent-entry.mjs\`.\n`,
    });
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some(e => e.includes('doc-sync:path') && e.includes('.cursor/skills/verify-app/SKILL.md')));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('verifySkill config contract validation, anti-gaming diff, and Codex playbook bundling', () => {
  assert.ok(parseRatchetConfig({ version: 1, verifySkill: 'off' }));
  assert.ok(parseRatchetConfig({ version: 1, verifySkill: { mode: 'warn', staleCommitThreshold: 2 } }));
  assert.throws(
    () => parseRatchetConfig({ version: 1, verifySkill: { mode: 'error' } }),
    err => err?.code === 'VALIDATION_ERROR'
  );
  assert.throws(
    () => parseRatchetConfig({ version: 1, verifySkill: { staleCommitThreshold: 0 } }),
    err => err?.code === 'VALIDATION_ERROR'
  );
  assert.throws(
    () => parseRatchetConfig({ version: 1, verifySkill: { rogueKey: true } }),
    err => err?.code === 'VALIDATION_ERROR'
  );

  const baseRaw = JSON.stringify({ version: 1 });
  assert.equal(
    classifyRatchetConfigEdit(baseRaw, JSON.stringify({ version: 1, verifySkill: { mode: 'warn', staleCommitThreshold: 2 } })).allow,
    true
  );
  const weakened = classifyRatchetConfigEdit(baseRaw, JSON.stringify({ version: 1, verifySkill: 'off' }));
  assert.equal(weakened.allow, false);
  const raised = classifyRatchetConfigEdit(
    baseRaw,
    JSON.stringify({ version: 1, verifySkill: { mode: 'warn', staleCommitThreshold: 10 } })
  );
  assert.equal(raised.allow, false);

    // Isolated temp homeDir for installer bundling test
  const fakeHome = makeTempDir('ratchet-vs-home-');
  try {
    const installed = installHarness('codex', { homeDir: fakeHome, link: false });
    assert.equal(installed.installed, true);
    const runtimeDir = path.join(fakeHome, '.code-ratchet', 'runtime');
    assert.ok(fs.existsSync(runtimeDir) && !fs.lstatSync(runtimeDir).isSymbolicLink(), 'link: false must copy runtime without symlink');
    const codexVerifyPlaybook = path.join(fakeHome, '.codex', 'skills', 'ratchet', 'verify-playbook.md');
    assert.ok(fs.existsSync(codexVerifyPlaybook), 'Codex install must bundle verify-playbook.md inside skills/ratchet/');
    const text = fs.readFileSync(codexVerifyPlaybook, 'utf8');
    assert.ok(text.includes('Mode A') && text.includes('Mode B') && text.includes('Mode C'));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('verify-skill #16: angle-bracket links with titles, non-link markdown zones, monorepo .git & test/doc commit filter', () => {
  const mono = makeTempDir('ratchet-vs-mono-');
  try {
    initGitRepo(mono);
    const pkgDir = path.join(mono, 'packages', 'web');
    writeFiles(mono, {
      'packages/web/package.json': JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }),
      'packages/web/app/server.mjs': 'export function start() { return 1; }\n',
      'packages/web/.agents/skills/verify-web/SKILL.md': VALID_SKILL_MD,
      'packages/web/.agents/skills/verify-web/features/README.md': [
        '# Features',
        '',
        '- [Login](<login.md> "Login flow")',
        '- [Quoted code](`./ghost-inline.md`)',
        '- Inline prose `[Fake](./ghost-inline-link.md)`',
        '',
        '```md',
        '- [Fenced](./ghost-fenced.md)',
        '```',
        '',
        '<!-- [Commented](./ghost-comment.md) -->',
      ].join('\n'),
      'packages/web/.agents/skills/verify-web/features/login.md': '# Login\n',
    });
    git(mono, ['add', '.']);
    git(mono, ['commit', '-m', 'chore: init monorepo web verify skill']);

    // Reverse: angle-bracket link with title + code/comment links must stay ok
    assert.equal(analyzeVerifySkillHealth(pkgDir).status, 'ok');

    // Positive: real dead link still triggers index-drift
    writeFiles(mono, {
      'packages/web/.agents/skills/verify-web/features/README.md':
        `${fs.readFileSync(path.join(pkgDir, '.agents/skills/verify-web/features/README.md'), 'utf8')}\n- [Broken](<missing.md> "Missing")\n`,
    });
    const badLinkHealth = analyzeVerifySkillHealth(pkgDir, { skipGit: true });
    assert.equal(badLinkHealth.status, 'index-drift');
    assert.deepEqual(badLinkHealth.skills[0].indexIssues.deadLinks, ['missing.md']);

    // Restore README cleanly
    writeFiles(mono, {
      'packages/web/.agents/skills/verify-web/features/README.md': '# Features\n\n- [Login](<login.md> "Login flow")\n',
    });
    git(mono, ['add', '.']);
    git(mono, ['commit', '-m', 'chore: restore verify-web README']);

    // Reverse: 4 commits under app/ touching only docs/tests must NOT count as stale
    for (let i = 1; i <= 4; i++) {
      writeFiles(mono, {
        'packages/web/app/README.md': `# App doc v${i}\n`,
        'packages/web/app/server.test.mjs': `export const t = ${i};\n`,
      });
      git(mono, ['add', '.']);
      git(mono, ['commit', '-m', `docs(app): update doc/test ${i}`]);
    }
    const afterDocsOnly = analyzeVerifySkillHealth(pkgDir);
    assert.equal(afterDocsOnly.status, 'ok', `test/doc commits must not mark verify-skill stale: ${JSON.stringify(afterDocsOnly.issues)}`);

    // Positive: real entrypoint commits in monorepo subpackage (without its own .git) trigger stale
    for (let i = 1; i <= 3; i++) {
      writeFiles(mono, { 'packages/web/app/server.mjs': `export function start() { return ${i + 1}; }\n` });
      git(mono, ['add', '.']);
      git(mono, ['commit', '-m', `feat(app): bump server ${i}`]);
    }
    const afterEntryCommits = analyzeVerifySkillHealth(pkgDir);
    assert.equal(afterEntryCommits.status, 'stale');
    assert.equal(afterEntryCommits.skills[0].staleness.entrypointCommits, 3);
  } finally {
    fs.rmSync(mono, { recursive: true, force: true });
  }
});
