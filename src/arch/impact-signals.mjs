import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveGitDir } from '../env-paths.mjs';

const IMPACT_CACHE_FILENAME = 'code-ratchet.impact.cache.json';
const IMPACT_CACHE_VERSION = 1;
const DEFAULT_COCHANGE_COMMITS = 150;
const DEFAULT_COCHANGE_MAX_FILES = 12;
const COCHANGE_MIN_COUNT = 2;
const COCHANGE_MIN_RATIO = 0.45;
const GIT_TIMEOUT_MS = 4000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_MEM_CACHE = 16;

const GENERIC_DIRS = new Set([
  '.', '', 'src', 'lib', 'app', 'bin', 'test', 'tests', '__tests__',
  'scripts', 'packages', 'apps', 'crates', 'internal', 'pkg', 'cmd',
]);
export const GENERIC_STEMS = new Set([
  'index', 'main', 'mod', 'lib', 'app', 'types', 'utils', 'util',
  'helper', 'helpers', 'common', 'shared', 'config', 'constants', 'init', '__init__',
]);

const memReviewCache = new Map();

export function memoPut(map, key, value) {
  if (map.size >= MAX_MEM_CACHE) map.delete(map.keys().next().value);
  map.set(key, value);
}

export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

export function readTextCapped(absPath, maxBytes) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return { text: fs.readFileSync(absPath, 'utf8'), mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function readImpactCoChangeCache(cachePath, head, maxCommits, maxFiles) {
  if (!cachePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (
      parsed?.v === IMPACT_CACHE_VERSION &&
      parsed.head === head &&
      parsed.maxCommits === maxCommits &&
      parsed.maxFiles === maxFiles &&
      Array.isArray(parsed.commits)
    ) {
      return parsed.commits;
    }
    return null;
  } catch {
    return null;
  }
}

function writeImpactCoChangeCache(cachePath, head, maxCommits, maxFiles, commits) {
  if (!cachePath) return;
  const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      JSON.stringify({ v: IMPACT_CACHE_VERSION, head, maxCommits, maxFiles, commits }),
      'utf8'
    );
    fs.renameSync(tmp, cachePath);
  } catch {
    /* ignore read-only .git cache write failure */
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup failure */ }
  }
}

function loadRecentGitCommits(resolvedRoot, maxCommits, maxFiles) {
  const gitDir = resolveGitDir(resolvedRoot);
  if (!gitDir) return [];
  let head;
  try {
    head = execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: resolvedRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, encoding: 'utf8',
    }).trim();
  } catch {
    return [];
  }
  if (!head) return [];

  const cachePath = path.join(gitDir, IMPACT_CACHE_FILENAME);
  const cached = readImpactCoChangeCache(cachePath, head, maxCommits, maxFiles);
  if (cached) return cached;

  let rawOut;
  try {
    rawOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'log', '--no-merges', '-n', String(maxCommits), '--name-only', '--pretty=format:%x1e%H'],
      { cwd: resolvedRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8' }
    );
  } catch {
    return [];
  }

  const commits = [];
  for (const chunk of rawOut.split('\x1e')) {
    if (!chunk.trim()) continue;
    const lines = chunk.split(/\r?\n/);
    const fileSet = new Set();
    for (let i = 1; i < lines.length; i++) {
      const f = toPosix(lines[i].trim()).replace(/^\.\//, '');
      if (f) fileSet.add(f);
    }
    if (fileSet.size >= 2 && fileSet.size <= maxFiles) {
      commits.push([...fileSet]);
    }
  }
  writeImpactCoChangeCache(cachePath, head, maxCommits, maxFiles, commits);
  return commits;
}

function countTargetCoChanges(commits, target, targetSet) {
  let targetCommits = 0;
  const coCounts = new Map();
  for (const files of commits) {
    if (!files.includes(target)) continue;
    targetCommits += 1;
    for (const other of files) {
      if (other !== target && !targetSet.has(other)) {
        coCounts.set(other, (coCounts.get(other) ?? 0) + 1);
      }
    }
  }
  return { targetCommits, coCounts };
}

function mergeCoChangeEntry(bestByFile, entry, target) {
  const prev = bestByFile.get(entry.file);
  if (!prev) {
    bestByFile.set(entry.file, { ...entry, withTargets: [target] });
    return;
  }
  if (!prev.withTargets.includes(target)) prev.withTargets.push(target);
  if (entry.ratio > prev.ratio || (entry.ratio === prev.ratio && entry.coCount > prev.coCount)) {
    prev.coCount = entry.coCount;
    prev.targetCommits = entry.targetCommits;
    prev.ratio = entry.ratio;
  }
}

export function computeCoChangeSiblings(resolvedRoot, targets, options = {}) {
  const maxCommits = options.coChangeCommits ?? DEFAULT_COCHANGE_COMMITS;
  const maxFiles = options.coChangeMaxFiles ?? DEFAULT_COCHANGE_MAX_FILES;
  const commits = loadRecentGitCommits(resolvedRoot, maxCommits, maxFiles);
  if (commits.length === 0) return [];

  const targetSet = new Set(targets);
  const bestByFile = new Map();
  for (const target of targets) {
    const { targetCommits, coCounts } = countTargetCoChanges(commits, target, targetSet);
    if (targetCommits < COCHANGE_MIN_COUNT) continue;
    for (const [other, coCount] of coCounts) {
      const ratio = coCount / targetCommits;
      if (coCount < COCHANGE_MIN_COUNT || ratio < COCHANGE_MIN_RATIO) continue;
      if (!options.includeDeleted && !fs.existsSync(path.join(resolvedRoot, other))) continue;
      const rounded = Math.round(ratio * 100) / 100;
      mergeCoChangeEntry(bestByFile, { file: other, coCount, targetCommits, ratio: rounded }, target);
    }
  }
  return [...bestByFile.values()]
    .sort((a, b) => b.ratio - a.ratio || b.coCount - a.coCount || a.file.localeCompare(b.file))
    .slice(0, 12);
}

function parseReviewEntries(reviewPath, maxBytes) {
  const read = readTextCapped(reviewPath, maxBytes);
  if (!read) return [];
  const memoKey = `${reviewPath}|${read.mtimeMs}|${read.size}`;
  const memo = memReviewCache.get(memoKey);
  if (memo) return memo;

  const entries = [];
  let heading = '';
  let curBullet = null;
  let inFence = false;
  let inHtmlComment = false;
  const flushBullet = () => {
    if (curBullet) {
      entries.push({ heading, text: curBullet.replace(/\s+/g, ' ').trim() });
      curBullet = null;
    }
  };
  for (const rawLine of read.text.split(/\r?\n/)) {
    let line = rawLine;
    if (inHtmlComment) {
      const endIdx = line.indexOf('-->');
      if (endIdx === -1) continue;
      line = line.slice(endIdx + 3);
      inHtmlComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '');
    const openIdx = line.indexOf('<!--');
    if (openIdx !== -1) {
      line = line.slice(0, openIdx);
      inHtmlComment = true;
    }
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (trimmed.startsWith('>')) { flushBullet(); continue; }
    const hMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (hMatch) {
      flushBullet();
      heading = hMatch[1].trim();
      continue;
    }
    const bMatch = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.+)$/);
    if (bMatch) {
      flushBullet();
      curBullet = bMatch[1].trim();
      continue;
    }
    if (!trimmed) {
      flushBullet();
      continue;
    }
    if (curBullet) {
      curBullet += ` ${trimmed}`;
    } else if (trimmed.length >= 12) {
      entries.push({ heading, text: trimmed });
    }
  }
  flushBullet();
  memoPut(memReviewCache, memoKey, entries);
  return entries;
}

function buildReviewMatchers(targets, parityIds) {
  const matchers = [];
  const seen = new Set();
  const addMatcher = (key, label, score, re) => {
    if (seen.has(key)) return;
    seen.add(key);
    matchers.push({ label, score, re });
  };
  for (const rel of targets) {
    addMatcher(`path:${rel}`, rel, 5, new RegExp(`(?:^|[\\s\`'"(])${escapeRegex(rel)}(?:$|[\\s\`'".,;:)/])`, 'i'));
    const base = path.posix.basename(rel);
    if (base.length >= 4) {
      addMatcher(`base:${base}`, base, 4, new RegExp(`(?:^|[\\s\`'"(/])${escapeRegex(base)}(?:$|[\\s\`'".,;:)])`, 'i'));
    }
    const dir = path.posix.dirname(rel);
    if (dir && dir !== '.' && !GENERIC_DIRS.has(dir)) {
      addMatcher(
        `dir:${dir}`,
        `${dir}/`,
        3,
        new RegExp(`(?:^|[\\s\`'"(])${escapeRegex(dir)}(?:/\\*\\*|/\\*|/)?(?:$|[\\s\`'".,;:)])`, 'i')
      );
    }
    const stem = base.replace(/\.[^.]+$/, '');
    if (stem.length >= 5 && !GENERIC_STEMS.has(stem.toLowerCase())) {
      addMatcher(`stem:${stem}`, stem, 1, new RegExp(`\\b${escapeRegex(stem)}\\b`, 'i'));
    }
  }
  for (const id of parityIds) {
    if (!id) continue;
    addMatcher(`parity:${id}`, `parity:${id}`, 4, new RegExp(`\\b${escapeRegex(id)}\\b`, 'i'));
  }
  return matchers;
}

export function findScopedReviewHazards(resolvedRoot, targets, parityIds, maxBytes, limit) {
  const reviewPath = path.join(resolvedRoot, 'REVIEW.md');
  const entries = parseReviewEntries(reviewPath, maxBytes);
  if (entries.length === 0) return [];
  const matchers = buildReviewMatchers(targets, parityIds);
  if (matchers.length === 0) return [];

  const hits = [];
  const seenText = new Set();
  for (const entry of entries) {
    const haystack = entry.heading ? `${entry.heading} — ${entry.text}` : entry.text;
    let bestScore = 0;
    const matchedBy = [];
    for (const m of matchers) {
      if (m.re.test(haystack)) {
        if (m.score > bestScore) bestScore = m.score;
        if (!matchedBy.includes(m.label)) matchedBy.push(m.label);
      }
    }
    if (bestScore === 0) continue;
    const compact = entry.text.length > 180 ? `${entry.text.slice(0, 177)}...` : entry.text;
    if (seenText.has(compact)) continue;
    seenText.add(compact);
    hits.push({ heading: entry.heading, text: compact, matchedBy: matchedBy.slice(0, 3), score: bestScore });
  }
  return hits
    .sort((a, b) => b.score - a.score || b.matchedBy.length - a.matchedBy.length)
    .slice(0, limit)
    .map(({ heading, text, matchedBy }) => ({ heading, text, matchedBy }));
}
