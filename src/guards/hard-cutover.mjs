import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';

const DEFAULT_SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
]);

const SINGLE_FILE_MIN_ADDED = 20;
const SINGLE_FILE_MAX_DEL_RATIO = 0.25;
const AGGREGATE_MIN_ADDED = 30;
const AGGREGATE_MAX_DEL_RATIO = 0.2;
const DIFF_TIMEOUT_MS = 1500;
const MAX_DIFF_FILES = 15;

// Matches explicit backwards-compatibility / dual-track markers in newly added lines only.
const COMPAT_ADDED_RE = new RegExp(
  '\\b(?:' +
    'legacy(?:[_-][a-z0-9]+)?' +
    '|backwards?[-_ ]?compat(?:ibility)?' +
    '|compat(?:ibility)?[-_ ]?(?:mode|layer|shim|fallback|alias|branch|format|path|wrapper)' +
    '|deprecated' +
    '|fallback[-_ ]?(?:to[-_ ]?old|format|schema|legacy)' +
    '|(?:old|v1)[_-](?:format|schema|shape|payload|config|api|field|mode|handler|parser|loader)' +
    ')\\b',
  'i'
);

function getSourceExtSet(config) {
  if (Array.isArray(config?.extensions) && config.extensions.length > 0) {
    return new Set(config.extensions.map(e => String(e).toLowerCase()));
  }
  return DEFAULT_SOURCE_EXTS;
}

function isPathIgnored(rel, ignorePaths) {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return ignorePaths.some(prefix => {
    if (typeof prefix !== 'string' || !prefix) return false;
    if (prefix.includes('*')) return matchesPathPattern(norm, prefix);
    const clean = prefix.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    return clean !== '' && (norm === clean || norm.startsWith(`${clean}/`));
  });
}

function isSourceEntry(entry, extSet, ignorePaths) {
  if (!entry || typeof entry.file !== 'string') return false;
  if (isTestFilePath(entry.file)) return false;
  if (ignorePaths.length > 0 && isPathIgnored(entry.file, ignorePaths)) return false;
  const ext = path.extname(entry.file).toLowerCase();
  return extSet.has(ext);
}

function scanDiffAddedCompatLines(root, relFiles, isWorkingTree) {
  if (!root || relFiles.length === 0) return [];
  const diffMode = isWorkingTree ? 'HEAD' : '--cached';
  let diffText = '';
  try {
    diffText = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'diff', diffMode, '-U0', '--no-color', '--', ...relFiles],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DIFF_TIMEOUT_MS, maxBuffer: 512 * 1024 }
    );
  } catch {
    return [];
  }

  const hits = [];
  let curFile = null;
  const seenFiles = new Set();
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      curFile = null;
      continue;
    }
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim();
      continue;
    }
    if (!curFile || seenFiles.has(curFile) || !line.startsWith('+') || line.startsWith('+++')) continue;
    const m = line.slice(1).match(COMPAT_ADDED_RE);
    if (m) {
      seenFiles.add(curFile);
      hits.push({ file: curFile, token: m[0] });
    }
  }
  return hits;
}

function scanAddedCompatLines(root, entries) {
  if (!root || entries.length === 0) return [];
  const cachedFiles = [];
  const wtFiles = [];
  for (const entry of entries) {
    if (cachedFiles.length + wtFiles.length >= MAX_DIFF_FILES) break;
    if (entry.fromWorkingTree) wtFiles.push(entry.file);
    else cachedFiles.push(entry.file);
  }
  return [
    ...scanDiffAddedCompatLines(root, cachedFiles, false),
    ...scanDiffAddedCompatLines(root, wtFiles, true),
  ];
}

/**
 * Generalized commit-time Hard Cutover reminder (agnostic to file names or syntax shape).
 * Fires when modified existing source files show either:
 *   1. Explicit backwards-compat / legacy markers added in staged/simulated diff lines (any commit type), OR
 *   2. Additive-only growth on refactor/breaking commits with low aggregate deletions and 0 test deletions.
 */
export function collectHardCutoverReminder(stagedEntries, config, root, options = {}) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  if (config?.commit?.hardCutoverReminder === false) return null;

  const ignorePaths = Array.isArray(config?.ignore) ? config.ignore : [];
  const extSet = getSourceExtSet(config);

  const modifiedSources = [];
  let testDeletedTotal = 0;
  let sourceDeletedTotal = 0;
  for (const entry of stagedEntries) {
    if (!entry || typeof entry.file !== 'string') continue;
    if (isTestFilePath(entry.file)) {
      testDeletedTotal += Number(entry.del ?? 0);
      continue;
    }
    if (!isSourceEntry(entry, extSet, ignorePaths)) continue;
    sourceDeletedTotal += Number(entry.del ?? 0);
    const st = String(entry.status ?? '').toUpperCase();
    if (st === 'M' || st.startsWith('R')) {
      modifiedSources.push(entry);
    }
  }
  if (modifiedSources.length === 0) return null;

  const compatHits = scanAddedCompatLines(root, modifiedSources);
  const additiveFiles = [];
  let totalAdded = 0;

  for (const entry of modifiedSources) {
    const added = Number(entry.add ?? 0);
    const deleted = Number(entry.del ?? 0);
    totalAdded += added;
    if (added >= SINGLE_FILE_MIN_ADDED && deleted <= Math.floor(added * SINGLE_FILE_MAX_DEL_RATIO)) {
      additiveFiles.push(entry.file);
    }
  }

  const checkAdditive = options?.commitType === 'refactor' || Boolean(options?.isBreaking);
  const aggregateLowDelete = sourceDeletedTotal <= Math.floor(totalAdded * SINGLE_FILE_MAX_DEL_RATIO);
  const aggregateAdditive =
    totalAdded >= AGGREGATE_MIN_ADDED && sourceDeletedTotal <= Math.floor(totalAdded * AGGREGATE_MAX_DEL_RATIO);
  const additiveWithoutTestMigration =
    checkAdditive &&
    testDeletedTotal === 0 &&
    aggregateLowDelete &&
    (additiveFiles.length > 0 || aggregateAdditive);

  if (compatHits.length === 0 && !additiveWithoutTestMigration) return null;

  const signals = [];
  const flaggedFiles = new Set();
  if (compatHits.length > 0) {
    const tokens = [...new Set(compatHits.map(h => h.token))].slice(0, 3).join(', ');
    signals.push(`added compat marker (${tokens})`);
    for (const h of compatHits) flaggedFiles.add(h.file);
  }
  if (additiveWithoutTestMigration) {
    signals.push(`+${totalAdded}/-${sourceDeletedTotal}L on existing source with 0 test deletions`);
    const list = additiveFiles.length > 0 ? additiveFiles : modifiedSources.map(e => e.file);
    for (const f of list) flaggedFiles.add(f);
  }

  const files = [...flaggedFiles].sort();
  const preview = files.slice(0, 3).join(', ') + (files.length > 3 ? ` +${files.length - 3}` : '');
  const message =
    `[hard-cutover] Modified existing code (${preview}) [${signals.join('; ')}] — ` +
    'verify you did not keep old branches, redundant config fields, legacy params, or compat fallbacks just to keep old tests green.';

  return {
    kind: 'hard-cutover',
    signals,
    files,
    message,
  };
}
