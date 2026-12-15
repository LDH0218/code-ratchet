import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STATS_FILENAME = 'code-ratchet.stats.json';
const KNOWN_REPOS_FILENAME = 'known-repos.json';
const INTERNAL_ERRORS_FILENAME = 'internal-errors.json';
const STATS_VERSION = 1;
const MAX_RECENT_EVENTS = 30;
const MAX_DAILY_DAYS = 14;
const MAX_GLOBAL_INTERNAL_ERRORS = 20;
const MAX_ERROR_SIGNATURE_CHARS = 160;
const REGISTRY_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const SKIP_REASONS = new Set([
  'session-skip', 'git-timeout', 'untrusted-extra', 'invalid-config',
  'oxlint-missing', 'oxlint-error', 'no-target-files',
]);
const HOOK_WHOLE_SKIP_REASONS = new Set(['session-skip', 'git-timeout', 'invalid-config']);

function isValidGitDir(dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    if (!fs.statSync(path.join(dirPath, 'HEAD')).isFile()) return false;
    try {
      if (fs.statSync(path.join(dirPath, 'objects')).isDirectory()) return true;
    } catch {
      /* fallback to commondir check for worktrees */
    }
    try {
      if (fs.statSync(path.join(dirPath, 'commondir')).isFile()) return true;
    } catch {
      /* neither objects nor commondir exists */
    }
    return false;
  } catch {
    return false;
  }
}

function writeJsonFileAtomic(targetPath, data, mode = 0o644) {
  const dir = path.dirname(targetPath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', mode);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, targetPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return isValidGitDir(dotGit) ? dotGit : null;
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const match = text.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        if (isValidGitDir(resolved)) return resolved;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function createEmptyStats(nowIso) {
  return {
    v: STATS_VERSION, since: nowIso, lastRunAt: nowIso, lastBlockedAt: null,
    runs: { hook: 0, preEdit: 0, commitGate: 0, cli: 0 },
    hookPass: 0, hookBlocked: 0, hookBypassed: 0, hookSkipped: 0,
    commitGatePass: 0, commitGateBlocked: 0, preEditAllow: 0, preEditBlocked: 0, preEditAsked: 0,
    approvals: 0, approvalsByRule: {}, onboardingApprovals: 0, onboardingByRule: {}, tightenedByRule: {}, baselineInitial: {},
    seamChecks: 0, noUndefSkippedCount: 0, lastNoUndefSkippedReason: null,
    internalErrors: 0, skipReasons: {}, maxHookMs: 0, slowHookCount: 0, maxPreEditMs: 0, slowPreEditCount: 0,
    totalViolationsCaught: 0, byRule: {}, autoTightens: 0, baselinesTightened: 0,
    autoUpgrades: 0, surgicalHints: 0, lastScanMs: null, lastRegistryAt: null, daily: {}, recent: [],
  };
}

function isEphemeralTmpRepo(root) {
  const norm = path.resolve(root);
  const tmp = path.resolve(os.tmpdir());
  const posixNorm = norm.split(path.sep).join('/');
  return norm === tmp || norm.startsWith(`${tmp}${path.sep}`) ||
    norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/') || norm.startsWith('/private/var/folders/') ||
    posixNorm.includes('/.gemini/antigravity/worktrees/');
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
    fs.mkdirSync(path.dirname(regPath), { recursive: true, mode: 0o700 });
    writeJsonFileAtomic(regPath, { v: STATS_VERSION, repos }, 0o600);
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

function bumpDailyBucket(stats, nowIso, field, delta = 1) {
  const bucket = ensureDailyBucket(stats, nowIso);
  bucket[field] = (bucket[field] ?? 0) + delta;
}

function setDailyMax(stats, nowIso, field, value) {
  const bucket = ensureDailyBucket(stats, nowIso);
  bucket[field] = Math.max(bucket[field] ?? 0, value);
}

function bumpDailySkipReason(stats, nowIso, reason) {
  const bucket = ensureDailyBucket(stats, nowIso);
  if (!bucket.skipReasons || typeof bucket.skipReasons !== 'object') bucket.skipReasons = {};
  bucket.skipReasons[reason] = (bucket.skipReasons[reason] ?? 0) + 1;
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
  docSyncPaths: 'doc-sync',
  docSyncScripts: 'doc-sync',
  docSyncHandoff: 'doc-sync',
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

function applyRuleCountList(stats, field, list) {
  if (!stats[field] || typeof stats[field] !== 'object') stats[field] = {};
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const rule = toCanonicalRule(item);
    stats[field][rule] = (stats[field][rule] ?? 0) + 1;
  }
}

function recordApprovalOutcome(stats, source, nowIso, event, isOnboarding) {
  if (isOnboarding) {
    stats.onboardingApprovals = (stats.onboardingApprovals ?? 0) + Number(event.onboarded);
    applyRuleCountList(stats, 'onboardingByRule', Array.isArray(event.onboardedRules) ? event.onboardedRules : event.kinds);
  } else {
    stats.approvals = (stats.approvals ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'approvals');
    applyRuleCountList(stats, 'approvalsByRule', Array.isArray(event.approvedRules) ? event.approvedRules : event.kinds);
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
    bypassed: true,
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

function sanitizeErrorText(raw) {
  let s = String(raw ?? '').split(/[\r\n]/)[0].replace(/\s+/g, ' ').trim();
  const home = os.homedir();
  if (home && home.length > 1) s = s.split(home).join('~');
  s = s.replace(/(?:\/(?:Users|home)\/[^/\\\s:'")]+|[A-Za-z]:\\Users\\[^/\\\s:'")]+)/gi, '~');
  s = s.replace(/file:\/\/[^\s:'")]+[/\\]([^/\\\s:'")]+)/g, '$1');
  s = s.replace(/(?:~|[A-Za-z]:)?(?:[/\\][^/\\\s:'")]+)+[/\\]([^/\\\s:'")]+)/g, '$1');
  return s || 'unknown error';
}

function extractStackLocation(error) {
  const stack = error && typeof error === 'object' && typeof error.stack === 'string' ? error.stack : '';
  if (!stack) return null;
  let fallback = null;
  for (const rawLine of stack.split('\n').slice(1)) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    const m = line.match(/([^/\\\s()]+):(\d+):(\d+)\)?$/);
    if (!m) continue;
    const loc = `${m[1]}:${m[2]}`;
    if (!line.includes('node:internal/') && !line.includes('internal/')) return loc;
    if (!fallback) fallback = loc;
  }
  return fallback;
}

function formatSanitizedErrorSignature(error) {
  const rawName = error && typeof error === 'object' && error.name ? String(error.name) : 'Error';
  const errName = rawName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 32) || 'Error';
  const rawMsg = error && typeof error === 'object' && error.message !== undefined ? error.message : (error ?? 'unknown error');
  const msg = sanitizeErrorText(rawMsg);
  const loc = extractStackLocation(error);
  const suffix = loc ? ` @ ${loc}` : '';
  const prefix = `${errName}: `;
  const maxMsgLen = MAX_ERROR_SIGNATURE_CHARS - prefix.length - suffix.length;
  if (maxMsgLen >= 8) {
    const clipped = msg.length > maxMsgLen ? `${msg.slice(0, maxMsgLen - 3)}...` : msg;
    return `${prefix}${clipped}${suffix}`;
  }
  return `${prefix}${msg}${suffix}`.slice(0, MAX_ERROR_SIGNATURE_CHARS);
}

function resolveInternalErrorsPath(homeDir) {
  return path.join(resolveCodeRatchetHomeDir(homeDir), INTERNAL_ERRORS_FILENAME);
}

/**
 * Read global fail-open internal error entries from `~/.code-ratchet/internal-errors.json`.
 */
export function readGlobalInternalErrors(options = {}) {
  const filePath = resolveInternalErrorsPath(options.homeDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rawList = Array.isArray(parsed?.entries) ? parsed.entries : (Array.isArray(parsed) ? parsed : []);
    const valid = rawList.filter(e => e && typeof e.at === 'string' && typeof e.detail === 'string');
    if (typeof options.maxAgeDays === 'number' && options.maxAgeDays >= 0) {
      const nowMs = typeof options.now === 'string' ? Date.parse(options.now) : (options.now ?? Date.now());
      const cutoffMs = options.maxAgeDays * 86400_000;
      return valid.filter(e => {
        const ts = Date.parse(e.at);
        return Number.isFinite(ts) && (nowMs - ts) <= cutoffMs;
      });
    }
    return valid;
  } catch {
    return [];
  }
}

/**
 * Record a sanitized fail-open internal error signature to repo stats or global crash blackbox.
 */
export function recordInternalError(rootOrNull, options = {}) {
  try {
    const nowIso = typeof options.now === 'string' ? options.now : new Date().toISOString();
    const source = typeof options.source === 'string' && options.source ? options.source : 'hook';
    const harness = typeof options.harness === 'string' && options.harness ? options.harness : null;
    const detail = formatSanitizedErrorSignature(options.error);
    const gitDir = rootOrNull ? resolveGitDir(rootOrNull) : null;
    if (gitDir) {
      const statsPath = path.join(gitDir, STATS_FILENAME);
      const stats = readRepoStats(rootOrNull) ?? createEmptyStats(nowIso);
      stats.lastRunAt = nowIso;
      stats.internalErrors = (stats.internalErrors ?? 0) + 1;
      bumpDailyBucket(stats, nowIso, 'internalErrors');
      appendRecent(stats, { at: nowIso, source, kind: 'internal-error', detail });
      writeJsonFileAtomic(statsPath, stats, 0o644);
      return { scope: 'repo', detail };
    }
    if (!hasExplicitCodeRatchetHome(options.homeDir) && isEphemeralTmpRepo(rootOrNull || process.cwd())) {
      return null;
    }
    const globalPath = resolveInternalErrorsPath(options.homeDir);
    fs.mkdirSync(path.dirname(globalPath), { recursive: true, mode: 0o700 });
    const existing = readGlobalInternalErrors({ homeDir: options.homeDir });
    const next = [{ at: nowIso, source, harness, detail }, ...existing].slice(0, MAX_GLOBAL_INTERNAL_ERRORS);
    writeJsonFileAtomic(globalPath, { v: STATS_VERSION, entries: next }, 0o600);
    return { scope: 'global', detail };
  } catch {
    /* fail-open: telemetry failure must never break host session */
    return null;
  }
}

function collectWhitelistedSkipReasons(event) {
  const out = new Set();
  if (typeof event.skipReason === 'string' && SKIP_REASONS.has(event.skipReason)) out.add(event.skipReason);
  if (Array.isArray(event.skipReasons)) {
    for (const r of event.skipReasons) {
      if (typeof r === 'string' && SKIP_REASONS.has(r)) out.add(r);
    }
  }
  if (typeof event.noUndefSkippedReason === 'string' && SKIP_REASONS.has(event.noUndefSkippedReason)) {
    out.add(event.noUndefSkippedReason);
  }
  return [...out];
}

function applyDurationMetrics(stats, source, nowIso, durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return;
  const ms = Math.round(durationMs);
  const cfg = source === 'hook'
    ? ['maxHookMs', 'slowHookCount', 3000]
    : source === 'pre-edit' ? ['maxPreEditMs', 'slowPreEditCount', 500] : null;
  if (!cfg) return;
  const [maxField, slowField, limit] = cfg;
  stats[maxField] = Math.max(stats[maxField] ?? 0, ms);
  setDailyMax(stats, nowIso, maxField, ms);
  if (ms > limit) {
    stats[slowField] = (stats[slowField] ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, slowField);
  }
}

export function recordRunStats(root, event = {}) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const statsPath = path.join(gitDir, STATS_FILENAME);
  const nowIso = typeof event.now === 'string' ? event.now : new Date().toISOString();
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
  if (event.noUndefSkippedReason !== undefined && event.noUndefSkippedReason !== 'no-target-files') {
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
  const skipReasons = collectWhitelistedSkipReasons(event);
  if (skipReasons.length > 0) {
    if (!stats.skipReasons || typeof stats.skipReasons !== 'object') stats.skipReasons = {};
    for (const r of skipReasons) {
      stats.skipReasons[r] = (stats.skipReasons[r] ?? 0) + 1;
      bumpDailySkipReason(stats, nowIso, r);
    }
  }
  applyDurationMetrics(stats, source, nowIso, event.durationMs);
  applyOutcome(stats, source, nowIso, event);

  const lastRegMs = stats.lastRegistryAt ? Date.parse(stats.lastRegistryAt) : 0;
  const needsRegSync = !lastRegMs || (Date.now() - lastRegMs > REGISTRY_SYNC_INTERVAL_MS) ||
    (source !== 'pre-edit' && Boolean(event.blocked || event.approved || event.onboarded || event.autoUpgraded || event.bypassed));
  if (needsRegSync && registerKnownRepo(root, nowIso, { homeDir: event.homeDir })) {
    stats.lastRegistryAt = nowIso;
  }

  try {
    writeJsonFileAtomic(statsPath, stats, 0o644);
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
