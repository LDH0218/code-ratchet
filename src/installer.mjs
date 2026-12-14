import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeContractError } from './contracts.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(PKG_ROOT, 'bin', 'code-ratchet.mjs');
const CORE_PATH = path.join(PKG_ROOT, 'src', 'core.mjs');
const CMD_TEMPLATE_PATH = path.join(PKG_ROOT, 'commands', 'ratchet.md');
const SKILL_TEMPLATE_PATH = path.join(PKG_ROOT, 'skills', 'ratchet', 'SKILL.md');
const MARKER = 'code-ratchet';
const BLOCK_START = '# >>> code-ratchet >>>';
const BLOCK_END = '# <<< code-ratchet <<<';
const PLUGIN_COPY_SKIP = new Set([
  '.git', 'node_modules', 'test', '.agents', 'AGENTS.md', 'CLAUDE.md', '.ratchet.json', '.ratchet.json.lock',
]);

export const GLOBAL_HARNESSES = [
  'claude', 'codex', 'opencode', 'droid', 'cursor', 'cline', 'windsurf', 'kiro', 'antigravity',
];

function quoteCmdPath(p) {
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildHookCommand(harness, binPath = BIN_PATH, event = null) {
  if (event === 'pre-edit') {
    const preHook = path.join(path.dirname(path.dirname(binPath)), 'scripts', 'pre-edit-hook.mjs');
    if (fs.existsSync(preHook)) {
      return `node ${quoteCmdPath(preHook)} --harness ${harness}`;
    }
  }
  const ev = event ? ` --event ${event}` : '';
  return `node ${quoteCmdPath(binPath)} hook${ev} --harness ${harness}`;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw makeContractError('VALIDATION_ERROR', `Invalid JSON in ${filePath}: ${err.message}`);
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function stripManagedBlock(text) {
  const re = new RegExp(`\\n?${BLOCK_START}[\\s\\S]*?${BLOCK_END}\\n?`, 'g');
  return text.replace(re, '\n').replace(/\n{3,}/g, '\n\n');
}

function isOurEntry(entry) {
  return JSON.stringify(entry ?? '').includes(MARKER);
}

function isSymbolicLinkSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function removePathSafe(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(targetPath);
      return true;
    }
    fs.rmSync(targetPath, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function copyDirRecursive(srcDir, destDir, skipNames = PLUGIN_COPY_SKIP) {
  if (isSymbolicLinkSafe(destDir)) {
    fs.unlinkSync(destDir);
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d, skipNames);
    else fs.copyFileSync(s, d);
  }
}

function linkDirectoryAtomic(srcDir, destDir) {
  removePathSafe(destDir);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.symlinkSync(srcDir, destDir, 'junction');
}

function buildOpenCodePluginSource(corePath) {
  const coreUrl = pathToFileURL(corePath).href;
  const hookProtoUrl = pathToFileURL(path.join(path.dirname(corePath), 'hook-proto.mjs')).href;
  const statsUrl = pathToFileURL(path.join(path.dirname(corePath), 'stats.mjs')).href;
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
import { collectUnlinkedImportTargets } from ${JSON.stringify(hookProtoUrl)};
import { recordRunStats } from ${JSON.stringify(statsUrl)};

export const CodeRatchetPlugin = async ({ client, directory }) => {
  const retries = new Map();

  return {
    event: async ({ event }) => {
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
        const deadExportFilterSet = collectUnlinkedImportTargets(root, changed);
        res = runCheck(root, { changedOnly: true, changedRelSet: changed, deadExportFilterSet, isHook: true, skipWarnings: true });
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
    },
  };
};

export default CodeRatchetPlugin;
`;
}

export function buildSlashCommandMarkdown(binPath) {
  const cmd = quoteCmdPath(binPath);
  const template = fs.readFileSync(CMD_TEMPLATE_PATH, 'utf8');
  const directBash = [
    '```bash',
    `node ${cmd} \${ARGUMENTS:-check}`,
    '```',
  ].join('\n');
  return template.replace(/```bash[\s\S]*?```/, directBash);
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

function ensureManagedRuntime(homeDir, options = {}) {
  if (options.binPath && options.corePath) {
    return { binPath: options.binPath, corePath: options.corePath, mode: 'custom' };
  }
  const runtimeRoot = path.join(homeDir, '.code-ratchet', 'runtime');
  const alreadyLinked = isSymbolicLinkSafe(runtimeRoot) && fs.existsSync(runtimeRoot);
  const useLink = options.link === true || (options.link === undefined && alreadyLinked);

  if (useLink) {
    linkDirectoryAtomic(PKG_ROOT, runtimeRoot);
  } else {
    if (isSymbolicLinkSafe(runtimeRoot)) fs.unlinkSync(runtimeRoot);
    fs.mkdirSync(runtimeRoot, { recursive: true });
    for (const sub of ['bin', 'src', 'scripts', 'skills', 'commands']) {
      const srcSub = path.join(PKG_ROOT, sub);
      if (fs.existsSync(srcSub)) {
        copyDirRecursive(srcSub, path.join(runtimeRoot, sub));
      }
    }
    const pkgJson = path.join(PKG_ROOT, 'package.json');
    if (fs.existsSync(pkgJson)) {
      fs.copyFileSync(pkgJson, path.join(runtimeRoot, 'package.json'));
    }
  }
  writeJsonAtomic(path.join(homeDir, '.code-ratchet', 'runtime-meta.json'), {
    mode: useLink ? 'link' : 'copy',
    sourceRoot: PKG_ROOT,
    updatedAt: new Date().toISOString(),
  });
  return {
    binPath: options.binPath ?? path.join(runtimeRoot, 'bin', 'code-ratchet.mjs'),
    corePath: options.corePath ?? path.join(runtimeRoot, 'src', 'core.mjs'),
    mode: useLink ? 'link' : 'copy',
  };
}

function writeSlashCommandFile(cmdFile, binPath) {
  fs.mkdirSync(path.dirname(cmdFile), { recursive: true });
  fs.writeFileSync(cmdFile, buildSlashCommandMarkdown(binPath), 'utf8');
}

function installCodexHarness(home, binPath) {
  const cfgPath = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  let content = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
  content = stripManagedBlock(content).trimEnd();

  let featuresSnippet = '';
  if (!/^\s*\[features\]/m.test(content)) {
    featuresSnippet = '[features]\nhooks = true\n\n';
  } else if (!/^\s*hooks\s*=\s*true/m.test(content)) {
    content = content.replace(/^(\s*\[features\]\s*)$/m, '$1\nhooks = true');
  }

  const cmd = buildHookCommand('codex', binPath).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const preCmd = buildHookCommand('codex', binPath, 'pre-edit').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const block = [
    BLOCK_START,
    `${featuresSnippet}[[hooks.PreToolUse]]`,
    'matcher = "Edit|Write|MultiEdit|apply_patch"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = "${preCmd}"`,
    'timeout = 10',
    '[[hooks.PreToolUse]]',
    'matcher = "Bash|shell|exec_command"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    `command = "${preCmd}"`,
    'timeout = 10',
    '[[hooks.Stop]]',
    'matcher = ""',
    '[[hooks.Stop.hooks]]',
    'type = "command"',
    `command = "${cmd}"`,
    'timeout = 20',
    'statusMessage = "Running code-ratchet guardrails..."',
    BLOCK_END,
  ].join('\n');

  fs.writeFileSync(cfgPath, content ? `${content}\n\n${block}\n` : `${block}\n`, 'utf8');
  fs.rmSync(path.join(home, '.codex', 'prompts', 'ratchet.md'), { force: true });
  const skillFile = path.join(home, '.codex', 'skills', 'ratchet', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillFile), { recursive: true });
  fs.writeFileSync(skillFile, buildCodexSkillMarkdown(binPath), 'utf8');
  return { target: 'codex', path: cfgPath, slashCommand: '/ratchet', installed: true, note: 'Run /hooks once in Codex TUI to trust the hook.' };
}

function installClineHarness(home, binPath) {
  const hookFile = path.join(home, 'Documents', 'Cline', 'Hooks', 'PreToolUse');
  fs.mkdirSync(path.dirname(hookFile), { recursive: true });
  const existing = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '';
  if (existing && !existing.includes(MARKER)) {
    throw new Error(
      `Existing custom Cline PreToolUse hook found at ${hookFile}; chain '${buildHookCommand('cline', binPath)}' manually to avoid overwriting.`
    );
  }
  const script = ['#!/usr/bin/env sh', BLOCK_START, `exec ${buildHookCommand('cline', binPath)}`, BLOCK_END, ''].join('\n');
  fs.writeFileSync(hookFile, script, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookFile, 0o755);
  } catch {
    /* ignore on Windows */
  }
  writeSlashCommandFile(path.join(home, 'Documents', 'Cline', 'Workflows', 'ratchet.md'), binPath);
  return { target: 'cline', path: hookFile, slashCommand: '/ratchet.md', installed: true };
}

function upsertClaudeHookEntry(data, key, matcher, command, timeout) {
  const list = Array.isArray(data.hooks[key]) ? data.hooks[key].filter(item => !isOurEntry(item)) : [];
  list.push({ matcher, hooks: [{ type: 'command', command, timeout }] });
  data.hooks[key] = list;
}

export function installHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const { binPath, corePath } =
    target === 'antigravity'
      ? { binPath: options.binPath ?? BIN_PATH, corePath: options.corePath ?? CORE_PATH }
      : ensureManagedRuntime(home, options);

  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    const alreadyLinked = isSymbolicLinkSafe(pluginDir) && fs.existsSync(pluginDir);
    const useLink = options.link === true || (options.link === undefined && alreadyLinked);
    if (useLink) linkDirectoryAtomic(PKG_ROOT, pluginDir);
    else copyDirRecursive(PKG_ROOT, pluginDir);
    return { target, path: pluginDir, slashCommand: '/ratchet', installed: true, mode: useLink ? 'link' : 'copy' };
  }

  if (target === 'claude') {
    const cfgPath = path.join(home, '.claude', 'settings.json');
    const data = readJsonSafe(cfgPath);
    data.hooks = data.hooks ?? {};
    upsertClaudeHookEntry(data, 'PreToolUse', 'Edit|Write|MultiEdit|Bash', buildHookCommand('claude', binPath, 'pre-edit'), 10);
    upsertClaudeHookEntry(data, 'Stop', '', buildHookCommand('claude', binPath), 20);
    writeJsonAtomic(cfgPath, data);
    writeSlashCommandFile(path.join(home, '.claude', 'commands', 'ratchet.md'), binPath);
    return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
  }

  if (target === 'codex') return installCodexHarness(home, binPath);

  if (target === 'opencode') {
    const pluginPath = path.join(home, '.config', 'opencode', 'plugins', 'code-ratchet.mjs');
    fs.mkdirSync(path.dirname(pluginPath), { recursive: true });
    fs.writeFileSync(pluginPath, buildOpenCodePluginSource(corePath), 'utf8');
    writeSlashCommandFile(path.join(home, '.config', 'opencode', 'commands', 'ratchet.md'), binPath);
    return { target, path: pluginPath, slashCommand: '/ratchet', installed: true };
  }

  if (target === 'droid') {
    const cfgPath = path.join(home, '.factory', 'settings.json');
    const data = readJsonSafe(cfgPath);
    data.hooks = data.hooks ?? {};
    const list = Array.isArray(data.hooks.Stop) ? data.hooks.Stop.filter(item => !isOurEntry(item)) : [];
    list.push({ matcher: '*', hooks: [{ type: 'command', command: buildHookCommand('droid', binPath) }] });
    data.hooks.Stop = list;
    writeJsonAtomic(cfgPath, data);
    writeSlashCommandFile(path.join(home, '.factory', 'commands', 'ratchet.md'), binPath);
    return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
  }

  if (target === 'kiro') {
    const cfgPath = path.join(home, '.kiro', 'hooks', 'code-ratchet.json');
    writeJsonAtomic(cfgPath, {
      version: 'v1',
      hooks: [{ name: 'code-ratchet', trigger: 'Stop', action: { type: 'command', command: buildHookCommand('kiro', binPath) } }],
    });
    return { target, path: cfgPath, installed: true };
  }

  if (target === 'cursor') {
    const cfgPath = path.join(home, '.cursor', 'hooks.json');
    const data = readJsonSafe(cfgPath);
    if (!data.version) data.version = 1;
    data.hooks = data.hooks ?? {};
    const list = Array.isArray(data.hooks.stop) ? data.hooks.stop.filter(item => !isOurEntry(item)) : [];
    list.push({ command: buildHookCommand('cursor', binPath) });
    data.hooks.stop = list;
    writeJsonAtomic(cfgPath, data);
    writeSlashCommandFile(path.join(home, '.cursor', 'commands', 'ratchet.md'), binPath);
    return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
  }

  if (target === 'cline') return installClineHarness(home, binPath);

  if (target === 'windsurf') {
    const cfgPath = path.join(home, '.codeium', 'windsurf', 'hooks.json');
    const data = readJsonSafe(cfgPath);
    data.hooks = data.hooks ?? {};
    const list = Array.isArray(data.hooks.pre_run_command)
      ? data.hooks.pre_run_command.filter(item => !isOurEntry(item))
      : [];
    list.push({ command: buildHookCommand('windsurf', binPath), show_output: true });
    data.hooks.pre_run_command = list;
    writeJsonAtomic(cfgPath, data);
    writeSlashCommandFile(path.join(home, '.codeium', 'windsurf', 'global_workflows', 'ratchet.md'), binPath);
    return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
  }

  throw new Error(`Unsupported global harness target: ${target}`);
}

function removeManagedStopEntries(cfgPath, keys = 'Stop') {
  if (!fs.existsSync(cfgPath)) return { path: cfgPath, removed: false };
  const data = readJsonSafe(cfgPath);
  const keyList = Array.isArray(keys) ? keys : [keys];
  let touched = false;
  for (const key of keyList) {
    if (!Array.isArray(data.hooks?.[key])) continue;
    data.hooks[key] = data.hooks[key].filter(item => !isOurEntry(item));
    if (data.hooks[key].length === 0) delete data.hooks[key];
    touched = true;
  }
  if (touched) {
    if (data.hooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    writeJsonAtomic(cfgPath, data);
  }
  return { path: cfgPath, removed: true };
}

export function uninstallHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();

  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    removePathSafe(pluginDir);
    return { target, path: pluginDir, removed: true };
  }

  if (target === 'claude') {
    fs.rmSync(path.join(home, '.claude', 'commands', 'ratchet.md'), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, '.claude', 'settings.json'), ['Stop', 'PreToolUse']) };
  }

  if (target === 'codex') {
    fs.rmSync(path.join(home, '.codex', 'prompts', 'ratchet.md'), { force: true });
    fs.rmSync(path.join(home, '.codex', 'skills', 'ratchet'), { recursive: true, force: true });
    const cfgPath = path.join(home, '.codex', 'config.toml');
    if (!fs.existsSync(cfgPath)) return { target, path: cfgPath, removed: false };
    const cleaned = stripManagedBlock(fs.readFileSync(cfgPath, 'utf8')).trimEnd();
    fs.writeFileSync(cfgPath, cleaned ? `${cleaned}\n` : '', 'utf8');
    return { target, path: cfgPath, removed: true };
  }

  if (target === 'opencode') {
    fs.rmSync(path.join(home, '.config', 'opencode', 'commands', 'ratchet.md'), { force: true });
    const pluginPath = path.join(home, '.config', 'opencode', 'plugins', 'code-ratchet.mjs');
    if (!fs.existsSync(pluginPath)) return { target, path: pluginPath, removed: false };
    fs.rmSync(pluginPath, { force: true });
    return { target, path: pluginPath, removed: true };
  }

  if (target === 'droid') {
    fs.rmSync(path.join(home, '.factory', 'commands', 'ratchet.md'), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, '.factory', 'settings.json'), 'Stop') };
  }

  if (target === 'kiro') {
    const cfgPath = path.join(home, '.kiro', 'hooks', 'code-ratchet.json');
    if (!fs.existsSync(cfgPath)) return { target, path: cfgPath, removed: false };
    fs.rmSync(cfgPath, { force: true });
    return { target, path: cfgPath, removed: true };
  }

  if (target === 'cursor') {
    fs.rmSync(path.join(home, '.cursor', 'commands', 'ratchet.md'), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, '.cursor', 'hooks.json'), 'stop') };
  }

  if (target === 'cline') {
    fs.rmSync(path.join(home, 'Documents', 'Cline', 'Workflows', 'ratchet.md'), { force: true });
    const hookFile = path.join(home, 'Documents', 'Cline', 'Hooks', 'PreToolUse');
    if (!fs.existsSync(hookFile)) return { target, path: hookFile, removed: false };
    const content = fs.readFileSync(hookFile, 'utf8');
    if (content.includes(MARKER)) {
      fs.rmSync(hookFile, { force: true });
      return { target, path: hookFile, removed: true };
    }
    return { target, path: hookFile, removed: false };
  }

  if (target === 'windsurf') {
    fs.rmSync(path.join(home, '.codeium', 'windsurf', 'global_workflows', 'ratchet.md'), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, '.codeium', 'windsurf', 'hooks.json'), 'pre_run_command') };
  }

  throw new Error(`Unsupported global harness target: ${target}`);
}

export function installCopilotRepoHook(repoRoot, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const { binPath } = ensureManagedRuntime(home, options);
  const cfgPath = path.join(repoRoot, '.github', 'hooks', 'code-ratchet.json');
  const cmd = buildHookCommand('copilot', binPath);
  writeJsonAtomic(cfgPath, {
    version: 1,
    hooks: {
      Stop: [
        {
          type: 'command',
          command: cmd,
          windows: cmd,
          timeout: 20,
        },
      ],
    },
  });
  const promptFile = path.join(repoRoot, '.github', 'prompts', 'ratchet.prompt.md');
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, buildSlashCommandMarkdown(binPath), 'utf8');
  return { path: cfgPath, slashCommand: '/ratchet', installed: true };
}

export function uninstallCopilotRepoHook(repoRoot) {
  fs.rmSync(path.join(repoRoot, '.github', 'prompts', 'ratchet.prompt.md'), { force: true });
  const cfgPath = path.join(repoRoot, '.github', 'hooks', 'code-ratchet.json');
  if (!fs.existsSync(cfgPath)) return { path: cfgPath, removed: false };
  fs.rmSync(cfgPath, { force: true });
  return { path: cfgPath, removed: true };
}

function writeManagedGitHook(hookFile, commandLine) {
  let existing = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '#!/bin/sh\n';
  existing = stripManagedBlock(existing).trimEnd();
  const block = [BLOCK_START, commandLine, BLOCK_END].join('\n');
  fs.writeFileSync(hookFile, `${existing}\n\n${block}\n`, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookFile, 0o755);
  } catch {
    /* ignore on Windows */
  }
}

function removeManagedGitHook(hookFile) {
  if (!fs.existsSync(hookFile)) return false;
  const cleaned = stripManagedBlock(fs.readFileSync(hookFile, 'utf8')).trim();
  if (!cleaned || cleaned === '#!/bin/sh' || cleaned === '#!/usr/bin/env sh') {
    fs.rmSync(hookFile, { force: true });
  } else {
    fs.writeFileSync(hookFile, `${cleaned}\n`, 'utf8');
  }
  return true;
}

export function installGitHook(repoRoot, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const binPath = options.binPath ?? ensureManagedRuntime(home, options).binPath;
  const hooksDir = path.join(repoRoot, '.git', 'hooks');
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(`Not a Git repository: ${repoRoot}`);
  }
  fs.mkdirSync(hooksDir, { recursive: true });
  const quotedBin = quoteCmdPath(binPath);
  const quotedRoot = repoRoot.replace(/"/g, '\\"');
  const preCommitFile = path.join(hooksDir, 'pre-commit');
  const commitMsgFile = path.join(hooksDir, 'commit-msg');
  writeManagedGitHook(preCommitFile, `node ${quotedBin} commit-gate pre-commit "${quotedRoot}" || exit 1`);
  writeManagedGitHook(commitMsgFile, `node ${quotedBin} commit-gate commit-msg "${quotedRoot}" "$1" || exit 1`);
  return { path: preCommitFile, commitMsgPath: commitMsgFile, installed: true };
}

export function uninstallGitHook(repoRoot) {
  const preCommitFile = path.join(repoRoot, '.git', 'hooks', 'pre-commit');
  const commitMsgFile = path.join(repoRoot, '.git', 'hooks', 'commit-msg');
  const removedPre = removeManagedGitHook(preCommitFile);
  const removedMsg = removeManagedGitHook(commitMsgFile);
  return { path: preCommitFile, commitMsgPath: commitMsgFile, removed: removedPre || removedMsg };
}

function fileContainsMarker(filePath) {
  return fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').includes(MARKER);
}

export function detectInstalledHarnesses(options = {}) {
  const home = options.homeDir ?? os.homedir();
  const specs = [
    ['claude', ['.claude'], ['.claude', 'settings.json'], true],
    ['codex', ['.codex'], ['.codex', 'config.toml'], true],
    ['opencode', [['.config', 'opencode'], ['.local', 'share', 'opencode']], ['.config', 'opencode', 'plugins', 'code-ratchet.mjs'], false],
    ['droid', ['.factory'], ['.factory', 'settings.json'], true],
    ['cursor', ['.cursor'], ['.cursor', 'hooks.json'], true],
    ['cline', ['Documents', 'Cline'], ['Documents', 'Cline', 'Hooks', 'PreToolUse'], true],
    ['windsurf', ['.codeium', 'windsurf'], ['.codeium', 'windsurf', 'hooks.json'], true],
    ['kiro', ['.kiro'], ['.kiro', 'hooks', 'code-ratchet.json'], false],
    ['antigravity', [['.gemini', 'antigravity'], ['.gemini', 'config']], ['.gemini', 'config', 'plugins', 'code-ratchet'], false],
  ];
  return specs.map(([target, detectRels, cfgRel, checkMarker]) => {
    const detectList = Array.isArray(detectRels[0]) ? detectRels : [detectRels];
    const detected = detectList.some(segs => fs.existsSync(path.join(home, ...segs)));
    const configPath = path.join(home, ...cfgRel);
    const configured =
      target === 'antigravity'
        ? fs.existsSync(path.join(configPath, 'plugin.json'))
        : checkMarker
          ? fileContainsMarker(configPath)
          : fs.existsSync(configPath);
    return { target, detected, configured, configPath };
  });
}
