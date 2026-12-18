#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { readStdinBounded } from '../src/hooks/hook-paths.mjs';

const startMs = performance.now();

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'edit_file', 'write_file', 'edit', 'write']);
const SHELL_TOOLS = new Set(['run_command', 'Bash', 'shell', 'exec_command']);
const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;

function resolveFallbackHarness(payload) {
  if (explicit) return explicit;
  if (payload?.tool_name === 'apply_patch' || payload?.tool_name === 'shell' || payload?.tool_name === 'exec_command') {
    return 'codex';
  }
  if (payload?.toolCall || payload?.hookEventName === 'PreToolUse') return 'antigravity';
  if (payload?.tool_name || payload?.hook_event_name === 'PreToolUse') return 'claude';
  return 'antigravity';
}

function emitAllow(harness) {
  if (harness === 'antigravity' || harness === 'opencode') {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

function extractShellCommandQuick(payload) {
  const args = payload?.toolCall?.args ?? payload?.tool_input ?? payload?.arguments ?? payload?.args ?? {};
  const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? '';
  if (Array.isArray(raw)) return raw.join(' ');
  return typeof raw === 'string' ? raw : '';
}

function looksLikeGitCommitCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  const normalized = cmd.replace(/["'\\]/g, '').replace(/\$\{IFS\}|\$IFS\b/g, ' ');
  return /\bgit(?:\.exe)?\b[\s\S]*\bcommit\b/i.test(normalized);
}

function findRatchetConfigDir(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, '.ratchet.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function extractCodexPatchPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText.includes('*** ')) return [];
  const paths = [];
  for (const line of patchText.split('\n')) {
    for (const prefix of ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: ']) {
      if (line.startsWith(prefix)) {
        const p = line.slice(prefix.length).trim();
        if (p) paths.push(p);
      }
    }
  }
  return paths;
}

function resolveRealDir(absPath) {
  const realFn = fs.realpathSync.native ?? fs.realpathSync;
  for (let cur = absPath; ; cur = path.dirname(cur)) {
    try {
      const real = realFn(cur);
      return cur === absPath ? path.dirname(real) : real;
    } catch {
      if (path.dirname(cur) === cur) return path.dirname(absPath);
    }
  }
}

function resolveValidCwd(payload) {
  const candidates = [payload?.cwd, payload?.workspacePaths?.[0], payload?.workspace_roots?.[0]];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  return process.cwd();
}

function pushResolvedDir(dirs, baseCwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return;
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
  const lexicalDir = path.dirname(abs);
  dirs.push(lexicalDir);
  const realDir = resolveRealDir(abs);
  if (realDir !== lexicalDir) dirs.push(realDir);
}

function collectToolTargetDirs(payload, toolName, baseCwd, dirs) {
  if (toolName === 'call_mcp_tool') {
    const mcpArgs = payload?.toolCall?.args?.Arguments ?? {};
    const mcpCwd = typeof mcpArgs?.cwd === 'string' && mcpArgs.cwd ? mcpArgs.cwd : baseCwd;
    for (const item of Array.isArray(mcpArgs?.edits) ? mcpArgs.edits : []) {
      pushResolvedDir(dirs, mcpCwd, item?.path);
    }
    return;
  }
  if (payload?.toolCall?.args) {
    pushResolvedDir(dirs, baseCwd, payload.toolCall.args.Path);
    return;
  }
  const inp = payload?.tool_input ?? payload?.arguments ?? payload?.args ?? {};
  if (toolName === 'apply_patch') {
    for (const p of extractCodexPatchPaths(inp.command ?? inp.patch ?? inp.input ?? '')) {
      pushResolvedDir(dirs, baseCwd, p);
    }
    return;
  }
  pushResolvedDir(dirs, baseCwd, inp.file_path ?? inp.filePath ?? inp.path);
}

function extractTargetStartDirs(payload, toolName, shellCmd) {
  const baseCwd = resolveValidCwd(payload);
  const dirs = [];
  collectToolTargetDirs(payload, toolName, baseCwd, dirs);
  if (shellCmd) {
    dirs.push(path.resolve(baseCwd));
    for (const m of shellCmd.matchAll(/(?:^|[\s;&|()])(?:cd|-C|--work-tree(?:=|\s+))\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|'"]+))/g)) {
      const target = m[1] ?? m[2] ?? m[3];
      if (target && target !== '-') dirs.push(path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseCwd, target));
    }
  }
  if (dirs.length === 0) dirs.push(path.resolve(baseCwd));
  return [...new Set(dirs)];
}

const stdinRes = readStdinBounded();
if (stdinRes.oversized) {
  emitAllow(explicit ?? 'antigravity');
  process.exit(0);
}
const raw = stdinRes.text;

const trimmed = raw.trim();
if (!trimmed) {
  emitAllow(explicit ?? 'antigravity');
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(trimmed);
} catch (err) {
  emitAllow(explicit ?? 'antigravity');
  try {
    const { recordInternalError } = await import('../src/telemetry/stats.mjs');
    recordInternalError(null, { source: 'pre-edit', harness: explicit ?? 'antigravity', error: err });
  } catch {
    /* fail-open: telemetry failure must never break host session */
  }
  process.exit(0);
}

let candidateDirs = [];
try {
  const toolName = payload?.toolCall?.name ?? payload?.tool_name ?? payload?.tool ?? '';
  const isApplyEditsMcp = toolName === 'call_mcp_tool' && payload?.toolCall?.args?.ToolName === 'apply_edits';
  const shellCmd = SHELL_TOOLS.has(toolName) ? extractShellCommandQuick(payload) : '';
  const isGitCommitShell = Boolean(shellCmd && looksLikeGitCommitCommand(shellCmd));
  if (!EDIT_TOOLS.has(toolName) && !isApplyEditsMcp && !isGitCommitShell) {
    emitAllow(resolveFallbackHarness(payload));
    process.exit(0);
  }

  candidateDirs = extractTargetStartDirs(payload, toolName, isGitCommitShell ? shellCmd : '');
  if (!candidateDirs.some(findRatchetConfigDir)) {
    emitAllow(resolveFallbackHarness(payload));
    process.exit(0);
  }

  const { evaluatePreEditResult } = await import('../src/hooks/pre-edit.mjs');
  let runCheckFn;
  if (isGitCommitShell) {
    ({ runCheck: runCheckFn } = await import('../src/core.mjs'));
  }
  const res = evaluatePreEditResult(raw, { harness: explicit, runCheckFn, startMs });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
} catch (err) {
  const fallbackHarness = resolveFallbackHarness(payload);
  emitAllow(fallbackHarness);
  try {
    const { recordInternalError } = await import('../src/telemetry/stats.mjs');
    const errRoot = candidateDirs.map(findRatchetConfigDir).find(Boolean) ?? null;
    recordInternalError(errRoot, { source: 'pre-edit', harness: fallbackHarness, error: err });
  } catch {
    /* fail-open: telemetry failure must never break host session */
  }
}
