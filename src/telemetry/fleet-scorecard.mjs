export const RADAR_WINDOW_DAYS = 2;
export const RADAR_WINDOW_MS = RADAR_WINDOW_DAYS * 86400_000;

const SCORECARD_RULE_GROUPS = [
  { id: 'sync-io', label: 'sync-io', byRuleKeys: ['sync-io', 'pre-edit:sync-io'], canonicalKeys: ['sync-io'] },
  { id: 'no-undef', label: 'no-undef', byRuleKeys: ['no-undef'], canonicalKeys: ['no-undef'] },
  { id: 'commit:*', label: 'commit:*', prefix: 'commit:', canonicalKeys: [] },
  {
    id: 'hardcoding',
    label: 'hardcoding',
    byRuleKeys: ['hardcoding', 'pre-edit:hardcoding', 'boy-scout:hardcoding', 'hardcoding-spread'],
    canonicalKeys: ['hardcoding', 'hardcoding-spread'],
  },
  { id: 'dead-exports', label: 'dead-exports', byRuleKeys: ['dead-exports', 'pre-edit:dead-exports', 'test-only-export'], canonicalKeys: ['dead-exports'] },
  { id: 'test-integrity', label: 'test-integrity', byRuleKeys: ['test-integrity', 'pre-edit:test-integrity'], canonicalKeys: ['test-integrity'] },
  {
    id: 'doc-sync',
    label: 'doc-sync',
    byRuleKeys: ['doc-sync:path', 'doc-sync:script', 'doc-sync:handoff', 'pre-edit:doc-sync'],
    canonicalKeys: ['doc-sync'],
  },
  {
    id: 'boundaries',
    label: 'boundaries',
    prefixes: ['boundaries:', 'pre-edit:boundaries:'],
    canonicalKeys: ['boundaries', 'boundariesCycle', 'boundariesScc'],
  },
];

const KIND_TO_SCORECARD_GROUP = {
  syncIo: 'sync-io',
  noUndef: 'no-undef',
  hardcoding: 'hardcoding',
  hardcodingSpread: 'hardcoding',
  deadExports: 'dead-exports',
  testIntegrity: 'test-integrity',
  docSyncPaths: 'doc-sync',
  docSyncScripts: 'doc-sync',
  docSyncHandoff: 'doc-sync',
  boundaries: 'boundaries',
  boundariesCycle: 'boundaries',
  boundariesScc: 'boundaries',
};

const SCC_STAMP_RE = /^(\d+)n\/(\d+)e$/;

function isSccApproveRaise(from, to) {
  if (to == null) return false;
  if (to === 'baseline' || from == null) return true;
  const fm = SCC_STAMP_RE.exec(String(from));
  const tm = SCC_STAMP_RE.exec(String(to));
  if (!fm || !tm) return false;
  return Number(tm[1]) > Number(fm[1]) || Number(tm[2]) > Number(fm[2]);
}

function sumObjectCounts(obj) {
  let total = 0;
  for (const val of Object.values(obj ?? {})) {
    if (Array.isArray(val)) total += val.length;
    else if (typeof val === 'number' && Number.isFinite(val)) total += val;
  }
  return total;
}

/**
 * Summarize frozen baseline totals per canonical rule from a parsed `.ratchet.json` object.
 */
export function extractBaselineCountsFromConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  return {
    'sync-io': sumObjectCounts(cfg.syncIo?.baseline),
    'no-undef': sumObjectCounts(cfg.noUndef?.baseline),
    hardcoding: sumObjectCounts(cfg.hardcoding?.baseline?.files) + sumObjectCounts(cfg.hardcoding?.baseline?.spread),
    'dead-exports': sumObjectCounts(cfg.deadExports?.baseline),
    'test-integrity': sumObjectCounts(cfg.testIntegrity?.baseline),
    'doc-sync':
      sumObjectCounts(cfg.docSync?.baseline?.paths) +
      sumObjectCounts(cfg.docSync?.baseline?.scripts) +
      sumObjectCounts(cfg.docSync?.baseline?.handoff),
    boundaries:
      sumObjectCounts(cfg.boundaries?.baseline?.edges) +
      (Array.isArray(cfg.boundaries?.baseline?.cycles) ? cfg.boundaries.baseline.cycles.length : 0),
  };
}

function sumGroupCaught(byRule, group) {
  let total = 0;
  const prefixes = group.prefixes ?? (group.prefix ? [group.prefix] : null);
  if (prefixes) {
    for (const [k, v] of Object.entries(byRule ?? {})) {
      if (prefixes.some(p => k.startsWith(p))) total += v ?? 0;
    }
    return total;
  }
  for (const k of group.byRuleKeys ?? []) {
    total += byRule?.[k] ?? 0;
  }
  return total;
}

function isOnboardingApproveChange(c, prevCfg, prevCounts, prevStats) {
  if (c.from != null && !(c.kind === 'pattern' && c.from === 0)) return false;
  const byRule = prevStats?.byRule ?? {};
  if (c.kind === 'boundariesScc') {
    return (prevCfg?.boundaries?.baseline?.sccs?.length ?? 0) === 0 &&
      (prevCfg?.boundaries?.baseline?.cycles?.length ?? 0) === 0 &&
      !(byRule['boundaries:cycle'] > 0);
  }
  if (c.kind === 'boundariesCycle') {
    return (prevCfg?.boundaries?.baseline?.cycles?.length ?? 0) === 0 && !(byRule['boundaries:cycle'] > 0);
  }
  if (c.kind === 'boundaries') {
    const ruleId = String(c.key ?? '').split('::')[0];
    return (prevCfg?.boundaries?.baseline?.edges?.[ruleId]?.length ?? 0) === 0 &&
      !(byRule[`boundaries:${ruleId}`] > 0) && !(byRule[`pre-edit:boundaries:${ruleId}`] > 0);
  }
  if (c.kind === 'pattern') {
    const prevPat = (prevCfg?.patterns ?? []).find(p => p?.id === c.ruleId);
    return Object.keys(prevPat?.budget ?? {}).length === 0 &&
      !(byRule[c.ruleId] > 0) && !(byRule[`pre-edit:${c.ruleId}`] > 0);
  }
  const groupId = KIND_TO_SCORECARD_GROUP[c.kind];
  if (!groupId) return false;
  const group = SCORECARD_RULE_GROUPS.find(g => g.id === groupId);
  return (prevCounts[groupId] ?? 0) === 0 &&
    !(groupId in (prevStats?.baselineInitial ?? {})) &&
    (!group || sumGroupCaught(byRule, group) === 0);
}

/**
 * Partition `approveConfig` changes into initial baseline onboarding freezes, true relaxation overrides, and tightenings.
 */
export function classifyApproveChanges(changes, prevCfg, prevStats) {
  const prevCounts = extractBaselineCountsFromConfig(prevCfg);
  const onboardingChanges = [];
  const overrideChanges = [];
  const tightenedChanges = [];
  for (const c of changes ?? []) {
    const isRaise = c.kind === 'boundariesScc'
      ? isSccApproveRaise(c.from, c.to)
      : c.to === 'baseline' || (typeof c.to === 'number' && (c.from == null || c.to > c.from));
    if (!isRaise) { tightenedChanges.push(c); continue; }
    if (isOnboardingApproveChange(c, prevCfg, prevCounts, prevStats)) onboardingChanges.push(c);
    else overrideChanges.push(c);
  }
  return { onboardingChanges, overrideChanges, tightenedChanges };
}

function computePrecisionMetrics(caught, approvals) {
  const totalSignal = caught + approvals;
  const overrideRate = totalSignal > 0 ? Number((approvals / totalSignal).toFixed(4)) : null;
  const precisionPct = overrideRate !== null ? Math.round((1 - overrideRate) * 1000) / 10 : null;
  return { overrideRate, precisionPct };
}

function aggregateRuleMetrics(repos, group) {
  let caught = 0;
  let approvals = 0;
  let onboarded = 0;
  let caught2d = 0;
  let approvals2d = 0;
  let current = 0;
  let initial = 0;
  let tightened = 0;

  for (const repo of repos) {
    const s = repo.statsSummary;
    const r2d = repo.recent2d;
    const keys = group.canonicalKeys ?? [group.id];
    let repoTightened = 0;
    if (s) {
      caught += sumGroupCaught(s.byRule, group);
      for (const k of keys) {
        approvals += s.approvalsByRule?.[k] ?? 0;
        onboarded += s.onboardingByRule?.[k] ?? 0;
        repoTightened += s.tightenedByRule?.[k] ?? 0;
      }
      tightened += repoTightened;
    }
    if (r2d) {
      caught2d += sumGroupCaught(r2d.byRule, group);
      for (const k of keys) approvals2d += r2d.approvalsByRule?.[k] ?? 0;
    }
    const curVal = repo.baselineCounts?.[group.id] ?? 0;
    const recordedInit = s?.baselineInitial?.[group.id];
    const initVal = recordedInit !== undefined ? Math.max(recordedInit, curVal) : curVal + repoTightened;
    current += curVal;
    initial += initVal;
  }

  const { overrideRate, precisionPct } = computePrecisionMetrics(caught, approvals);
  const recent2dMetrics = computePrecisionMetrics(caught2d, approvals2d);
  const reduced = Math.max(tightened, initial - current);
  const burnPct = initial > 0 ? Math.round(((initial - current) / initial) * 1000) / 10 : null;

  return {
    id: group.id,
    label: group.label,
    caught,
    approvals,
    onboarded,
    overrideRate,
    precisionPct,
    recent2d: { caught: caught2d, approvals: approvals2d, ...recent2dMetrics },
    baseline: { initial, current, reduced, tightened, burnPct },
  };
}

/**
 * Compute aggregate Fleet guardrail effectiveness metrics (catches, precision, baseline burn-down, seam-check, oxlint gaps).
 */
export function buildFleetScorecard(repos = []) {
  let seamChecks = 0;
  let seamChecks48h = 0;
  let baselinesTightened = 0;
  let totalBlocked = 0;
  let commitGateRuns = 0;
  let commitGateBlocked = 0;
  const oxlintMissingRepos = [];

  for (const repo of repos) {
    const s = repo.statsSummary;
    seamChecks += s?.seamChecks ?? 0;
    seamChecks48h += repo.recent2d?.seamChecks ?? 0;
    baselinesTightened += s?.baselinesTightened ?? 0;
    totalBlocked += (s?.preEditBlocked ?? 0) + (s?.hookBlocked ?? 0) + (s?.commitGateBlocked ?? 0);
    commitGateRuns += s?.runs?.commitGate ?? 0;
    commitGateBlocked += s?.commitGateBlocked ?? 0;
    const nuMode = repo.noUndefMode ?? 'off';
    const skipReason = repo.noUndefSkippedReason ?? s?.lastNoUndefSkippedReason ?? null;
    if ((nuMode === 'auto' || nuMode === 'error') && skipReason === 'oxlint-missing') {
      oxlintMissingRepos.push({ name: repo.name, path: repo.path });
    }
  }

  const rules = SCORECARD_RULE_GROUPS.map(g => aggregateRuleMetrics(repos, g));
  const rulesById = Object.fromEntries(rules.map(r => [r.id, r]));

  return {
    repoCount: repos.length,
    totals: {
      totalBlocked,
      commitGateRuns,
      commitGateBlocked,
      baselinesTightened,
      seamChecks,
      seamChecks48h,
      oxlintMissingCount: oxlintMissingRepos.length,
    },
    oxlintMissingRepos,
    rules,
    rulesById,
  };
}

function buildRuleRepoBreakdown(repos, group) {
  const keys = group.canonicalKeys ?? [group.id];
  const rows = [];
  for (const repo of repos) {
    const r2d = repo.recent2d;
    if (!r2d) continue;
    const caught = sumGroupCaught(r2d.byRule, group);
    let approvals = 0;
    for (const k of keys) approvals += r2d.approvalsByRule?.[k] ?? 0;
    if (approvals > 0) rows.push({ repoName: repo.name, approvals, caught });
  }
  return rows
    .sort((a, b) => b.approvals - a.approvals || b.caught - a.caught || a.repoName.localeCompare(b.repoName))
    .slice(0, 4);
}

/**
 * Emit global `LOW_RULE_PRECISION` anomaly signals when a rule accumulates >= 3 overrides at >= 40% override rate in the recent radar window.
 */
export function collectPrecisionAnomalies(repos, scorecard, anomalies) {
  if (!scorecard || !Array.isArray(scorecard.rules)) return;
  const groupsById = new Map(SCORECARD_RULE_GROUPS.map(g => [g.id, g]));
  for (const r of scorecard.rules) {
    const w = r.recent2d;
    if (!w || !(w.approvals >= 3 && w.overrideRate !== null && w.overrideRate >= 0.4)) continue;
    const group = groupsById.get(r.id);
    const breakdown = group ? buildRuleRepoBreakdown(repos, group) : [];
    const total = w.caught + w.approvals;
    anomalies.push({
      kind: 'LOW_RULE_PRECISION',
      severity: w.approvals >= 10 && w.overrideRate >= 0.5 ? 'high' : 'medium',
      repo: 'global',
      path: null,
      rule: r.id,
      windowDays: RADAR_WINDOW_DAYS,
      precisionPct: w.precisionPct,
      approvals: w.approvals,
      caught: w.caught,
      overrideRate: w.overrideRate,
      detail:
        `rule '${r.label}' precision dropped to ${w.precisionPct}% (${w.approvals}/${total} overrides) ` +
        `in last ${RADAR_WINDOW_DAYS}d — investigate false positives or baseline churn`,
      evidence: breakdown.map(b => ({ detail: `${b.repoName}: approvals=${b.approvals}, caught=${b.caught}` })),
    });
  }
}

/**
 * Format Fleet guardrail scorecard into concise terminal-ready summary lines.
 */
export function formatFleetScorecardLines(scorecard) {
  if (!scorecard || scorecard.repoCount === 0) return [];
  const t = scorecard.totals;
  const oxNote = t.oxlintMissingCount > 0
    ? `${t.oxlintMissingCount} oxlint-missing [${scorecard.oxlintMissingRepos.map(r => r.name).slice(0, 4).join(', ')}]`
    : '0 oxlint-missing';
  const lines = [
    '\n  Guardrail Scorecard:',
    `    Blocks=${t.totalBlocked} (commit-gate=${t.commitGateBlocked}/${t.commitGateRuns}) · Tightened=-${t.baselinesTightened} · ` +
      `SeamChecks=${t.seamChecks} (48h=${t.seamChecks48h}) · Coverage=${oxNote}`,
  ];
  for (const r of scorecard.rules) {
    if (r.caught === 0 && r.approvals === 0 && !(r.onboarded > 0) && r.baseline.initial === 0 && r.baseline.current === 0) continue;
    const prec = r.precisionPct !== null ? `${r.precisionPct}% prec` : 'n/a prec';
    const ovr = r.overrideRate !== null ? ` (${r.approvals}/${r.caught + r.approvals} override)` : '';
    const debtNote = r.baseline.initial > 0 || r.baseline.current > 0
      ? ` · debt ${r.baseline.initial}->${r.baseline.current} (-${r.baseline.reduced})`
      : '';
    const onboardNote = r.onboarded > 0 ? ` · onboarded=${r.onboarded}` : '';
    lines.push(`    - ${r.label.padEnd(15)} caught=${r.caught}, approvals=${r.approvals}, ${prec}${ovr}${debtNote}${onboardNote}`);
  }
  return lines;
}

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
  }
  const skipReasons2d = mergeDailyMap(daily, days2d, 'skipReasons');
  const byRule2d = mergeDailyMap(daily, days2d, 'byRule');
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
    skipReasons2d,
    byRule2d,
    approvalsByRule2d,
    internalErrors2d,
    recentInternalErrors,
  };
}

/**
 * Emit self-health anomaly signals (`HOOK_INTERNAL_ERROR`, `HOOK_SKIP_ANOMALY`, `SLOW_HOOK_RUNTIME`).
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
  if (maxHookMs > 3000 || maxPreEditMs > 500) {
    const parts = [];
    if (maxHookMs > 3000) parts.push(`maxHookMs=${maxHookMs}ms (>3000ms)`);
    if (maxPreEditMs > 500) parts.push(`maxPreEditMs=${maxPreEditMs}ms (>500ms)`);
    anomalies.push({
      kind: 'SLOW_HOOK_RUNTIME',
      severity: 'medium',
      repo: repoName,
      path: repoPath,
      maxHookMs,
      maxPreEditMs,
      detail: `slow hook runtime in last 2d: ${parts.join(', ')}`,
    });
  }
}
