import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { readValidatedConfig } from '../config-io.mjs';
import { evaluatePreCommitCommand } from './commit-guard.mjs';
import { collectDocSyncReminder } from '../guards/doc-sync.mjs';
import {
  CONFIG_NAME,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  maybeAutoTightenAfterPass,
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
  collectUnlinkedImportTargets,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  getHookBypassReason,
  recordClineBlockResult,
  shouldBypassHook,
} from './hook-proto.mjs';
import { extractBaselineCountsFromConfig } from '../telemetry/fleet-scorecard.mjs';
import {
  extractSessionId,
  hasSessionReminderKey,
  recordSessionReminderKey,
  resolveSessionHookScope,
} from './sessions.mjs';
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

const MAX_HOOK_TIGHTEN_FILES = 400;

function statFileStamp(dir, rel) {
  try {
    const st = fs.statSync(path.join(dir, rel));
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function buildDocSyncReminderKey(dir, reminder) {
  const parts = [reminder.kind];
  if (reminder.kind === 'ref' && Array.isArray(reminder.matches)) {
    for (const m of reminder.matches) {
      const docs = (m.docs ?? []).map(d => `${d.doc}:${d.line}`).sort().join(',');
      parts.push(`${m.file}@${statFileStamp(dir, m.file)}=>${docs}`);
    }
  } else if (Array.isArray(reminder.files)) {
    for (const f of reminder.files) {
      parts.push(`${f}@${statFileStamp(dir, f)}`);
    }
  }
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

function resolveDocSyncDelivery(dir, reminder, ctx) {
  if (!reminder) return { continueMsg: null, stderrMsg: null, recordKind: null };
  if (ctx.harness !== 'antigravity') {
    return { continueMsg: null, stderrMsg: reminder.message, recordKind: reminder.kind };
  }
  const isFirstStopInTurn = !ctx.payload.continuationActive && Number(ctx.payload.executionNum ?? 0) === 0;
  if (!isFirstStopInTurn) {
    return { continueMsg: null, stderrMsg: null, recordKind: null };
  }
  if (ctx.sessionId) {
    const key = buildDocSyncReminderKey(dir, reminder);
    if (hasSessionReminderKey(dir, ctx.sessionId, key)) {
      return { continueMsg: null, stderrMsg: null, recordKind: null };
    }
    recordSessionReminderKey(dir, ctx.sessionId, key);
  }
  return {
    continueMsg: `${reminder.message} (Check cited doc; update if drifted, or confirm still accurate and finish.)`,
    stderrMsg: null,
    recordKind: reminder.kind,
  };
}

function tightenAfterHookPass(dir, res, evolveState, outChanges, changed) {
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
      if (changed !== null) {
        const files = walkSourceFiles(dir, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? []);
        if (files.length > MAX_HOOK_TIGHTEN_FILES) return 0;
      }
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

function evaluateTargetRepo(dir, changed, disableAutoEvolve, multiTarget, hasOtherActiveSessions = false, startMs = undefined, deliveryCtx = null) {
  const evolve = disableAutoEvolve ? null : maybeAutoEvolveRepo(dir);
  const elapsedMs = () => (typeof startMs === 'number' ? Math.max(0, Math.round(performance.now() - startMs)) : undefined);
  let res;
  try {
    const deadExportFilterSet = collectUnlinkedImportTargets(dir, changed);
    res = runCheck(dir, { changedOnly: true, changedRelSet: changed, deadExportFilterSet, isHook: true, skipWarnings: true });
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
  if (!res.ok && !res.skipped) {
    recordRunStats(dir, {
      source: 'hook',
      blocked: true,
      errors: res.errors,
      autoUpgraded,
      noUndefSkippedReason: res.noUndefSkippedReason ?? null,
      skipReasons,
      durationMs: elapsedMs(),
    });
    const prefix = multiTarget ? `[${path.basename(dir)}] ` : '';
    return { errors: res.errors.map(e => `${prefix}${e}`), diag: null };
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
      baselinesTightened = changed === null
        ? maybeAutoTightenAfterPass(dir, res, evolve, tightenedChanges)
        : tightenAfterHookPass(dir, res, evolve, tightenedChanges, changed);
    }
    const docSyncReminder = collectDocSyncReminder(changed, parsedCfg, dir);
    const delivery = resolveDocSyncDelivery(
      dir,
      docSyncReminder,
      deliveryCtx ?? { harness: 'claude', payload: {}, sessionId: null }
    );
    recordRunStats(dir, {
      source: 'hook',
      blocked: false,
      autoUpgraded,
      baselinesTightened,
      tightenedChanges,
      baselineSnapshot,
      docSyncReminder: delivery.recordKind,
      noUndefSkippedReason: res.noUndefSkippedReason ?? null,
      skipReasons,
      durationMs: elapsedMs(),
    });
    const notes = [];
    const boyNotes = (res.warnings ?? []).filter(w => w.includes('[boy-scout]')).slice(0, 3);
    if (boyNotes.length > 0) notes.push(`[code-ratchet] ${boyNotes.join(' | ')}`);
    if (delivery.stderrMsg) notes.push(delivery.stderrMsg);
    return {
      errors: [],
      diag: notes.length > 0 ? notes.join('\n') : null,
      continueNote: delivery.continueMsg,
    };
  }
  return { errors: [], diag: null, continueNote: null };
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

function evaluateWindsurfGate(payload, activeTargets, candidateDirs, options, allErrors) {
  const cmdLine = payload.tool_info?.command_line ?? payload.tool_info?.command ?? payload.command ?? '';
  const baseDir = activeTargets[0]?.dir ??
    candidateDirs.find(d => fs.existsSync(path.join(d, CONFIG_NAME))) ??
    options.cwd ??
    process.cwd();
  const cg = evaluatePreCommitCommand(cmdLine, baseDir, { runCheckFn: runCheck });
  if (cg.root) {
    recordRunStats(cg.root, { source: 'commit-gate', blocked: cg.decision === 'deny', errors: cg.reasons });
  }
  if (cg.decision === 'deny') allErrors.push(...cg.reasons);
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
  const bypass = getHookBypassReason(harness, payload, { dirs: candidateDirs });
  if (bypass.bypassed) {
    if (bypass.kind === 'retry-cap') recordRetryCapBypass(candidateDirs, bypass.reason, startMs);
    return formatAllowResult(harness);
  }

  const sessionId = extractSessionId(payload);
  const activeTargets = [];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(path.join(dir, CONFIG_NAME))) continue;
    const changed = listGitChangedRelFiles(dir);
    if (changed?.gitError) {
      recordRunStats(dir, { source: 'hook', skipped: true, skipReason: 'git-timeout', durationMs: elapsedMs() });
      continue;
    }
    if (changed !== null && changed.size === 0) continue;
    const scope = resolveSessionHookScope(dir, sessionId, changed);
    if (scope.skipCheck) {
      recordRunStats(dir, { source: 'hook', skipped: true, skipReason: 'session-skip', durationMs: elapsedMs() });
      continue;
    }
    activeTargets.push({ dir, changed: scope.scopedChanged, hasOtherActiveSessions: scope.hasOtherActiveSessions });
  }

  const allErrors = [];
  if (harness === 'windsurf') evaluateWindsurfGate(payload, activeTargets, candidateDirs, options, allErrors);
  if (activeTargets.length === 0 && allErrors.length === 0) return formatAllowResult(harness);

  const diagNotes = [];
  const continueNotes = [];
  const multiTarget = activeTargets.length > 1;
  const deliveryCtx = { harness, payload, sessionId };
  for (const { dir, changed, hasOtherActiveSessions } of activeTargets) {
    const out = evaluateTargetRepo(dir, changed, options.disableAutoEvolve, multiTarget, hasOtherActiveSessions, startMs, deliveryCtx);
    if (out.diag) diagNotes.push(out.diag);
    if (out.continueNote) continueNotes.push(out.continueNote);
    allErrors.push(...out.errors);
  }
  if (harness === 'cline') recordClineBlockResult(payload, candidateDirs, allErrors.length > 0);
  if (allErrors.length === 0) {
    if (continueNotes.length > 0) {
      return formatBlockResult(harness, continueNotes.join('\n'));
    }
    const allow = formatAllowResult(harness);
    return diagNotes.length > 0 ? { ...allow, stderr: `${allow.stderr}${diagNotes.join('\n')}\n` } : allow;
  }

  const details = allErrors.slice(0, 10).map(e => `- ${e}`).join('\n');
  const more = allErrors.length > 10 ? `\n- ... (${allErrors.length - 10} more violations omitted)` : '';
  return formatBlockResult(harness, `[code-ratchet] Blocked ${allErrors.length} new regression(s). Fix them before finishing:\n${details}${more}`);
}
