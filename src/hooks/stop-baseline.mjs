import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CONFIG_NAME } from '../config-io.mjs';
import { hasExplicitCodeRatchetHome, isEphemeralTmpRepo, resolveCodeRatchetHomeDir } from '../env-paths.mjs';

const BASELINE_VERSION = 1;
const BASELINE_DIR_SEGMENTS = ['cache', 'stop-baselines'];
const BASELINE_TTL_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const TOUCHES_SUFFIX = '.touches.ndjson';
const TOUCHES_MAX_BYTES = 256 * 1024;
const HUMAN_ACTION_ERROR_RE = /^(?:\[[^\]]+\]\s+)?\[anti-gaming\](?:\s|$)/;
const ERROR_FILE_RE = /^\[[^\]]+\]\s+([^\s:]+):/;

function realpathSafe(target) {
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(target);
  } catch {
    return path.resolve(target);
  }
}

function shortHash(value, len = 16) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, len);
}

function toRelPosix(root, filePath) {
  const rel = path.isAbsolute(filePath)
    ? path.relative(root, filePath)
    : path.relative(root, path.resolve(root, filePath));
  return rel.split(path.sep).join('/').replace(/^\.\//, '');
}

/** Resolve snapshot and sidecar paths strictly inside code-ratchet's own cache directory (never inside target repos). */
function resolveStopBaselineKey(root, sessionId, options = {}) {
  if (!root || !sessionId) return null;
  if (!hasExplicitCodeRatchetHome(options.homeDir) && isEphemeralTmpRepo(root)) return null;
  const cacheDir = path.join(resolveCodeRatchetHomeDir(options.homeDir), ...BASELINE_DIR_SEGMENTS);
  const realRoot = realpathSafe(root);
  const sessionHash = shortHash(sessionId, 16);
  const baseName = `${shortHash(realRoot, 12)}_${sessionHash}`;
  return {
    cacheDir,
    realRoot,
    sessionHash,
    snapshotPath: path.join(cacheDir, `${baseName}.json`),
    touchesPath: path.join(cacheDir, `${baseName}${TOUCHES_SUFFIX}`),
  };
}

function unlinkFileSafe(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    /* fail-open cleanup race */
  }
}

function isFreshTimestamp(ts, now) {
  return Number.isFinite(now) && Number.isFinite(ts) && ts <= now + CLOCK_SKEW_MS && now - ts <= BASELINE_TTL_MS;
}

function appendLineNoFollow(filePath, line) {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    fs.writeFileSync(fd, line, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function computeRatchetConfigDigest(root) {
  const cfgPath = path.join(root, CONFIG_NAME);
  try {
    const raw = fs.readFileSync(cfgPath);
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  } catch {
    return null;
  }
}

function isHumanActionRequiredError(err) {
  return HUMAN_ACTION_ERROR_RE.test(String(err ?? '').trim());
}

/** Compute a stable fingerprint for a Stop-hook error message. */
function fingerprintStopIssue(err) {
  const normalized = String(err ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  return shortHash(normalized, 16);
}

function extractErrorRelFile(err) {
  const clean = String(err ?? '').trim().replace(/^\[[^\]]+\]\s+(?=\[)/, '');
  const m = clean.match(ERROR_FILE_RE);
  if (!m?.[1]) return null;
  return m[1].replace(/\\/g, '/').replace(/^\.\//, '');
}

function readSnapshotSafe(filePath, now, expectedRepo, expectedSessionHash) {
  if (!Number.isFinite(now)) return null;
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== BASELINE_VERSION) return null;
  if (!isFreshTimestamp(parsed.updatedAt, now)) {
    unlinkFileSafe(filePath);
    return null;
  }
  if (typeof parsed.repo !== 'string' || typeof parsed.sessionId !== 'string') return null;
  if (expectedRepo !== undefined && parsed.repo !== expectedRepo) return null;
  if (expectedSessionHash !== undefined && parsed.sessionId !== expectedSessionHash) return null;
  return {
    v: BASELINE_VERSION,
    repo: parsed.repo,
    sessionId: parsed.sessionId,
    source: parsed.source === 'session-start' || parsed.source === 'lazy-stop' ? parsed.source : 'pre-edit-only',
    createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : parsed.updatedAt,
    updatedAt: parsed.updatedAt,
    changedFiles: Array.isArray(parsed.changedFiles) ? parsed.changedFiles.filter(f => typeof f === 'string') : [],
    configDigest: typeof parsed.configDigest === 'string' ? parsed.configDigest : null,
    sessionTouchedFiles: Array.isArray(parsed.sessionTouchedFiles)
      ? parsed.sessionTouchedFiles.filter(f => typeof f === 'string')
      : [],
    baselineIssueFingerprints: Array.isArray(parsed.baselineIssueFingerprints)
      ? parsed.baselineIssueFingerprints.filter(f => typeof f === 'string')
      : [],
    notifiedHumanFingerprints: Array.isArray(parsed.notifiedHumanFingerprints)
      ? parsed.notifiedHumanFingerprints.filter(f => typeof f === 'string')
      : [],
  };
}

function readStopSessionTouches(filePath, now, expectedRepo, expectedSessionHash) {
  if (!Number.isFinite(now)) return [];
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile() || st.isSymbolicLink()) return [];
  if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs > BASELINE_TTL_MS || st.size > TOUCHES_MAX_BYTES) {
    unlinkFileSafe(filePath);
    return [];
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const files = new Set();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || parsed.v !== BASELINE_VERSION) continue;
    if (parsed.repo !== expectedRepo || parsed.sessionId !== expectedSessionHash) continue;
    if (!isFreshTimestamp(parsed.at, now) || !Array.isArray(parsed.files)) continue;
    for (const f of parsed.files) {
      if (typeof f === 'string' && f) files.add(f);
    }
  }
  return [...files].sort();
}

function mergeUniqueStrings(a, b) {
  const out = new Set();
  for (const item of a ?? []) {
    if (typeof item === 'string' && item) out.add(item);
  }
  for (const item of b ?? []) {
    if (typeof item === 'string' && item) out.add(item);
  }
  return [...out].sort();
}

function pruneExpiredBaselines(cacheDir, now) {
  if (!Number.isFinite(now)) return;
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const isSnapshot = ent.name.endsWith('.json');
    const isTouches = ent.name.endsWith(TOUCHES_SUFFIX);
    if (!isSnapshot && !isTouches) continue;
    const full = path.join(cacheDir, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const expired = !Number.isFinite(st.mtimeMs) || now - st.mtimeMs > BASELINE_TTL_MS;
      const oversize = isTouches && st.size > TOUCHES_MAX_BYTES;
      if (expired || oversize) {
        fs.rmSync(full, { force: true });
      }
    } catch {
      /* fail-open cleanup race */
    }
  }
}

function writeSnapshotAtomic(filePath, snapshot) {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    try {
      const existing = fs.lstatSync(filePath);
      if (!existing.isFile() || existing.isSymbolicLink()) return;
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneExpiredBaselines(dir, snapshot.updatedAt);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(snapshot)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch {
    /* fail-open on read-only cache dir */
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Record files edited via PreToolUse in this session (including .ratchet.json) via append-only NDJSON sidecar. */
export function recordStopSessionTouch(root, sessionId, filePaths, options = {}) {
  if (!root || !sessionId || !Array.isArray(filePaths) || filePaths.length === 0) return;
  const key = resolveStopBaselineKey(root, sessionId, options);
  if (!key) return;
  const rels = [...new Set(
    filePaths
      .map(p => toRelPosix(root, p))
      .filter(rel => rel && !rel.startsWith('..') && !path.isAbsolute(rel))
  )].sort();
  if (rels.length === 0) return;

  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) return;
  try {
    fs.mkdirSync(key.cacheDir, { recursive: true, mode: 0o700 });
    pruneExpiredBaselines(key.cacheDir, now);
    try {
      const st = fs.lstatSync(key.touchesPath);
      if (!st.isFile() || st.isSymbolicLink()) return;
      if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs > BASELINE_TTL_MS) {
        unlinkFileSafe(key.touchesPath);
      } else if (st.size >= TOUCHES_MAX_BYTES) {
        return;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }
    const record = {
      v: BASELINE_VERSION,
      repo: key.realRoot,
      sessionId: key.sessionHash,
      at: now,
      files: rels,
    };
    appendLineNoFollow(key.touchesPath, `${JSON.stringify(record)}\n`);
  } catch {
    /* fail-open on read-only cache dir or symlink race */
  }
}

/**
 * Capture an explicit SessionStart baseline snapshot: dirty files, .ratchet.json digest, and existing issue fingerprints.
 */
export function captureSessionStartBaseline(root, sessionId, changedRelSet, options = {}) {
  if (!root || !sessionId) return null;
  const key = resolveStopBaselineKey(root, sessionId, options);
  if (!key) return null;
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) return null;
  const existing = readSnapshotSafe(key.snapshotPath, now, key.realRoot, key.sessionHash);
  const sidecarTouches = readStopSessionTouches(key.touchesPath, now, key.realRoot, key.sessionHash);
  const sessionTouchedFiles = mergeUniqueStrings(existing?.sessionTouchedFiles, sidecarTouches);
  const changedFiles = changedRelSet ? [...changedRelSet].sort() : [];
  const configDigest = computeRatchetConfigDigest(root);
  let issueFingerprints = [];
  if (changedFiles.length > 0 && typeof options.runCheckFn === 'function') {
    try {
      const res = options.runCheckFn(root, {
        changedOnly: true,
        changedRelSet,
        isHook: true,
        skipWarnings: true,
      });
      if (res && !res.ok && !res.skipped && Array.isArray(res.errors)) {
        issueFingerprints = [...new Set(res.errors.map(fingerprintStopIssue))];
      }
    } catch {
      /* fail-open: never block SessionStart */
    }
  }
  const snapshot = {
    v: BASELINE_VERSION,
    repo: key.realRoot,
    sessionId: key.sessionHash,
    source: 'session-start',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    changedFiles,
    configDigest,
    sessionTouchedFiles,
    baselineIssueFingerprints: issueFingerprints,
    notifiedHumanFingerprints: existing?.notifiedHumanFingerprints ?? [],
  };
  writeSnapshotAtomic(key.snapshotPath, snapshot);
  return snapshot;
}

function buildLazyBaseline(root, sessionId, changedRelSet, currentErrors, existing, mergedTouches, now) {
  const touchedSet = new Set(mergedTouches);
  const hasPreEdit = touchedSet.size > 0;
  const changedList = changedRelSet ? [...changedRelSet] : [];
  const baselineFiles = new Set();
  for (const rel of changedList) {
    if (touchedSet.has(rel)) continue;
    if (hasPreEdit || rel === CONFIG_NAME) baselineFiles.add(rel);
  }
  const baselineFps = new Set();
  for (const err of currentErrors ?? []) {
    const errFile = extractErrorRelFile(err);
    const isUntouchedRatchet = errFile === CONFIG_NAME && !touchedSet.has(CONFIG_NAME);
    const isUntouchedDirty = Boolean(hasPreEdit && errFile && baselineFiles.has(errFile) && !touchedSet.has(errFile));
    if (isUntouchedRatchet || isUntouchedDirty) {
      baselineFps.add(fingerprintStopIssue(err));
    }
  }
  return {
    v: BASELINE_VERSION,
    repo: realpathSafe(root),
    sessionId: shortHash(sessionId, 16),
    source: 'lazy-stop',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    changedFiles: [...baselineFiles].sort(),
    configDigest: computeRatchetConfigDigest(root),
    sessionTouchedFiles: [...touchedSet].sort(),
    baselineIssueFingerprints: [...baselineFps],
    notifiedHumanFingerprints: existing?.notifiedHumanFingerprints ?? [],
  };
}

/**
 * Filter Stop-hook errors against the session baseline and once-per-session human-action reminders.
 * - Pre-existing baseline issues are never blocked.
 * - New ordinary issues always block until fixed.
 * - New human-action issues (anti-gaming) block/remind at most once per fingerprint per session.
 */
export function filterStopHookErrors(root, sessionId, changedRelSet, currentErrors, options = {}) {
  const errors = Array.isArray(currentErrors) ? currentErrors : [];
  if (!root || !sessionId) {
    return { blockingErrors: errors, suppressedBaseline: [], suppressedNotified: [], snapshot: null };
  }
  const key = resolveStopBaselineKey(root, sessionId, options);
  if (!key) {
    return { blockingErrors: errors, suppressedBaseline: [], suppressedNotified: [], snapshot: null };
  }
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) {
    return { blockingErrors: errors, suppressedBaseline: [], suppressedNotified: [], snapshot: null };
  }
  const existing = readSnapshotSafe(key.snapshotPath, now, key.realRoot, key.sessionHash);
  const sidecarTouches = readStopSessionTouches(key.touchesPath, now, key.realRoot, key.sessionHash);
  const mergedTouches = mergeUniqueStrings(existing?.sessionTouchedFiles, sidecarTouches);
  const needsInit = !existing || existing.source === 'pre-edit-only';
  const snapshot = needsInit
    ? buildLazyBaseline(root, sessionId, changedRelSet, errors, existing, mergedTouches, now)
    : { ...existing, sessionTouchedFiles: mergedTouches };

  if (errors.length === 0) {
    if (needsInit) writeSnapshotAtomic(key.snapshotPath, snapshot);
    return { blockingErrors: [], suppressedBaseline: [], suppressedNotified: [], snapshot };
  }

  const baselineSet = new Set(snapshot.baselineIssueFingerprints);
  const notifiedSet = new Set(snapshot.notifiedHumanFingerprints);
  const blockingErrors = [];
  const suppressedBaseline = [];
  const suppressedNotified = [];
  let notifiedChanged = false;

  for (const err of errors) {
    const fp = fingerprintStopIssue(err);
    if (baselineSet.has(fp)) {
      suppressedBaseline.push(err);
      continue;
    }
    if (isHumanActionRequiredError(err)) {
      if (notifiedSet.has(fp)) {
        suppressedNotified.push(err);
        continue;
      }
      notifiedSet.add(fp);
      notifiedChanged = true;
    }
    blockingErrors.push(err);
  }

  if (needsInit || notifiedChanged) {
    snapshot.notifiedHumanFingerprints = [...notifiedSet];
    snapshot.updatedAt = now;
    writeSnapshotAtomic(key.snapshotPath, snapshot);
  }

  return { blockingErrors, suppressedBaseline, suppressedNotified, snapshot };
}
