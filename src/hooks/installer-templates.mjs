import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BIN_PATH = path.join(PKG_ROOT, 'bin', 'code-ratchet.mjs');
export const CORE_PATH = path.join(PKG_ROOT, 'src', 'core.mjs');
const CMD_TEMPLATE_PATH = path.join(PKG_ROOT, 'commands', 'ratchet.md');
const SKILL_TEMPLATE_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'SKILL.md');
export const RECAST_PLAYBOOK_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'recast-playbook.md');
export const VERIFY_PLAYBOOK_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'verify-playbook.md');

export function quoteCmdPath(p) {
  if (process.platform === 'win32') return `"${p.replace(/"/g, '\\"')}"`;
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

export function buildOpenCodePluginSource(corePath) {
  const coreUrl = pathToFileURL(corePath).href;
  const hookProtoUrl = pathToFileURL(path.join(path.dirname(corePath), 'hooks', 'hook-proto.mjs')).href;
  const statsUrl = pathToFileURL(path.join(path.dirname(corePath), 'telemetry', 'stats.mjs')).href;
  return `// Managed by code-ratchet — zero-dependency OpenCode Stop/Idle guardrail plugin
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_NAME,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  maybeAutoTightenAfterPass,
  runCheck,
} from ${JSON.stringify(coreUrl)};
import { recordInternalError, recordRunStats } from ${JSON.stringify(statsUrl)};

export const CodeRatchetPlugin = async ({ client, directory }) => {
  const retries = new Map();

  return {
    event: async ({ event }) => {
      try {
        if (!event || event.type !== 'session.idle') return;
        const sessionID = event.properties?.sessionID ?? event.data?.sessionID;
        const root = directory || process.cwd();
        if (!sessionID || !root || !fs.existsSync(path.join(root, CONFIG_NAME))) return;

        const changed = listGitChangedRelFiles(root);
        if (changed !== null && changed.size === 0) {
          retries.delete(sessionID);
          return;
        }

        const evolve = maybeAutoEvolveRepo(root);
        let res;
        try {
          res = runCheck(root, { changedOnly: true, changedRelSet: changed, isHook: true, skipWarnings: true });
        } catch (err) {
          if (err instanceof SyntaxError || err?.code === 'VALIDATION_ERROR') {
            console.error('[code-ratchet] skipped: invalid .ratchet.json (' + err.message + ')');
            return;
          }
          throw err;
        }
        if (res.ok || res.skipped) {
          if (!res.skipped) {
            const tightenedCount = maybeAutoTightenAfterPass(root, res, evolve);
            recordRunStats(root, { source: 'hook', blocked: false, autoUpgraded: Boolean(evolve?.autoUpgraded), baselinesTightened: tightenedCount });
          }
          retries.delete(sessionID);
          return;
        }
        const count = retries.get(sessionID) ?? 0;
        if (count >= 2) {
          recordRunStats(root, { source: 'hook', bypassed: true, detail: 'opencode retries >= 2', errors: res.errors });
          retries.delete(sessionID);
          return;
        }
        recordRunStats(root, { source: 'hook', blocked: true, errors: res.errors, autoUpgraded: Boolean(evolve?.autoUpgraded) });
        retries.set(sessionID, count + 1);

        const details = res.errors.slice(0, 10).map(e => '- ' + e).join('\\n');
        const more = res.errors.length > 10 ? '\\n- ... (' + (res.errors.length - 10) + ' more omitted)' : '';
        const text = '[code-ratchet] Blocked ' + res.errors.length + ' new regression(s). Fix them before finishing:\\n' + details + more;

        await client.session.prompt({
          path: { id: sessionID },
          body: {
            noReply: false,
            parts: [{ type: 'text', text }],
          },
        });
      } catch (err) {
        console.error('[code-ratchet] skipped (fail-open): ' + (err?.message ?? err));
        recordInternalError(directory || process.cwd(), { source: 'hook', harness: 'opencode', error: err });
      }
    },
  };
};

export default CodeRatchetPlugin;
`;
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

export function buildPortableSlashCommandMarkdown() {
  const template = fs.readFileSync(CMD_TEMPLATE_PATH, 'utf8');
  const portableBash = '```bash\nnode "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" ${ARGUMENTS:-check}\n```';
  return template
    .replace(/```bash[\s\S]*?```/, portableBash)
    .replaceAll('skills/ratchet/verify-playbook.md', '$HOME/.code-ratchet/runtime/skills/ratchet/verify-playbook.md');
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
