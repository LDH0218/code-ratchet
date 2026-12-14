import fs from 'node:fs';
import path from 'node:path';
import { evaluatePreCommitCommand } from './commit-guard.mjs';
import {
  CONFIG_NAME,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  maybeAutoTightenAfterPass,
  runCheck,
} from './core.mjs';
import {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  collectUnlinkedImportTargets,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  runHookCliFast,
  shouldBypassHook,
} from './hook-proto.mjs';
import { extractSessionId, resolveSessionHookScope } from './sessions.mjs';
import { isTestFilePath } from './rules.mjs';
import { recordRunStats } from './stats.mjs';

export {
  HARNESS_NAMES,
  HARNESS_PROTOCOLS,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  shouldBypassHook,
};

function countModifiedProdFiles(dir, changed) {
  if (!changed || changed.size === 0) return 0;
  let count = 0;
  for (const rel of changed) {
    if (isTestFilePath(rel)) continue;
    if (/^(?:docs\/|assets\/)|(?:\.md|\.ratchet\.json(?:\.lock)?|package-lock\.json|Cargo\.lock)$/i.test(rel)) continue;
    if (fs.existsSync(path.join(dir, rel))) count++;
  }
  return count;
}

function evaluateTargetRepo(dir, changed, disableAutoEvolve, multiTarget, hasOtherActiveSessions = false) {
  const evolve = disableAutoEvolve ? null : maybeAutoEvolveRepo(dir);
  let res;
  try {
    const deadExportFilterSet = collectUnlinkedImportTargets(dir, changed);
    res = runCheck(dir, { changedOnly: true, changedRelSet: changed, deadExportFilterSet, isHook: true, skipWarnings: true });
  } catch (err) {
    if (err instanceof SyntaxError || err?.code === 'VALIDATION_ERROR') {
      return {
        errors: [],
        diag: `[code-ratchet] skipped: invalid .ratchet.json in ${path.basename(dir)} (${err.message})`,
      };
    }
    throw err;
  }
  const autoUpgraded = Boolean(evolve?.autoUpgraded);
  if (!res.ok && !res.skipped) {
    recordRunStats(dir, { source: 'hook', blocked: true, errors: res.errors, autoUpgraded });
    const prefix = multiTarget ? `[${path.basename(dir)}] ` : '';
    return { errors: res.errors.map(e => `${prefix}${e}`), diag: null };
  }
  if (!res.skipped) {
    const baselinesTightened = evolve && !hasOtherActiveSessions ? maybeAutoTightenAfterPass(dir, res, evolve) : 0;
    recordRunStats(dir, { source: 'hook', blocked: false, autoUpgraded, baselinesTightened });
    const notes = [];
    const boyNotes = (res.warnings ?? []).filter(w => w.includes('[boy-scout]')).slice(0, 3);
    if (boyNotes.length > 0) notes.push(`[code-ratchet] ${boyNotes.join(' | ')}`);
    const prodCount = countModifiedProdFiles(dir, changed);
    if (prodCount >= 3) {
      notes.push(
        `[code-ratchet] [seam-check] ${prodCount} prod files changed — verify cross-file helper impls ` +
          '(sync I/O, hidden network/side-effects, unit/metric parity & guard order).'
      );
    }
    if (notes.length > 0) {
      return { errors: [], diag: notes.join('\n') };
    }
  }
  return { errors: [], diag: null };
}

export function evaluateHookResult(rawStdin, options = {}) {
  if (options.harness !== undefined) {
    detectHarness({}, options.harness);
  }
  let payload = {};
  const trimmed = (rawStdin ?? '').trim();
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      const fallback = detectHarness({}, options.harness);
      return formatAllowResult(fallback);
    }
  }

  const harness = detectHarness(payload, options.harness);
  if (shouldBypassHook(harness, payload)) {
    const reason = harness === 'antigravity' ? 'loop_count >= 2' : 'stop_hook_active / retry cap';
    for (const dir of collectCandidateDirs(payload, options.cwd)) {
      if (!fs.existsSync(path.join(dir, CONFIG_NAME))) continue;
      const changed = listGitChangedRelFiles(dir);
      if (changed !== null && changed.size === 0) continue;
      recordRunStats(dir, {
        source: 'hook',
        bypassed: true,
        detail: reason,
        ...(changed ? { files: [...changed].slice(0, 6) } : {}),
      });
    }
    return formatAllowResult(harness);
  }

  const sessionId = extractSessionId(payload);
  const activeTargets = [];
  for (const dir of collectCandidateDirs(payload, options.cwd)) {
    if (!fs.existsSync(path.join(dir, CONFIG_NAME))) continue;
    const changed = listGitChangedRelFiles(dir);
    if (changed !== null && changed.size === 0) continue;
    const scope = resolveSessionHookScope(dir, sessionId, changed);
    if (!scope.skipCheck) {
      activeTargets.push({ dir, changed: scope.scopedChanged, hasOtherActiveSessions: scope.hasOtherActiveSessions });
    }
  }

  if (activeTargets.length === 0) {
    return formatAllowResult(harness);
  }

  const allErrors = [];
  const diagNotes = [];
  const multiTarget = activeTargets.length > 1;
  for (const { dir, changed, hasOtherActiveSessions } of activeTargets) {
    const out = evaluateTargetRepo(dir, changed, options.disableAutoEvolve, multiTarget, hasOtherActiveSessions);
    if (out.diag) diagNotes.push(out.diag);
    allErrors.push(...out.errors);
  }
  if (harness === 'windsurf') {
    const cmdLine = payload.tool_info?.command_line ?? payload.tool_info?.command ?? payload.command ?? '';
    const baseDir = activeTargets[0]?.dir ?? options.cwd ?? process.cwd();
    const cg = evaluatePreCommitCommand(cmdLine, baseDir, { runCheckFn: runCheck });
    if (cg.decision === 'deny') allErrors.push(...cg.reasons);
  }

  if (allErrors.length === 0) {
    const allow = formatAllowResult(harness);
    if (diagNotes.length > 0) {
      return { ...allow, stderr: `${allow.stderr}${diagNotes.join('\n')}\n` };
    }
    return allow;
  }

  const details = allErrors.slice(0, 10).map(e => `- ${e}`).join('\n');
  const more = allErrors.length > 10 ? `\n- ... (${allErrors.length - 10} more violations omitted)` : '';
  const reason = `[code-ratchet] Blocked ${allErrors.length} new regression(s). Fix them before finishing:\n${details}${more}`;
  return formatBlockResult(harness, reason);
}


