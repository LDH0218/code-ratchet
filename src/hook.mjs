import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_NAME,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  maybeAutoTightenAfterPass,
  runCheck,
} from './core.mjs';
import {
  HARNESS_NAMES,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  runHookCliFast,
  shouldBypassHook,
} from './hook-proto.mjs';

export {
  HARNESS_NAMES,
  collectCandidateDirs,
  detectHarness,
  formatAllowResult,
  formatBlockResult,
  runHookCliFast as runHookCli,
  shouldBypassHook,
};

export function evaluateHookResult(rawStdin, options = {}) {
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
    return formatAllowResult(harness);
  }

  const activeTargets = [];
  for (const dir of collectCandidateDirs(payload, options.cwd)) {
    if (!fs.existsSync(path.join(dir, CONFIG_NAME))) continue;
    const changed = listGitChangedRelFiles(dir);
    if (changed === null || changed.size > 0) {
      activeTargets.push({ dir, changed });
    }
  }

  if (activeTargets.length === 0) {
    return formatAllowResult(harness);
  }

  const allErrors = [];
  for (const { dir, changed } of activeTargets) {
    const evolve = options.disableAutoEvolve ? null : maybeAutoEvolveRepo(dir);
    const res = runCheck(dir, { changedRelSet: changed });
    if (!res.ok && !res.skipped) {
      const prefix = activeTargets.length > 1 ? `[${path.basename(dir)}] ` : '';
      allErrors.push(...res.errors.map(e => `${prefix}${e}`));
    } else if (evolve) {
      maybeAutoTightenAfterPass(dir, res, evolve);
    }
  }

  if (allErrors.length === 0) {
    return formatAllowResult(harness);
  }

  const details = allErrors.slice(0, 10).map(e => `- ${e}`).join('\n');
  const more = allErrors.length > 10 ? `\n- ... (${allErrors.length - 10} more violations omitted)` : '';
  const reason = `[code-ratchet] Blocked ${allErrors.length} new regression(s). Fix them before finishing:\n${details}${more}`;
  return formatBlockResult(harness, reason);
}

export function evaluateHookPayload(rawStdin, options = {}) {
  return evaluateHookResult(rawStdin, options).stdout;
}
