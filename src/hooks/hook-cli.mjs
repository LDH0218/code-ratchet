import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import {
  ALLOW_STDOUT_BY_HARNESS,
  RATCHET_CFG_FILE,
  collectCandidateDirs,
  readStdinBounded,
  resolveRatchetTargetDirs,
} from './hook-paths.mjs';

function isValidHarness(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(ALLOW_STDOUT_BY_HARNESS, name);
}

function resolveSafeFallbackHarness(explicitHarness) {
  if (typeof explicitHarness === 'string') {
    const norm = explicitHarness.trim().toLowerCase();
    if (isValidHarness(norm)) return norm;
  }
  return 'antigravity';
}

function detectHarnessFast(payload, explicitHarness) {
  if (explicitHarness !== undefined) {
    const norm = typeof explicitHarness === 'string' ? explicitHarness.trim().toLowerCase() : '';
    if (!isValidHarness(norm)) {
      const err = new Error(`Unsupported harness '${explicitHarness}' (expected one of: ${Object.keys(ALLOW_STDOUT_BY_HARNESS).join(', ')})`);
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    return norm;
  }
  if (!payload || typeof payload !== 'object') return 'antigravity';
  if ('clineVersion' in payload || 'preToolUse' in payload || Array.isArray(payload.workspaceRoots)) return 'cline';
  if (typeof payload.hook_event_name === 'string' && (payload.hook_event_name.includes('cascade') || payload.hook_event_name.startsWith('pre_'))) {
    return 'windsurf';
  }
  if (payload.hook_event_name === 'stop' || 'loop_count' in payload || Array.isArray(payload.workspace_roots)) return 'cursor';
  if ('terminationReason' in payload || 'continuationActive' in payload || Array.isArray(payload.workspacePaths)) return 'antigravity';
  if (payload.hook_event_name === 'Stop' || 'stop_hook_active' in payload) return 'claude';
  return 'antigravity';
}

function writeAllowStdout(harness) {
  const out = ALLOW_STDOUT_BY_HARNESS[harness] ?? '';
  if (out) process.stdout.write(out);
}

async function listQuickChangedFiles(dir) {
  const { resolveGitDir } = await import('../env-paths.mjs');
  if (!resolveGitDir(dir)) return null;
  const { execFileSync } = await import('node:child_process');
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 4 * 1024 * 1024,
    });
    const changed = [];
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i];
      if (!rec || rec.length < 4) continue;
      const status = rec.slice(0, 2);
      const file = rec.slice(3);
      if (status[0] === 'R' || status[0] === 'C') i++;
      if (file) changed.push(file);
    }
    return changed;
  } catch {
    return null;
  }
}

async function recordFastPathRetryBypass(targetDirs, reason, startMs) {
  const durationMs = typeof startMs === 'number' ? Math.max(0, Math.round(performance.now() - startMs)) : undefined;
  const { recordRunStats } = await import('../telemetry/stats.mjs');
  for (const dir of targetDirs) {
    if (!fs.existsSync(path.join(dir, RATCHET_CFG_FILE))) continue;
    const changed = await listQuickChangedFiles(dir);
    if (changed !== null && changed.length === 0) continue;
    recordRunStats(dir, {
      source: 'hook',
      bypassed: true,
      detail: reason || 'retry cap bypassed',
      durationMs,
      ...(changed ? { files: changed.slice(0, 6) } : {}),
    });
  }
}

async function prepareHookFastPath(explicitHarness, event, startMs, ctx) {
  const stdinRes = readStdinBounded();
  if (stdinRes.oversized) {
    writeAllowStdout(ctx.harness);
    return null;
  }
  const raw = stdinRes.text;
  const trimmed = (raw ?? '').trim();
  const payload = trimmed ? JSON.parse(trimmed) : {};
  const harness = detectHarnessFast(payload, explicitHarness);
  ctx.harness = harness;
  const candidateDirs = collectCandidateDirs(payload);
  const targetDirs = resolveRatchetTargetDirs(candidateDirs, harness, payload);
  ctx.fallbackRoot = targetDirs[0] ?? candidateDirs[0] ?? null;
  if (targetDirs.length === 0) {
    writeAllowStdout(harness);
    return null;
  }
  const isSessionStart =
    event === 'session-start' ||
    payload.hook_event_name === 'SessionStart' ||
    payload.hookEventName === 'SessionStart';
  if (isSessionStart) {
    return { raw };
  }
  const { getHookBypassReason } = await import('./hook-proto.mjs');
  const bypass = getHookBypassReason(harness, payload, { dirs: targetDirs });
  if (bypass.bypassed) {
    if (bypass.kind === 'retry-cap') {
      await recordFastPathRetryBypass(targetDirs, bypass.reason, startMs);
    }
    writeAllowStdout(harness);
    return null;
  }
  return { raw };
}

export async function runHookCliFast(explicitHarness, options = {}) {
  const startMs = typeof options.startMs === 'number' ? options.startMs : performance.now();
  const ctx = { fallbackRoot: null, harness: resolveSafeFallbackHarness(explicitHarness) };
  try {
    const prepared = await prepareHookFastPath(explicitHarness, options.event, startMs, ctx);
    if (!prepared) return;
    const { evaluateHookResult } = await import('./hook.mjs');
    const res = evaluateHookResult(prepared.raw, { harness: explicitHarness, startMs, event: options.event });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) process.exit(res.exitCode);
  } catch (err) {
    writeAllowStdout(ctx.harness);
    if (err?.code === 'INVALID_ARGUMENT') {
      process.stderr.write(`[code-ratchet] skipped: ${err.message}\n`);
    } else {
      try {
        const { recordInternalError } = await import('../telemetry/stats.mjs');
        recordInternalError(ctx.fallbackRoot, { source: 'hook', harness: ctx.harness, error: err });
      } catch {
        /* fail-open: telemetry load failure must never break host session */
      }
    }
  }
}
