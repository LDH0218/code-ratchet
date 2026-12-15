import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { measureFunctionComplexity } from './complexity.mjs';
import { parseFileDirectives } from './contracts.mjs';
import { stripCodeByLine } from './lexer.mjs';

const DEFAULT_STEP_DOWN_LINES = 10;
const DEFAULT_STEP_DOWN_COMPLEXITY = 2;

export function resolveBoyScoutConfig(raw) {
  if (raw === undefined || raw === null) {
    return { enabled: true, stepDownLines: DEFAULT_STEP_DOWN_LINES, stepDownComplexity: DEFAULT_STEP_DOWN_COMPLEXITY };
  }
  if (typeof raw === 'boolean') {
    return { enabled: raw, stepDownLines: DEFAULT_STEP_DOWN_LINES, stepDownComplexity: DEFAULT_STEP_DOWN_COMPLEXITY };
  }
  return {
    enabled: raw.enabled !== false,
    stepDownLines: raw.stepDownLines ?? DEFAULT_STEP_DOWN_LINES,
    stepDownComplexity: raw.stepDownComplexity ?? DEFAULT_STEP_DOWN_COMPLEXITY,
  };
}

function sliceFnBody(lines, fn) {
  if (!fn || !fn.startLine || !fn.lines) return '';
  const endLine = fn.endLine ?? (fn.startLine + fn.lines - 1);
  return lines.slice(fn.startLine - 1, endLine).join('\n');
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
      entry = { oldFn: null, newFn: fn, touched: true };
    } else {
      const newSlice = sliceFnBody(newLines, fn);
      const unchanged = candidates.find(c => !c.matched && c.slice === newSlice)
        ?? candidates.find(c => c.slice === newSlice);
      if (unchanged) {
        unchanged.matched = true;
        entry = { oldFn: unchanged.fn, newFn: fn, touched: false };
      } else {
        const pool = candidates.filter(c => !c.matched);
        const search = pool.length > 0 ? pool : candidates;
        const maxOld = search.reduce((best, cur) => (cur.fn.lines > best.lines ? cur.fn : best), search[0].fn);
        entry = { oldFn: maxOld, newFn: fn, touched: true };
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

export function getHeadRatchetConfig(root, headCache) {
  if (headCache.has('__headConfig__')) return headCache.get('__headConfig__');
  let parsed = null;
  try {
    const raw = execFileSync('git', ['-c', 'core.quotepath=false', 'show', 'HEAD:.ratchet.json'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  headCache.set('__headConfig__', parsed);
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

export function getTouchedFnMapForFile(root, relFile, scanFunctionsFn, curContent, curFns, headCache) {
  if (headCache.has(relFile)) return headCache.get(relFile);
  let headText = null;
  try {
    headText = execFileSync('git', ['-c', 'core.quotepath=false', 'show', `HEAD:${relFile}`], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
  } catch {
    headCache.set(relFile, null);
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
      headCache.set(relFile, null);
      return null;
    }
  }
  const map = findEditedLegacyFns(headText, headFns, content, curFns);
  map.__headMeta = { ext, headStripped };
  headCache.set(relFile, map);
  return map;
}

export function computeStepDownRequirement({ metric, defaultCap, baselineCap, stepDown, customCap, touched }) {
  if (!touched || customCap || !baselineCap || baselineCap <= defaultCap) return null;
  const requiredCap = Math.max(defaultCap, baselineCap - stepDown);
  if (metric <= requiredCap) return null;
  return { requiredCap, minShrink: baselineCap - requiredCap };
}
