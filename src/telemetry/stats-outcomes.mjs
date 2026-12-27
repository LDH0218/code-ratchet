const MAX_RECENT_EVENTS = 30;
const MAX_DAILY_DAYS = 14;
const HOOK_WHOLE_SKIP_REASONS = new Set(['session-skip', 'git-timeout', 'invalid-config']);

const ERROR_LOC_RE =
  /(?:^|\]\s+(?:(?:complexity|function-size)\s+)?)([A-Za-z0-9_.\-\/\[\]()@]+\.[A-Za-z0-9]{1,8})(?::(\d+)|::([A-Za-z_$][\w$]*)|::|:|\s|$)/;

const KIND_TO_CANONICAL_RULE = {
  syncIo: 'sync-io',
  noUndef: 'no-undef',
  docSyncPaths: 'doc-sync',
  docSyncScripts: 'doc-sync',
  docSyncHandoff: 'doc-sync',
  docSyncBloat: 'doc-sync',
  deadExports: 'dead-exports',
  thinShim: 'thin-shim',
  placeholder: 'placeholder',
  testIntegrity: 'test-integrity',
  hardcoding: 'hardcoding',
  hardcodingSpread: 'hardcoding-spread',
  fragmentation: 'fragmentation',
  duplicateCode: 'duplicate-code',
  fileSize: 'file-size',
  functionSize: 'function-size',
  complexity: 'complexity',
  boundaries: 'boundaries',
  boundariesCycle: 'boundaries',
  boundariesScc: 'boundaries',
  layout: 'layout',
};

/**
 * Extract primary and optional nested rule tags from a ratchet error line
 * (including multi-commit `[commit:quality] (Commit #N) [rule]` wrappers).
 */
export function extractRuleTags(errLine) {
  const text = String(errLine ?? '');
  const primary = text.match(/^\[([^\]]+)\]/);
  if (!primary) return ['other'];
  if (primary[1] === 'commit:quality') {
    const rest = text.slice(primary[0].length).replace(/^\s*(?:\(Commit #\d+\)\s*)?/, '');
    const nested = rest.match(/^\[([^\]]+)\]/);
    if (nested) return [primary[1], nested[1]];
  }
  return [primary[1]];
}

/**
 * Parse relative file path, optional line number, and optional symbol name from a ratchet error message.
 */
export function parseErrorLocation(errText) {
  const text = String(errText ?? '');
  const fileMatch = text.match(ERROR_LOC_RE);
  if (!fileMatch) return { file: null, line: null, symbol: null };
  const file = fileMatch[1];
  let line = fileMatch[2] ? Number(fileMatch[2]) : null;
  const symbol = fileMatch[3] ?? null;
  if (!line) {
    const exMatch = text.match(/\bL(\d+)\b/);
    if (exMatch) line = Number(exMatch[1]);
  }
  return { file, line, symbol };
}

function extractFilesFromErrors(errors) {
  const files = new Set();
  for (const err of errors) {
    const { file } = parseErrorLocation(err);
    if (file) files.add(file);
    if (files.size >= 6) break;
  }
  return [...files];
}

function ensureDailyBucket(stats, nowIso) {
  const day = nowIso.slice(0, 10);
  if (!stats.daily || typeof stats.daily !== 'object') stats.daily = {};
  const bucket = stats.daily[day] ?? {};
  stats.daily[day] = bucket;
  const days = Object.keys(stats.daily).sort();
  if (days.length > MAX_DAILY_DAYS) {
    for (const oldDay of days.slice(0, days.length - MAX_DAILY_DAYS)) delete stats.daily[oldDay];
  }
  return bucket;
}

export function bumpDailyBucket(stats, nowIso, field, delta = 1) {
  const bucket = ensureDailyBucket(stats, nowIso);
  bucket[field] = (bucket[field] ?? 0) + delta;
}

export function setDailyMax(stats, nowIso, field, value) {
  const bucket = ensureDailyBucket(stats, nowIso);
  bucket[field] = Math.max(bucket[field] ?? 0, value);
}

export function bumpDailySkipReason(stats, nowIso, reason) {
  const bucket = ensureDailyBucket(stats, nowIso);
  if (!bucket.skipReasons || typeof bucket.skipReasons !== 'object') bucket.skipReasons = {};
  bucket.skipReasons[reason] = (bucket.skipReasons[reason] ?? 0) + 1;
}

function bumpDailyRuleCount(stats, nowIso, mapField, rule) {
  if (!nowIso || !rule) return;
  const bucket = ensureDailyBucket(stats, nowIso);
  if (!bucket[mapField] || typeof bucket[mapField] !== 'object') bucket[mapField] = {};
  bucket[mapField][rule] = (bucket[mapField][rule] ?? 0) + 1;
}

export function appendRecent(stats, entry) {
  stats.recent = [entry, ...(Array.isArray(stats.recent) ? stats.recent : [])].slice(0, MAX_RECENT_EVENTS);
}

function toCanonicalRule(rawKind) {
  if (rawKind === null || rawKind === undefined) return 'other';
  const str = String(rawKind);
  if (Object.hasOwn(KIND_TO_CANONICAL_RULE, str)) return KIND_TO_CANONICAL_RULE[str];
  if (str.startsWith('layout:')) return 'layout';
  if (str.startsWith('boundaries:')) return 'boundaries';
  return str;
}

/**
 * Map a reconcile/approve change object to its canonical telemetry rule key.
 */
export function toCanonicalChangeRule(c) {
  const kind = c?.kind;
  if (kind === 'layout') return 'layout';
  if (kind === 'boundaries' || kind === 'boundariesCycle' || kind === 'boundariesScc') return 'boundaries';
  if (kind === 'pattern') return String(c?.ruleId || 'pattern');
  if (typeof kind === 'string' && Object.hasOwn(KIND_TO_CANONICAL_RULE, kind)) {
    return KIND_TO_CANONICAL_RULE[kind];
  }
  return toCanonicalRule(c?.ruleId ?? kind ?? 'other');
}

function computeTightenDelta(c) {
  if (c.from === 'pending' || c.from === null || c.from === undefined) return 0;
  if (c.from === 'baseline' && c.to === null) return 1;
  if (typeof c.from === 'number') {
    if (c.to === null) return c.from > 0 ? c.from : 0;
    if (typeof c.to === 'number' && c.from > c.to) return c.from - c.to;
  }
  return 0;
}

function recordTightenDetails(stats, nowIso, source, event) {
  const tightenedList = Array.isArray(event.tightenedChanges) ? event.tightenedChanges : null;
  let effectiveCount = 0;
  if (tightenedList && tightenedList.length > 0) {
    if (!stats.tightenedByRule || typeof stats.tightenedByRule !== 'object') stats.tightenedByRule = {};
    for (const c of tightenedList) {
      const delta = computeTightenDelta(c);
      if (delta <= 0) continue;
      effectiveCount++;
      const rule = toCanonicalChangeRule(c);
      stats.tightenedByRule[rule] = (stats.tightenedByRule[rule] ?? 0) + delta;
    }
  }
  const tightened = tightenedList ? effectiveCount : Number(event.baselinesTightened ?? 0);
  if (tightened > 0) {
    stats.autoTightens = (stats.autoTightens ?? 0) + 1;
    stats.baselinesTightened = (stats.baselinesTightened ?? 0) + tightened;
    bumpDailyBucket(stats, nowIso, 'autoTightens');
    appendRecent(stats, { at: nowIso, source, kind: 'tightened', detail: `auto-tightened ${tightened} baseline(s)` });
  }
}

function applyRuleCountList(stats, field, list, nowIso = null) {
  if (!stats[field] || typeof stats[field] !== 'object') stats[field] = {};
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const rule = toCanonicalRule(item);
    stats[field][rule] = (stats[field][rule] ?? 0) + 1;
    if (nowIso && field === 'approvalsByRule') bumpDailyRuleCount(stats, nowIso, 'approvalsByRule', rule);
  }
}

function recordApprovalOutcome(stats, source, nowIso, event, isOnboarding) {
  if (isOnboarding) {
    stats.onboardingApprovals = (stats.onboardingApprovals ?? 0) + Number(event.onboarded);
    applyRuleCountList(stats, 'onboardingByRule', Array.isArray(event.onboardedRules) ? event.onboardedRules : event.kinds);
  } else {
    stats.approvals = (stats.approvals ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'approvals');
    applyRuleCountList(stats, 'approvalsByRule', Array.isArray(event.approvedRules) ? event.approvedRules : event.kinds, nowIso);
  }
  const kinds = Array.isArray(event.kinds) ? event.kinds.slice(0, 6) : [];
  const samples = Array.isArray(event.samples) ? event.samples.slice(0, 5) : [];
  const kindsNote = kinds.length > 0 ? ` (${kinds.join(', ')})` : '';
  appendRecent(stats, {
    at: nowIso, source, kind: isOnboarding ? 'onboarded' : 'approved',
    detail: isOnboarding
      ? `onboarded ${event.onboarded} initial baseline(s)${kindsNote}`
      : `approved ${event.approved} baseline change(s)${kindsNote}`,
    ...(kinds.length > 0 ? { kinds } : {}),
    ...(samples.length > 0 ? { samples } : {}),
  });
}

function tallyErrorsByRule(stats, errors, countHints, nowIso = null, dailyExtraField = null) {
  const ruleSet = new Set();
  for (const err of errors) {
    for (const rule of extractRuleTags(err)) {
      stats.byRule[rule] = (stats.byRule[rule] ?? 0) + 1;
      if (nowIso) {
        bumpDailyRuleCount(stats, nowIso, 'byRule', rule);
        if (dailyExtraField) bumpDailyRuleCount(stats, nowIso, dailyExtraField, rule);
      }
      ruleSet.add(rule);
    }
    if (countHints && (String(err).includes('surgical split hint:') || String(err).includes('surgical fn hint:'))) {
      stats.surgicalHints = (stats.surgicalHints ?? 0) + 1;
    }
  }
  return [...ruleSet];
}

function summarizeErrorSamples(errors) {
  return errors.slice(0, 3).map(err => String(err ?? '').split('\n')[0].slice(0, 180));
}

function recordBypassOutcome(stats, source, nowIso, event, errors) {
  if (source === 'hook') {
    stats.hookBypassed = (stats.hookBypassed ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'hookBypassed');
  }
  const explicitRules = errors.length > 0 ? [...new Set(errors.flatMap(extractRuleTags))] : [];
  const inferredRules = Array.isArray(event.inferredBypassRules) ? event.inferredBypassRules : [];
  const rules = explicitRules.length > 0 ? explicitRules : inferredRules;
  const files = Array.isArray(event.files) && event.files.length > 0
    ? event.files.slice(0, 6)
    : extractFilesFromErrors(errors);
  const samples = summarizeErrorSamples(errors);
  appendRecent(stats, {
    at: nowIso, source, kind: 'bypassed', bypassed: true,
    detail: event.detail || 'retry cap / active guard bypassed',
    ...(rules.length > 0 ? { rules } : {}),
    ...(explicitRules.length === 0 && inferredRules.length > 0 ? { inferredRules: true } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(samples.length > 0 ? { samples } : {}),
  });
}

const MAX_COMMIT_MIXED_PAIRS = 20;
const COMMIT_MIXED_PAIR_RE = /\[commit:mixed-modules\][^\n]*?\b(?:modules|across)\s+\[([^\]]+)\]/;
const MODULE_COUNT_TOKEN_RE = /^([a-z0-9._/-]+)\s*\(\d+\)$/i;

function extractCommitMixedPairKey(errLine) {
  const text = String(errLine ?? '');
  if (!text.includes('[commit:mixed-modules]') || /\bIsolated\b/.test(text)) return null;
  const match = text.match(COMMIT_MIXED_PAIR_RE);
  if (!match?.[1]) return null;
  const names = [];
  for (const part of match[1].split(',')) {
    const m = part.trim().match(MODULE_COUNT_TOKEN_RE);
    if (m?.[1]) names.push(m[1].toLowerCase());
  }
  const unique = [...new Set(names)].sort();
  return unique.length >= 2 ? unique.slice(0, 4).join(' + ') : null;
}

function pruneMapCap(map, maxEntries) {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function recordCommitMixedPairs(stats, nowIso, errors) {
  const seen = new Set();
  for (const err of errors) {
    const pairKey = extractCommitMixedPairKey(err);
    if (pairKey) seen.add(pairKey);
  }
  if (seen.size === 0) return;
  if (!stats.commitMixedPairs || typeof stats.commitMixedPairs !== 'object') stats.commitMixedPairs = {};
  const day = String(nowIso ?? '').slice(0, 10);
  let dailyBucket = null;
  if (day) {
    if (!stats.daily || typeof stats.daily !== 'object') stats.daily = {};
    if (!stats.daily[day] || typeof stats.daily[day] !== 'object') stats.daily[day] = {};
    if (!stats.daily[day].commitMixedPairs || typeof stats.daily[day].commitMixedPairs !== 'object') {
      stats.daily[day].commitMixedPairs = {};
    }
    dailyBucket = stats.daily[day].commitMixedPairs;
  }
  for (const key of seen) {
    stats.commitMixedPairs[key] = (stats.commitMixedPairs[key] ?? 0) + 1;
    if (dailyBucket) dailyBucket[key] = (dailyBucket[key] ?? 0) + 1;
  }
  stats.commitMixedPairs = pruneMapCap(stats.commitMixedPairs, MAX_COMMIT_MIXED_PAIRS);
  if (dailyBucket) stats.daily[day].commitMixedPairs = pruneMapCap(dailyBucket, MAX_COMMIT_MIXED_PAIRS);
}

export function applyOutcome(stats, source, nowIso, event) {
  const errors = Array.isArray(event.errors) ? event.errors : [];
  if (event.bypassed) return recordBypassOutcome(stats, source, nowIso, event, errors);

  if (event.blocked) {
    if (source === 'hook') { stats.hookBlocked = (stats.hookBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'hookBlocked'); }
    else if (source === 'pre-edit') { stats.preEditBlocked = (stats.preEditBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'preEditBlocked'); }
    else if (source === 'commit-gate') { stats.commitGateBlocked = (stats.commitGateBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'commitGateBlocked'); }
    stats.lastBlockedAt = nowIso;
    stats.totalViolationsCaught = (stats.totalViolationsCaught ?? 0) + errors.length;
    bumpDailyBucket(stats, nowIso, 'violations', errors.length);
    const rules = tallyErrorsByRule(stats, errors, true, nowIso);
    recordCommitMixedPairs(stats, nowIso, errors);
    const files = extractFilesFromErrors(errors);
    const samples = summarizeErrorSamples(errors);
    const preview = rules.slice(0, 4).join(', ');
    appendRecent(stats, {
      at: nowIso, source, kind: 'blocked',
      detail: `${errors.length} violation(s)${preview ? `: ${preview}` : ''}`,
      ...(rules.length > 0 ? { rules } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(samples.length > 0 ? { samples } : {}),
    });
    return;
  }
  if (event.asked) {
    stats.preEditAsked = (stats.preEditAsked ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'preEditAsked');
    const rules = tallyErrorsByRule(stats, errors, false, nowIso, 'askedByRule');
    const files = extractFilesFromErrors(errors);
    const samples = summarizeErrorSamples(errors);
    const preview = rules.slice(0, 4).join(', ');
    appendRecent(stats, {
      at: nowIso, source, kind: 'asked',
      detail: `${errors.length} confirmation(s)${preview ? `: ${preview}` : ''}`,
      ...(rules.length > 0 ? { rules } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(samples.length > 0 ? { samples } : {}),
    });
    return;
  }
  if (event.approved) return recordApprovalOutcome(stats, source, nowIso, event, false);
  if (event.onboarded) return recordApprovalOutcome(stats, source, nowIso, event, true);
  const isWholeSkip = Boolean(event.skipped) || (
    !('blocked' in event) &&
    typeof event.skipReason === 'string' &&
    HOOK_WHOLE_SKIP_REASONS.has(event.skipReason)
  );
  if (isWholeSkip) {
    if (source === 'hook') {
      stats.hookSkipped = (stats.hookSkipped ?? 0) + 1;
      bumpDailyBucket(stats, nowIso, 'hookSkipped');
    }
    return;
  }
  if (source === 'hook') { stats.hookPass = (stats.hookPass ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'hookPass'); }
  else if (source === 'pre-edit') { stats.preEditAllow = (stats.preEditAllow ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'preEditAllow'); }
  else if (source === 'commit-gate') { stats.commitGatePass = (stats.commitGatePass ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'commitGatePass'); }
  recordTightenDetails(stats, nowIso, source, event);
}
