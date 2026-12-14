import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STATS_FILENAME = 'code-ratchet.stats.json';
const KNOWN_REPOS_FILENAME = 'known-repos.json';
const STATS_VERSION = 1;
const MAX_RECENT_EVENTS = 30;
const MAX_DAILY_DAYS = 14;
const REGISTRY_SYNC_INTERVAL_MS = 60 * 60 * 1000;

export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const match = text.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        if (fs.statSync(resolved).isDirectory()) return resolved;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function createEmptyStats(nowIso) {
  return {
    v: STATS_VERSION,
    since: nowIso,
    lastRunAt: nowIso,
    lastBlockedAt: null,
    runs: { hook: 0, preEdit: 0, commitGate: 0, cli: 0 },
    hookPass: 0,
    hookBlocked: 0,
    hookBypassed: 0,
    commitGatePass: 0,
    commitGateBlocked: 0,
    preEditAllow: 0,
    preEditBlocked: 0,
    preEditAsked: 0,
    approvals: 0,
    approvalsByRule: {},
    tightenedByRule: {},
    baselineInitial: {},
    seamChecks: 0,
    noUndefSkippedCount: 0,
    lastNoUndefSkippedReason: null,
    totalViolationsCaught: 0,
    byRule: {},
    autoTightens: 0,
    baselinesTightened: 0,
    autoUpgrades: 0,
    surgicalHints: 0,
    lastScanMs: null,
    lastRegistryAt: null,
    daily: {},
    recent: [],
  };
}

function isEphemeralTmpRepo(root) {
  const norm = path.resolve(root);
  const tmp = path.resolve(os.tmpdir());
  return norm === tmp || norm.startsWith(`${tmp}${path.sep}`) ||
    norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/') || norm.startsWith('/private/var/folders/');
}

/**
 * Return true when an explicit homeDir argument or CODE_RATCHET_HOME override is active.
 */
export function hasExplicitCodeRatchetHome(homeDir) {
  return Boolean(homeDir || process.env.CODE_RATCHET_HOME);
}

/**
 * Resolve the ~/.code-ratchet directory, honoring explicit homeDir or CODE_RATCHET_HOME overrides.
 */
export function resolveCodeRatchetHomeDir(homeDir) {
  const baseHome = homeDir || process.env.CODE_RATCHET_HOME || os.homedir();
  return path.join(baseHome, '.code-ratchet');
}

/**
 * Resolve the path to the global known-repos registry under ~/.code-ratchet/known-repos.json.
 */
function resolveKnownReposPath(homeDir) {
  return path.join(resolveCodeRatchetHomeDir(homeDir), KNOWN_REPOS_FILENAME);
}

/**
 * Read active repository entries from the global known-repos registry.
 */
export function readKnownRepos(options = {}) {
  const regPath = resolveKnownReposPath(options.homeDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (Array.isArray(parsed?.repos)) {
      return parsed.repos.filter(r => typeof r?.path === 'string' && r.path.length > 0);
    }
  } catch {
    /* fail-open when registry is missing or corrupt */
  }
  return [];
}

/**
 * Persist sanitized repository entries atomically to the global known-repos registry.
 */
export function writeKnownRepos(repos, options = {}) {
  const regPath = resolveKnownReposPath(options.homeDir);
  try {
    fs.mkdirSync(path.dirname(regPath), { recursive: true });
    const tmp = `${regPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ v: STATS_VERSION, repos }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, regPath);
  } catch {
    /* fail-open on read-only home dir */
  }
}

/**
 * Register a repository path in the global known-repos index (skips unisolated ephemeral temp dirs).
 */
export function registerKnownRepo(root, nowIso = new Date().toISOString(), options = {}) {
  if (!root) return false;
  if (!hasExplicitCodeRatchetHome(options.homeDir) && isEphemeralTmpRepo(root)) return false;
  const absRoot = path.resolve(root);
  const existing = readKnownRepos(options);
  const byPath = new Map(existing.map(r => [r.path, r]));
  const prev = byPath.get(absRoot);
  byPath.set(absRoot, { path: absRoot, firstSeenAt: prev?.firstSeenAt ?? nowIso, lastSeenAt: nowIso });
  const next = [...byPath.values()].sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
  writeKnownRepos(next, options);
  return true;
}

function extractRuleTags(errLine) {
  const text = String(errLine ?? '');
  const primary = text.match(/^\[([^\]]+)\]/);
  if (!primary) return ['other'];
  if (primary[1] === 'commit:quality') {
    const nested = text.slice(primary[0].length).trimStart().match(/^\[([^\]]+)\]/);
    if (nested) return [primary[1], nested[1]];
  }
  return [primary[1]];
}

const ERROR_LOC_RE =
  /(?:^|\]\s+(?:(?:complexity|function-size)\s+)?)([A-Za-z0-9_.\-\/\[\]()@]+\.[A-Za-z0-9]{1,8})(?::(\d+)|::([A-Za-z_$][\w$]*)|::|:|\s|$)/;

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

function bumpDailyBucket(stats, nowIso, field, delta = 1) {
  const day = nowIso.slice(0, 10);
  if (!stats.daily || typeof stats.daily !== 'object') stats.daily = {};
  const bucket = stats.daily[day] ?? {};
  bucket[field] = (bucket[field] ?? 0) + delta;
  stats.daily[day] = bucket;
  const days = Object.keys(stats.daily).sort();
  if (days.length > MAX_DAILY_DAYS) {
    for (const oldDay of days.slice(0, days.length - MAX_DAILY_DAYS)) delete stats.daily[oldDay];
  }
}

export function readRepoStats(root) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const statsPath = path.join(gitDir, STATS_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    if (parsed?.v === STATS_VERSION && parsed.runs && typeof parsed.byRule === 'object') {
      return parsed;
    }
  } catch {
    /* fail-open on missing or corrupt stats */
  }
  return null;
}

function appendRecent(stats, entry) {
  stats.recent = [entry, ...(Array.isArray(stats.recent) ? stats.recent : [])].slice(0, MAX_RECENT_EVENTS);
}

const KIND_TO_CANONICAL_RULE = {
  syncIo: 'sync-io',
  noUndef: 'no-undef',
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
};

function toCanonicalRule(rawKind) {
  return KIND_TO_CANONICAL_RULE[rawKind] ?? String(rawKind ?? 'other');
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
      const rule = toCanonicalRule(c.ruleId ?? c.kind);
      stats.tightenedByRule[rule] = (stats.tightenedByRule[rule] ?? 0) + delta;
    }
  }
  const tightened = tightenedList ? effectiveCount : Number(event.baselinesTightened ?? 0);
  if (tightened > 0) {
    stats.autoTightens = (stats.autoTightens ?? 0) + 1;
    stats.baselinesTightened = (stats.baselinesTightened ?? 0) + tightened;
    bumpDailyBucket(stats, nowIso, 'autoTightens');
    appendRecent(stats, {
      at: nowIso, source, kind: 'tightened',
      detail: `auto-tightened ${tightened} baseline(s)`,
    });
  }
}

function applyApprovalRuleCounts(stats, event) {
  if (!stats.approvalsByRule || typeof stats.approvalsByRule !== 'object') stats.approvalsByRule = {};
  const list = Array.isArray(event.approvedRules) ? event.approvedRules : Array.isArray(event.kinds) ? event.kinds : [];
  for (const item of list) {
    const rule = toCanonicalRule(item);
    stats.approvalsByRule[rule] = (stats.approvalsByRule[rule] ?? 0) + 1;
  }
}

function tallyErrorsByRule(stats, errors, countHints) {
  const ruleSet = new Set();
  for (const err of errors) {
    for (const rule of extractRuleTags(err)) {
      stats.byRule[rule] = (stats.byRule[rule] ?? 0) + 1;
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
  const rules = errors.length > 0 ? [...new Set(errors.flatMap(extractRuleTags))] : [];
  const files = Array.isArray(event.files) && event.files.length > 0
    ? event.files.slice(0, 6)
    : extractFilesFromErrors(errors);
  const samples = summarizeErrorSamples(errors);
  appendRecent(stats, {
    at: nowIso,
    source,
    kind: 'bypassed',
    detail: event.detail || 'retry cap / active guard bypassed',
    ...(rules.length > 0 ? { rules } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(samples.length > 0 ? { samples } : {}),
  });
}

function applyOutcome(stats, source, nowIso, event) {
  const errors = Array.isArray(event.errors) ? event.errors : [];
  if (event.bypassed) return recordBypassOutcome(stats, source, nowIso, event, errors);

  if (event.blocked) {
    if (source === 'hook') { stats.hookBlocked = (stats.hookBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'hookBlocked'); }
    else if (source === 'pre-edit') { stats.preEditBlocked = (stats.preEditBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'preEditBlocked'); }
    else if (source === 'commit-gate') { stats.commitGateBlocked = (stats.commitGateBlocked ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'commitGateBlocked'); }
    stats.lastBlockedAt = nowIso;
    stats.totalViolationsCaught = (stats.totalViolationsCaught ?? 0) + errors.length;
    bumpDailyBucket(stats, nowIso, 'violations', errors.length);
    const rules = tallyErrorsByRule(stats, errors, true);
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
    const rules = tallyErrorsByRule(stats, errors, false);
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
  if (event.approved) {
    stats.approvals = (stats.approvals ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'approvals');
    applyApprovalRuleCounts(stats, event);
    const kinds = Array.isArray(event.kinds) ? event.kinds.slice(0, 6) : [];
    const samples = Array.isArray(event.samples) ? event.samples.slice(0, 5) : [];
    const kindsNote = kinds.length > 0 ? ` (${kinds.join(', ')})` : '';
    appendRecent(stats, {
      at: nowIso, source, kind: 'approved',
      detail: `approved ${event.approved} baseline change(s)${kindsNote}`,
      ...(kinds.length > 0 ? { kinds } : {}),
      ...(samples.length > 0 ? { samples } : {}),
    });
    return;
  }
  if (source === 'hook') { stats.hookPass = (stats.hookPass ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'hookPass'); }
  else if (source === 'pre-edit') { stats.preEditAllow = (stats.preEditAllow ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'preEditAllow'); }
  else if (source === 'commit-gate') { stats.commitGatePass = (stats.commitGatePass ?? 0) + 1; bumpDailyBucket(stats, nowIso, 'commitGatePass'); }
  recordTightenDetails(stats, nowIso, source, event);
}

export function recordRunStats(root, event = {}) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const statsPath = path.join(gitDir, STATS_FILENAME);
  const nowIso = new Date().toISOString();
  const stats = readRepoStats(root) ?? createEmptyStats(nowIso);
  const source = event.source === 'cli'
    ? 'cli'
    : event.source === 'pre-edit'
      ? 'pre-edit'
      : event.source === 'commit-gate'
        ? 'commit-gate'
        : 'hook';
  const runKey = source === 'pre-edit' ? 'preEdit' : source === 'commit-gate' ? 'commitGate' : source;

  stats.lastRunAt = nowIso;
  stats.runs[runKey] = (stats.runs[runKey] ?? 0) + 1;
  if (event.seamCheck) {
    stats.seamChecks = (stats.seamChecks ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'seamChecks');
  }
  if (event.noUndefSkippedReason !== undefined) {
    stats.lastNoUndefSkippedReason = event.noUndefSkippedReason;
    if (event.noUndefSkippedReason === 'oxlint-missing' || event.noUndefSkippedReason === 'oxlint-error') {
      stats.noUndefSkippedCount = (stats.noUndefSkippedCount ?? 0) + 1;
      bumpDailyBucket(stats, nowIso, 'noUndefSkipped');
    }
  }
  if (event.baselineSnapshot && typeof event.baselineSnapshot === 'object') {
    if (!stats.baselineInitial || typeof stats.baselineInitial !== 'object') stats.baselineInitial = {};
    for (const [k, v] of Object.entries(event.baselineSnapshot)) {
      if (typeof v === 'number' && v > 0 && !(k in stats.baselineInitial)) {
        stats.baselineInitial[k] = v;
      }
    }
  }

  if (event.autoUpgraded) {
    stats.autoUpgrades = (stats.autoUpgrades ?? 0) + 1;
    appendRecent(stats, { at: nowIso, source, kind: 'upgraded', detail: 'auto-upgraded .ratchet.json rules' });
  }
  if (event.scanMs !== undefined) stats.lastScanMs = Math.round(Number(event.scanMs));
  applyOutcome(stats, source, nowIso, event);

  const lastRegMs = stats.lastRegistryAt ? Date.parse(stats.lastRegistryAt) : 0;
  const needsRegSync = !lastRegMs || (Date.now() - lastRegMs > REGISTRY_SYNC_INTERVAL_MS) ||
    (source !== 'pre-edit' && Boolean(event.blocked || event.approved || event.autoUpgraded || event.bypassed));
  if (needsRegSync && registerKnownRepo(root, nowIso, { homeDir: event.homeDir })) {
    stats.lastRegistryAt = nowIso;
  }

  try {
    const tmp = `${statsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, statsPath);
  } catch {
    /* fail-open on read-only or concurrent stats write */
  }
  return stats;
}

export function formatRepoStatsLines(stats) {
  if (!stats) {
    return ['  Local activity  : no runs recorded yet (tracking starts on next Stop-hook or check run)'];
  }
  const since = String(stats.since ?? '').slice(0, 10) || 'unknown';
  const preAllow = stats.preEditAllow ?? 0;
  const preBlocked = stats.preEditBlocked ?? 0;
  const preAsked = stats.preEditAsked ?? 0;
  const preTotal = Math.max(stats.runs?.preEdit ?? 0, preAllow + preBlocked + preAsked);
  const preNote = preTotal > 0 ? ` · ${preTotal} Pre-edit (${preAllow} allow, ${preBlocked} blocked, ${preAsked} ask)` : '';
  const hookBypassed = stats.hookBypassed ?? 0;
  const bypassPart = hookBypassed > 0 ? `, ${hookBypassed} bypassed` : '';
  const hookPart = `${stats.runs.hook ?? 0} Stop-hook (${stats.hookPass ?? 0} pass, ${stats.hookBlocked ?? 0} blocked${bypassPart})`;
  const cgTotal = Math.max(stats.runs?.commitGate ?? 0, (stats.commitGatePass ?? 0) + (stats.commitGateBlocked ?? 0));
  const cgNote = cgTotal > 0 ? ` · ${cgTotal} Commit-gate (${stats.commitGatePass ?? 0} pass, ${stats.commitGateBlocked ?? 0} blocked)` : '';
  const lines = [
    `[code-ratchet] Local activity (since ${since}):`,
    `  Runs            : ${hookPart}${cgNote}${preNote} · ${stats.runs.cli ?? 0} CLI`,
  ];
  const topRules = Object.entries(stats.byRule ?? {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  lines.push(
    `  Caught          : ${stats.totalViolationsCaught ?? 0} regression(s)${topRules ? ` (${topRules})` : ''}`
  );
  const hintNote = stats.surgicalHints ? ` · ${stats.surgicalHints} surgical hint(s)` : '';
  const approveNote = stats.approvals ? ` · ${stats.approvals} approval(s)` : '';
  const seamNote = stats.seamChecks ? ` · ${stats.seamChecks} seam-check(s)` : '';
  const oxSkipNote = stats.lastNoUndefSkippedReason === 'oxlint-missing' ? ' · oxlint missing' : '';
  const tightStr = `${stats.autoTightens ?? 0} auto-tighten(s) (${stats.baselinesTightened ?? 0} baselines lowered)`;
  lines.push(`  Auto-ratcheted  : ${tightStr} · ${stats.autoUpgrades ?? 0} auto-upgrade(s)${hintNote}${approveNote}${seamNote}${oxSkipNote}`);
  const recent = Array.isArray(stats.recent) ? stats.recent.slice(0, 4) : [];
  if (recent.length > 0) {
    lines.push('  Recent events   :');
    for (const item of recent) {
      const ts = String(item.at ?? '').replace('T', ' ').slice(0, 16);
      lines.push(`    - ${ts} [${item.source}] ${item.kind}: ${item.detail}`);
    }
  }
  return lines;
}
