export const RADAR_WINDOW_DAYS = 2;
export const RADAR_WINDOW_MS = RADAR_WINDOW_DAYS * 86400_000;

const BOY_SCOUT_PARENT_KEYS = [
  'boy-scout:hardcoding', 'pre-edit:boy-scout:hardcoding',
  'boy-scout:complexity', 'pre-edit:boy-scout:complexity',
  'boy-scout:function-size', 'pre-edit:boy-scout:function-size',
];

export const SCORECARD_RULE_GROUPS = [
  {
    id: 'file-size', label: 'file-size', analyzer: 'cheap-regex', isWatermarkCap: true,
    byRuleKeys: ['file-size', 'pre-edit:file-size'], canonicalKeys: ['file-size', 'fileSize'],
  },
  {
    id: 'function-size', label: 'function-size', analyzer: 'cheap-regex', isWatermarkCap: true,
    byRuleKeys: ['function-size', 'pre-edit:function-size', 'boy-scout:function-size', 'pre-edit:boy-scout:function-size'],
    canonicalKeys: ['function-size', 'functionSize'],
  },
  {
    id: 'complexity', label: 'complexity', analyzer: 'cheap-regex', isWatermarkCap: true,
    byRuleKeys: ['complexity', 'pre-edit:complexity', 'boy-scout:complexity', 'pre-edit:boy-scout:complexity'],
    canonicalKeys: ['complexity'],
  },
  {
    id: 'boy-scout', label: 'boy-scout', analyzer: 'cheap-regex',
    prefixes: ['boy-scout:', 'pre-edit:boy-scout:'],
    byRuleKeys: ['boy-scout', 'pre-edit:boy-scout'],
    excludeKeys: BOY_SCOUT_PARENT_KEYS,
    canonicalKeys: ['boy-scout'],
  },
  {
    id: 'fragmentation', label: 'fragmentation', analyzer: 'cheap-regex', isWatermarkCap: true,
    byRuleKeys: ['fragmentation', 'fragmentation-warn', 'pre-edit:fragmentation'],
    canonicalKeys: ['fragmentation'],
  },
  {
    id: 'placeholder', label: 'placeholder', analyzer: 'cheap-regex',
    byRuleKeys: ['placeholder', 'pre-edit:placeholder'], canonicalKeys: ['placeholder'],
  },
  {
    id: 'anti-gaming', label: 'anti-gaming', analyzer: 'cheap-regex',
    prefixes: ['anti-gaming:', 'pre-edit:anti-gaming:'],
    byRuleKeys: ['anti-gaming', 'pre-edit:anti-gaming', 'pre-edit:protected-path'],
    canonicalKeys: ['anti-gaming'],
  },
  {
    id: 'layout', label: 'layout', analyzer: 'cheap-regex',
    prefixes: ['layout:', 'pre-edit:layout:'],
    byRuleKeys: ['layout', 'pre-edit:layout'],
    canonicalKeys: ['layout'],
    canonicalPrefixes: ['layout:'],
  },
  {
    id: 'nested-button', label: 'nested-button', analyzer: 'cheap-regex',
    byRuleKeys: ['nested-button', 'pre-edit:nested-button'], canonicalKeys: ['nested-button'],
  },
  {
    id: 'tauri-ipc', label: 'tauri-ipc', analyzer: 'cheap-regex',
    byRuleKeys: ['tauri-ipc'], canonicalKeys: ['tauri-ipc'], approvalTracked: false,
  },
  {
    id: 'sync-io', label: 'sync-io', analyzer: 'cheap-regex',
    byRuleKeys: ['sync-io', 'pre-edit:sync-io'], canonicalKeys: ['sync-io', 'syncIo'],
  },
  {
    id: 'commit:*', label: 'commit:*', analyzer: 'cheap-regex',
    prefix: 'commit:', canonicalKeys: [], approvalTracked: false,
  },
  {
    id: 'hardcoding', label: 'hardcoding', analyzer: 'cheap-regex',
    byRuleKeys: ['hardcoding', 'pre-edit:hardcoding', 'boy-scout:hardcoding', 'pre-edit:boy-scout:hardcoding', 'hardcoding-spread'],
    canonicalKeys: ['hardcoding', 'hardcoding-spread', 'hardcodingSpread'],
  },
  {
    id: 'test-integrity', label: 'test-integrity', analyzer: 'cheap-regex',
    byRuleKeys: ['test-integrity', 'pre-edit:test-integrity'], canonicalKeys: ['test-integrity', 'testIntegrity'],
  },
  {
    id: 'doc-sync', label: 'doc-sync', analyzer: 'cheap-regex',
    byRuleKeys: ['doc-sync', 'doc-sync:path', 'doc-sync:script', 'doc-sync:handoff', 'doc-sync:bloat', 'pre-edit:doc-sync'],
    canonicalKeys: ['doc-sync', 'docSyncPaths', 'docSyncScripts', 'docSyncHandoff', 'docSyncBloat'],
  },
  {
    id: 'duplicate-code', label: 'duplicate-code', analyzer: 'heavy-graph',
    byRuleKeys: ['duplicate-code', 'pre-edit:duplicate-code'], canonicalKeys: ['duplicate-code', 'duplicateCode'],
  },
  {
    id: 'thin-shim', label: 'thin-shim', analyzer: 'heavy-graph',
    byRuleKeys: ['thin-shim', 'pre-edit:thin-shim'], canonicalKeys: ['thin-shim', 'thinShim'],
  },
  {
    id: 'no-undef', label: 'no-undef', analyzer: 'heavy-graph',
    byRuleKeys: ['no-undef'], canonicalKeys: ['no-undef', 'noUndef'],
  },
  {
    id: 'dead-exports', label: 'dead-exports', analyzer: 'heavy-graph',
    byRuleKeys: ['dead-exports', 'pre-edit:dead-exports', 'test-only-export'],
    canonicalKeys: ['dead-exports', 'deadExports'],
  },
  {
    id: 'boundaries', label: 'boundaries', analyzer: 'heavy-graph',
    prefixes: ['boundaries:', 'pre-edit:boundaries:'],
    byRuleKeys: ['boundaries', 'pre-edit:boundaries'],
    canonicalKeys: ['boundaries', 'boundariesCycle', 'boundariesScc'],
    canonicalPrefixes: ['boundaries:'],
  },
  {
    id: 'extra:*', label: 'extra:*', analyzer: 'heavy-graph',
    prefix: 'extra:', canonicalKeys: [], approvalTracked: false,
  },
  {
    id: 'patterns', label: 'patterns', analyzer: 'cheap-regex', dynamic: true,
  },
];

export const KIND_TO_SCORECARD_GROUP = {
  fileSize: 'file-size',
  functionSize: 'function-size',
  complexity: 'complexity',
  pattern: 'patterns',
  deadExports: 'dead-exports',
  thinShim: 'thin-shim',
  placeholder: 'placeholder',
  testIntegrity: 'test-integrity',
  duplicateCode: 'duplicate-code',
  fragmentation: 'fragmentation',
  hardcoding: 'hardcoding',
  hardcodingSpread: 'hardcoding',
  syncIo: 'sync-io',
  noUndef: 'no-undef',
  docSyncPaths: 'doc-sync',
  docSyncScripts: 'doc-sync',
  docSyncHandoff: 'doc-sync',
  docSyncBloat: 'doc-sync',
  boundaries: 'boundaries',
  boundariesCycle: 'boundaries',
  boundariesScc: 'boundaries',
  layout: 'layout',
};

const STATIC_RULE_GROUPS = SCORECARD_RULE_GROUPS.filter(g => !g.dynamic);
const ROI_STATUS_RANK = { NOISY: 0, ACTIVE: 1, CLEANED: 2, SILENT: 3 };
const MAX_PATTERN_DETAIL_LINES = 8;

const BUILTIN_CANONICAL_KEYS = new Set([
  'other',
  ...Object.keys(KIND_TO_SCORECARD_GROUP).filter(k => k !== 'pattern'),
  ...STATIC_RULE_GROUPS.flatMap(g => [g.id, ...(g.canonicalKeys ?? []), ...(g.byRuleKeys ?? [])]),
]);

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

function countMapEntries(obj) {
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? Object.keys(obj).length : 0;
}

/**
 * Extract per-pattern frozen baseline hit totals from `.ratchet.json` `patterns[]`.
 */
export function extractPatternBaselineCountsFromConfig(cfg) {
  const out = {};
  if (!cfg || !Array.isArray(cfg.patterns)) return out;
  for (const pat of cfg.patterns) {
    const id = typeof pat?.id === 'string' ? pat.id.trim() : '';
    if (!id) continue;
    out[id] = (out[id] ?? 0) + sumObjectCounts(pat.budget);
  }
  return out;
}

/**
 * Summarize frozen baseline totals per canonical rule from a parsed `.ratchet.json` object.
 */
export function extractBaselineCountsFromConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return {};
  const patternBaselines = extractPatternBaselineCountsFromConfig(cfg);
  return {
    'file-size': countMapEntries(cfg.fileSize?.maxLines),
    'function-size': countMapEntries(cfg.functionSize?.maxLines),
    complexity: countMapEntries(cfg.complexity?.maxScores),
    fragmentation: countMapEntries(cfg.fragmentation?.baseline),
    'duplicate-code': Array.isArray(cfg.duplicateCode?.baseline) ? cfg.duplicateCode.baseline.length : 0,
    'thin-shim': sumObjectCounts(cfg.thinShim?.baseline),
    placeholder: sumObjectCounts(cfg.placeholder?.baseline),
    layout: sumObjectCounts(cfg.layout?.baseline),
    'sync-io': sumObjectCounts(cfg.syncIo?.baseline),
    'no-undef': sumObjectCounts(cfg.noUndef?.baseline),
    hardcoding: sumObjectCounts(cfg.hardcoding?.baseline?.files) + sumObjectCounts(cfg.hardcoding?.baseline?.spread),
    'dead-exports': sumObjectCounts(cfg.deadExports?.baseline),
    'test-integrity': sumObjectCounts(cfg.testIntegrity?.baseline),
    'doc-sync':
      sumObjectCounts(cfg.docSync?.baseline?.paths) +
      sumObjectCounts(cfg.docSync?.baseline?.scripts) +
      sumObjectCounts(cfg.docSync?.baseline?.handoff) +
      countMapEntries(cfg.docSync?.baseline?.bloat),
    boundaries:
      sumObjectCounts(cfg.boundaries?.baseline?.edges) +
      (Array.isArray(cfg.boundaries?.baseline?.cycles) ? cfg.boundaries.baseline.cycles.length : 0),
    patterns: sumObjectCounts(patternBaselines),
  };
}

function matchesRuleGroupKey(key, group) {
  if (!key || group.dynamic) return false;
  if (group.excludeKeys?.includes(key)) return false;
  if (group.byRuleKeys?.includes(key)) return true;
  const prefixes = group.prefixes ?? (group.prefix ? [group.prefix] : null);
  return Boolean(prefixes && prefixes.some(p => key.startsWith(p)));
}

function sumGroupCaught(byRule, group) {
  let total = 0;
  for (const [k, v] of Object.entries(byRule ?? {})) {
    if (matchesRuleGroupKey(k, group)) total += v ?? 0;
  }
  return total;
}

function isBuiltinRuleKey(rawKey) {
  if (!rawKey || rawKey === 'other') return true;
  if (BUILTIN_CANONICAL_KEYS.has(rawKey)) return true;
  if (STATIC_RULE_GROUPS.some(g => matchesRuleGroupKey(rawKey, g))) return true;
  const stripped = rawKey.startsWith('pre-edit:') ? rawKey.slice('pre-edit:'.length) : rawKey;
  if (!stripped || stripped === 'other' || BUILTIN_CANONICAL_KEYS.has(stripped)) return true;
  return STATIC_RULE_GROUPS.some(g => matchesRuleGroupKey(stripped, g));
}

function getRepoPatternIdSet(repo) {
  const set = new Set();
  for (const id of repo.patternIds ?? []) {
    if (typeof id === 'string' && id) set.add(id);
  }
  for (const id of Object.keys(repo.patternBaselines ?? {})) {
    if (id) set.add(id);
  }
  return set;
}

function getRepoLegacyLayoutKeys(repo, patIdSet) {
  const out = [];
  for (const id of repo.layoutRuleIds ?? []) {
    if (typeof id === 'string' && id && id !== 'layout' && !patIdSet.has(id) && !isBuiltinRuleKey(id)) {
      out.push(id);
    }
  }
  return out;
}

function sumGroupCanonical(map, group) {
  if (!map || typeof map !== 'object') return 0;
  const keys = group.canonicalKeys ?? [group.id];
  const prefixes = group.canonicalPrefixes;
  if (!prefixes?.length) {
    let total = 0;
    for (const k of keys) total += map[k] ?? 0;
    return total;
  }
  const keySet = new Set(keys);
  let total = 0;
  for (const [k, v] of Object.entries(map)) {
    if (keySet.has(k) || prefixes.some(p => k.startsWith(p))) total += v ?? 0;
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
  if (c.kind === 'layout') {
    const ruleId = c.ruleId ?? String(c.key ?? '').split('::')[0];
    return (prevCfg?.layout?.baseline?.[ruleId]?.length ?? 0) === 0 &&
      !(byRule[`layout:${ruleId}`] > 0) &&
      !(byRule[`pre-edit:layout:${ruleId}`] > 0) &&
      !(byRule.layout > 0);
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

function isLowPrecisionWindow(w) {
  return Boolean(w && (w.approvals ?? 0) >= 3 && typeof w.overrideRate === 'number' && w.overrideRate >= 0.4);
}

/**
 * Classify a rule's ROI health status (`NOISY`, `ACTIVE`, `CLEANED`, or `SILENT`).
 * Uses the recent rolling window when present so iterated/fixed rules auto-heal out of `NOISY`.
 */
export function classifyRuleRoiStatus(rule) {
  const win2d = rule?.recent2d;
  const hasRecentWindow = Boolean(win2d && typeof win2d === 'object');
  const recentNoisy = isLowPrecisionWindow(win2d);
  const lifeNoisy = !hasRecentWindow && isLowPrecisionWindow(rule);
  if (recentNoisy || lifeNoisy) return 'NOISY';
  if ((rule?.caught ?? 0) > 0 || (win2d?.caught ?? 0) > 0) return 'ACTIVE';
  if ((rule?.baseline?.reduced ?? 0) > 0 || (rule?.baseline?.tightened ?? 0) > 0) return 'CLEANED';
  if ((rule?.baseline?.current ?? 0) > 0 || (rule?.approvals ?? 0) > 0) return 'ACTIVE';
  return 'SILENT';
}

function finalizeRuleEntry(base) {
  const noApproval = base.approvalTracked === false;
  const { overrideRate, precisionPct } = noApproval
    ? { overrideRate: null, precisionPct: null }
    : computePrecisionMetrics(base.caught, base.approvals);
  const recent2dMetrics = noApproval
    ? { overrideRate: null, precisionPct: null }
    : computePrecisionMetrics(base.caught2d, base.approvals2d);
  const reduced = Math.max(base.tightened, base.initial - base.current);
  const burnPct = base.initial > 0 ? Math.round(((base.initial - base.current) / base.initial) * 1000) / 10 : null;
  const entry = {
    id: base.id,
    label: base.label,
    analyzer: base.analyzer,
    ...(base.isWatermarkCap ? { isWatermarkCap: true } : {}),
    caught: base.caught,
    approvals: base.approvals,
    onboarded: base.onboarded,
    overrideRate,
    precisionPct,
    recent2d: { caught: base.caught2d, approvals: base.approvals2d, ...recent2dMetrics },
    baseline: { initial: base.initial, current: base.current, reduced, tightened: base.tightened, burnPct },
  };
  entry.status = classifyRuleRoiStatus(entry);
  return entry;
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
    let repoTightened = 0;
    if (s) {
      caught += sumGroupCaught(s.byRule, group);
      approvals += sumGroupCanonical(s.approvalsByRule, group);
      onboarded += sumGroupCanonical(s.onboardingByRule, group);
      repoTightened = sumGroupCanonical(s.tightenedByRule, group);
      tightened += repoTightened;
    }
    if (r2d) {
      caught2d += sumGroupCaught(r2d.byRule, group);
      approvals2d += sumGroupCanonical(r2d.approvalsByRule, group);
    }
    const curVal = repo.baselineCounts?.[group.id] ?? 0;
    const recordedInit = s?.baselineInitial?.[group.id];
    const initVal = recordedInit !== undefined
      ? Math.max(recordedInit, curVal)
      : (group.isWatermarkCap ? curVal : curVal + repoTightened);
    current += curVal;
    initial += initVal;
  }

  return finalizeRuleEntry({
    id: group.id, label: group.label, analyzer: group.analyzer, isWatermarkCap: Boolean(group.isWatermarkCap),
    ...(group.approvalTracked === false ? { approvalTracked: false } : {}),
    caught, approvals, onboarded, caught2d, approvals2d, current, initial, tightened,
  });
}

function aggregateCommitSubRules(repos) {
  const bySub = new Map();
  for (const repo of repos) {
    for (const [k, v] of Object.entries(repo.statsSummary?.byRule ?? {})) {
      if (!k.startsWith('commit:') || !(v > 0)) continue;
      const row = bySub.get(k) ?? { id: k, label: k, caught: 0, caught2d: 0 };
      row.caught += v;
      bySub.set(k, row);
    }
    for (const [k, v] of Object.entries(repo.recent2d?.byRule ?? {})) {
      if (!k.startsWith('commit:') || !(v > 0)) continue;
      const row = bySub.get(k) ?? { id: k, label: k, caught: 0, caught2d: 0 };
      row.caught2d += v;
      bySub.set(k, row);
    }
  }
  return [...bySub.values()]
    .map(r => ({ id: r.id, label: r.label, caught: r.caught, recent2d: { caught: r.caught2d } }))
    .sort((a, b) => b.recent2d.caught - a.recent2d.caught || b.caught - a.caught || a.id.localeCompare(b.id));
}

function collectMapPatternKeys(map, stripPreEdit, legacyLayoutSet, target) {
  for (const [rawKey, val] of Object.entries(map ?? {})) {
    if (!(val > 0) || isBuiltinRuleKey(rawKey)) continue;
    const id = stripPreEdit && rawKey.startsWith('pre-edit:') ? rawKey.slice('pre-edit:'.length) : rawKey;
    if (!id || isBuiltinRuleKey(id) || legacyLayoutSet.has(id)) continue;
    target.add(id);
  }
}

function discoverPatternIds(repos) {
  const discovered = new Set();
  for (const repo of repos) {
    const patIdSet = getRepoPatternIdSet(repo);
    for (const id of patIdSet) {
      if (!isBuiltinRuleKey(id)) discovered.add(id);
    }
    const legacyLayoutSet = new Set(getRepoLegacyLayoutKeys(repo, patIdSet));
    const s = repo.statsSummary;
    const r2d = repo.recent2d;
    collectMapPatternKeys(s?.byRule, true, legacyLayoutSet, discovered);
    collectMapPatternKeys(r2d?.byRule, true, legacyLayoutSet, discovered);
    collectMapPatternKeys(s?.approvalsByRule, false, legacyLayoutSet, discovered);
    collectMapPatternKeys(s?.onboardingByRule, false, legacyLayoutSet, discovered);
    collectMapPatternKeys(s?.tightenedByRule, false, legacyLayoutSet, discovered);
    collectMapPatternKeys(r2d?.approvalsByRule, false, legacyLayoutSet, discovered);
  }
  return [...discovered].sort();
}

function aggregateSinglePattern(repos, patId) {
  let caught = 0;
  let approvals = 0;
  let onboarded = 0;
  let caught2d = 0;
  let approvals2d = 0;
  let current = 0;
  let initial = 0;
  let tightened = 0;

  for (const repo of repos) {
    const patIdSet = getRepoPatternIdSet(repo);
    const legacyLayoutSet = new Set(getRepoLegacyLayoutKeys(repo, patIdSet));
    const skipLegacy = legacyLayoutSet.has(patId);
    const s = repo.statsSummary;
    const r2d = repo.recent2d;
    let repoTightened = 0;
    if (s && !skipLegacy) {
      caught += (s.byRule?.[patId] ?? 0) + (s.byRule?.[`pre-edit:${patId}`] ?? 0);
      approvals += s.approvalsByRule?.[patId] ?? 0;
      onboarded += s.onboardingByRule?.[patId] ?? 0;
      repoTightened = s.tightenedByRule?.[patId] ?? 0;
      tightened += repoTightened;
    }
    if (r2d && !skipLegacy) {
      caught2d += (r2d.byRule?.[patId] ?? 0) + (r2d.byRule?.[`pre-edit:${patId}`] ?? 0);
      approvals2d += r2d.approvalsByRule?.[patId] ?? 0;
    }
    const curVal = repo.patternBaselines?.[patId] ?? 0;
    const recordedInit = s?.baselineInitial?.[`pattern:${patId}`];
    const initVal = recordedInit !== undefined ? Math.max(recordedInit, curVal) : curVal + repoTightened;
    current += curVal;
    initial += initVal;
  }

  return finalizeRuleEntry({
    id: patId, label: patId, analyzer: 'cheap-regex',
    caught, approvals, onboarded, caught2d, approvals2d, current, initial, tightened,
  });
}

function aggregatePatternsGroup(repos) {
  const patIds = discoverPatternIds(repos);
  const details = patIds.map(id => aggregateSinglePattern(repos, id));
  details.sort((a, b) =>
    (ROI_STATUS_RANK[a.status] ?? 9) - (ROI_STATUS_RANK[b.status] ?? 9) ||
    b.caught - a.caught ||
    b.approvals - a.approvals ||
    (b.baseline?.current ?? 0) - (a.baseline?.current ?? 0) ||
    a.id.localeCompare(b.id)
  );

  let caught = 0;
  let approvals = 0;
  let onboarded = 0;
  let caught2d = 0;
  let approvals2d = 0;
  let tightened = 0;
  for (const d of details) {
    caught += d.caught;
    approvals += d.approvals;
    onboarded += d.onboarded;
    caught2d += d.recent2d.caught;
    approvals2d += d.recent2d.approvals;
    tightened += d.baseline.tightened;
  }

  let current = 0;
  let initial = 0;
  for (const repo of repos) {
    const s = repo.statsSummary;
    const patIdSet = getRepoPatternIdSet(repo);
    const legacyLayoutSet = new Set(getRepoLegacyLayoutKeys(repo, patIdSet));
    const curFromDetails = sumObjectCounts(repo.patternBaselines);
    const curVal = repo.baselineCounts?.patterns !== undefined
      ? Math.max(repo.baselineCounts.patterns, curFromDetails)
      : curFromDetails;
    let repoTightened = 0;
    if (s) {
      for (const id of patIds) {
        if (!legacyLayoutSet.has(id)) repoTightened += s.tightenedByRule?.[id] ?? 0;
      }
    }
    const recordedInit = s?.baselineInitial?.patterns;
    const initVal = recordedInit !== undefined ? Math.max(recordedInit, curVal) : curVal + repoTightened;
    current += curVal;
    initial += initVal;
  }

  const entry = finalizeRuleEntry({
    id: 'patterns', label: 'patterns', analyzer: 'cheap-regex',
    caught, approvals, onboarded, caught2d, approvals2d, current, initial, tightened,
  });
  return { ...entry, details };
}

/**
 * Compute aggregate Fleet guardrail effectiveness metrics (catches, precision, baseline burn-down, doc-sync reminders, oxlint gaps).
 */
export function buildFleetScorecard(repos = []) {
  let docSyncReminders = 0;
  let docSyncReminders48h = 0;
  let docSyncRefReminders = 0;
  let docSyncRefReminders48h = 0;
  let baselinesTightened = 0;
  let totalBlocked = 0;
  let commitGateRuns = 0;
  let commitGateBlocked = 0;
  const oxlintMissingRepos = [];

  for (const repo of repos) {
    const s = repo.statsSummary;
    docSyncReminders += s?.docSyncReminders ?? 0;
    docSyncReminders48h += repo.recent2d?.docSyncReminders ?? 0;
    docSyncRefReminders += s?.docSyncRefReminders ?? 0;
    docSyncRefReminders48h += repo.recent2d?.docSyncRefReminders ?? 0;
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

  const commitDetails = aggregateCommitSubRules(repos);
  const rules = SCORECARD_RULE_GROUPS.map(g => {
    if (g.dynamic) return aggregatePatternsGroup(repos);
    const entry = aggregateRuleMetrics(repos, g);
    return g.id === 'commit:*' ? { ...entry, details: commitDetails } : entry;
  });
  const rulesById = Object.fromEntries(rules.map(r => [r.id, r]));

  return {
    repoCount: repos.length,
    totals: {
      totalBlocked,
      commitGateRuns,
      commitGateBlocked,
      baselinesTightened,
      docSyncReminders,
      docSyncReminders48h,
      docSyncRefReminders,
      docSyncRefReminders48h,
      oxlintMissingCount: oxlintMissingRepos.length,
    },
    oxlintMissingRepos,
    rules,
    rulesById,
  };
}

function buildRuleRepoBreakdown(repos, group) {
  const rows = [];
  for (const repo of repos) {
    const r2d = repo.recent2d;
    if (!r2d) continue;
    const caught = sumGroupCaught(r2d.byRule, group);
    const approvals = sumGroupCanonical(r2d.approvalsByRule, group);
    if (approvals > 0) rows.push({ repoName: repo.name, approvals, caught });
  }
  return rows
    .sort((a, b) => b.approvals - a.approvals || b.caught - a.caught || a.repoName.localeCompare(b.repoName))
    .slice(0, 4);
}

function buildPatternRepoBreakdown(repos, patIds) {
  const rows = [];
  for (const repo of repos) {
    const r2d = repo.recent2d;
    if (!r2d) continue;
    const legacyLayoutSet = new Set(getRepoLegacyLayoutKeys(repo, getRepoPatternIdSet(repo)));
    let caught = 0;
    let approvals = 0;
    for (const id of patIds) {
      if (legacyLayoutSet.has(id)) continue;
      caught += (r2d.byRule?.[id] ?? 0) + (r2d.byRule?.[`pre-edit:${id}`] ?? 0);
      approvals += r2d.approvalsByRule?.[id] ?? 0;
    }
    if (approvals > 0) rows.push({ repoName: repo.name, approvals, caught });
  }
  return rows
    .sort((a, b) => b.approvals - a.approvals || b.caught - a.caught || a.repoName.localeCompare(b.repoName))
    .slice(0, 4);
}

function pushPrecisionAnomaly(anomalies, ruleId, label, w, breakdown) {
  const total = w.caught + w.approvals;
  anomalies.push({
    kind: 'LOW_RULE_PRECISION',
    severity: w.approvals >= 10 && w.overrideRate >= 0.5 ? 'high' : 'medium',
    repo: 'global',
    path: null,
    rule: ruleId,
    windowDays: RADAR_WINDOW_DAYS,
    precisionPct: w.precisionPct,
    approvals: w.approvals,
    caught: w.caught,
    overrideRate: w.overrideRate,
    detail:
      `rule '${label}' precision dropped to ${w.precisionPct}% (${w.approvals}/${total} overrides) ` +
      `in last ${RADAR_WINDOW_DAYS}d — investigate false positives or baseline churn`,
    evidence: breakdown.map(b => ({ detail: `${b.repoName}: approvals=${b.approvals}, caught=${b.caught}` })),
  });
}

/**
 * Emit global `LOW_RULE_PRECISION` anomaly signals when a rule accumulates >= 3 overrides at >= 40% override rate in the recent radar window.
 */
export function collectPrecisionAnomalies(repos, scorecard, anomalies) {
  if (!scorecard || !Array.isArray(scorecard.rules)) return;
  const groupsById = new Map(STATIC_RULE_GROUPS.map(g => [g.id, g]));
  for (const r of scorecard.rules) {
    if (r.id === 'patterns') {
      let emittedPerPattern = false;
      for (const p of r.details ?? []) {
        if (!isLowPrecisionWindow(p.recent2d)) continue;
        emittedPerPattern = true;
        const breakdown = buildPatternRepoBreakdown(repos, [p.id]);
        pushPrecisionAnomaly(anomalies, `pattern:${p.id}`, `pattern:${p.id}`, p.recent2d, breakdown);
      }
      if (!emittedPerPattern && isLowPrecisionWindow(r.recent2d)) {
        const allPatIds = (r.details ?? []).map(p => p.id);
        pushPrecisionAnomaly(anomalies, 'patterns', 'patterns', r.recent2d, buildPatternRepoBreakdown(repos, allPatIds));
      }
      continue;
    }
    if (!isLowPrecisionWindow(r.recent2d)) continue;
    const group = groupsById.get(r.id);
    const breakdown = group ? buildRuleRepoBreakdown(repos, group) : [];
    pushPrecisionAnomaly(anomalies, r.id, r.label, r.recent2d, breakdown);
  }
}

function formatScorecardRuleLine(r, indent, labelWidth) {
  const status = r.status ?? classifyRuleRoiStatus(r);
  const tag = `[${status}]`.padEnd(9);
  const prec = r.precisionPct !== null ? `${r.precisionPct}% prec` : 'n/a prec';
  const ovr = r.overrideRate !== null ? ` (${r.approvals}/${r.caught + r.approvals} override)` : '';
  const recentPrec = r.recent2d?.precisionPct;
  const recentNote = typeof recentPrec === 'number' && recentPrec !== r.precisionPct
    ? ` · 48h=${recentPrec}% (${r.recent2d.approvals}/${r.recent2d.caught + r.recent2d.approvals})`
    : '';
  let debtNote = '';
  if (r.isWatermarkCap) {
    if ((r.baseline?.current ?? 0) > 0 || (r.baseline?.tightened ?? 0) > 0) {
      const tightPart = r.baseline.tightened > 0 ? ` (tightened -${r.baseline.tightened})` : '';
      debtNote = ` · caps=${r.baseline.current}${tightPart}`;
    }
  } else if (r.baseline.initial > 0 || r.baseline.current > 0) {
    debtNote = ` · debt ${r.baseline.initial}->${r.baseline.current} (-${r.baseline.reduced})`;
  }
  const onboardNote = r.onboarded > 0 ? ` · onboarded=${r.onboarded}` : '';
  return `${indent}${tag} ${r.label.padEnd(labelWidth)} caught=${r.caught}, approvals=${r.approvals}, ${prec}${ovr}${recentNote}${debtNote}${onboardNote}`;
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
  const docRemPart = t.docSyncReminders > 0
    ? ` · DocReminders=${t.docSyncReminders} (48h=${t.docSyncReminders48h}, ref=${t.docSyncRefReminders})`
    : '';
  const lines = [
    '\n  Guardrail Scorecard:',
    `    Blocks=${t.totalBlocked} (commit-gate=${t.commitGateBlocked}/${t.commitGateRuns}) · Tightened=-${t.baselinesTightened}` +
      `${docRemPart} · Coverage=${oxNote}`,
  ];
  const nonSilent = [];
  const silentCheap = [];
  const silentHeavy = [];
  for (const r of scorecard.rules ?? []) {
    const status = r.status ?? classifyRuleRoiStatus(r);
    if (status === 'SILENT') {
      if (r.analyzer === 'heavy-graph') silentHeavy.push(r.label);
      else silentCheap.push(r.label);
    } else {
      nonSilent.push(r);
    }
  }
  nonSilent.sort((a, b) =>
    (ROI_STATUS_RANK[a.status ?? classifyRuleRoiStatus(a)] ?? 9) - (ROI_STATUS_RANK[b.status ?? classifyRuleRoiStatus(b)] ?? 9) ||
    b.caught - a.caught ||
    b.approvals - a.approvals ||
    (b.baseline?.current ?? 0) - (a.baseline?.current ?? 0)
  );
  for (const r of nonSilent) {
    lines.push(formatScorecardRuleLine(r, '    - ', 15));
    if (r.id === 'commit:*' && Array.isArray(r.details) && r.details.length > 0) {
      const parts = r.details.slice(0, 6).map(d =>
        d.recent2d?.caught > 0 ? `${d.id}=${d.caught} (48h=${d.recent2d.caught})` : `${d.id}=${d.caught}`
      );
      const more = r.details.length > 6 ? `, +${r.details.length - 6} more` : '';
      lines.push(`        · breakdown: ${parts.join(', ')}${more}`);
    }
    if (r.id === 'patterns' && Array.isArray(r.details) && r.details.length > 0) {
      const activePats = r.details.filter(p => (p.status ?? classifyRuleRoiStatus(p)) !== 'SILENT');
      const silentPats = r.details.filter(p => (p.status ?? classifyRuleRoiStatus(p)) === 'SILENT');
      for (const p of activePats.slice(0, MAX_PATTERN_DETAIL_LINES)) {
        lines.push(formatScorecardRuleLine(p, '        · ', 18));
      }
      if (activePats.length > MAX_PATTERN_DETAIL_LINES) {
        lines.push(`        · ... +${activePats.length - MAX_PATTERN_DETAIL_LINES} more active pattern(s)`);
      }
      if (silentPats.length > 0) {
        lines.push(`        · [SILENT]  patterns [cheap-regex] (${silentPats.length}): ${silentPats.map(p => p.label).join(', ')}`);
      }
    }
  }
  if (silentCheap.length > 0) {
    lines.push(`    - [SILENT]  cheap-regex (${silentCheap.length}): ${silentCheap.join(', ')}`);
  }
  if (silentHeavy.length > 0) {
    lines.push(`    - [SILENT]  heavy-graph (${silentHeavy.length}): ${silentHeavy.join(', ')}`);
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
    askedByRule2d,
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
