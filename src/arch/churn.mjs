import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SIZE_EXCLUDES, defaultCapForFile, isInRoots, isSizeExemptPath, isTestFilePath,
} from '../rules.mjs';

const DEFAULT_MAX_COMMITS = 120;
const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_MIN_TOUCHES = 5;
const DEFAULT_MIN_FIXES = 3;
const DEFAULT_MAX_ITEMS = 5;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_LOG_TIMEOUT_MS = 10_000;
const SECONDS_PER_DAY = 86400;

const FIX_SUBJECT_RE = /^(?:fix|bugfix|hotfix|harden)(?:\([^)]*\))?!?:\s+/i;
const CODE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.rs', '.go', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
  '.vue', '.svelte',
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isChurnCandidate(rel, config) {
  const ext = path.posix.extname(rel).toLowerCase();
  if (!CODE_EXTS.has(ext)) return false;
  if (isTestFilePath(rel)) return false;
  if (isSizeExemptPath(rel, config?.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES)) return false;
  if (config?.roots?.length > 0 && !isInRoots(rel, config.roots)) return false;
  return true;
}

function parseNumstatTokens(tokens) {
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    let filePath = parts[2];
    if (filePath === '') {
      const oldPath = tokens[++i];
      const newPath = tokens[++i];
      filePath = newPath || oldPath || '';
    }
    const norm = toPosix(filePath.trim()).replace(/^\.\//, '');
    if (norm) files.push({ file: norm, add, del });
  }
  return files;
}

function parseChurnLog(raw) {
  const commits = [];
  if (!raw) return commits;
  for (const record of raw.split('\x1e')) {
    if (!record) continue;
    const nulParts = record.split('\0');
    const header = nulParts[0] ?? '';
    const firstNl = header.indexOf('\n');
    const headerLine = firstNl === -1 ? header : header.slice(0, firstNl);
    const tabs = headerLine.split('\t');
    if (tabs.length < 3) continue;
    const hash = tabs[0].trim();
    const ts = Number.parseInt(tabs[1], 10);
    const subject = tabs.slice(2).join('\t').trim();
    if (!hash || !Number.isFinite(ts)) continue;
    const firstNumstat = firstNl === -1 ? '' : header.slice(firstNl + 1);
    const files = parseNumstatTokens([firstNumstat, ...nulParts.slice(1)]);
    commits.push({ hash, ts, subject, isFix: FIX_SUBJECT_RE.test(subject), files });
  }
  return commits;
}

function countFileLinesSafe(root, rel) {
  try {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    return content ? content.split('\n').length : 0;
  } catch {
    return null;
  }
}

function readChurnCommits(root, maxCommits, timeoutMs = GIT_LOG_TIMEOUT_MS) {
  const res = spawnSync(
    'git',
    ['log', '-n', String(maxCommits), '--no-merges', '--numstat', '-z', '--format=%x1e%H%x09%ct%x09%s'],
    { cwd: root, encoding: 'utf8', maxBuffer: DEFAULT_MAX_BUFFER, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  if (res.error) {
    if (res.error.code === 'ETIMEDOUT') return { commits: null, skippedReason: 'timeout' };
    if (res.error.code === 'ENOBUFS') return { commits: null, skippedReason: 'max-buffer' };
    return { commits: null, skippedReason: 'not-git' };
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr ?? '');
    if (/does not have any commits yet/i.test(stderr)) return { commits: null, skippedReason: 'empty-history' };
    if (/not a git repository/i.test(stderr)) return { commits: null, skippedReason: 'not-git' };
    return { commits: null, skippedReason: 'git-error' };
  }
  if (!res.stdout) return { commits: null, skippedReason: 'empty-history' };
  return { commits: parseChurnLog(res.stdout), skippedReason: null };
}

function recordCommitFileHit(stats, commit, hit) {
  let entry = stats.get(hit.file);
  if (!entry) {
    entry = { file: hit.file, touchCount: 0, fixCount: 0, lineChurn: 0, lastTouchAt: commit.ts, samples: [] };
    stats.set(hit.file, entry);
  }
  entry.touchCount++;
  if (commit.isFix) entry.fixCount++;
  entry.lineChurn += hit.add + hit.del;
  if (commit.ts > entry.lastTouchAt) entry.lastTouchAt = commit.ts;
  if (entry.samples.length < 2 && commit.subject) entry.samples.push(commit.subject.slice(0, 80));
}

function aggregateChurnStats(commits, config) {
  const stats = new Map();
  for (const commit of commits) {
    for (const hit of commit.files) {
      if (isChurnCandidate(hit.file, config)) recordCommitFileHit(stats, commit, hit);
    }
  }
  return stats;
}

function scoreHotspot(root, entry, config, minTouches, minFixes) {
  if (entry.touchCount < minTouches && entry.fixCount < minFixes) return null;
  const lines = countFileLinesSafe(root, entry.file);
  if (lines === null) return null;
  const cap = config?.fileSize?.maxLines?.[entry.file] ?? defaultCapForFile(entry.file, config?.fileSize);
  const linePct = cap > 0 ? Math.round((lines / cap) * 100) : 0;
  const fixRatio = entry.touchCount > 0 ? Number((entry.fixCount / entry.touchCount).toFixed(2)) : 0;
  if (linePct < 75 && fixRatio < 0.5) return null;
  const sizeBoost = linePct >= 85 ? 4 : (linePct >= 75 ? 2 : 0);
  return { ...entry, fixRatio, lines, cap, linePct, score: entry.fixCount * 3 + entry.touchCount + sizeBoost };
}

/**
 * Analyze recent git commit churn intersected with file-size ceiling pressure.
 * Read-only diagnostic for `code-ratchet audit` / `--brief` and non-blocking
 * `commit-gate` `[refactor-hint]` warnings — never called in Stop Hook.
 */
export function analyzeChurnHotspots(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS;
  const minTouches = options.minTouches ?? DEFAULT_MIN_TOUCHES;
  const minFixes = options.minFixes ?? DEFAULT_MIN_FIXES;
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  const config = options.config ?? null;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const cutoffSec = windowDays > 0 ? nowSec - windowDays * SECONDS_PER_DAY : 0;

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : GIT_LOG_TIMEOUT_MS;

  const { commits, skippedReason } = readChurnCommits(resolvedRoot, maxCommits, timeoutMs);
  if (!commits) return { commitsScanned: 0, windowDays, hotspots: [], skippedReason };
  if (commits.length <= 2) return { commitsScanned: commits.length, windowDays, hotspots: [], skippedReason: 'too-few-commits' };

  const recentCommits = commits.filter((c, idx) => {
    if (cutoffSec > 0 && c.ts < cutoffSec) return false;
    return !(idx === commits.length - 1 && commits.length < maxCommits);
  });

  const stats = aggregateChurnStats(recentCommits, config);
  const hotspots = [];
  for (const entry of stats.values()) {
    const scored = scoreHotspot(resolvedRoot, entry, config, minTouches, minFixes);
    if (scored) hotspots.push(scored);
  }
  hotspots.sort((a, b) => b.score - a.score || b.fixCount - a.fixCount || a.file.localeCompare(b.file));
  return { commitsScanned: recentCommits.length, windowDays, hotspots: hotspots.slice(0, maxItems), skippedReason: null };
}
