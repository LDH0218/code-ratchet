import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendRecent, applyOutcome, bumpDailyBucket, bumpDailySkipReason, setDailyMax,
} from './stats-outcomes.mjs';
import {
  applyCausalTelemetry, createEmptyCausalStats, summarizeCausalTelemetry,
} from './stats-causal.mjs';
import { hasExplicitCodeRatchetHome, isEphemeralTmpRepo, resolveCodeRatchetHomeDir, resolveGitDir } from '../env-paths.mjs';

const STATS_FILENAME = 'code-ratchet.stats.json';
const KNOWN_REPOS_FILENAME = 'known-repos.json';
const INTERNAL_ERRORS_FILENAME = 'internal-errors.json';
const STATS_VERSION = 1;
const MAX_GLOBAL_INTERNAL_ERRORS = 20;
const MAX_ERROR_SIGNATURE_CHARS = 160;
const REGISTRY_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const SKIP_REASONS = new Set([
  'session-skip', 'git-timeout', 'untrusted-extra', 'invalid-config',
  'oxlint-missing', 'oxlint-error', 'no-target-files',
]);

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

function createEmptyStats(nowIso) {
  return {
    v: STATS_VERSION, since: nowIso, lastRunAt: nowIso, lastBlockedAt: null,
    runs: { hook: 0, preEdit: 0, commitGate: 0, cli: 0 },
    hookPass: 0, hookBlocked: 0, hookBypassed: 0, hookSkipped: 0,
    commitGatePass: 0, commitGateBlocked: 0, preEditAllow: 0, preEditBlocked: 0, preEditAsked: 0,
    approvals: 0, approvalsByRule: {}, onboardingApprovals: 0, onboardingByRule: {}, tightenedByRule: {}, baselineInitial: {},
    docSyncReminders: 0, docSyncRefReminders: 0, parityReminders: 0, noUndefSkippedCount: 0, lastNoUndefSkippedReason: null,
    internalErrors: 0, skipReasons: {}, maxHookMs: 0, slowHookCount: 0,
    maxPreEditMs: 0, slowPreEditCount: 0, maxShellCommitMs: 0, slowShellCommitCount: 0,
    totalViolationsCaught: 0, byRule: {}, autoTightens: 0, baselinesTightened: 0,
    autoUpgrades: 0, surgicalHints: 0, lastScanMs: null, lastRegistryAt: null, daily: {}, recent: [],
    ...createEmptyCausalStats(),
  };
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

function sanitizeErrorText(raw) {
  let s = String(raw ?? '').split(/[\r\n]/)[0].replace(/\s+/g, ' ').trim();
  const home = os.homedir();
  if (home && home.length > 1) s = s.split(home).join('~');
  s = s.replace(/(?:\/(?:Users|home)\/[^/\\\s:'")`\]>}]+|[A-Za-z]:[/\\]Users[/\\][^/\\\s:'")`\]>}]+)/gi, '~');
  s = s.replace(/file:\/\/[^\s:'")`\]>}]+[/\\]([^/\\\s:'")`\]>}]+)/g, '$1');
  s = s.replace(/(?<=^|[\s:'"(=,;`\[<{])(?:~|[A-Za-z]:)?(?:[/\\][^/\\\s:'")`\]>}]+)+[/\\]([^/\\\s:'")`\]>}]+)/g, '$1');
  return s || 'unknown error';
}

function extractStackLocation(error) {
  const stack = error && typeof error === 'object' && typeof error.stack === 'string' ? error.stack : '';
  if (!stack) return null;
  let fallback = null;
  for (const rawLine of stack.split('\n').slice(1)) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    const isInternal = line.includes('node:internal/') || line.includes('internal/');
    if (!isInternal) {
      const m = line.match(/([^/\\\s()]+):(\d+):(\d+)\)?$/);
      if (m) return `${m[1]}:${m[2]}`;
      continue;
    }
    if (!fallback) {
      const im = line.match(/((?:node:)?internal\/[^\s():]+):(\d+):(\d+)\)?$/);
      if (im) fallback = `${im[1]}:${im[2]}`;
    }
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

function applyDurationMetrics(stats, source, nowIso, durationMs, durationKind) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return;
  const ms = Math.round(durationMs);
  const bucket = durationKind ?? source;
  const cfg = bucket === 'hook'
    ? ['maxHookMs', 'slowHookCount', 3000]
    : bucket === 'shell-commit'
      ? ['maxShellCommitMs', 'slowShellCommitCount', 3000]
      : bucket === 'pre-edit' ? ['maxPreEditMs', 'slowPreEditCount', 500] : null;
  if (!cfg) return;
  const [maxField, slowField, limit] = cfg;
  stats[maxField] = Math.max(stats[maxField] ?? 0, ms);
  setDailyMax(stats, nowIso, maxField, ms);
  if (ms > limit) {
    stats[slowField] = (stats[slowField] ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, slowField);
  }
}

function applyRunSignalCounters(stats, nowIso, event) {
  if (event.docSyncReminder) {
    stats.docSyncReminders = (stats.docSyncReminders ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'docSyncReminders');
    if (event.docSyncReminder === 'ref') {
      stats.docSyncRefReminders = (stats.docSyncRefReminders ?? 0) + 1;
      bumpDailyBucket(stats, nowIso, 'docSyncRefReminders');
    }
  }
  if (event.parityReminder) {
    stats.parityReminders = (stats.parityReminders ?? 0) + 1;
    bumpDailyBucket(stats, nowIso, 'parityReminders');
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
  const skipReasons = collectWhitelistedSkipReasons(event);
  if (skipReasons.length > 0) {
    if (!stats.skipReasons || typeof stats.skipReasons !== 'object') stats.skipReasons = {};
    for (const r of skipReasons) {
      stats.skipReasons[r] = (stats.skipReasons[r] ?? 0) + 1;
      bumpDailySkipReason(stats, nowIso, r);
    }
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
  applyRunSignalCounters(stats, nowIso, event);

  if (event.autoUpgraded) {
    stats.autoUpgrades = (stats.autoUpgrades ?? 0) + 1;
    appendRecent(stats, { at: nowIso, source, kind: 'upgraded', detail: 'auto-upgraded .ratchet.json rules' });
  }
  if (event.scanMs !== undefined) stats.lastScanMs = Math.round(Number(event.scanMs));
  applyDurationMetrics(stats, source, nowIso, event.durationMs, event.durationKind);
  const { inferredBypassRules } = applyCausalTelemetry({ root, stats, source, nowIso, event });
  const outcomeEvent = inferredBypassRules.length > 0 ? { ...event, inferredBypassRules } : event;
  applyOutcome(stats, source, nowIso, outcomeEvent);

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

function formatCausalSummaryLine(stats) {
  const causal = summarizeCausalTelemetry(stats);
  const parts = [];
  const bypEntries = Object.entries(causal.bypassedByRule).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (bypEntries.length > 0) {
    parts.push(`bypassed=[${bypEntries.slice(0, 3).map(([k, v]) => `${k}:${v}`).join(', ')}]`);
  }
  const retryEntries = Object.entries(causal.avgRetriesToResolveByRule)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (retryEntries.length > 0) {
    parts.push(`avgRetries=[${retryEntries.slice(0, 3).map(([k, v]) => `${k}:${v}`).join(', ')}]`);
  }
  const remParts = [];
  for (const [label, key] of [['docSync', 'docSync'], ['parity', 'parity'], ['surgical', 'surgicalHint']]) {
    const r = causal.reminderAdoption[key];
    if (r && (r.adopted + r.ignored) > 0) remParts.push(`${label}=${r.adoptionPct}%(${r.adopted}/${r.adopted + r.ignored})`);
  }
  if (remParts.length > 0) parts.push(`adopt=[${remParts.join(', ')}]`);
  const ask = causal.preEditAskResolution;
  if (ask.allowed + ask.denied > 0) {
    parts.push(`askAllow=${ask.allowPct}%(${ask.allowed}/${ask.allowed + ask.denied})`);
  }
  return parts.length > 0 ? `  Causal metrics  : ${parts.join(' · ')}` : null;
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
  const docRemNote = stats.docSyncReminders
    ? ` · ${stats.docSyncReminders} doc-sync reminder(s)` +
      `${stats.docSyncRefReminders ? ` (${stats.docSyncRefReminders} ref)` : ''}`
    : '';
  const oxSkipNote = stats.lastNoUndefSkippedReason === 'oxlint-missing' ? ' · oxlint missing' : '';
  const tightStr = `${stats.autoTightens ?? 0} auto-tighten(s) (${stats.baselinesTightened ?? 0} baselines lowered)`;
  lines.push(
    `  Auto-ratcheted  : ${tightStr} · ${stats.autoUpgrades ?? 0} auto-upgrade(s)` +
      `${hintNote}${approveNote}${docRemNote}${oxSkipNote}`
  );
  const causalLine = formatCausalSummaryLine(stats);
  if (causalLine) lines.push(causalLine);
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
