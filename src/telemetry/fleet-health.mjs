export const RADAR_WINDOW_DAYS = 2;
export const RADAR_WINDOW_MS = RADAR_WINDOW_DAYS * 86400_000;

function mergeDailyMap(daily, days, field) {
  const out = {};
  for (const day of days) {
    const map = daily?.[day]?.[field];
    if (!map || typeof map !== 'object') continue;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'number' && v > 0) out[k] = (out[k] ?? 0) + v;
    }
  }
  return out;
}

/**
 * Aggregate 2-day latency, skip, rule precision, and fail-open internal error signals from repo stats.
 */
export function summarizeRecentHealth(stats, nowIso = new Date().toISOString()) {
  const daily = stats?.daily && typeof stats.daily === 'object' ? stats.daily : {};
  const todayStr = nowIso.slice(0, 10);
  const todayMs = Date.parse(`${todayStr}T00:00:00Z`);
  const dayKey = offset => new Date(todayMs - offset * 86400_000).toISOString().slice(0, 10);
  const days2d = Array.from({ length: RADAR_WINDOW_DAYS }, (_, i) => dayKey(i));

  let hookPass2d = 0;
  let hookBlocked2d = 0;
  let hookBypassed2d = 0;
  let hookSkipped2d = 0;
  let dailyErrors2d = 0;
  let maxHookMs = 0;
  let maxPreEditMs = 0;
  let maxShellCommitMs = 0;
  for (const d of days2d) {
    const b = daily[d];
    if (!b) continue;
    hookPass2d += b.hookPass ?? 0;
    hookBlocked2d += b.hookBlocked ?? 0;
    hookBypassed2d += b.hookBypassed ?? 0;
    hookSkipped2d += b.hookSkipped ?? 0;
    dailyErrors2d += b.internalErrors ?? 0;
    maxHookMs = Math.max(maxHookMs, b.maxHookMs ?? 0);
    maxPreEditMs = Math.max(maxPreEditMs, b.maxPreEditMs ?? 0);
    maxShellCommitMs = Math.max(maxShellCommitMs, b.maxShellCommitMs ?? 0);
  }
  const skipReasons2d = mergeDailyMap(daily, days2d, 'skipReasons');
  const byRule2d = mergeDailyMap(daily, days2d, 'byRule');
  const bypassedByRule2d = mergeDailyMap(daily, days2d, 'bypassedByRule');
  const commitMixedPairs2d = mergeDailyMap(daily, days2d, 'commitMixedPairs');
  const askedByRule2d = mergeDailyMap(daily, days2d, 'askedByRule');
  const approvalsByRule2d = mergeDailyMap(daily, days2d, 'approvalsByRule');
  const accountedSkips = Math.max(
    hookSkipped2d,
    (skipReasons2d['session-skip'] ?? 0) + (skipReasons2d['git-timeout'] ?? 0) + (skipReasons2d['invalid-config'] ?? 0)
  );
  const hookRuns2d = hookPass2d + hookBlocked2d + hookBypassed2d + accountedSkips;

  const nowMs = Date.parse(nowIso);
  const recentInternalErrors = (Array.isArray(stats?.recent) ? stats.recent : [])
    .filter(e => e?.kind === 'internal-error' && Number.isFinite(Date.parse(e.at)) && (nowMs - Date.parse(e.at)) <= RADAR_WINDOW_MS)
    .slice(0, 5)
    .map(e => ({ at: e.at, source: e.source ?? 'hook', detail: e.detail }));
  const internalErrors2d = Math.max(dailyErrors2d, recentInternalErrors.length);

  return {
    hookSkipped: hookSkipped2d,
    hookRuns2d,
    maxHookMs,
    maxPreEditMs,
    maxShellCommitMs,
    skipReasons2d,
    byRule2d,
    bypassedByRule2d,
    commitMixedPairs2d,
    askedByRule2d,
    approvalsByRule2d,
    internalErrors2d,
    recentInternalErrors,
  };
}

/**
 * Emit self-health anomaly signals (`HOOK_INTERNAL_ERROR`, `HOOK_RETRY_LOOP`, `CROSS_MODULE_HOTSPOT`,
 * `HOOK_SKIP_ANOMALY`, `SLOW_HOOK_RUNTIME`).
 */
export function collectHealthAnomalies(repoName, repoPath, health, anomalies) {
  if (!health) return;
  if ((health.internalErrors2d ?? 0) >= 1) {
    const label = health.isGlobal ? 'global fail-open error(s)' : 'internal fail-open error(s)';
    anomalies.push({
      kind: 'HOOK_INTERNAL_ERROR',
      severity: 'high',
      repo: repoName,
      path: repoPath,
      count: health.internalErrors2d,
      detail: `${health.internalErrors2d} ${label} in last ${RADAR_WINDOW_DAYS}d`,
      evidence: (health.recentInternalErrors ?? []).slice(0, 5),
    });
  }
  if (health.isGlobal) return;

  const loopRules = Object.entries(health.bypassedByRule2d ?? {})
    .filter(([, count]) => typeof count === 'number' && count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5);
  if (loopRules.length > 0) {
    const totalLoops = loopRules.reduce((sum, [, n]) => sum + n, 0);
    const items = loopRules.map(([rule, n]) => `${rule} (${n}x)`).join(', ');
    anomalies.push({
      kind: 'HOOK_RETRY_LOOP',
      severity: 'high',
      repo: repoName,
      path: repoPath,
      count: totalLoops,
      detail: `repeated Stop-hook retry-cap loops in last ${RADAR_WINDOW_DAYS}d: ${items} — suspect pre-existing or human-only gate`,
      evidence: loopRules.map(([rule, count]) => ({ target: rule, count, detail: `${count} retry-cap bypass(es)` })),
    });
  }

  const hotPairs = Object.entries(health.commitMixedPairs2d ?? {})
    .filter(([, count]) => typeof count === 'number' && count >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5);
  if (hotPairs.length > 0) {
    const totalHits = hotPairs.reduce((sum, [, n]) => sum + n, 0);
    const items = hotPairs.map(([pair, n]) => `${pair} (${n}x)`).join(', ');
    anomalies.push({
      kind: 'CROSS_MODULE_HOTSPOT',
      severity: 'medium',
      repo: repoName,
      path: repoPath,
      count: totalHits,
      detail: `frequent cross-module commit blocks in last ${RADAR_WINDOW_DAYS}d: ${items} — review module boundaries or companion rules`,
      evidence: hotPairs.map(([pair, count]) => ({ target: pair, count, detail: `${count} mixed-module block(s)` })),
    });
  }

  const skips = health.skipReasons2d ?? {};
  const gitTimeout = skips['git-timeout'] ?? 0;
  const invalidConfig = skips['invalid-config'] ?? 0;
  const oxlintError = skips['oxlint-error'] ?? 0;
  const sessionSkip = skips['session-skip'] ?? 0;
  const untrustedExtra = skips['untrusted-extra'] ?? 0;
  const sessionRatioHit = sessionSkip >= 3 && health.hookRuns2d > 0 && sessionSkip > health.hookRuns2d / 2;
  const hasMediumSkip = gitTimeout >= 1 || invalidConfig >= 1 || oxlintError >= 1 || sessionRatioHit;
  if (hasMediumSkip || untrustedExtra >= 1) {
    const parts = [];
    if (gitTimeout >= 1) parts.push(`git-timeout=${gitTimeout}`);
    if (invalidConfig >= 1) parts.push(`invalid-config=${invalidConfig}`);
    if (oxlintError >= 1) parts.push(`oxlint-error=${oxlintError}`);
    if (sessionRatioHit) parts.push(`session-skip=${sessionSkip}/${health.hookRuns2d}`);
    if (untrustedExtra >= 1) parts.push(`untrusted-extra=${untrustedExtra}`);
    anomalies.push({
      kind: 'HOOK_SKIP_ANOMALY',
      severity: hasMediumSkip ? 'medium' : 'info',
      repo: repoName,
      path: repoPath,
      skipReasons2d: skips,
      detail: `hook skips in last 2d: ${parts.join(', ')}`,
    });
  }

  const maxHookMs = health.maxHookMs ?? 0;
  const maxPreEditMs = health.maxPreEditMs ?? 0;
  const maxShellCommitMs = health.maxShellCommitMs ?? 0;
  if (maxHookMs > 3000 || maxPreEditMs > 500 || maxShellCommitMs > 3000) {
    const parts = [];
    if (maxHookMs > 3000) parts.push(`maxHookMs=${maxHookMs}ms (>3000ms)`);
    if (maxPreEditMs > 500) parts.push(`maxPreEditMs=${maxPreEditMs}ms (>500ms)`);
    if (maxShellCommitMs > 3000) parts.push(`maxShellCommitMs=${maxShellCommitMs}ms (>3000ms)`);
    anomalies.push({
      kind: 'SLOW_HOOK_RUNTIME',
      severity: 'medium',
      repo: repoName,
      path: repoPath,
      maxHookMs,
      maxPreEditMs,
      maxShellCommitMs,
      detail: `slow hook runtime in last 2d: ${parts.join(', ')}`,
    });
  }
}
