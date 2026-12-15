import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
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
  if (process.platform === 'win32') return `"${p.replace(/"/g, '\\"')}"`;
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function buildHookCommand(harness, binPath = BIN_PATH, event = null) {
  const scriptsDir = path.join(path.dirname(path.dirname(binPath)), 'scripts');
  if (event === 'pre-edit') {
    const preHook = path.join(scriptsDir, 'pre-edit-hook.mjs');
    if (fs.existsSync(preHook)) return `node ${quoteCmdPath(preHook)} --harness ${harness}`;
  }
  if (!event) {
    const stopHook = path.join(scriptsDir, 'stop-hook.mjs');
    if (fs.existsSync(stopHook)) return `node ${quoteCmdPath(stopHook)} --harness ${harness}`;
  }
  const ev = event ? ` --event ${event}` : '';
  return `node ${quoteCmdPath(binPath)} hook${ev} --harness ${harness}`;
}

function writeExecutableAtomic(filePath, content) {
  writeTextAtomic(filePath, content, 0o755);
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    /* ignore on Windows */
  }
}

function writeTextAtomic(filePath, text, mode = 0o666) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    const fd = fs.openSync(tmpPath, 'wx', mode);
    try {
      fs.writeFileSync(fd, text, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 3) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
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
  writeTextAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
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
  if (isSymbolicLinkSafe(destDir) || (fs.existsSync(destDir) && !fs.lstatSync(destDir).isDirectory())) {
    removePathSafe(destDir);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const expectedNames = new Set();
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    expectedNames.add(entry.name);
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d, skipNames);
    } else {
      if (isSymbolicLinkSafe(d) || (fs.existsSync(d) && fs.lstatSync(d).isDirectory())) removePathSafe(d);
      fs.copyFileSync(s, d);
    }
  }
  for (const existing of fs.readdirSync(destDir, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) removePathSafe(path.join(destDir, existing.name));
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

function isSelfTargetDir(srcDir, destDir) {
  if (path.resolve(srcDir) === path.resolve(destDir)) return true;
  try {
    const parent = path.dirname(destDir);
    if (!fs.existsSync(parent)) return false;
    return fs.realpathSync(srcDir) === path.join(fs.realpathSync(parent), path.basename(destDir));
  } catch {
    return false;
  }
}

function ensureManagedRuntime(homeDir, options = {}) {
  if (options.binPath && options.corePath) {
    return { binPath: options.binPath, corePath: options.corePath, mode: 'custom' };
  }
  const runtimeRoot = path.join(homeDir, '.code-ratchet', 'runtime');
  if (isSelfTargetDir(PKG_ROOT, runtimeRoot)) {
    return {
      binPath: options.binPath ?? BIN_PATH,
      corePath: options.corePath ?? CORE_PATH,
      mode: isSymbolicLinkSafe(runtimeRoot) ? 'link' : 'copy',
    };
  }
  const alreadyLinked = isSymbolicLinkSafe(runtimeRoot) && fs.existsSync(runtimeRoot);
  const useLink = options.link === true || (options.link === undefined && alreadyLinked);

  if (useLink) {
    linkDirectoryAtomic(PKG_ROOT, runtimeRoot);
  } else {
    if (isSymbolicLinkSafe(runtimeRoot)) fs.unlinkSync(runtimeRoot);
    fs.mkdirSync(runtimeRoot, { recursive: true });
    for (const sub of ['bin', 'src', 'scripts', 'skills', 'commands', 'assets', 'hooks']) {
      const srcSub = path.join(PKG_ROOT, sub);
      if (fs.existsSync(srcSub)) copyDirRecursive(srcSub, path.join(runtimeRoot, sub));
    }
    for (const file of ['package.json', 'plugin.json', 'hooks.json']) {
      const srcFile = path.join(PKG_ROOT, file);
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(runtimeRoot, file));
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
  writeTextAtomic(cmdFile, buildSlashCommandMarkdown(binPath));
}

function upsertCodexFeaturesHooks(content) {
  if (!content) return { content: '', featuresSnippet: '[features]\nhooks = true\n\n' };
  const lines = content.split('\n');
  let inFeatures = false;
  let featuresIdx = -1;
  let hooksIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const sec = lines[i].match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (sec) {
      inFeatures = sec[1].trim() === 'features';
      if (inFeatures && featuresIdx === -1) featuresIdx = i;
    } else if (inFeatures && /^\s*hooks\s*=/.test(lines[i])) {
      hooksIdx = i;
    }
  }
  if (hooksIdx !== -1) {
    lines[hooksIdx] = 'hooks = true';
    return { content: lines.join('\n'), featuresSnippet: '' };
  }
  if (featuresIdx !== -1) {
    lines.splice(featuresIdx + 1, 0, 'hooks = true');
    return { content: lines.join('\n'), featuresSnippet: '' };
  }
  return { content, featuresSnippet: '[features]\nhooks = true\n\n' };
}

function installCodexHarness(home, binPath) {
  const cfgPath = path.join(home, '.codex', 'config.toml');
  let content = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
  content = stripManagedBlock(content).trimEnd();
  const { content: updatedContent, featuresSnippet } = upsertCodexFeaturesHooks(content);
  content = updatedContent;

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

  writeTextAtomic(cfgPath, content ? `${content}\n\n${block}\n` : `${block}\n`);
  fs.rmSync(path.join(home, '.codex', 'prompts', 'ratchet.md'), { force: true });
  writeTextAtomic(path.join(home, '.codex', 'skills', 'ratchet', 'SKILL.md'), buildCodexSkillMarkdown(binPath));
  return { target: 'codex', path: cfgPath, slashCommand: '/ratchet', installed: true, note: 'Run /hooks once in Codex TUI to trust the hook.' };
}

function installClineHarness(home, binPath) {
  const hookFile = path.join(home, 'Documents', 'Cline', 'Hooks', 'PreToolUse');
  const existing = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '';
  if (existing && !existing.includes(MARKER)) {
    throw new Error(
      `Existing custom Cline PreToolUse hook found at ${hookFile}; chain '${buildHookCommand('cline', binPath)}' manually to avoid overwriting.`
    );
  }
  const cmdLine = `exec ${buildHookCommand('cline', binPath)}`;
  if (existing.includes(BLOCK_START)) {
    writeManagedGitHook(hookFile, cmdLine);
  } else {
    writeExecutableAtomic(hookFile, ['#!/usr/bin/env sh', BLOCK_START, cmdLine, BLOCK_END, ''].join('\n'));
  }
  writeSlashCommandFile(path.join(home, 'Documents', 'Cline', 'Workflows', 'ratchet.md'), binPath);
  return { target: 'cline', path: hookFile, slashCommand: '/ratchet.md', installed: true };
}

function upsertClaudeHookEntry(data, key, matcher, command, timeout) {
  const list = Array.isArray(data.hooks[key]) ? data.hooks[key].filter(item => !isOurEntry(item)) : [];
  list.push({ matcher, hooks: [{ type: 'command', command, timeout }] });
  data.hooks[key] = list;
}

function installJsonStopHarness(target, cfgPath, hooksKey, entry, cmdFile, binPath) {
  const data = readJsonSafe(cfgPath);
  if (target === 'cursor' && !data.version) data.version = 1;
  data.hooks = data.hooks ?? {};
  const list = Array.isArray(data.hooks[hooksKey]) ? data.hooks[hooksKey].filter(item => !isOurEntry(item)) : [];
  list.push(entry);
  data.hooks[hooksKey] = list;
  writeJsonAtomic(cfgPath, data);
  writeSlashCommandFile(cmdFile, binPath);
  return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
}

export function installHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const { binPath, corePath } =
    target === 'antigravity'
      ? { binPath: options.binPath ?? BIN_PATH, corePath: options.corePath ?? CORE_PATH }
      : ensureManagedRuntime(home, options);

  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    if (isSelfTargetDir(PKG_ROOT, pluginDir)) {
      return { target, path: pluginDir, slashCommand: '/ratchet', installed: true, mode: isSymbolicLinkSafe(pluginDir) ? 'link' : 'copy' };
    }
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
    writeTextAtomic(pluginPath, buildOpenCodePluginSource(corePath));
    writeSlashCommandFile(path.join(home, '.config', 'opencode', 'commands', 'ratchet.md'), binPath);
    return { target, path: pluginPath, slashCommand: '/ratchet', installed: true };
  }
  if (target === 'droid') {
    return installJsonStopHarness(
      target, path.join(home, '.factory', 'settings.json'), 'Stop',
      { matcher: '*', hooks: [{ type: 'command', command: buildHookCommand('droid', binPath) }] },
      path.join(home, '.factory', 'commands', 'ratchet.md'), binPath
    );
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
    return installJsonStopHarness(
      target, path.join(home, '.cursor', 'hooks.json'), 'stop',
      { command: buildHookCommand('cursor', binPath) },
      path.join(home, '.cursor', 'commands', 'ratchet.md'), binPath
    );
  }
  if (target === 'cline') return installClineHarness(home, binPath);
  if (target === 'windsurf') {
    return installJsonStopHarness(
      target, path.join(home, '.codeium', 'windsurf', 'hooks.json'), 'pre_run_command',
      { command: buildHookCommand('windsurf', binPath), show_output: true },
      path.join(home, '.codeium', 'windsurf', 'global_workflows', 'ratchet.md'), binPath
    );
  }
  throw new Error(`Unsupported global harness target: ${target}`);
}

export function installAllHarnesses(targets = GLOBAL_HARNESSES, options = {}) {
  const installed = [];
  const failed = [];
  for (const target of targets) {
    try {
      installed.push(installHarness(target, options));
    } catch (err) {
      failed.push({ target, error: err?.message ?? String(err) });
    }
  }
  return { installed, failed };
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

function removeFileAndResult(target, filePath) {
  if (!fs.existsSync(filePath)) return { target, path: filePath, removed: false };
  fs.rmSync(filePath, { force: true });
  return { target, path: filePath, removed: true };
}

export function uninstallHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const jsonTargets = {
    claude: [['.claude', 'commands', 'ratchet.md'], ['.claude', 'settings.json'], ['Stop', 'PreToolUse']],
    droid: [['.factory', 'commands', 'ratchet.md'], ['.factory', 'settings.json'], 'Stop'],
    cursor: [['.cursor', 'commands', 'ratchet.md'], ['.cursor', 'hooks.json'], 'stop'],
    windsurf: [['.codeium', 'windsurf', 'global_workflows', 'ratchet.md'], ['.codeium', 'windsurf', 'hooks.json'], 'pre_run_command'],
  };
  if (jsonTargets[target]) {
    const [cmdSegs, cfgSegs, keys] = jsonTargets[target];
    fs.rmSync(path.join(home, ...cmdSegs), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, ...cfgSegs), keys) };
  }
  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    removePathSafe(pluginDir);
    return { target, path: pluginDir, removed: true };
  }
  if (target === 'codex') {
    fs.rmSync(path.join(home, '.codex', 'prompts', 'ratchet.md'), { force: true });
    fs.rmSync(path.join(home, '.codex', 'skills', 'ratchet'), { recursive: true, force: true });
    const cfgPath = path.join(home, '.codex', 'config.toml');
    if (!fs.existsSync(cfgPath)) return { target, path: cfgPath, removed: false };
    const cleaned = stripManagedBlock(fs.readFileSync(cfgPath, 'utf8')).trimEnd();
    writeTextAtomic(cfgPath, cleaned ? `${cleaned}\n` : '');
    return { target, path: cfgPath, removed: true };
  }
  if (target === 'opencode') {
    fs.rmSync(path.join(home, '.config', 'opencode', 'commands', 'ratchet.md'), { force: true });
    return removeFileAndResult(target, path.join(home, '.config', 'opencode', 'plugins', 'code-ratchet.mjs'));
  }
  if (target === 'kiro') return removeFileAndResult(target, path.join(home, '.kiro', 'hooks', 'code-ratchet.json'));
  if (target === 'cline') {
    fs.rmSync(path.join(home, 'Documents', 'Cline', 'Workflows', 'ratchet.md'), { force: true });
    const hookFile = path.join(home, 'Documents', 'Cline', 'Hooks', 'PreToolUse');
    if (!fs.existsSync(hookFile)) return { target, path: hookFile, removed: false };
    if (fs.readFileSync(hookFile, 'utf8').includes(BLOCK_START)) {
      removeManagedGitHook(hookFile);
      return { target, path: hookFile, removed: true };
    }
    return { target, path: hookFile, removed: false };
  }
  throw new Error(`Unsupported global harness target: ${target}`);
}

export function installCopilotRepoHook(repoRoot, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const { binPath } = ensureManagedRuntime(home, options);
  const cfgPath = path.join(repoRoot, '.github', 'hooks', 'code-ratchet.json');
  const usePortable = !options.binPath;
  const cmd = usePortable
    ? 'node "$HOME/.code-ratchet/runtime/scripts/stop-hook.mjs" --harness copilot'
    : buildHookCommand('copilot', binPath);
  const winCmd = usePortable
    ? 'node "$env:USERPROFILE\\.code-ratchet\\runtime\\scripts\\stop-hook.mjs" --harness copilot'
    : cmd;
  writeJsonAtomic(cfgPath, {
    version: 1,
    hooks: {
      Stop: [{ type: 'command', command: cmd, windows: winCmd, timeout: 20 }],
    },
  });
  const promptFile = path.join(repoRoot, '.github', 'prompts', 'ratchet.prompt.md');
  let promptMd = buildSlashCommandMarkdown(binPath);
  if (usePortable) {
    const template = fs.readFileSync(CMD_TEMPLATE_PATH, 'utf8');
    const portableBash = '```bash\nnode "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" ${ARGUMENTS:-check}\n```';
    promptMd = template.replace(/```bash[\s\S]*?```/, portableBash);
  }
  writeTextAtomic(promptFile, promptMd);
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
  writeExecutableAtomic(hookFile, `${existing}\n\n${[BLOCK_START, commandLine, BLOCK_END].join('\n')}\n`);
}

function removeManagedGitHook(hookFile) {
  if (!fs.existsSync(hookFile)) return false;
  const cleaned = stripManagedBlock(fs.readFileSync(hookFile, 'utf8')).trim();
  if (!cleaned || cleaned === '#!/bin/sh' || cleaned === '#!/usr/bin/env sh') fs.rmSync(hookFile, { force: true });
  else writeTextAtomic(hookFile, `${cleaned}\n`, 0o755);
  return true;
}

function resolveGitHooksDir(repoRoot) {
  try {
    const rel = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim();
    if (rel) return path.resolve(repoRoot, rel);
  } catch {
    /* fallback to .git inspection when git binary is unavailable or outside repo */
  }
  const dotGit = path.join(repoRoot, '.git');
  if (!fs.existsSync(dotGit)) return null;
  if (fs.statSync(dotGit).isDirectory()) return path.join(dotGit, 'hooks');
  const match = fs.readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/i);
  return match ? path.join(path.resolve(repoRoot, match[1].trim()), 'hooks') : null;
}

export function installGitHook(repoRoot, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const binPath = options.binPath ?? ensureManagedRuntime(home, options).binPath;
  const hooksDir = resolveGitHooksDir(repoRoot);
  if (!hooksDir) throw new Error(`Not a Git repository: ${repoRoot}`);
  const quotedBin = quoteCmdPath(binPath);
  const dynamicRoot = '"$(git rev-parse --show-toplevel 2>/dev/null || pwd)"';
  const preCommitFile = path.join(hooksDir, 'pre-commit');
  const commitMsgFile = path.join(hooksDir, 'commit-msg');
  writeManagedGitHook(preCommitFile, `node ${quotedBin} commit-gate pre-commit ${dynamicRoot} || exit 1`);
  writeManagedGitHook(commitMsgFile, `node ${quotedBin} commit-gate commit-msg ${dynamicRoot} "$1" || exit 1`);
  return { path: preCommitFile, commitMsgPath: commitMsgFile, installed: true };
}

export function uninstallGitHook(repoRoot) {
  const hooksDir = resolveGitHooksDir(repoRoot) ?? path.join(repoRoot, '.git', 'hooks');
  const preCommitFile = path.join(hooksDir, 'pre-commit');
  const commitMsgFile = path.join(hooksDir, 'commit-msg');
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
