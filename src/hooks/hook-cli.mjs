import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import {
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  getHookBypassReason,
} from './hook-proto.mjs';
import { resolveGitDir } from '../env-paths.mjs';

const RATCHET_CFG_FILE = '.ratchet.json';

function resolveSafeFallbackHarness(explicitHarness) {
  if (typeof explicitHarness === 'string') {
    const norm = explicitHarness.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HARNESS_PROTOCOLS, norm)) return norm;
  }
  return 'antigravity';
}

function listQuickChangedFiles(dir) {
  if (!resolveGitDir(dir)) return null;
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

async function recordFastPathRetryBypass(candidateDirs, reason, startMs) {
  const durationMs = typeof startMs === 'number' ? Math.max(0, Math.round(performance.now() - startMs)) : undefined;
  const { recordRunStats } = await import('../telemetry/stats.mjs');
  for (const dir of candidateDirs) {
    if (!fs.existsSync(path.join(dir, RATCHET_CFG_FILE))) continue;
    const changed = listQuickChangedFiles(dir);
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

async function prepareHookFastPath(explicitHarness, startMs, ctx) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  const trimmed = (raw ?? '').trim();
  const payload = trimmed ? JSON.parse(trimmed) : {};
  const candidateDirs = collectCandidateDirs(payload);
  ctx.fallbackRoot = candidateDirs.find(d => fs.existsSync(path.join(d, RATCHET_CFG_FILE))) ?? candidateDirs[0] ?? null;
  const harness = detectHarness(payload, explicitHarness);
  ctx.harness = harness;
  const bypass = getHookBypassReason(harness, payload, { dirs: candidateDirs });
  if (bypass.bypassed) {
    if (bypass.kind === 'retry-cap') {
      await recordFastPathRetryBypass(candidateDirs, bypass.reason, startMs);
    }
    const allow = formatAllowResult(harness);
    if (allow.stdout) process.stdout.write(allow.stdout);
    return null;
  }
  if (!candidateDirs.some(d => fs.existsSync(path.join(d, RATCHET_CFG_FILE)))) {
    const allow = formatAllowResult(harness);
    if (allow.stdout) process.stdout.write(allow.stdout);
    return null;
  }
  return { raw };
}

export async function runHookCliFast(explicitHarness, options = {}) {
  const startMs = typeof options.startMs === 'number' ? options.startMs : performance.now();
  const ctx = { fallbackRoot: null, harness: resolveSafeFallbackHarness(explicitHarness) };
  try {
    const prepared = await prepareHookFastPath(explicitHarness, startMs, ctx);
    if (!prepared) return;
    const { evaluateHookResult } = await import('./hook.mjs');
    const res = evaluateHookResult(prepared.raw, { harness: explicitHarness, startMs });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) process.exit(res.exitCode);
  } catch (err) {
    const allow = formatAllowResult(ctx.harness);
    if (allow.stdout) process.stdout.write(allow.stdout);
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
