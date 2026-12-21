import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from '../env-paths.mjs';

export const SESSIONS_DIR = 'code-ratchet-sessions';
const RESERVED_SESSION_FILES = new Set(['cline-retries.json']);
const REMINDERS_FILENAME = 'code-ratchet-reminders.json';
const SESSION_VERSION = 1;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
export const PRE_INVOCATION_QUEUE_TTL_MS = DEFAULT_SESSION_TTL_MS;
const PRE_INVOCATION_CLAIM_TTL_MS = 5 * 60 * 1000;
const GIT_PRE_INVOCATION_FILE_RE = /^pre-invocation-[0-9a-f]+\.ndjson(?:\.\d+\.[0-9a-f]+\.claim)?$/;
const DEFAULT_REMINDER_TTL_MS = 6 * 60 * 60 * 1000;
const REMINDER_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_REMINDER_SESSIONS = 32;
const MAX_KEYS_PER_SESSION = 16;
const SESSION_COMPACT_BYTES = 32 * 1024;

export function extractSessionId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const raw =
    payload.conversationId ??
    payload.session_id ??
    payload.sessionId ??
    payload.conversation_id ??
    payload.thread_id ??
    payload.threadId ??
    payload.transcriptPath ??
    payload.transcript_path;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function hashSessionId(sessionId) {
  return crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16);
}

function toRelPosix(root, filePath) {
  const rel = path.isAbsolute(filePath)
    ? path.relative(root, filePath)
    : path.relative(root, path.resolve(root, filePath));
  return rel.split(path.sep).join('/');
}

function isValidSessionRecord(parsed) {
  return Boolean(
    parsed &&
    parsed.v === SESSION_VERSION &&
    typeof parsed.id === 'string' &&
    Array.isArray(parsed.touchedFiles)
  );
}

function readSessionFileSafe(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  let merged = null;
  const fileSet = new Set();
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isValidSessionRecord(parsed)) continue;
    if (!merged) {
      merged = { ...parsed };
    } else if (parsed.id === merged.id) {
      if (typeof parsed.updatedAt === 'number' && (typeof merged.updatedAt !== 'number' || parsed.updatedAt >= merged.updatedAt)) {
        merged.updatedAt = parsed.updatedAt;
        if (typeof parsed.pid === 'number') merged.pid = parsed.pid;
        if (typeof parsed.ownerPid === 'number') merged.ownerPid = parsed.ownerPid;
        else if (typeof parsed.ppid === 'number') merged.ppid = parsed.ppid;
      }
    } else {
      continue;
    }
    for (const f of parsed.touchedFiles) {
      if (typeof f === 'string' && f) fileSet.add(f);
    }
  }
  if (!merged) return null;
  merged.touchedFiles = [...fileSet].sort();
  return merged;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isSessionAlive(parsed) {
  const livePid = parsed.ownerPid ?? parsed.ppid;
  if (typeof livePid === 'number') {
    return isPidAlive(livePid);
  }
  return true;
}

function writeSessionAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(data)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch {
    /* fail-open on concurrent rename */
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function isGitPreInvocationQueueFile(name) {
  return GIT_PRE_INVOCATION_FILE_RE.test(name);
}

function pruneFileIfExpired(fullPath, now, maxAgeMs) {
  if (!Number.isFinite(now)) return;
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return;
  if (!Number.isFinite(stat.mtimeMs) || now - stat.mtimeMs <= maxAgeMs) return;
  try {
    fs.rmSync(fullPath, { force: true });
  } catch {
    /* ignore cleanup race */
  }
}

export function pruneStaleQueueFiles(dir, matcher, now, options = {}) {
  if (!Number.isFinite(now)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const queueTtlMs = options.queueTtlMs ?? PRE_INVOCATION_QUEUE_TTL_MS;
  const claimTtlMs = options.claimTtlMs ?? PRE_INVOCATION_CLAIM_TTL_MS;
  for (const entry of entries) {
    if (!entry.isFile() || !matcher(entry.name)) continue;
    const ttl = entry.name.endsWith('.claim') ? claimTtlMs : queueTtlMs;
    pruneFileIfExpired(path.join(dir, entry.name), now, ttl);
  }
}

function loadAndPruneSessions(sessionsDir, now, ttlMs) {
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(sessionsDir, entry.name);
    if (isGitPreInvocationQueueFile(entry.name)) {
      const maxAgeMs = entry.name.endsWith('.claim') ? PRE_INVOCATION_CLAIM_TTL_MS : ttlMs;
      pruneFileIfExpired(full, now, maxAgeMs);
      continue;
    }
    if (!entry.name.endsWith('.json') || RESERVED_SESSION_FILES.has(entry.name)) continue;
    const parsed = readSessionFileSafe(full);
    if (!parsed || typeof parsed.updatedAt !== 'number' || now - parsed.updatedAt > ttlMs || !isSessionAlive(parsed)) {
      try {
        fs.rmSync(full, { force: true });
      } catch {
        /* ignore cleanup race */
      }
      continue;
    }
    active.push(parsed);
  }
  return active;
}

export function recordSessionTouch(root, sessionId, filePaths, options = {}) {
  if (!sessionId || !Array.isArray(filePaths) || filePaths.length === 0) return;
  const gitDir = resolveGitDir(root);
  if (!gitDir) return;
  const rels = filePaths
    .map(p => toRelPosix(root, p))
    .filter(rel => rel && !rel.startsWith('..') && rel !== '.ratchet.json');
  if (rels.length === 0) return;

  const sessionsDir = path.join(gitDir, SESSIONS_DIR);
  const id = hashSessionId(sessionId);
  const filePath = path.join(sessionsDir, `${id}.json`);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;

  try {
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    loadAndPruneSessions(sessionsDir, now, ttlMs);
    const ownerPid = options.ownerPid ?? options.ppid;
    const record = {
      v: SESSION_VERSION,
      id,
      pid: process.pid,
      ...(typeof ownerPid === 'number' ? { ownerPid } : {}),
      updatedAt: now,
      touchedFiles: [...new Set(rels)].sort(),
    };
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      if (fs.statSync(filePath).size > SESSION_COMPACT_BYTES) {
        const compacted = readSessionFileSafe(filePath);
        if (compacted) writeSessionAtomic(filePath, compacted);
      }
    } catch {
      /* fail-open on concurrent compaction */
    }
  } catch {
    /* fail-open on read-only gitdir */
  }
}

export function resolveSessionHookScope(root, sessionId, gitChangedRelSet, options = {}) {
  if (!sessionId) {
    return { scopedChanged: gitChangedRelSet, hasOtherActiveSessions: false, skipCheck: false };
  }
  const gitDir = resolveGitDir(root);
  if (!gitDir) {
    return { scopedChanged: gitChangedRelSet, hasOtherActiveSessions: false, skipCheck: false };
  }
  const sessionsDir = path.join(gitDir, SESSIONS_DIR);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const active = loadAndPruneSessions(sessionsDir, now, ttlMs);
  if (active.length === 0) {
    return { scopedChanged: gitChangedRelSet, hasOtherActiveSessions: false, skipCheck: false };
  }

  const myId = hashSessionId(sessionId);
  const mySession = active.find(s => s.id === myId) ?? null;
  const otherActive = active.filter(s => {
    if (s.id === myId || s.touchedFiles.length === 0) return false;
    return gitChangedRelSet === null || s.touchedFiles.some(f => gitChangedRelSet.has(f));
  });
  if (otherActive.length === 0) {
    return { scopedChanged: gitChangedRelSet, hasOtherActiveSessions: false, skipCheck: false };
  }

  if (mySession) {
    const scopedChanged = new Set(mySession.touchedFiles.filter(f => gitChangedRelSet === null || gitChangedRelSet.has(f)));
    return {
      scopedChanged,
      hasOtherActiveSessions: true,
      skipCheck: scopedChanged.size === 0,
    };
  }

  if (gitChangedRelSet === null) {
    return { scopedChanged: null, hasOtherActiveSessions: true, skipCheck: false };
  }
  const otherTouched = new Set(otherActive.flatMap(s => s.touchedFiles));
  const unownedDirty = [...gitChangedRelSet].filter(f => !otherTouched.has(f));
  if (unownedDirty.length === 0) {
    return { scopedChanged: new Set(), hasOtherActiveSessions: true, skipCheck: true };
  }
  return { scopedChanged: new Set(unownedDirty), hasOtherActiveSessions: true, skipCheck: false };
}

function readPrunedReminders(filePath, now, ttlMs) {
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs < 0) return {};
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return {};
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const out = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (
        entry &&
        Number.isFinite(entry.updatedAt) &&
        entry.updatedAt <= now + REMINDER_CLOCK_SKEW_MS &&
        now - entry.updatedAt <= ttlMs &&
        Array.isArray(entry.keys)
      ) {
        out[id] = { updatedAt: entry.updatedAt, keys: entry.keys.filter(k => typeof k === 'string') };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function hasSessionReminderKey(root, sessionId, reminderKey, options = {}) {
  if (!sessionId || !reminderKey) return false;
  const gitDir = resolveGitDir(root);
  if (!gitDir) return false;
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_REMINDER_TTL_MS;
  const map = readPrunedReminders(path.join(gitDir, REMINDERS_FILENAME), now, ttlMs);
  const entry = map[hashSessionId(sessionId)];
  return Boolean(entry && entry.keys.includes(reminderKey));
}

export function recordSessionReminderKey(root, sessionId, reminderKey, options = {}) {
  if (!sessionId || !reminderKey) return;
  const gitDir = resolveGitDir(root);
  if (!gitDir) return;
  const filePath = path.join(gitDir, REMINDERS_FILENAME);
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_REMINDER_TTL_MS;
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs < 0) return;
  try {
    try {
      const existing = fs.lstatSync(filePath);
      if (!existing.isFile() || existing.isSymbolicLink()) return;
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }
    const map = readPrunedReminders(filePath, now, ttlMs);
    const id = hashSessionId(sessionId);
    const prev = map[id]?.keys ?? [];
    const nextKeys = [...prev.filter(k => k !== reminderKey), reminderKey].slice(-MAX_KEYS_PER_SESSION);
    map[id] = { updatedAt: now, keys: nextKeys };
    const prunedEntries = Object.entries(map)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_REMINDER_SESSIONS);
    writeSessionAtomic(filePath, Object.fromEntries(prunedEntries));
  } catch {
    /* fail-open on read-only gitdir */
  }
}
