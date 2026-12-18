#!/usr/bin/env node
import process from 'node:process';
import { readStdinBounded } from '../src/hooks/hook-paths.mjs';
import { evaluatePreInvocationResult } from '../src/hooks/pre-invocation.mjs';

try {
  const stdinRes = readStdinBounded();
  if (stdinRes.oversized) {
    process.stdout.write('{}\n');
    process.exit(0);
  }
  const res = evaluatePreInvocationResult(stdinRes.text);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
} catch {
  // Strict fail-open: never block model invocation on hook failure.
  process.stdout.write('{}\n');
}
