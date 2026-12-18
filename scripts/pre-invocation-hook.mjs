#!/usr/bin/env node
import process from 'node:process';
import { collectCandidateDirs, findRatchetConfigDir, readStdinBounded } from '../src/hooks/hook-paths.mjs';
import { evaluatePreInvocationResult } from '../src/hooks/pre-invocation.mjs';

const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;
const harness = explicit || 'antigravity';

async function reportInternalError(rootOrNull, error) {
  try {
    const { recordInternalError } = await import('../src/telemetry/stats.mjs');
    recordInternalError(rootOrNull, { source: 'pre-invocation', harness, error });
  } catch {
    /* fail-open: telemetry failure must never break host session */
  }
}

let payload = null;
try {
  const stdinRes = readStdinBounded();
  if (stdinRes.oversized) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const trimmed = stdinRes.text.trim();
  if (!trimmed) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  try {
    payload = JSON.parse(trimmed);
  } catch (err) {
    process.stdout.write('{}\n');
    await reportInternalError(null, err);
    process.exit(0);
  }
  const res = evaluatePreInvocationResult(stdinRes.text);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
} catch (err) {
  // Strict fail-open: never block model invocation on hook failure.
  process.stdout.write('{}\n');
  const errRoot = payload ? collectCandidateDirs(payload).map(findRatchetConfigDir).find(Boolean) ?? null : null;
  await reportInternalError(errRoot, err);
}
