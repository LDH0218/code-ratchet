import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { measureFunctionComplexity } from './complexity.mjs';
import { parseFileDirectives } from '../contracts.mjs';
import { stripCodeByLine } from '../lexer.mjs';
import { matchesPathPattern } from '../rules.mjs';

const DEFAULT_STEP_DOWN_LINES = 10;
const DEFAULT_STEP_DOWN_COMPLEXITY = 2;
export const SMALL_ZERO_DELTA_MAX_LINES = 5;
export const SMALL_ZERO_DELTA_MAX_RATIO = 0.1;

export function resolveBoyScoutConfig(raw) {
  if (raw === undefined || raw === null) {
    return {
      enabled: true,
      stepDownLines: DEFAULT_STEP_DOWN_LINES,
      stepDownComplexity: DEFAULT_STEP_DOWN_COMPLEXITY,
      exclude: [],
    };
  }
  if (typeof raw === 'boolean') {
    return {
      enabled: raw,
      stepDownLines: DEFAULT_STEP_DOWN_LINES,
      stepDownComplexity: DEFAULT_STEP_DOWN_COMPLEXITY,
      exclude: [],
    };
  }
  return {
    enabled: raw.enabled !== false,
    stepDownLines: raw.stepDownLines ?? DEFAULT_STEP_DOWN_LINES,
    stepDownComplexity: raw.stepDownComplexity ?? DEFAULT_STEP_DOWN_COMPLEXITY,
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
  };
}

export function isBoyScoutExcluded(relFile, boyCfg) {
  if (!relFile || !Array.isArray(boyCfg?.exclude) || boyCfg.exclude.length === 0) return false;
  return boyCfg.exclude.some(ex => matchesPathPattern(relFile, ex));
}

function sliceFnBody(lines, fn) {
  if (!fn || !fn.startLine || !fn.lines) return '';
  const endLine = fn.endLine ?? (fn.startLine + fn.lines - 1);
  return lines.slice(fn.startLine - 1, endLine).join('\n');
}

function trimCommonEnds(a, b) {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return { prefix, aMid: a.slice(prefix, a.length - suffix), bMid: b.slice(prefix, b.length - suffix) };
}

function countChangedLinesBetweenSlices(oldSlice, newSlice) {
  if (oldSlice === newSlice) return 0;
  const a = oldSlice ? oldSlice.split('\n') : [];
  const b = newSlice ? newSlice.split('\n') : [];
  const { aMid, bMid } = trimCommonEnds(a, b);
  const m = aMid.length;
  const n = bMid.length;
  if (m === 0 || n === 0) return Math.max(m, n);
  if (m * n <= 40000) {
    let prev = new Uint32Array(n + 1);
    let cur = new Uint32Array(n + 1);
    for (let i = 1; i <= m; i++) {
      cur.fill(0);
      const ai = aMid[i - 1];
      for (let j = 1; j <= n; j++) {
        cur[j] = ai === bMid[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      }
      const tmp = prev;
      prev = cur;
      cur = tmp;
    }
    const lcs = prev[n];
    return Math.max(m - lcs, n - lcs);
  }
  const freq = new Map();
  for (const line of aMid) freq.set(line, (freq.get(line) ?? 0) + 1);
  let common = 0;
  for (const line of bMid) {
    const c = freq.get(line) ?? 0;
    if (c > 0) { common++; freq.set(line, c - 1); }
  }
  return Math.max(m - common, n - common);
}

/**
 * Compares previous vs current parsed functions by body slice so edits to other
 * functions in the same file do not falsely mark untouched legacy functions.
 */
function findEditedLegacyFns(oldContent, oldFns, newContent, newFns) {
  const result = new Map();
  const byStartLine = new Map();
  result.byStartLine = byStartLine;
  if (!Array.isArray(newFns) || newFns.length === 0) return result;
  const oldLines = oldContent ? oldContent.split('\n') : [];
  const newLines = newContent ? newContent.split('\n') : [];
  const oldByName = new Map();
  for (const fn of oldFns ?? []) {
    let list = oldByName.get(fn.name);
    if (!list) {
      list = [];
      oldByName.set(fn.name, list);
    }
    list.push({ fn, slice: sliceFnBody(oldLines, fn), matched: false });
  }

  for (const fn of newFns) {
    const candidates = oldByName.get(fn.name);
    let entry;
    if (!candidates || candidates.length === 0) {
      entry = { oldFn: null, newFn: fn, touched: true, changedLines: fn.lines ?? 0, oldBodyLines: 0 };
    } else {
      const newSlice = sliceFnBody(newLines, fn);
      const unchanged = candidates.find(c => !c.matched && c.slice === newSlice)
        ?? candidates.find(c => c.slice === newSlice);
      if (unchanged) {
        unchanged.matched = true;
        entry = { oldFn: unchanged.fn, newFn: fn, touched: false, changedLines: 0, oldBodyLines: unchanged.fn.lines ?? 0 };
      } else {
        const pool = candidates.filter(c => !c.matched);
        const search = pool.length > 0 ? pool : candidates;
        const bestOld = search.reduce((best, cur) => (cur.fn.lines > best.fn.lines ? cur : best), search[0]);
        entry = {
          oldFn: bestOld.fn,
          newFn: fn,
          touched: true,
          changedLines: countChangedLinesBetweenSlices(bestOld.slice, newSlice),
          oldBodyLines: bestOld.fn.lines ?? 0,
        };
      }
    }
    byStartLine.set(`${fn.name}@${fn.startLine}`, entry);
    const prev = result.get(fn.name);
    const entryScale = Math.max(fn.lines ?? 0, entry.oldFn?.lines ?? 0);
    const prevScale = prev ? Math.max(prev.newFn?.lines ?? 0, prev.oldFn?.lines ?? 0) : -1;
    if (!prev || entryScale >= prevScale) {
      result.set(fn.name, entry);
    }
  }
  return result;
}

export function getFnTouchEntry(touchedMap, fnObj, fallbackName) {
  if (!touchedMap) return null;
  if (fnObj && touchedMap.byStartLine) {
    const exact = touchedMap.byStartLine.get(`${fnObj.name}@${fnObj.startLine}`);
    if (exact) return exact;
  }
  return touchedMap.get(fnObj?.name ?? fallbackName) ?? null;
}

function readGitHeadText(root, relFile, headCache, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  const key = ref === 'HEAD' ? `__raw__:${relFile}` : `__raw__:${ref}:${relFile}`;
  if (headCache?.has(key)) return headCache.get(key);
  let headText = null;
  if (!ref.startsWith('-')) {
    try {
      headText = execFileSync('git', ['-c', 'core.quotepath=false', 'show', `${ref}:${relFile}`], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
      });
    } catch {
      headText = null;
    }
  }
  headCache?.set(key, headText);
  return headText;
}

function parseGitDiffAddedLines(root, relFile, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  if (ref.startsWith('-')) return null;
  try {
    const diff = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--unified=0', '--no-color', ref, '--', relFile], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
    const changed = new Set();
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let k = 0; k < count; k++) changed.add(start + k);
    }
    return changed;
  } catch {
    return null;
  }
}

export function getChangedLineSetForFile(root, relFile, curContent, headCache, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  const cacheKey = ref === 'HEAD' ? `__changedLines__:${relFile}` : `__changedLines__:${ref}:${relFile}`;
  if (headCache?.has(cacheKey)) return headCache.get(cacheKey);
  const headText = readGitHeadText(root, relFile, headCache, ref);
  if (headText === null) {
    headCache?.set(cacheKey, null);
    return null;
  }
  let content = curContent;
  if (content == null) {
    try {
      content = fs.readFileSync(path.join(root, relFile), 'utf8');
    } catch {
      headCache?.set(cacheKey, null);
      return null;
    }
  }
  const changed = new Set();
  if (headText === content) {
    headCache?.set(cacheKey, changed);
    return changed;
  }
  const oldLines = headText.split('\n');
  const newLines = content.split('\n');
  const { prefix, aMid, bMid } = trimCommonEnds(oldLines, newLines);
  const m = aMid.length;
  const n = bMid.length;
  if (m === 0) {
    for (let j = 0; j < n; j++) changed.add(prefix + j + 1);
    headCache?.set(cacheKey, changed);
    return changed;
  }
  if (n === 0) {
    headCache?.set(cacheKey, changed);
    return changed;
  }
  if (m * n > 160000) {
    const viaGit = parseGitDiffAddedLines(root, relFile, ref);
    headCache?.set(cacheKey, viaGit);
    return viaGit;
  }
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = 1; i <= m; i++) {
    const ai = aMid[i - 1];
    const row = i * width;
    const prevRow = (i - 1) * width;
    for (let j = 1; j <= n; j++) {
      dp[row + j] = ai === bMid[j - 1]
        ? dp[prevRow + j - 1] + 1
        : Math.max(dp[prevRow + j], dp[row + j - 1]);
    }
  }
  let i = m;
  let j = n;
  while (j > 0) {
    if (i > 0 && aMid[i - 1] === bMid[j - 1]) {
      i--;
      j--;
    } else if (i > 0 && dp[(i - 1) * width + j] >= dp[i * width + (j - 1)]) {
      i--;
    } else {
      changed.add(prefix + j);
      j--;
    }
  }
  headCache?.set(cacheKey, changed);
  return changed;
}

export function getHeadRatchetConfig(root, headCache, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  const cacheKey = ref === 'HEAD' ? '__headConfig__' : `__headConfig__:${ref}`;
  if (headCache.has(cacheKey)) return headCache.get(cacheKey);
  let parsed = null;
  if (!ref.startsWith('-')) {
    try {
      const raw = execFileSync('git', ['-c', 'core.quotepath=false', 'show', `${ref}:.ratchet.json`], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
      });
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  headCache.set(cacheKey, parsed);
  return parsed;
}

export function getHeadFnMetric(touchedMap, entry, kind) {
  if (!entry?.oldFn) return null;
  if (kind === 'lines') return entry.oldFn.lines ?? null;
  if (kind === 'complexity' && touchedMap?.__headMeta) {
    if (entry.oldScore === undefined) {
      const { headStripped, ext } = touchedMap.__headMeta;
      entry.oldScore = measureFunctionComplexity(headStripped, entry.oldFn, ext).score;
    }
    return entry.oldScore;
  }
  return null;
}

export function getTouchedFnMapForFile(root, relFile, scanFunctionsFn, curContent, curFns, headCache, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  const cacheKey = ref === 'HEAD' ? relFile : `${ref}:${relFile}`;
  if (headCache.has(cacheKey)) return headCache.get(cacheKey);
  const headText = readGitHeadText(root, relFile, headCache, ref);
  if (headText === null) {
    headCache.set(cacheKey, null);
    return null;
  }
  const ext = path.extname(relFile);
  const headDirectives = parseFileDirectives(headText);
  const headStripped = stripCodeByLine(headText, ext);
  const headFns = scanFunctionsFn(headText, ext, headDirectives, headStripped);
  let content = curContent;
  if (content == null) {
    try {
      content = fs.readFileSync(path.join(root, relFile), 'utf8');
    } catch {
      headCache.set(cacheKey, null);
      return null;
    }
  }
  const map = findEditedLegacyFns(headText, headFns, content, curFns);
  map.__headMeta = { ext, headStripped };
  headCache.set(cacheKey, map);
  return map;
}

export function computeStepDownRequirement({ metric, defaultCap, baselineCap, stepDown, customCap, touched }) {
  if (!touched || customCap || !baselineCap || baselineCap <= defaultCap) return null;
  const requiredCap = Math.max(defaultCap, baselineCap - stepDown);
  if (metric <= requiredCap) return null;
  return { requiredCap, minShrink: baselineCap - requiredCap };
}
