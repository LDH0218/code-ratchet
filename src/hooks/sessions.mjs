import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from '../telemetry/stats.mjs';

const SESSIONS_DIR = 'code-ratchet-sessions';
const SESSION_VERSION = 1;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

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

function readSessionFileSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed?.v === SESSION_VERSION && typeof parsed.id === 'string' && Array.isArray(parsed.touchedFiles)) {
      return parsed;
    }
  } catch {
    /* ignore corrupt or concurrent session file */
  }
  return null;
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

function loadAndPruneSessions(sessionsDir, now, ttlMs) {
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const active = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = path.join(sessionsDir, entry.name);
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
    const existing = readSessionFileSafe(filePath);
    const merged = [...new Set([...(existing?.touchedFiles ?? []), ...rels])].sort();
    const ownerPid = options.ownerPid ?? options.ppid;
    writeSessionAtomic(filePath, {
      v: SESSION_VERSION,
      id,
      pid: process.pid,
      ...(typeof ownerPid === 'number' ? { ownerPid } : {}),
      updatedAt: now,
      touchedFiles: merged,
    });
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
