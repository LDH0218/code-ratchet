import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from '../env-paths.mjs';
import { collectCandidateDirs, findRatchetConfigDir } from './hook-paths.mjs';
import { extractSessionId } from './sessions.mjs';

export const MAX_IMPACT_CONTEXT_CHARS = 800;

const QUEUE_VERSION = 1;
const QUEUE_FILENAME = '.code-ratchet-pre-invocation.ndjson';
const SESSIONS_DIR = 'code-ratchet-sessions';
const QUEUE_TTL_MS = 30 * 60 * 1000;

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

function resolveGitFallbackQueuePath(payload, fallbackRoot) {
  const sessionId = extractSessionId(payload);
  if (!sessionId) return null;
  const roots = fallbackRoot ? [fallbackRoot] : collectCandidateDirs(payload).map(findRatchetConfigDir).filter(Boolean);
  for (const root of roots) {
    const gitDir = resolveGitDir(root);
    if (!gitDir) continue;
    const sessionsDir = path.join(gitDir, SESSIONS_DIR);
    if (!isNonSymlinkIfPresent(sessionsDir)) continue;
    return path.join(sessionsDir, `pre-invocation-${hashSessionKey(sessionId)}.ndjson`);
  }
  return null;
}

function resolvePreInvocationQueuePath(payload, fallbackRoot = null) {
  const artifactPath = resolveArtifactQueuePath(payload);
  if (artifactPath) return artifactPath;
  return resolveGitFallbackQueuePath(payload, fallbackRoot);
}

export function enqueuePreInvocationBrief(payload, fallbackRoot, text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const queuePath = resolvePreInvocationQueuePath(payload, fallbackRoot);
  if (!queuePath) return false;
  if (!isNonSymlinkIfPresent(queuePath)) return false;

  const trimmed = text.trim();
  const bounded = trimmed.length <= MAX_IMPACT_CONTEXT_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_IMPACT_CONTEXT_CHARS - 3)}...`;
  const record = {
    v: QUEUE_VERSION,
    conversationId: extractSessionId(payload) ?? '',
    updatedAt: options.now ?? Date.now(),
    text: bounded,
  };

  try {
    fs.mkdirSync(path.dirname(queuePath), { recursive: true, mode: 0o700 });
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

function parseClaimedBriefs(raw, sessionId, now) {
  const seen = new Set();
  const texts = [];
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
    if (typeof parsed.updatedAt === 'number' && now - parsed.updatedAt > QUEUE_TTL_MS) continue;
    if (sessionId && parsed.conversationId && parsed.conversationId !== sessionId) continue;
    if (seen.has(parsed.text)) continue;
    seen.add(parsed.text);
    texts.push(parsed.text);
  }
  if (texts.length === 0) return '';
  const combined = texts.join('\n\n');
  return combined.length <= MAX_IMPACT_CONTEXT_CHARS
    ? combined
    : `${combined.slice(0, MAX_IMPACT_CONTEXT_CHARS - 3)}...`;
}

function consumePreInvocationBriefs(payload, options = {}) {
  const queuePath = resolvePreInvocationQueuePath(payload, options.fallbackRoot ?? null);
  if (!queuePath || !isNonSymlinkIfPresent(queuePath)) return '';
  const claimPath = claimQueueFile(queuePath);
  if (!claimPath) return '';
  let raw = '';
  try {
    raw = fs.readFileSync(claimPath, 'utf8');
  } catch {
    return '';
  } finally {
    try {
      fs.rmSync(claimPath, { force: true });
    } catch {
      /* fail-open cleanup */
    }
  }
  return parseClaimedBriefs(raw, extractSessionId(payload), options.now ?? Date.now());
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
