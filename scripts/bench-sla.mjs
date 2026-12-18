#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { initConfig, runCheck } from '../src/core.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STOP_HOOK = path.join(ROOT, 'scripts', 'stop-hook.mjs');
const PRE_EDIT_HOOK = path.join(ROOT, 'scripts', 'pre-edit-hook.mjs');
const PRE_INVOCATION_HOOK = path.join(ROOT, 'scripts', 'pre-invocation-hook.mjs');

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-sla-'));
try {
  // Measure host Node ESM cold-spawn baseline (0-line empty .mjs) to isolate code-ratchet net overhead
  const bareEsmFile = path.join(tmp, 'noop.mjs');
  fs.writeFileSync(bareEsmFile, 'export {};\n');
  const bareSamples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    execFileSync(process.execPath, [bareEsmFile], { stdio: 'ignore' });
    bareSamples.push(performance.now() - t0);
  }
  const bareNodeMs = Math.min(...bareSamples);

  // 1. Unconfigured repo Stop-hook cold subprocess net overhead (< 15ms above bare Node spawn)
  const emptyRepo = path.join(tmp, 'empty');
  fs.mkdirSync(emptyRepo, { recursive: true });
  const payload = JSON.stringify({ cwd: emptyRepo, hook_event_name: 'Stop', stop_hook_active: false });

  const coldSamples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    execFileSync(process.execPath, [STOP_HOOK, '--harness', 'claude'], {
      input: payload,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    coldSamples.push(performance.now() - t0);
  }
  const skipWallMs = Math.min(...coldSamples);
  const netHookOverheadMs = Math.max(0, skipWallMs - bareNodeMs);

  // 1b. Unconfigured repo Pre-Edit hook cold subprocess net overhead (< 45ms pre-merge; tighten to < 15ms once E-04 lands)
  const preEditPayload = JSON.stringify({
    cwd: emptyRepo,
    hookEventName: 'PreToolUse',
    toolCall: { name: 'edit_file', args: { TargetFile: path.join(emptyRepo, 'src', 'index.ts') } },
  });
  const preEditSamples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const out = execFileSync(process.execPath, [PRE_EDIT_HOOK, '--harness', 'antigravity'], {
      input: preEditPayload,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(out).decision, 'allow');
    preEditSamples.push(performance.now() - t0);
  }
  const preEditWallMs = Math.min(...preEditSamples);
  const netPreEditOverheadMs = Math.max(0, preEditWallMs - bareNodeMs);

  // 1c. Unconfigured repo Pre-Invocation hook cold subprocess net overhead (< 15ms above bare Node spawn)
  const preInvocationPayload = JSON.stringify({
    cwd: emptyRepo,
    hookEventName: 'PreInvocation',
    invocationNum: 0,
  });
  const preInvocationSamples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const out = execFileSync(process.execPath, [PRE_INVOCATION_HOOK, '--harness', 'antigravity'], {
      input: preInvocationPayload,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out), {});
    preInvocationSamples.push(performance.now() - t0);
  }
  const preInvocationWallMs = Math.min(...preInvocationSamples);
  const netPreInvocationOverheadMs = Math.max(0, preInvocationWallMs - bareNodeMs);

  // In-process hook evaluation (< 2ms)
  const inProcSamples = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    evaluateHookResult(payload, { harness: 'claude' });
    inProcSamples.push(performance.now() - t0);
  }
  const inProcMs = median(inProcSamples);

  // 2. 40-file configured Git repo incremental check SLA (pure engine < 10ms, full git-status spawn < 65ms)
  const gitRepo = path.join(tmp, 'configured');
  fs.mkdirSync(path.join(gitRepo, 'src'), { recursive: true });
  execSync('git init', { cwd: gitRepo, stdio: 'ignore' });
  fs.writeFileSync(path.join(gitRepo, 'tsconfig.json'), '{}');
  for (let i = 0; i < 40; i++) {
    fs.writeFileSync(path.join(gitRepo, 'src', `mod_${i}.ts`), `export function fn_${i}() {\n  return ${i};\n}\n`);
  }
  initConfig(gitRepo);
  execSync('git add .', { cwd: gitRepo, stdio: 'ignore' });
  execSync('git -c user.name="b" -c user.email="b@b" commit -m "init"', { cwd: gitRepo, stdio: 'ignore' });
  fs.writeFileSync(path.join(gitRepo, 'src', 'mod_0.ts'), 'export function fn_0() {\n  return 42;\n}\n');

  const preChanged = new Set(['src/mod_0.ts']);
  const engineSamples = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    const res = runCheck(gitRepo, { changedOnly: true, changedRelSet: preChanged });
    assert.equal(res.ok, true);
    engineSamples.push(performance.now() - t0);
  }
  const engineIncrMs = median(engineSamples);

  const incrSamples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const res = runCheck(gitRepo, { changedOnly: true });
    assert.equal(res.ok, true);
    incrSamples.push(performance.now() - t0);
  }
  const incrMedianMs = median(incrSamples);

  assert.ok(netHookOverheadMs < 15, `Net hook cold-skip overhead exceeded 15ms SLA: ${netHookOverheadMs.toFixed(2)}ms`);
  assert.ok(netPreEditOverheadMs < 15, `Net pre-edit cold-skip overhead exceeded 15ms SLA: ${netPreEditOverheadMs.toFixed(2)}ms`);
  assert.ok(
    netPreInvocationOverheadMs < 15,
    `Net pre-invocation cold-skip overhead exceeded 15ms SLA: ${netPreInvocationOverheadMs.toFixed(2)}ms`
  );
  assert.ok(inProcMs < 2, `In-process hook skip exceeded 2ms SLA: ${inProcMs.toFixed(2)}ms`);
  assert.ok(engineIncrMs < 10, `Pure incremental engine check exceeded 10ms SLA: ${engineIncrMs.toFixed(2)}ms`);
  assert.ok(incrMedianMs < 65, `Full git-spawn incremental check exceeded 65ms SLA: ${incrMedianMs.toFixed(2)}ms`);

  const msg = [
    `netColdOverhead=+${netHookOverheadMs.toFixed(1)}ms (<15ms)`,
    `netPreEditOverhead=+${netPreEditOverheadMs.toFixed(1)}ms (<15ms)`,
    `netPreInvocationOverhead=+${netPreInvocationOverheadMs.toFixed(1)}ms (<15ms)`,
    `inProc=${inProcMs.toFixed(2)}ms (<2ms)`,
    `incrEngine=${engineIncrMs.toFixed(2)}ms (<10ms)`,
    `incrWithGit=${incrMedianMs.toFixed(1)}ms`,
  ].join(', ');
  console.log(`[bench-sla] PASS (${msg})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
