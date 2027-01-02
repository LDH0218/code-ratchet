import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContractError } from '../contracts.mjs';
import {
  BIN_PATH,
  buildCodexSkillMarkdown,
  buildGitHookCommandBlock,
  buildHookCommand,
  buildSlashCommandMarkdown,
  CORE_PATH,
  PKG_ROOT,
  RECAST_PLAYBOOK_PATH,
  VERIFY_PLAYBOOK_PATH,
} from './installer-templates.mjs';

export { buildCodexSkillMarkdown, buildSlashCommandMarkdown };

const MARKER = 'code-ratchet';
const BLOCK_START = '# >>> code-ratchet >>>';
const BLOCK_END = '# <<< code-ratchet <<<';
const PLUGIN_COPY_SKIP = new Set([
  '.git', 'node_modules', 'test', '.agents', 'AGENTS.md', 'CLAUDE.md', '.ratchet.json', '.ratchet.json.lock',
]);

export const GLOBAL_HARNESSES = [
  'claude', 'codex', 'cursor', 'antigravity',
];

function writeExecutableAtomic(filePath, content) {
  writeTextAtomic(filePath, content, 0o755);
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    /* ignore on Windows */
  }
}

function resolveWriteTarget(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      try {
        return fs.realpathSync(filePath);
      } catch {
        return path.resolve(path.dirname(filePath), fs.readlinkSync(filePath));
      }
    }
  } catch {
    /* file does not exist yet */
  }
  return filePath;
}

function writeTextAtomic(filePath, text, mode) {
  const targetPath = resolveWriteTarget(filePath);
  let existingMode = null;
  try {
    existingMode = fs.statSync(targetPath).mode & 0o777;
  } catch {
    /* file does not exist yet */
  }
  const effectiveMode = mode !== undefined ? mode : (existingMode ?? 0o666);
  const preserveExactMode = mode !== undefined || existingMode !== null;
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    const fd = fs.openSync(tmpPath, 'wx', effectiveMode);
    try {
      fs.writeFileSync(fd, text, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (preserveExactMode) {
      try {
        fs.chmodSync(tmpPath, effectiveMode);
      } catch {
        /* ignore on Windows */
      }
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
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

function stripManagedFromHookList(list) {
  if (!Array.isArray(list)) return { list: [], changed: false };
  const next = [];
  let changed = false;
  for (const item of list) {
    if (item && typeof item === 'object' && Array.isArray(item.hooks)) {
      const remaining = item.hooks.filter(sub => !isOurEntry(sub));
      if (remaining.length !== item.hooks.length) {
        changed = true;
        if (remaining.length > 0) next.push({ ...item, hooks: remaining });
        continue;
      }
    } else if (isOurEntry(item)) {
      changed = true;
      continue;
    }
    next.push(item);
  }
  return { list: next, changed };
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
      const mode = fs.statSync(s).mode & 0o777;
      fs.copyFileSync(s, d);
      try {
        fs.chmodSync(d, mode);
      } catch {
        /* ignore on Windows */
      }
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

function ensureBinExecutables(rootDir) {
  for (const name of ['code-ratchet', 'code-ratchet.mjs']) {
    const filePath = path.join(rootDir, 'bin', name);
    if (!fs.existsSync(filePath)) continue;
    try {
      fs.chmodSync(filePath, 0o755);
    } catch {
      /* ignore on Windows */
    }
  }
}

function resolveCliWrapperPath(rootDir) {
  const wrapper = path.join(rootDir, 'bin', 'code-ratchet');
  if (fs.existsSync(wrapper)) return wrapper;
  return path.join(rootDir, 'bin', 'code-ratchet.mjs');
}

function canonicalizePathMaybeMissing(targetPath) {
  const abs = path.resolve(targetPath);
  const missing = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isPathWithinDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const check = (t, r) => {
    const resolvedT = path.resolve(t);
    const resolvedR = path.resolve(r);
    return resolvedT === resolvedR || resolvedT.startsWith(`${resolvedR}${path.sep}`);
  };
  return (
    check(targetPath, rootDir) ||
    check(canonicalizePathMaybeMissing(targetPath), canonicalizePathMaybeMissing(rootDir))
  );
}

function isManagedLocalBinLink(localBinPath, homeDir) {
  if (!isSymbolicLinkSafe(localBinPath)) return false;
  try {
    const rawTarget = fs.readlinkSync(localBinPath);
    const resolvedTarget = path.resolve(path.dirname(localBinPath), rawTarget);
    const managedRoots = [
      path.join(homeDir, '.code-ratchet', 'runtime'),
      path.join(homeDir, '.gemini', 'config', 'plugins', MARKER),
      PKG_ROOT,
    ];
    return managedRoots.some(root => isPathWithinDir(resolvedTarget, root));
  } catch {
    return false;
  }
}

function linkFileAtomic(targetPath, linkPath) {
  const dir = path.dirname(linkPath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpLink = path.join(dir, `.${path.basename(linkPath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    fs.symlinkSync(targetPath, tmpLink);
    fs.renameSync(tmpLink, linkPath);
  } catch (err) {
    fs.rmSync(tmpLink, { force: true });
    throw err;
  }
}

function syncLocalBinEntry(homeDir, targetBinPath, options = {}) {
  const localBinPath = path.join(homeDir, '.local', 'bin', MARKER);
  if (options.localBin === false || !targetBinPath || !fs.existsSync(targetBinPath)) {
    return { path: localBinPath, updated: false, skipped: true };
  }
  try {
    let exists = false;
    try {
      fs.lstatSync(localBinPath);
      exists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (exists) {
      if (!isManagedLocalBinLink(localBinPath, homeDir)) {
        return { path: localBinPath, updated: false, preserved: true };
      }
      const currentTarget = path.resolve(path.dirname(localBinPath), fs.readlinkSync(localBinPath));
      if (currentTarget === path.resolve(targetBinPath)) {
        return { path: localBinPath, target: targetBinPath, updated: true };
      }
    }
    linkFileAtomic(targetBinPath, localBinPath);
    return { path: localBinPath, target: targetBinPath, updated: true };
  } catch (err) {
    return { path: localBinPath, updated: false, error: err?.message ?? String(err) };
  }
}

function reconcileLocalBinAfterUninstall(homeDir, removedDir) {
  const localBinPath = path.join(homeDir, '.local', 'bin', MARKER);
  if (!isManagedLocalBinLink(localBinPath, homeDir)) return;
  try {
    const resolvedTarget = path.resolve(path.dirname(localBinPath), fs.readlinkSync(localBinPath));
    if (!isPathWithinDir(resolvedTarget, removedDir)) return;
    const runtimeWrapper = resolveCliWrapperPath(path.join(homeDir, '.code-ratchet', 'runtime'));
    if (fs.existsSync(runtimeWrapper)) {
      linkFileAtomic(runtimeWrapper, localBinPath);
    } else {
      fs.unlinkSync(localBinPath);
    }
  } catch {
    /* ignore cleanup errors on optional ~/.local/bin shim */
  }
}

function ensureManagedRuntime(homeDir, options = {}) {
  if (options.binPath && options.corePath) {
    return { binPath: options.binPath, corePath: options.corePath, mode: 'custom' };
  }
  const runtimeRoot = path.join(homeDir, '.code-ratchet', 'runtime');
  if (isSelfTargetDir(PKG_ROOT, runtimeRoot)) {
    const localBin = options.binPath ? undefined : syncLocalBinEntry(homeDir, resolveCliWrapperPath(runtimeRoot), options);
    return {
      binPath: options.binPath ?? BIN_PATH,
      corePath: options.corePath ?? CORE_PATH,
      mode: isSymbolicLinkSafe(runtimeRoot) ? 'link' : 'copy',
      ...(localBin ? { localBin } : {}),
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
    ensureBinExecutables(runtimeRoot);
  }
  const localBin = options.binPath ? undefined : syncLocalBinEntry(homeDir, resolveCliWrapperPath(runtimeRoot), options);
  writeJsonAtomic(path.join(homeDir, '.code-ratchet', 'runtime-meta.json'), {
    mode: useLink ? 'link' : 'copy',
    sourceRoot: PKG_ROOT,
    updatedAt: new Date().toISOString(),
  });
  return {
    binPath: options.binPath ?? path.join(runtimeRoot, 'bin', 'code-ratchet.mjs'),
    corePath: options.corePath ?? path.join(runtimeRoot, 'src', 'core.mjs'),
    mode: useLink ? 'link' : 'copy',
    ...(localBin ? { localBin } : {}),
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
  writeTextAtomic(
    path.join(home, '.codex', 'skills', 'ratchet', 'recast-playbook.md'),
    fs.readFileSync(RECAST_PLAYBOOK_PATH, 'utf8')
  );
  writeTextAtomic(
    path.join(home, '.codex', 'skills', 'ratchet', 'verify-playbook.md'),
    fs.readFileSync(VERIFY_PLAYBOOK_PATH, 'utf8')
  );
  return { target: 'codex', path: cfgPath, slashCommand: '/ratchet', installed: true, note: 'Run /hooks once in Codex TUI to trust the hook.' };
}

function upsertClaudeHookEntry(data, key, matcher, command, timeout) {
  const { list } = stripManagedFromHookList(data.hooks[key]);
  list.push({ matcher, hooks: [{ type: 'command', command, timeout }] });
  data.hooks[key] = list;
}

function installJsonStopHarness(target, cfgPath, hooksKey, entry, cmdFile, binPath) {
  const data = readJsonSafe(cfgPath);
  if (target === 'cursor' && !data.version) data.version = 1;
  data.hooks = data.hooks ?? {};
  const { list } = stripManagedFromHookList(data.hooks[hooksKey]);
  list.push(entry);
  data.hooks[hooksKey] = list;
  writeJsonAtomic(cfgPath, data);
  writeSlashCommandFile(cmdFile, binPath);
  return { target, path: cfgPath, slashCommand: '/ratchet', installed: true };
}

export function installHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const { binPath } =
    target === 'antigravity'
      ? { binPath: options.binPath ?? BIN_PATH }
      : ensureManagedRuntime(home, options);

  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    if (isSelfTargetDir(PKG_ROOT, pluginDir)) {
      const localBin = options.binPath ? undefined : syncLocalBinEntry(home, resolveCliWrapperPath(pluginDir), options);
      return {
        target,
        path: pluginDir,
        slashCommand: '/ratchet',
        installed: true,
        mode: isSymbolicLinkSafe(pluginDir) ? 'link' : 'copy',
        ...(localBin ? { localBin } : {}),
      };
    }
    const alreadyLinked = isSymbolicLinkSafe(pluginDir) && fs.existsSync(pluginDir);
    const useLink = options.link === true || (options.link === undefined && alreadyLinked);
    if (useLink) linkDirectoryAtomic(PKG_ROOT, pluginDir);
    else {
      copyDirRecursive(PKG_ROOT, pluginDir);
      ensureBinExecutables(pluginDir);
    }
    const localBin = options.binPath ? undefined : syncLocalBinEntry(home, resolveCliWrapperPath(pluginDir), options);
    return {
      target,
      path: pluginDir,
      slashCommand: '/ratchet',
      installed: true,
      mode: useLink ? 'link' : 'copy',
      ...(localBin ? { localBin } : {}),
    };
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

  if (target === 'cursor') {
    return installJsonStopHarness(
      target, path.join(home, '.cursor', 'hooks.json'), 'stop',
      { command: buildHookCommand('cursor', binPath) },
      path.join(home, '.cursor', 'commands', 'ratchet.md'), binPath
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
    const { list, changed } = stripManagedFromHookList(data.hooks[key]);
    if (!changed) continue;
    if (list.length === 0) delete data.hooks[key];
    else data.hooks[key] = list;
    touched = true;
  }
  if (touched) {
    if (data.hooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    writeJsonAtomic(cfgPath, data);
  }
  return { path: cfgPath, removed: touched };
}

export function uninstallHarness(target, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const jsonTargets = {
    claude: [['.claude', 'commands', 'ratchet.md'], ['.claude', 'settings.json'], ['Stop', 'PreToolUse']],
    cursor: [['.cursor', 'commands', 'ratchet.md'], ['.cursor', 'hooks.json'], 'stop'],
  };
  if (jsonTargets[target]) {
    const [cmdSegs, cfgSegs, keys] = jsonTargets[target];
    fs.rmSync(path.join(home, ...cmdSegs), { force: true });
    return { target, ...removeManagedStopEntries(path.join(home, ...cfgSegs), keys) };
  }
  if (target === 'antigravity') {
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'code-ratchet');
    removePathSafe(pluginDir);
    reconcileLocalBinAfterUninstall(home, pluginDir);
    return { target, path: pluginDir, removed: true };
  }
  if (target === 'codex') {
    fs.rmSync(path.join(home, '.codex', 'prompts', 'ratchet.md'), { force: true });
    fs.rmSync(path.join(home, '.codex', 'skills', 'ratchet'), { recursive: true, force: true });
    const cfgPath = path.join(home, '.codex', 'config.toml');
    if (!fs.existsSync(cfgPath)) return { target, path: cfgPath, removed: false };
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const stripped = stripManagedBlock(raw);
    if (stripped === raw) return { target, path: cfgPath, removed: false };
    const cleaned = stripped.trimEnd();
    writeTextAtomic(cfgPath, cleaned ? `${cleaned}\n` : '');
    return { target, path: cfgPath, removed: true };
  }
  throw new Error(`Unsupported global harness target: ${target}`);
}

function writeManagedGitHook(hookFile, commandLine) {
  let existing = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '#!/bin/sh\n';
  existing = stripManagedBlock(existing).trimEnd();
  writeExecutableAtomic(hookFile, `${existing}\n\n${[BLOCK_START, commandLine, BLOCK_END].join('\n')}\n`);
}

function removeManagedGitHook(hookFile) {
  if (!fs.existsSync(hookFile)) return false;
  const raw = fs.readFileSync(hookFile, 'utf8');
  const stripped = stripManagedBlock(raw);
  if (stripped === raw) return false;
  const cleaned = stripped.trim();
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
  const hasExplicitBin = Boolean(options.binPath);
  const binPath = options.binPath ?? ensureManagedRuntime(home, options).binPath;
  const hooksDir = resolveGitHooksDir(repoRoot);
  if (!hooksDir) throw new Error(`Not a Git repository: ${repoRoot}`);
  const preCommitFile = path.join(hooksDir, 'pre-commit');
  const commitMsgFile = path.join(hooksDir, 'commit-msg');
  writeManagedGitHook(preCommitFile, buildGitHookCommandBlock('pre-commit', binPath, { preferPinnedBin: hasExplicitBin }));
  writeManagedGitHook(commitMsgFile, buildGitHookCommandBlock('commit-msg', binPath, { preferPinnedBin: hasExplicitBin }));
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
    ['cursor', ['.cursor'], ['.cursor', 'hooks.json'], true],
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
