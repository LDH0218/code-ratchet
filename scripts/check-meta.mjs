#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexSkillMarkdown, buildSlashCommandMarkdown } from '../src/hooks/installer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJson(rel) {
  const full = path.join(ROOT, rel);
  assert.ok(fs.existsSync(full), `Missing required file: ${rel}`);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
}

const manifests = [
  'package.json',
  'plugin.json',
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
];

const parsed = manifests.map(rel => ({ rel, data: readJson(rel) }));
const expectedVersion = parsed[0].data.version;
assert.match(expectedVersion ?? '', /^\d+\.\d+\.\d+/, 'package.json must declare a semver version');

for (const { rel, data } of parsed) {
  assert.equal(
    data.version,
    expectedVersion,
    `Version drift in ${rel}: expected ${expectedVersion}, got ${data.version}`
  );
}

assert.equal(
  Object.keys(parsed[0].data.dependencies ?? {}).length,
  0,
  'package.json must remain zero-dependency (no dependencies allowed)'
);
assert.equal(
  Object.keys(parsed[0].data.optionalDependencies ?? {}).length,
  0,
  'package.json must remain zero-dependency (no optionalDependencies allowed)'
);

function verifyHookScriptPaths(entries, label) {
  for (const entry of entries) {
    const items = Array.isArray(entry.hooks) ? entry.hooks : [entry];
    for (const h of items) {
      for (const field of ['command', 'commandWindows']) {
        if (!h[field]) continue;
        const m = String(h[field]).match(/(?:\.\/|\$\{CLAUDE_PLUGIN_ROOT\}\/|\$env:CLAUDE_PLUGIN_ROOT\\)([A-Za-z0-9_.\-/\\]+\.[cm]?js)/);
        assert.ok(m, `Could not resolve script path from ${label}.${field}: ${h[field]}`);
        const relPath = m[1].replace(/\\/g, '/');
        assert.ok(fs.existsSync(path.join(ROOT, relPath)), `Hook script missing for ${label}.${field}: ${relPath}`);
      }
    }
  }
}

const rootHooks = readJson('hooks.json');
const pluginHooks = readJson('hooks/hooks.json');
assert.ok(Array.isArray(rootHooks['code-ratchet']?.Stop), 'hooks.json must define code-ratchet.Stop');
assert.ok(Array.isArray(rootHooks['code-ratchet']?.PreToolUse), 'hooks.json must define code-ratchet.PreToolUse');
assert.ok(Array.isArray(rootHooks['code-ratchet']?.PreInvocation), 'hooks.json must define code-ratchet.PreInvocation');
assert.ok(Array.isArray(rootHooks['code-ratchet']?.SessionStart), 'hooks.json must define code-ratchet.SessionStart');
assert.ok(Array.isArray(pluginHooks.hooks?.Stop), 'hooks/hooks.json must define hooks.Stop');
assert.ok(Array.isArray(pluginHooks.hooks?.PreToolUse), 'hooks/hooks.json must define hooks.PreToolUse');
assert.ok(Array.isArray(pluginHooks.hooks?.SessionStart), 'hooks/hooks.json must define hooks.SessionStart');
verifyHookScriptPaths(rootHooks['code-ratchet'].Stop, 'hooks.json:Stop');
verifyHookScriptPaths(rootHooks['code-ratchet'].PreToolUse, 'hooks.json:PreToolUse');
verifyHookScriptPaths(rootHooks['code-ratchet'].PreInvocation, 'hooks.json:PreInvocation');
verifyHookScriptPaths(rootHooks['code-ratchet'].SessionStart, 'hooks.json:SessionStart');
verifyHookScriptPaths(pluginHooks.hooks.Stop, 'hooks/hooks.json:Stop');
verifyHookScriptPaths(pluginHooks.hooks.PreToolUse, 'hooks/hooks.json:PreToolUse');
verifyHookScriptPaths(pluginHooks.hooks.SessionStart, 'hooks/hooks.json:SessionStart');

const marketplaceRel = '.agents/plugins/marketplace.json';
if (fs.existsSync(path.join(ROOT, marketplaceRel))) {
  const marketplace = readJson(marketplaceRel);
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length > 0, `${marketplaceRel} must declare plugins`);
  if (marketplace.version !== undefined) {
    assert.equal(marketplace.version, expectedVersion, `Version drift in ${marketplaceRel}`);
  }
  for (const plugin of marketplace.plugins) {
    if (plugin.version !== undefined) {
      assert.equal(plugin.version, expectedVersion, `Version drift in ${marketplaceRel} plugin ${plugin.name}`);
    }
  }
}

for (const logoRel of [parsed[1].data.logo, parsed[3].data.interface?.logo, parsed[3].data.interface?.composerIcon]) {
  assert.ok(logoRel, 'Logo path missing in plugin manifest');
  assert.ok(fs.existsSync(path.join(ROOT, logoRel)), `Referenced logo asset missing: ${logoRel}`);
}

for (const binRel of ['bin/code-ratchet', 'bin/code-ratchet.mjs']) {
  const fullBin = path.join(ROOT, binRel);
  assert.ok(fs.existsSync(fullBin), `Missing required CLI entrypoint: ${binRel}`);
  if (process.platform !== 'win32') {
    assert.ok((fs.statSync(fullBin).mode & 0o111) !== 0, `CLI entrypoint must be executable: ${binRel}`);
  }
}

const slashMd = buildSlashCommandMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs');
const skillMd = buildCodexSkillMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs');
assert.ok(slashMd.includes('${ARGUMENTS:-check}'), 'Slash command must default to auto-evolving check');
assert.ok(slashMd.includes('approve'), 'Slash command must reference approve sign-off command');
assert.ok(slashMd.includes('recast'), 'Slash command must reference recast escalation command');
assert.ok(slashMd.includes('verify-playbook.md'), 'Slash command must reference bundled verify-playbook.md');
assert.ok(slashMd.includes('ratchet-max-lines'), 'Slash command must preserve escape hatch guidance');
assert.ok(skillMd.includes('recast'), 'Codex skill must reference recast escalation command');
assert.ok(skillMd.includes('verify-playbook.md'), 'Codex skill must reference bundled verify-playbook.md');
assert.ok(skillMd.includes('ratchet-max-lines'), 'Codex skill must preserve escape hatch guidance');

const recastPlaybookPath = path.join(ROOT, 'skills', 'ratchet', 'recast-playbook.md');
assert.ok(fs.existsSync(recastPlaybookPath), 'Missing bundled skills/ratchet/recast-playbook.md');
const recastPlaybook = fs.readFileSync(recastPlaybookPath, 'utf8');
assert.ok(recastPlaybook.includes('Stage 1') && recastPlaybook.includes('Stage 5'), 'Recast playbook must include Stage 1..5');

const verifyPlaybookPath = path.join(ROOT, 'skills', 'ratchet', 'verify-playbook.md');
assert.ok(fs.existsSync(verifyPlaybookPath), 'Missing bundled skills/ratchet/verify-playbook.md');
const verifyPlaybook = fs.readFileSync(verifyPlaybookPath, 'utf8');
assert.ok(
  verifyPlaybook.includes('Mode A') && verifyPlaybook.includes('Mode B') && verifyPlaybook.includes('Mode C'),
  'Verify playbook must include Mode A, Mode B, and Mode C'
);
const skillDirs = fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
  .filter(ent => ent.isDirectory() && fs.existsSync(path.join(ROOT, 'skills', ent.name, 'SKILL.md')))
  .map(ent => ent.name);
assert.deepEqual(skillDirs, ['ratchet'], `Expected single bundled skill ['ratchet'], got ${JSON.stringify(skillDirs)}`);

const stalePromptRe = /\/ratchet\s+(?:init|tighten|upgrade|update|sync)\b|\btighten\b/i;
for (const prompt of parsed[1].data.suggestedPrompts ?? []) {
  assert.ok(!stalePromptRe.test(prompt), `Stale command in plugin.json suggestedPrompts: ${prompt}`);
}
for (const prompt of parsed[3].data.interface?.defaultPrompt ?? []) {
  assert.ok(!stalePromptRe.test(prompt), `Stale command in .codex-plugin/plugin.json defaultPrompt: ${prompt}`);
}

console.log(`[check-meta] PASS (version=${expectedVersion} synced across ${manifests.length} manifests, hooks & templates verified)`);
