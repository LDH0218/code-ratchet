import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BIN_PATH = path.join(PKG_ROOT, 'bin', 'code-ratchet.mjs');
export const CORE_PATH = path.join(PKG_ROOT, 'src', 'core.mjs');
const CMD_TEMPLATE_PATH = path.join(PKG_ROOT, 'commands', 'ratchet.md');
const SKILL_TEMPLATE_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'SKILL.md');
export const RECAST_PLAYBOOK_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'recast-playbook.md');
export const VERIFY_PLAYBOOK_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'verify-playbook.md');

function quoteCmdPath(p) {
  if (process.platform === 'win32') return `"${p.replace(/"/g, '\\"')}"`;
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function quotePosixShellPath(p) {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export function buildHookCommand(harness, binPath = BIN_PATH, event = null) {
  const scriptsDir = path.join(path.dirname(path.dirname(binPath)), 'scripts');
  if (event === 'pre-edit') {
    const preHook = path.join(scriptsDir, 'pre-edit-hook.mjs');
    if (fs.existsSync(preHook)) return `node ${quoteCmdPath(preHook)} --harness ${harness}`;
  }
  if (!event || event === 'session-start') {
    const stopHook = path.join(scriptsDir, 'stop-hook.mjs');
    if (fs.existsSync(stopHook)) {
      const ev = event ? ` --event ${event}` : '';
      return `node ${quoteCmdPath(stopHook)} --harness ${harness}${ev}`;
    }
  }
  const ev = event ? ` --event ${event}` : '';
  return `node ${quoteCmdPath(binPath)} hook${ev} --harness ${harness}`;
}

export function buildSlashCommandMarkdown(binPath) {
  const cmd = quoteCmdPath(binPath);
  const verifyPlaybook = path.resolve(path.dirname(binPath), '..', 'skills', 'ratchet', 'verify-playbook.md');
  const template = fs.readFileSync(CMD_TEMPLATE_PATH, 'utf8');
  const directBash = [
    '```bash',
    `node ${cmd} \${ARGUMENTS:-check}`,
    '```',
  ].join('\n');
  return template
    .replace(/```bash[\s\S]*?```/, directBash)
    .replaceAll('skills/ratchet/verify-playbook.md', verifyPlaybook);
}

export function buildGitHookCommandBlock(stage, binPath, options = {}) {
  const quotedBin = quotePosixShellPath(binPath);
  const isJsEntry = /\.[cm]?js$/i.test(binPath);
  const pinnedCond = isJsEntry ? `[ -f ${quotedBin} ]` : `[ -f ${quotedBin} ] && [ -x ${quotedBin} ]`;
  const pinnedExec = isJsEntry ? `node ${quotedBin}` : quotedBin;
  const stageArgs =
    stage === 'commit-msg'
      ? 'commit-gate commit-msg "$_cr_root" "$1"'
      : 'commit-gate pre-commit "$_cr_root"';
  const branches = options.preferPinnedBin
    ? [
        `if ${pinnedCond}; then`,
        `  ${pinnedExec} ${stageArgs} || exit 1`,
        'elif command -v code-ratchet >/dev/null 2>&1; then',
        `  code-ratchet ${stageArgs} || exit 1`,
      ]
    : [
        'if command -v code-ratchet >/dev/null 2>&1; then',
        `  code-ratchet ${stageArgs} || exit 1`,
        `elif ${pinnedCond}; then`,
        `  ${pinnedExec} ${stageArgs} || exit 1`,
      ];
  const missingMsg =
    "[code-ratchet] Error: 'code-ratchet' CLI not found (checked PATH, ~/.local/bin, ~/.code-ratchet/runtime, and Antigravity plugin). " +
    'Blocking commit (fail-closed). Reinstall with: node bin/code-ratchet.mjs install --all --copy';
  return [
    '_cr_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"',
    ...branches,
    'elif [ -n "${HOME:-}" ] && [ -f "$HOME/.local/bin/code-ratchet" ] && [ -x "$HOME/.local/bin/code-ratchet" ]; then',
    `  "$HOME/.local/bin/code-ratchet" ${stageArgs} || exit 1`,
    'elif [ -n "${HOME:-}" ] && [ -f "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" ]; then',
    `  node "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" ${stageArgs} || exit 1`,
    'elif [ -n "${HOME:-}" ] && [ -f "$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs" ]; then',
    `  node "$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs" ${stageArgs} || exit 1`,
    'else',
    `  echo "${missingMsg}" >&2`,
    '  exit 1',
    'fi',
  ].join('\n');
}

export function buildCodexSkillMarkdown(binPath) {
  const cmd = quoteCmdPath(binPath);
  const template = fs.readFileSync(SKILL_TEMPLATE_PATH, 'utf8');
  const directRunner = [
    '## Resolve CLI Runner',
    '',
    'Run the installed zero-dependency CLI directly:',
    '',
    '```bash',
    `node ${cmd} <subcommand> [options]`,
    '```',
  ].join('\n');
  return template.replace(/## Resolve CLI Runner[\s\S]*?(?=\n## )/, `${directRunner}\n`);
}
