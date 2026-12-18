import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from '../env-paths.mjs';
import { collectCandidateDirs, findRatchetConfigDir } from './hook-paths.mjs';
import {
  PRE_INVOCATION_QUEUE_TTL_MS,
  SESSIONS_DIR,
  extractSessionId,
  isGitPreInvocationQueueFile,
  pruneStaleQueueFiles,
} from './sessions.mjs';

export const MAX_IMPACT_CONTEXT_CHARS = 800;

const QUEUE_VERSION = 1;
const QUEUE_FILENAME = '.code-ratchet-pre-invocation.ndjson';

function isArtifactQueueFile(name) {
  return name === QUEUE_FILENAME || (name.startsWith(`${QUEUE_FILENAME}.`) && name.endsWith('.claim'));
}

function isQueueClaimFile(name, queueFileName) {
  return name.startsWith(`${queueFileName}.`) && name.endsWith('.claim');
}

function hashSessionKey(sessionId) {
  return crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16);
}

function isNonSymlinkIfPresent(targetPath) {
  try {
    return !fs.lstatSync(targetPath).isSymbolicLink();
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function resolveArtifactQueuePath(payload) {
  const artDir = payload?.artifactDirectoryPath;
  if (typeof artDir !== 'string' || !artDir.trim() || !path.isAbsolute(artDir)) return null;
  const resolvedArt = path.resolve(artDir);
  const scratchDir = path.join(resolvedArt, 'scratch');
  if (!isNonSymlinkIfPresent(resolvedArt) || !isNonSymlinkIfPresent(scratchDir)) return null;
  return path.join(scratchDir, QUEUE_FILENAME);
}

function normalizeFallbackRoots(fallbackRoots) {
  const list = Array.isArray(fallbackRoots) ? fallbackRoots : [fallbackRoots];
  return [...new Set(list.filter(r => typeof r === 'string' && r.trim().length > 0).map(r => path.resolve(r)))];
}

function collectGitFallbackRoots(payload, fallbackRoots) {
  const explicit = normalizeFallbackRoots(fallbackRoots);
  const fromPayload = collectCandidateDirs(payload).map(findRatchetConfigDir).filter(Boolean);
  return [...new Set([...explicit, ...fromPayload])];
}

function resolveGitFallbackQueuePaths(payload, fallbackRoots) {
  const sessionId = extractSessionId(payload);
  if (!sessionId) return [];
  const fileName = `pre-invocation-${hashSessionKey(sessionId)}.ndjson`;
  const paths = [];
  const seenGitDirs = new Set();
  for (const root of collectGitFallbackRoots(payload, fallbackRoots)) {
    const gitDir = resolveGitDir(root);
    if (!gitDir || seenGitDirs.has(gitDir)) continue;
    seenGitDirs.add(gitDir);
    const sessionsDir = path.join(gitDir, SESSIONS_DIR);
    if (!isNonSymlinkIfPresent(sessionsDir)) continue;
    const queuePath = path.join(sessionsDir, fileName);
    if (!isNonSymlinkIfPresent(queuePath)) continue;
    paths.push(queuePath);
  }
  return paths;
}

function resolvePreInvocationQueuePaths(payload, fallbackRoots = null) {
  const artifactPath = resolveArtifactQueuePath(payload);
  if (artifactPath) return [artifactPath];
  return resolveGitFallbackQueuePaths(payload, fallbackRoots);
}

export function enqueuePreInvocationBrief(payload, fallbackRoots, text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const queuePath = resolvePreInvocationQueuePaths(payload, fallbackRoots)[0] ?? null;
  if (!queuePath) return false;
  if (!isNonSymlinkIfPresent(queuePath)) return false;

  const trimmed = text.trim();
  const bounded = trimmed.length <= MAX_IMPACT_CONTEXT_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_IMPACT_CONTEXT_CHARS - 3)}...`;
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const record = {
    v: QUEUE_VERSION,
    conversationId: extractSessionId(payload) ?? '',
    updatedAt: now,
    text: bounded,
  };

  try {
    const queueDir = path.dirname(queuePath);
    fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
    const baseName = path.basename(queuePath);
    const matcher = baseName === QUEUE_FILENAME ? isArtifactQueueFile : isGitPreInvocationQueueFile;
    pruneStaleQueueFiles(queueDir, matcher, now);
    fs.appendFileSync(queuePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function claimQueueFile(queuePath) {
  const claimPath = `${queuePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.claim`;
  try {
    fs.renameSync(queuePath, claimPath);
    return claimPath;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    return null;
  }
}

function appendClaimedBriefs(raw, sessionId, now, seen, texts) {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || parsed.v !== QUEUE_VERSION || typeof parsed.text !== 'string' || !parsed.text.trim()) continue;
    if (
      typeof parsed.updatedAt !== 'number' ||
      !Number.isFinite(parsed.updatedAt) ||
      now - parsed.updatedAt > PRE_INVOCATION_QUEUE_TTL_MS
    ) {
      continue;
    }
    if (sessionId && parsed.conversationId && parsed.conversationId !== sessionId) continue;
    if (seen.has(parsed.text)) continue;
    seen.add(parsed.text);
    texts.push(parsed.text);
  }
}

function consumePreInvocationBriefs(payload, options = {}) {
  const queuePaths = resolvePreInvocationQueuePaths(payload, options.fallbackRoot ?? null);
  if (queuePaths.length === 0) return '';
  const sessionId = extractSessionId(payload);
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const seen = new Set();
  const texts = [];
  for (const queuePath of queuePaths) {
    const baseName = path.basename(queuePath);
    pruneStaleQueueFiles(
      path.dirname(queuePath),
      name => isQueueClaimFile(name, baseName),
      now
    );
    if (!isNonSymlinkIfPresent(queuePath)) continue;
    const claimPath = claimQueueFile(queuePath);
    if (!claimPath) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(claimPath, 'utf8');
    } catch {
      continue;
    } finally {
      try {
        fs.rmSync(claimPath, { force: true });
      } catch {
        /* fail-open cleanup */
      }
    }
    appendClaimedBriefs(raw, sessionId, now, seen, texts);
  }
  if (texts.length === 0) return '';
  const combined = texts.join('\n\n');
  return combined.length <= MAX_IMPACT_CONTEXT_CHARS
    ? combined
    : `${combined.slice(0, MAX_IMPACT_CONTEXT_CHARS - 3)}...`;
}

export function evaluatePreInvocationResult(rawStdin, options = {}) {
  const allowEmpty = { stdout: '{}\n', stderr: '', exitCode: 0 };
  const trimmed = (rawStdin ?? '').trim();
  if (!trimmed) return allowEmpty;
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return allowEmpty;
  }
  if (!payload || typeof payload !== 'object') return allowEmpty;
  const text = consumePreInvocationBriefs(payload, options);
  if (!text) return allowEmpty;
  const out = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
  return { stdout: `${JSON.stringify(out)}\n`, stderr: '', exitCode: 0 };
}
