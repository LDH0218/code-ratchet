import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { readValidatedConfig } from '../config-io.mjs';
import { evaluatePreCommitCommand } from './commit-guard.mjs';
import {
  CONFIG_NAME,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  measureConfig,
  reconcileBudgets,
  runCheck,
  walkSourceFiles,
  withConfigLock,
  writeConfigAtomic,
} from '../core.mjs';
import {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  getHookBypassReason,
  recordClineBlockResult,
  resolveRatchetTargetDirs,
  shouldBypassHook,
} from './hook-proto.mjs';
import { extractBaselineCountsFromConfig } from '../telemetry/fleet-scorecard.mjs';
import { extractSessionId, resolveSessionHookScope } from './sessions.mjs';
import { captureSessionStartBaseline, filterStopHookErrors } from './stop-baseline.mjs';
import { recordRunStats } from '../telemetry/stats.mjs';

export {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  shouldBypassHook,
};

// Stop Hook stays fast: only auto-tighten tiny repos (<= 40 source files);
// medium/large repos defer full-repo tighten to CLI `check` / commit-gate.
// Avoid wall-clock checkMs gating here because dirty `.ratchet.json` spawns git inside
// anti-gaming even on 2-file repos (causing spurious skips across OS/CI speeds).
const MAX_HOOK_TIGHTEN_FILES = 40;

function tightenAfterHookPass(dir, res, evolveState, outChanges) {
  if (!evolveState?.autoTighten || !res?.ok || (res.tightenHints?.length ?? 0) === 0) {
    return 0;
  }
  if (!res.tightenHints.some(h => !String(h).startsWith('noUndef'))) {
    return 0;
  }
  const cfgPath = path.join(dir, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return 0;
  try {
    return withConfigLock(dir, () => {
      const config = readValidatedConfig(cfgPath);
      const files = walkSourceFiles(dir, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? []);
      if (files.length > MAX_HOOK_TIGHTEN_FILES) return 0;
      const m = measureConfig(dir, config, null, null, { skipExternalBins: true, skipWarnings: true });
      const { config: nextConfig, changes } = reconcileBudgets(config, m, { mode: 'tighten' });
      if (changes.length > 0) writeConfigAtomic(cfgPath, nextConfig);
      if (Array.isArray(outChanges) && changes.length > 0) outChanges.push(...changes);
      return changes.length;
    });
  } catch {
    return 0;
  }
}

function evaluateTargetRepo(
  dir,
  changed,
  disableAutoEvolve,
  multiTarget,
  hasOtherActiveSessions = false,
  startMs = undefined,
  sessionOpts = {}
) {
  const { sessionId = null, homeDir = undefined } = sessionOpts;
  const evolve = disableAutoEvolve ? null : maybeAutoEvolveRepo(dir);
  const elapsedMs = () => (typeof startMs === 'number' ? Math.max(0, Math.round(performance.now() - startMs)) : undefined);
  let res;
  try {
    res = runCheck(dir, { changedOnly: true, changedRelSet: changed, isHook: true, skipWarnings: true });
  } catch (err) {
    if (err instanceof SyntaxError || err?.code === 'VALIDATION_ERROR') {
      recordRunStats(dir, { source: 'hook', skipped: true, skipReason: 'invalid-config', durationMs: elapsedMs() });
      return {
        errors: [],
        diag: `[code-ratchet] skipped: invalid .ratchet.json in ${path.basename(dir)} (${err.message})`,
      };
    }
    throw err;
  }
  const autoUpgraded = Boolean(evolve?.autoUpgraded);
  const skipReasons = (res.warnings ?? []).some(w => String(w).includes('skipped untrusted extraCheck'))
    ? ['untrusted-extra']
    : [];
  const filtered = !res.skipped
    ? filterStopHookErrors(dir, sessionId, changed, res.ok ? [] : (res.errors ?? []), { homeDir })
    : { blockingErrors: [], suppressedBaseline: [], suppressedNotified: [] };
  if (!res.ok && !res.skipped) {
    if (filtered.blockingErrors.length > 0) {
      recordRunStats(dir, {
        source: 'hook',
        blocked: true,
        errors: filtered.blockingErrors,
        touchedFiles: changed ? [...changed] : [],
        autoUpgraded,
        noUndefSkippedReason: res.noUndefSkippedReason ?? null,
        skipReasons,
        durationMs: elapsedMs(),
      });
      const prefix = multiTarget ? `[${path.basename(dir)}] ` : '';
      return { errors: filtered.blockingErrors.map(e => `${prefix}${e}`), diag: null };
    }
    const noteParts = [];
    if (filtered.suppressedBaseline.length > 0) {
      noteParts.push(`ignored ${filtered.suppressedBaseline.length} pre-existing baseline issue(s)`);
    }
    if (filtered.suppressedNotified.length > 0) {
      noteParts.push(`already notified ${filtered.suppressedNotified.length} manual-review issue(s) in this session`);
    }
    recordRunStats(dir, {
      source: 'hook',
      blocked: false,
      touchedFiles: changed ? [...changed] : [],
      autoUpgraded,
      noUndefSkippedReason: res.noUndefSkippedReason ?? null,
      skipReasons,
      durationMs: elapsedMs(),
    });
    return {
      errors: [],
      diag: noteParts.length > 0 ? `[code-ratchet] ${noteParts.join('; ')}` : null,
    };
  }
  if (!res.skipped) {
    let baselineSnapshot;
    let parsedCfg = null;
    try {
      parsedCfg = readValidatedConfig(path.join(dir, CONFIG_NAME));
      baselineSnapshot = extractBaselineCountsFromConfig(parsedCfg);
    } catch {
      baselineSnapshot = undefined;
    }
    const tightenedChanges = [];
    let baselinesTightened = 0;
    if (evolve && !hasOtherActiveSessions) {
      baselinesTightened = tightenAfterHookPass(dir, res, evolve, tightenedChanges);
    }
    recordRunStats(dir, {
      source: 'hook',
      blocked: false,
      touchedFiles: changed ? [...changed] : [],
      autoUpgraded,
      baselinesTightened,
      tightenedChanges,
      baselineSnapshot,
      noUndefSkippedReason: res.noUndefSkippedReason ?? null,
      skipReasons,
      durationMs: elapsedMs(),
    });
    const notes = [];
    const boyNotes = (res.warnings ?? []).filter(w => w.includes('[boy-scout]')).slice(0, 3);
    if (boyNotes.length > 0) notes.push(`[code-ratchet] ${boyNotes.join(' | ')}`);
    return { errors: [], diag: notes.length > 0 ? notes.join('\n') : null };
  }
  return { errors: [], diag: null };
}

function recordRetryCapBypass(candidateDirs, reason, startMs) {
  const durationMs = typeof startMs === 'number' ? Math.max(0, Math.round(performance.now() - startMs)) : undefined;
  for (const dir of candidateDirs) {
    if (!fs.existsSync(path.join(dir, CONFIG_NAME))) continue;
    const changed = listGitChangedRelFiles(dir);
    if (changed !== null && changed.size === 0) continue;
    recordRunStats(dir, {
      source: 'hook',
      bypassed: true,
      detail: reason || 'stop_hook_active / retry cap',
      durationMs,
      ...(changed ? { files: [...changed].slice(0, 6) } : {}),
    });
  }
}

function evaluateWindsurfGate(payload, activeTargets, candidateDirs, targetDirs, options, allErrors) {
  const cmdLine = payload.tool_info?.command_line ?? payload.tool_info?.command ?? payload.command ?? '';
  const explicitCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? path.resolve(payload.cwd) : null;
  const baseDir = explicitCwd ??
    candidateDirs[0] ??
    activeTargets[0]?.dir ??
    targetDirs[0] ??
    options.cwd ??
    process.cwd();
  const cg = evaluatePreCommitCommand(cmdLine, baseDir, {
    runCheckFn: runCheck,
    sessionId: extractSessionId(payload),
    env: options.env,
  });
  if (cg.invalidConfig && cg.root) {
    recordRunStats(cg.root, { source: 'commit-gate', skipped: true, skipReason: 'invalid-config' });
    return true;
  }
  if (!cg.root && cg.decision === 'allow' && !cg.invalidConfig) {
    return false;
  }
  if (cg.root) {
    recordRunStats(cg.root, {
      source: 'commit-gate',
      blocked: cg.decision === 'deny' && cg.reasons.length > 0,
      errors: cg.reasons,
      touchedFiles: cg.stagedFiles ?? [],
      docSyncReminder: cg.docSyncReminder?.kind ?? null,
      docSyncTargets: cg.docSyncReminder?.targetDocs ?? [],
      parityReminder: Boolean(cg.parityReminder),
      parityTargets: cg.parityReminder?.groups?.flatMap(g => g.untouched ?? []) ?? [],
    });
  }
  if (cg.verifySkillReminder?.message) {
    console.error(cg.verifySkillReminder.message);
  }
  if (cg.testSyncReminder?.message) {
    console.error(cg.testSyncReminder.message);
  }
  if (cg.decision === 'deny') {
    if (cg.reasons.length > 0) allErrors.push(...cg.reasons);
    else {
      if (cg.docSyncReminder && !cg.docSyncReminder.downgraded) allErrors.push(cg.docSyncReminder.message);
      if (cg.parityReminder && !cg.parityReminder.downgraded) allErrors.push(cg.parityReminder.message);
    }
  }
  return true;
}

export function evaluateHookResult(rawStdin, options = {}) {
  if (options.harness !== undefined) detectHarness({}, options.harness);
  const startMs = typeof options.startMs === 'number' ? options.startMs : performance.now();
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - startMs));
  let payload = {};
  const trimmed = (rawStdin ?? '').trim();
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return formatAllowResult(detectHarness({}, options.harness));
    }
  }

  const harness = detectHarness(payload, options.harness);
  const candidateDirs = collectCandidateDirs(payload, options.cwd);
  const targetDirs = resolveRatchetTargetDirs(candidateDirs, harness, payload);
  const effectiveDirs = targetDirs.length > 0 ? targetDirs : candidateDirs;
  const sessionId = extractSessionId(payload);
  const isSessionStart =
    options.event === 'session-start' ||
    payload.hook_event_name === 'SessionStart' ||
    payload.hookEventName === 'SessionStart';
  if (isSessionStart) {
    for (const dir of targetDirs) {
      const changed = listGitChangedRelFiles(dir);
      if (changed?.gitError) continue;
      captureSessionStartBaseline(dir, sessionId, changed, { homeDir: options.homeDir, runCheckFn: runCheck });
    }
    return formatAllowResult(harness);
  }
  const bypass = getHookBypassReason(harness, payload, { dirs: effectiveDirs });
  if (bypass.bypassed) {
    if (bypass.kind === 'retry-cap') recordRetryCapBypass(targetDirs, bypass.reason, startMs);
    return formatAllowResult(harness);
  }

  const activeTargets = [];
  for (const dir of targetDirs) {
    const changed = listGitChangedRelFiles(dir);
    if (changed?.gitError) {
      recordRunStats(dir, { source: 'hook', skipped: true, skipReason: 'git-timeout', durationMs: elapsedMs() });
      continue;
    }
    if (changed !== null && changed.size === 0) {
      if (sessionId) filterStopHookErrors(dir, sessionId, changed, [], { homeDir: options.homeDir });
      continue;
    }
    const scope = resolveSessionHookScope(dir, sessionId, changed);
    if (scope.skipCheck) {
      recordRunStats(dir, { source: 'hook', skipped: true, skipReason: 'session-skip', durationMs: elapsedMs() });
      continue;
    }
    activeTargets.push({ dir, changed: scope.scopedChanged, hasOtherActiveSessions: scope.hasOtherActiveSessions });
  }

  const allErrors = [];
  if (harness === 'windsurf') {
    const isCommit = evaluateWindsurfGate(payload, activeTargets, candidateDirs, targetDirs, options, allErrors);
    if (!isCommit) return formatAllowResult(harness);
  }
  if (activeTargets.length === 0 && allErrors.length === 0) return formatAllowResult(harness);

  const diagNotes = [];
  const multiTarget = activeTargets.length > 1;
  for (const { dir, changed, hasOtherActiveSessions } of activeTargets) {
    const out = evaluateTargetRepo(dir, changed, options.disableAutoEvolve, multiTarget, hasOtherActiveSessions, startMs, {
      sessionId,
      homeDir: options.homeDir,
    });
    if (out.diag) diagNotes.push(out.diag);
    allErrors.push(...out.errors);
  }
  if (harness === 'cline') recordClineBlockResult(payload, effectiveDirs, allErrors.length > 0);
  if (allErrors.length === 0) {
    const allow = formatAllowResult(harness);
    return diagNotes.length > 0 ? { ...allow, stderr: `${allow.stderr}${diagNotes.join('\n')}\n` } : allow;
  }

  const details = allErrors.slice(0, 10).map(e => `- ${e}`).join('\n');
  const more = allErrors.length > 10 ? `\n- ... (${allErrors.length - 10} more violations omitted)` : '';
  return formatBlockResult(harness, `[code-ratchet] Blocked ${allErrors.length} new regression(s). Fix them before finishing:\n${details}${more}`);
}
