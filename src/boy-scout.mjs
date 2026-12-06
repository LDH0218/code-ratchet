import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
export function findEditedLegacyFns(oldContent, oldFns, newContent, newFns) {
  const result = new Map();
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
    list.push({ fn, slice: sliceFnBody(oldLines, fn) });
  }

  for (const fn of newFns) {
    const candidates = oldByName.get(fn.name);
    if (!candidates || candidates.length === 0) {
      result.set(fn.name, { oldFn: null, touched: true });
      continue;
    }
    const newSlice = sliceFnBody(newLines, fn);
    const unchanged = candidates.find(c => c.slice === newSlice);
    if (unchanged) {
      if (!result.has(fn.name)) result.set(fn.name, { oldFn: unchanged.fn, touched: false });
      continue;
    }
    const maxOld = candidates.reduce((best, cur) => (cur.fn.lines > best.lines ? cur.fn : best), candidates[0].fn);
    result.set(fn.name, { oldFn: maxOld, touched: true });
  }
  return result;
}

export function getTouchedFnMapForFile(root, relFile, scanFunctionsFn, curContent, curFns, headCache) {
  if (headCache.has(relFile)) return headCache.get(relFile);
  let headText = null;
  try {
    headText = execFileSync('git', ['show', `HEAD:${relFile}`], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    headCache.set(relFile, null);
    return null;
  }
  const ext = path.extname(relFile);
  const headDirectives = parseFileDirectives(headText);
  const headStripped = stripCodeByLine(headText, ext);
  const headFns = scanFunctionsFn(headText, ext, headDirectives, headStripped);
  const content = curContent ?? fs.readFileSync(path.join(root, relFile), 'utf8');
  const map = findEditedLegacyFns(headText, headFns, content, curFns);
  headCache.set(relFile, map);
  return map;
}

export function computeStepDownRequirement({ metric, defaultCap, baselineCap, stepDown, customCap, touched }) {
  if (!touched || customCap || !baselineCap || baselineCap <= defaultCap) return null;
  const requiredCap = Math.max(defaultCap, baselineCap - stepDown);
  if (metric <= requiredCap) return null;
  return { requiredCap, minShrink: baselineCap - requiredCap };
}
