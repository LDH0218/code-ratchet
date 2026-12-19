import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CONFIG_NAME, readValidatedConfig } from '../config-io.mjs';
import { makeContractError } from '../contracts.mjs';
import { resolveGitDir } from '../env-paths.mjs';
import { findMatchingParityGroups, resolveParityConfig } from '../guards/parity.mjs';
import { createProjectResolver, extractFileImports } from '../imports/index.mjs';
import { scanFileLex } from '../lexer.mjs';
import { relPath, resolveContainedPath, walkSourceFiles } from '../repo-walk.mjs';
import { isTestFilePath } from '../rules.mjs';
import {
  CACHE_FILENAME as IMPORTS_CACHE_FILENAME,
  CACHE_VERSION as IMPORTS_CACHE_VERSION,
  IMPORT_EXTS,
  computeManifestFingerprint,
  getGlobRegex,
  nodeKeyForRel,
} from './boundaries-graph.mjs';

const IMPACT_CACHE_FILENAME = 'code-ratchet.impact.cache.json';
const IMPACT_CACHE_VERSION = 1;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_IMPORTS_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_REVIEW_FULL_BYTES = 512 * 1024;
const MAX_REVIEW_PRE_EDIT_BYTES = 64 * 1024;
const MAX_REPORT_BYTES = 4096;
const DEFAULT_COCHANGE_COMMITS = 150;
const DEFAULT_COCHANGE_MAX_FILES = 12;
const COCHANGE_MIN_COUNT = 2;
const COCHANGE_MIN_RATIO = 0.45;
const PRE_EDIT_FAN_IN_THRESHOLD = 8;
const PRE_EDIT_MAX_LINES = 8;
const PRE_EDIT_MAX_CHARS = 600;
const GIT_TIMEOUT_MS = 4000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

const GENERIC_DIRS = new Set([
  '.', '', 'src', 'lib', 'app', 'bin', 'test', 'tests', '__tests__',
  'scripts', 'packages', 'apps', 'crates', 'internal', 'pkg', 'cmd',
]);
const GENERIC_STEMS = new Set([
  'index', 'main', 'mod', 'lib', 'app', 'types', 'utils', 'util',
  'helper', 'helpers', 'common', 'shared', 'config', 'constants', 'init', '__init__',
]);

const memImportsCache = new Map();
const memReviewCache = new Map();
const MAX_MEM_CACHE = 16;

function memoPut(map, key, value) {
  if (map.size >= MAX_MEM_CACHE) map.delete(map.keys().next().value);
  map.set(key, value);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function readTextCapped(absPath, maxBytes) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return { text: fs.readFileSync(absPath, 'utf8'), mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function assertValidRoot(root) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'Repository root must be a non-empty path string');
  }
  const resolvedRoot = path.resolve(root);
  let stat;
  try {
    stat = fs.statSync(resolvedRoot);
  } catch {
    throw makeContractError('INVALID_ARGUMENT', `Repository directory does not exist: ${resolvedRoot}`);
  }
  if (!stat.isDirectory()) {
    throw makeContractError('INVALID_ARGUMENT', `Repository path is not a directory: ${resolvedRoot}`);
  }
  return resolvedRoot;
}

const TRUNC_NOTE = '  ... (truncated to fit <4KB brief budget; use --json for full details)';
const TRUNC_NOTE_BYTES = Buffer.byteLength(TRUNC_NOTE, 'utf8');
const MAX_SYMLINK_HOPS = 8;

function isWithinDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRealPrefix(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = (fs.realpathSync.native ?? fs.realpathSync)(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function followSymlinkChain(startPath, realRoot, rawLabel) {
  let cur = startPath;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    let lst;
    try { lst = fs.lstatSync(cur); } catch { return cur; }
    if (!lst.isSymbolicLink()) return cur;
    const linkTarget = fs.readlinkSync(cur);
    const nextAbs = path.isAbsolute(linkTarget)
      ? path.resolve(linkTarget)
      : path.resolve(path.dirname(cur), linkTarget);
    const nextReal = resolveRealPrefix(nextAbs);
    if (!isWithinDir(realRoot, nextReal)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file symlink escapes repository root: ${rawLabel}`);
    }
    cur = nextReal;
  }
  throw makeContractError('INVALID_ARGUMENT', `Target file symlink chain too deep: ${rawLabel}`);
}

function assertNoEscapingSymlink(resolvedRoot, absTarget, rawLabel) {
  const realRoot = resolveRealPrefix(resolvedRoot);
  const relParts = path.relative(resolvedRoot, absTarget).split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < relParts.length; i++) {
    cur = path.join(cur, relParts[i]);
    let lst;
    try { lst = fs.lstatSync(cur); } catch { break; }
    if (!lst.isSymbolicLink()) continue;
    const resolvedDirOrFile = followSymlinkChain(cur, realRoot, rawLabel);
    const rest = relParts.slice(i + 1);
    if (rest.length === 0) return;
    cur = resolvedDirOrFile;
  }
}

function normalizeTargetFiles(resolvedRoot, targetFiles) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'targetFiles must be a non-empty array of file paths');
  }
  const normalized = [];
  const seen = new Set();
  for (const raw of targetFiles) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw makeContractError('INVALID_ARGUMENT', 'Each target file must be a non-empty path string');
    }
    const trimmed = raw.trim();
    const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedRoot, trimmed);
    const relRaw = path.relative(resolvedRoot, abs);
    if (!relRaw || relRaw === '.' || relRaw.startsWith('..') || path.isAbsolute(relRaw)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file escapes repository root: ${raw}`);
    }
    assertNoEscapingSymlink(resolvedRoot, abs, raw);
    if (fs.existsSync(abs) && !resolveContainedPath(resolvedRoot, abs)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file symlink escapes repository root: ${raw}`);
    }
    const posixRel = toPosix(relRaw);
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      normalized.push(posixRel);
    }
  }
  return normalized;
}

function loadOptionalConfig(resolvedRoot, explicitConfig) {
  if (explicitConfig && typeof explicitConfig === 'object') return explicitConfig;
  const cfgPath = path.join(resolvedRoot, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return readValidatedConfig(cfgPath);
  } catch {
    return null;
  }
}

function resolveCommitModuleForRel(rel, commitModules) {
  if (!commitModules || typeof commitModules !== 'object') return null;
  let best = null;
  let bestScore = -1;
  for (const [name, entry] of Object.entries(commitModules)) {
    const paths = Array.isArray(entry) ? entry : (Array.isArray(entry?.paths) ? entry.paths : []);
    const risk = Array.isArray(entry) ? 'business' : (entry?.risk ?? 'business');
    const allowCutover = Array.isArray(entry) ? false : (entry?.allowCutover ?? (risk === 'shared'));
    for (const pat of paths) {
      if (typeof pat !== 'string' || !pat.trim()) continue;
      if (getGlobRegex(pat).test(rel)) {
        const specificity = pat.replace(/\*/g, '').length;
        if (specificity > bestScore) {
          bestScore = specificity;
          best = { name, risk, allowCutover };
        }
      }
    }
  }
  return best;
}

function readImportsCacheFile(cachePath) {
  if (!cachePath) return null;
  let st;
  try {
    st = fs.statSync(cachePath);
    if (!st.isFile() || st.size > MAX_IMPORTS_CACHE_BYTES) return null;
  } catch {
    return null;
  }
  const memoKey = `${cachePath}|${st.mtimeMs}|${st.size}`;
  const memo = memImportsCache.get(memoKey);
  if (memo) return memo;
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const rec = { raw, parsed: null, files: null, v: null, fp: null, revMap: null };
    memoPut(memImportsCache, memoKey, rec);
    return rec;
  } catch {
    return null;
  }
}

function ensureParsedImportsCache(rec) {
  if (!rec) return null;
  if (rec.parsed !== null) return rec.files;
  rec.parsed = true;
  try {
    const parsed = JSON.parse(rec.raw);
    rec.v = parsed?.v ?? null;
    rec.fp = parsed?.fp ?? null;
    rec.files = parsed?.files && typeof parsed.files === 'object'
      ? parsed.files
      : (parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : null);
  } catch {
    rec.files = null;
  }
  return rec.files;
}

function getCachedDirectDependents(rec, rel) {
  if (!rec) return [];
  const nk = nodeKeyForRel(rel);
  if (rec.parsed === null && !rec.raw.includes(rel) && (nk === rel || !rec.raw.includes(nk))) {
    return [];
  }
  const filesMap = ensureParsedImportsCache(rec);
  if (!filesMap || rec.v !== IMPORTS_CACHE_VERSION) return [];
  if (!rec.revMap) {
    const revMap = new Map();
    for (const [importerRel, entry] of Object.entries(filesMap)) {
      if (!entry || entry.ignoreFile || isTestFilePath(importerRel) || !Array.isArray(entry.int)) continue;
      for (const tuple of entry.int) {
        const target = Array.isArray(tuple) ? tuple[0] : (tuple?.target ?? null);
        if (target && target !== importerRel) addRevTarget(revMap, target, importerRel);
      }
    }
    rec.revMap = revMap;
  }
  return [...collectRevSet(rec.revMap, rel)].sort();
}

function addRevTarget(map, target, importer) {
  if (!target || target === importer) return;
  let set = map.get(target);
  if (!set) { set = new Set(); map.set(target, set); }
  set.add(importer);
}

function recordFileImports(absFile, rel, isTest, ctx) {
  let st;
  try {
    st = fs.statSync(absFile);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return;
  } catch {
    return;
  }
  const hit = !isTest ? ctx.diskFiles?.[rel] : null;
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && Array.isArray(hit.int)) {
    if (hit.ignoreFile) return;
    for (const tuple of hit.int) addRevTarget(ctx.prodRevAdj, tuple[0], rel);
    return;
  }
  const read = readTextCapped(absFile, MAX_SCAN_BYTES);
  if (!read) return;
  const ext = path.posix.extname(rel).toLowerCase();
  if (!ctx.resolver) ctx.resolver = createProjectResolver(ctx.resolvedRoot, { aliases: ctx.aliases });
  const lex = scanFileLex(read.text, ext);
  const edges = extractFileImports(read.text, rel, ext, ctx.resolver, lex);
  const revMap = isTest ? ctx.testRevAdj : ctx.prodRevAdj;
  for (const edge of edges) {
    if (edge.kind === 'internal' && edge.importKind !== 'mod') addRevTarget(revMap, edge.target, rel);
  }
}

function buildReverseImportIndex(resolvedRoot, config) {
  const ignore = config?.ignore ?? [];
  const aliases = config?.boundaries?.aliases ?? {};
  const allFiles = walkSourceFiles(resolvedRoot, ['.'], IMPORT_EXTS, ignore);
  const gitDir = resolveGitDir(resolvedRoot);
  const cachePath = gitDir ? path.join(gitDir, IMPORTS_CACHE_FILENAME) : null;
  const cached = readImportsCacheFile(cachePath);
  const expectedFp = cachePath ? computeManifestFingerprint(resolvedRoot, aliases) : null;
  const cachedFiles = ensureParsedImportsCache(cached);
  const diskFiles = cached && cachedFiles && cached.v === IMPORTS_CACHE_VERSION && cached.fp === expectedFp ? cachedFiles : null;

  const ctx = {
    resolvedRoot,
    aliases,
    diskFiles,
    resolver: null,
    prodRevAdj: new Map(),
    testRevAdj: new Map(),
  };
  const testFiles = [];
  for (const absFile of allFiles) {
    const rel = relPath(resolvedRoot, absFile);
    const isTest = isTestFilePath(rel);
    if (isTest) testFiles.push(rel);
    recordFileImports(absFile, rel, isTest, ctx);
  }
  return { prodRevAdj: ctx.prodRevAdj, testRevAdj: ctx.testRevAdj, testFiles };
}

function collectRevSet(revAdj, rel) {
  const out = new Set(revAdj.get(rel) ?? []);
  const nk = nodeKeyForRel(rel);
  if (nk !== rel) {
    for (const dep of revAdj.get(nk) ?? []) out.add(dep);
  }
  out.delete(rel);
  return out;
}

function computeBlastRadius(targets, prodRevAdj, commitModules) {
  const targetSet = new Set(targets);
  const targetModules = new Set();
  const byTarget = [];
  const unionDirect = new Set();
  const unionTwoHop = new Set();

  for (const file of targets) {
    const mod = resolveCommitModuleForRel(file, commitModules);
    if (mod) targetModules.add(mod.name);
    const directSet = collectRevSet(prodRevAdj, file);
    const twoHopSet = new Set();
    for (const dep of directSet) {
      unionDirect.add(dep);
      for (const hop2 of collectRevSet(prodRevAdj, dep)) {
        if (!targetSet.has(hop2) && !directSet.has(hop2)) {
          twoHopSet.add(hop2);
          unionTwoHop.add(hop2);
        }
      }
    }
    byTarget.push({
      file,
      fanIn: directSet.size,
      dependents: [...directSet].sort(),
      twoHopDependents: [...twoHopSet].sort(),
      module: mod?.name ?? null,
    });
  }
  for (const t of targets) {
    unionDirect.delete(t);
    unionTwoHop.delete(t);
  }
  for (const d of unionDirect) unionTwoHop.delete(d);

  const spreadMap = new Map();
  const recordSpread = (rel, hop) => {
    const mod = resolveCommitModuleForRel(rel, commitModules);
    if (!mod || targetModules.has(mod.name)) return;
    let rec = spreadMap.get(mod.name);
    if (!rec) { rec = { module: mod.name, count: 0, hops: new Set(), samples: [] }; spreadMap.set(mod.name, rec); }
    rec.count += 1;
    rec.hops.add(hop);
    if (rec.samples.length < 3) rec.samples.push(rel);
  };
  for (const d of [...unionDirect].sort()) recordSpread(d, 1);
  for (const d of [...unionTwoHop].sort()) recordSpread(d, 2);

  const crossModuleSpread = [...spreadMap.values()]
    .map(r => ({ module: r.module, count: r.count, hops: [...r.hops].sort((a, b) => a - b), samples: r.samples }))
    .sort((a, b) => b.count - a.count || a.module.localeCompare(b.module));

  const maxFanIn = byTarget.reduce((m, item) => Math.max(m, item.fanIn), 0);
  return {
    totalDirectDependents: unionDirect.size,
    totalTwoHopDependents: unionTwoHop.size,
    maxFanIn,
    directDependents: [...unionDirect].sort(),
    twoHopDependents: [...unionTwoHop].sort(),
    byTarget,
    crossModuleSpread,
  };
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

function computeCoChangeSiblings(resolvedRoot, targets, options = {}) {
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

function findScopedReviewHazards(resolvedRoot, targets, parityIds, maxBytes, limit) {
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

function findCompanionTests(targets, testRevAdj, testFiles) {
  const directSet = new Set();
  for (const t of targets) {
    for (const testRel of collectRevSet(testRevAdj, t)) directSet.add(testRel);
  }
  const stems = [];
  for (const t of targets) {
    const stem = path.posix.basename(t).replace(/\.[^.]+$/, '').toLowerCase();
    if (stem.length >= 4 && !GENERIC_STEMS.has(stem)) stems.push(stem);
  }
  const stemMatches = [];
  if (stems.length > 0) {
    const stemRes = stems.map(s => new RegExp(`(?:^|[-_.])${escapeRegex(s)}(?:[-_.]|$)`, 'i'));
    for (const tf of testFiles) {
      if (directSet.has(tf)) continue;
      const base = path.posix.basename(tf).toLowerCase();
      if (stemRes.some(re => re.test(base))) stemMatches.push(tf);
    }
  }
  return [...[...directSet].sort(), ...stemMatches.sort()].slice(0, 15);
}

function findContractAnchors(targets, commitModules) {
  const anchors = [];
  for (const file of targets) {
    const mod = resolveCommitModuleForRel(file, commitModules);
    if (mod && (mod.risk === 'shared' || mod.allowCutover === true)) {
      anchors.push({ file, module: mod.name, risk: mod.risk, allowCutover: Boolean(mod.allowCutover) });
    }
  }
  return anchors;
}

function computeRiskLevel(blastRadius, parity, contractAnchors, reviewHazards, coChange) {
  if (
    blastRadius.maxFanIn >= 8 ||
    contractAnchors.length > 0 ||
    blastRadius.crossModuleSpread.length >= 2
  ) {
    return 'high';
  }
  if (
    blastRadius.totalDirectDependents >= 3 ||
    parity.length > 0 ||
    reviewHazards.length > 0 ||
    coChange.length > 0
  ) {
    return 'medium';
  }
  return 'low';
}

export function analyzeImpact(root, targetFiles, options = {}) {
  const t0 = performance.now();
  const resolvedRoot = assertValidRoot(root);
  const targets = normalizeTargetFiles(resolvedRoot, targetFiles);
  const config = loadOptionalConfig(resolvedRoot, options.config ?? null);
  const commitModules = config?.commit?.modules ?? null;

  const { prodRevAdj, testRevAdj, testFiles } = buildReverseImportIndex(resolvedRoot, config);
  const blastRadius = computeBlastRadius(targets, prodRevAdj, commitModules);
  const parityCfg = resolveParityConfig(config?.parity);
  const parity = parityCfg.mode === 'off' ? [] : findMatchingParityGroups(targets, parityCfg);
  const coChange = computeCoChangeSiblings(resolvedRoot, targets, options);
  const parityIds = parity.map(g => g.id);
  const reviewHazards = findScopedReviewHazards(resolvedRoot, targets, parityIds, MAX_REVIEW_FULL_BYTES, 5);
  const contractAnchors = findContractAnchors(targets, commitModules);
  const companionTests = findCompanionTests(targets, testRevAdj, testFiles);
  const riskLevel = computeRiskLevel(blastRadius, parity, contractAnchors, reviewHazards, coChange);
  const elapsedMs = Math.round(performance.now() - t0);

  const summary =
    `${riskLevel.toUpperCase()} (${targets.length} target(s), ` +
    `fanIn=${blastRadius.totalDirectDependents} direct / ${blastRadius.totalTwoHopDependents} 2-hop, ` +
    `parity=${parity.length}, coChange=${coChange.length}, review=${reviewHazards.length}, tests=${companionTests.length})`;

  return {
    root: resolvedRoot,
    elapsedMs,
    targets,
    riskLevel,
    summary,
    blastRadius,
    parity,
    coChange,
    reviewHazards,
    contractAnchors,
    companionTests,
  };
}

function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo);
}

function fitReportLinesToBudget(lines, maxBytes) {
  if (Buffer.byteLength(lines.join('\n'), 'utf8') <= maxBytes) return lines;
  const budget = Math.max(0, maxBytes - TRUNC_NOTE_BYTES - 1);
  const out = [];
  let used = 0;
  for (const line of lines) {
    const add = Buffer.byteLength(line, 'utf8') + (out.length > 0 ? 1 : 0);
    if (used + add > budget) {
      if (out.length === 0 && budget > 3) {
        out.push(`${truncateUtf8(line, budget - 3)}...`);
      }
      out.push(TRUNC_NOTE);
      break;
    }
    out.push(line);
    used += add;
  }
  return out;
}

export function formatImpactReport(report) {
  const targetPreview = report.targets.slice(0, 3).join(', ') +
    (report.targets.length > 3 ? ` +${report.targets.length - 3}` : '');
  const lines = [
    `[code-ratchet] Design-Time Impact Brief: ${targetPreview} (${report.riskLevel.toUpperCase()} · ${report.elapsedMs}ms)`,
    `  Summary : ${report.summary}`,
  ];

  const br = report.blastRadius;
  lines.push('\n## Blast Radius (Reverse Dependents)');
  if (br.totalDirectDependents === 0) {
    lines.push('  - 0 direct prod dependents (leaf module)');
  } else {
    const directSample = br.directDependents.slice(0, 8).join(', ') +
      (br.directDependents.length > 8 ? ` +${br.directDependents.length - 8}` : '');
    lines.push(`  - Direct (1-hop, ${br.totalDirectDependents}): ${directSample}`);
    if (br.totalTwoHopDependents > 0) {
      const hop2Sample = br.twoHopDependents.slice(0, 6).join(', ') +
        (br.twoHopDependents.length > 6 ? ` +${br.twoHopDependents.length - 6}` : '');
      lines.push(`  - Transitive (2-hop, ${br.totalTwoHopDependents}): ${hop2Sample}`);
    }
    if (br.crossModuleSpread.length > 0) {
      const spread = br.crossModuleSpread.slice(0, 5).map(s => `${s.module}(${s.count})`).join(', ');
      lines.push(`  - Cross-module spread: ${spread}`);
    }
  }

  if (report.contractAnchors.length > 0) {
    lines.push('\n## Contract Anchors');
    for (const a of report.contractAnchors.slice(0, 4)) {
      lines.push(`  - ${a.file} -> module '${a.module}' (risk=${a.risk}, allowCutover=${a.allowCutover})`);
    }
  }

  if (report.parity.length > 0) {
    lines.push('\n## Explicit Parity Siblings (.ratchet.json)');
    for (const g of report.parity.slice(0, 5)) {
      const sibs = g.untouched.length > 0 ? g.untouched.join(', ') : '(all targets included)';
      const why = g.reason ? ` — ${g.reason}` : '';
      lines.push(`  - [${g.id}] untouched: ${sibs}${why}`);
    }
  }

  if (report.coChange.length > 0) {
    lines.push('\n## Auto Git Co-Change Siblings');
    for (const c of report.coChange.slice(0, 6)) {
      const pct = Math.round(c.ratio * 100);
      lines.push(`  - ${c.file} (${c.coCount}/${c.targetCommits} commits = ${pct}%)`);
    }
  }

  if (report.reviewHazards.length > 0) {
    lines.push('\n## Scoped REVIEW.md Hazards');
    for (const h of report.reviewHazards.slice(0, 5)) {
      const prefix = h.heading ? `[${h.heading}] ` : '';
      lines.push(`  - ${prefix}${h.text}`);
    }
  }

  if (report.companionTests.length > 0) {
    lines.push('\n## Companion Tests');
    const preview = report.companionTests.slice(0, 8).join(', ') +
      (report.companionTests.length > 8 ? ` +${report.companionTests.length - 8}` : '');
    lines.push(`  - ${preview}`);
  }

  return fitReportLinesToBudget(lines, MAX_REPORT_BYTES);
}

function buildCompactPreEditBriefText(normRel, data) {
  const lines = [`[code-ratchet] [design-impact] ${normRel} (${data.reasons.join(' · ')})`];
  if (data.fanIn >= PRE_EDIT_FAN_IN_THRESHOLD) {
    const sample = data.dependents.slice(0, 4).join(', ') +
      (data.fanIn > 4 ? ` +${data.fanIn - 4}` : '');
    lines.push(`Dependents (${data.fanIn}): ${sample}`);
  }
  if (data.anchorMod) {
    lines.push(`Shared anchor: module '${data.anchorMod.name}' (risk=${data.anchorMod.risk}) — verify callers`);
  }
  if (data.parityUntouched.length > 0) {
    const sample = data.parityUntouched.slice(0, 4).join(', ') +
      (data.parityUntouched.length > 4 ? ` +${data.parityUntouched.length - 4}` : '');
    lines.push(`Parity siblings: ${sample}`);
  }
  for (const hit of data.reviewHits.slice(0, 2)) {
    const snippet = hit.text.length > 110 ? `${hit.text.slice(0, 107)}...` : hit.text;
    lines.push(`REVIEW.md: ${snippet}`);
  }
  lines.push(`Run 'code-ratchet audit . --impact ${normRel}' for full blast radius & tests.`);
  const capped = lines.slice(0, PRE_EDIT_MAX_LINES).join('\n');
  return capped.length <= PRE_EDIT_MAX_CHARS ? capped : `${capped.slice(0, PRE_EDIT_MAX_CHARS - 3)}...`;
}

/**
 * Pure cache-only O(1) lookup (<1ms, NEVER spawns git or walks repo) for Claude PreToolUse additionalContext.
 * Returns null immediately for ordinary leaf files.
 */
export function lookupPreEditImpactBrief(root, rel, config = null) {
  if (!root || !rel || typeof root !== 'string' || typeof rel !== 'string') return null;
  const normRel = toPosix(rel).trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (!normRel) return null;

  const gitDir = resolveGitDir(root);
  const cachePath = gitDir ? path.join(gitDir, IMPORTS_CACHE_FILENAME) : null;
  const cached = readImportsCacheFile(cachePath);
  const dependents = cached ? getCachedDirectDependents(cached, normRel) : [];
  const fanIn = dependents.length;

  const parityCfg = resolveParityConfig(config?.parity);
  const parityMatches = parityCfg.mode === 'off' ? [] : findMatchingParityGroups([normRel], parityCfg);
  const parityUntouched = [...new Set(parityMatches.flatMap(g => g.untouched))];

  const mod = resolveCommitModuleForRel(normRel, config?.commit?.modules);
  const isSharedAnchor = Boolean(mod && (mod.risk === 'shared' || mod.allowCutover === true));

  const isReviewDoc = path.posix.basename(normRel).toLowerCase() === 'review.md';
  const reviewHits = isReviewDoc
    ? []
    : findScopedReviewHazards(
        root,
        [normRel],
        parityMatches.map(g => g.id),
        MAX_REVIEW_PRE_EDIT_BYTES,
        3
      );

  if (
    fanIn < PRE_EDIT_FAN_IN_THRESHOLD &&
    !isSharedAnchor &&
    parityUntouched.length === 0 &&
    reviewHits.length === 0
  ) {
    return null;
  }

  const reasons = [];
  if (fanIn >= PRE_EDIT_FAN_IN_THRESHOLD) reasons.push(`fanIn=${fanIn}`);
  if (isSharedAnchor) reasons.push(`shared-anchor:${mod.name}`);
  if (parityUntouched.length > 0) reasons.push(`parity:${parityMatches.map(g => g.id).join(',')}`);
  if (reviewHits.length > 0) reasons.push(`review:${reviewHits.length}`);

  const briefText = buildCompactPreEditBriefText(normRel, {
    reasons,
    fanIn,
    dependents,
    anchorMod: isSharedAnchor ? mod : null,
    parityUntouched,
    reviewHits,
  });
  const key = `impact:${crypto.createHash('sha1').update(`${normRel}|${reasons.join('|')}`).digest('hex').slice(0, 16)}`;

  return {
    key,
    reasons,
    fanIn,
    dependents: dependents.slice(0, 10),
    parityUntouched,
    reviewHits,
    briefText,
  };
}
