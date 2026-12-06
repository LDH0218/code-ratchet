import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from './stats.mjs';

const SESSIONS_DIR = 'code-ratchet-sessions';
const SESSION_VERSION = 1;
const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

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

function writeSessionAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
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
    if (!parsed || typeof parsed.updatedAt !== 'number' || now - parsed.updatedAt > ttlMs) {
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
    fs.mkdirSync(sessionsDir, { recursive: true });
    loadAndPruneSessions(sessionsDir, now, ttlMs);
    const existing = readSessionFileSafe(filePath);
    const merged = [...new Set([...(existing?.touchedFiles ?? []), ...rels])].sort();
    writeSessionAtomic(filePath, {
      v: SESSION_VERSION,
      id,
      pid: process.pid,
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

  const myTouched = Array.isArray(mySession?.touchedFiles) ? mySession.touchedFiles : [];
  const scopedChanged = new Set(myTouched.filter(f => gitChangedRelSet === null || gitChangedRelSet.has(f)));
  return {
    scopedChanged,
    hasOtherActiveSessions: true,
    skipCheck: scopedChanged.size === 0,
  };
}
