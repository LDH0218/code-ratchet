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
];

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
  };
}

function sumGroupCaught(byRule, group) {
  let total = 0;
  if (group.prefix) {
    for (const [k, v] of Object.entries(byRule ?? {})) {
      if (k.startsWith(group.prefix)) total += v ?? 0;
    }
    return total;
  }
  for (const k of group.byRuleKeys ?? []) {
    total += byRule?.[k] ?? 0;
  }
  return total;
}

function aggregateRuleMetrics(repos, group) {
  let caught = 0;
  let approvals = 0;
  let current = 0;
  let initial = 0;
  let tightened = 0;

  for (const repo of repos) {
    const s = repo.statsSummary;
    const keys = group.canonicalKeys ?? [group.id];
    let repoTightened = 0;
    if (s) {
      caught += sumGroupCaught(s.byRule, group);
      for (const k of keys) {
        approvals += s.approvalsByRule?.[k] ?? 0;
        repoTightened += s.tightenedByRule?.[k] ?? 0;
      }
      tightened += repoTightened;
    }
    const curVal = repo.baselineCounts?.[group.id] ?? 0;
    const recordedInit = s?.baselineInitial?.[group.id];
    const initVal = recordedInit !== undefined ? Math.max(recordedInit, curVal) : curVal + repoTightened;
    current += curVal;
    initial += initVal;
  }

  const totalSignal = caught + approvals;
  const overrideRate = totalSignal > 0 ? Number((approvals / totalSignal).toFixed(4)) : null;
  const precisionPct = overrideRate !== null ? Math.round((1 - overrideRate) * 1000) / 10 : null;
  const reduced = Math.max(tightened, initial - current);
  const burnPct = initial > 0 ? Math.round(((initial - current) / initial) * 1000) / 10 : null;

  return {
    id: group.id,
    label: group.label,
    caught,
    approvals,
    overrideRate,
    precisionPct,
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
    if (r.caught === 0 && r.approvals === 0 && r.baseline.initial === 0 && r.baseline.current === 0) continue;
    const prec = r.precisionPct !== null ? `${r.precisionPct}% prec` : 'n/a prec';
    const ovr = r.overrideRate !== null ? ` (${r.approvals}/${r.caught + r.approvals} override)` : '';
    const debtNote = r.baseline.initial > 0 || r.baseline.current > 0
      ? ` · debt ${r.baseline.initial}->${r.baseline.current} (-${r.baseline.reduced})`
      : '';
    lines.push(`    - ${r.label.padEnd(15)} caught=${r.caught}, approvals=${r.approvals}, ${prec}${ovr}${debtNote}`);
  }
  return lines;
}
