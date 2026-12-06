import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { stripCodeByLine } from './lexer.mjs';
import { JS_TS_EXTS, defaultCapForFile, isSizeExemptPath, matchesPathPattern } from './rules.mjs';

export const DEFAULT_MAX_PARAMS = 7;
export const DEFAULT_MAX_PROPS = 12;

const COMPANION_SPLIT_RE = /(?:[_-](?:helpers?|parts?|sections?|fragments?|extra|part\d+))(?=\.[^.]+$)/i;
const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const UI_COMPONENT_EXT_SET = new Set(['.tsx', '.jsx', '.vue', '.svelte']);
const SKIP_PARAM_FN_NAMES = new Set(['constructor', 'new', '__init__', '__new__']);

export function resolveFragmentationConfig(raw) {
  if (raw === undefined || raw === null) {
    return {
      mode: 'off',
      maxParams: DEFAULT_MAX_PARAMS,
      maxProps: DEFAULT_MAX_PROPS,
      companionWarn: false,
      exclude: [],
      baseline: {},
    };
  }
  if (typeof raw === 'string') {
    return {
      mode: raw,
      maxParams: DEFAULT_MAX_PARAMS,
      maxProps: DEFAULT_MAX_PROPS,
      companionWarn: raw !== 'off',
      exclude: [],
      baseline: {},
    };
  }
  return {
    mode: raw.mode ?? 'error',
    maxParams: raw.maxParams ?? DEFAULT_MAX_PARAMS,
    maxProps: raw.maxProps ?? DEFAULT_MAX_PROPS,
    companionWarn: raw.companionWarn !== false,
    exclude: raw.exclude ?? [],
    baseline: raw.baseline ?? {},
  };
}

function hasMatchingGtAhead(text, startIdx) {
  let nested = 0;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '=' && text[i + 1] === '>') {
      i++;
      continue;
    }
    if (ch === '<') nested++;
    else if (ch === '>') {
      if (nested === 0) return true;
      nested--;
    }
  }
  return false;
}

function splitTopLevel(text) {
  const parts = [];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;
  let start = 0;
  let prevNonSpace = '';

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';
    if (ch === '=' && next === '>') {
      i++;
      prevNonSpace = '>';
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<' && /[A-Za-z_$>\]<]/.test(prevNonSpace) && hasMatchingGtAhead(text, i + 1)) angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
    if (!/\s/.test(ch)) prevNonSpace = ch;
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractMatchingSpan(text, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return { inside: text.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function findFnParamSpan(strippedLines, fn, ext) {
  const startIdx = Math.max(0, fn.startLine - 1);
  const maxLines = Math.min(strippedLines.length, startIdx + 60);
  const slice = strippedLines.slice(startIdx, maxLines).join('\n');
  const nameRe = new RegExp(`\\b${fn.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
  const m = nameRe.exec(slice);
  if (!m) return null;

  let i = m.index + m[0].length;
  let angleDepth = 0;
  while (i < slice.length) {
    const ch = slice[i];
    const next = slice[i + 1] ?? '';
    if (ch === '=' && next === '>') return null;
    if (ch === '{' && angleDepth === 0) return null;
    if (ch === '<') {
      angleDepth++;
      i++;
      continue;
    }
    if (ch === '>' && angleDepth > 0) {
      angleDepth--;
      i++;
      continue;
    }
    if (ch === '(' && angleDepth === 0) {
      const span = extractMatchingSpan(slice, i, '(', ')');
      return span ? span.inside : null;
    }
    if (ext === '.py' && ch === ':') return null;
    i++;
  }
  return null;
}

function isReceiverParam(seg, ext) {
  if (ext === '.rs') return /^(?:&\s*(?:mut\s+)?)?(?:mut\s+)?self(?:\s*:|$)/.test(seg);
  if (ext === '.py') return /^(?:self|cls)(?:\s*[:=]|$)/.test(seg);
  if (JS_TS_EXT_SET.has(ext)) return /^this(?:\s*:|$)/.test(seg);
  return false;
}

function inspectFunctionSignature(strippedLines, fn, ext) {
  if (!fn?.name || !fn.startLine) return null;
  const inside = findFnParamSpan(strippedLines, fn, ext);
  if (inside === null) return null;
  const rawParams = splitTopLevel(inside);
  if (rawParams.length === 0) return { kind: 'params', count: 0 };

  // Destructured props object: only treat PascalCase UI component signatures in JSX/SFC files as React props
  // (TS/JS options bags like `runLlm({ model, temperature, ... })` are idiomatic named parameters, not prop-drilling)
  const isUiComponentFn = UI_COMPONENT_EXT_SET.has(ext) && /^[A-Z]/.test(fn.name);
  if (isUiComponentFn && rawParams.length <= 2 && rawParams[0].startsWith('{')) {
    const braceSpan = extractMatchingSpan(rawParams[0], 0, '{', '}');
    if (braceSpan) {
      const propItems = splitTopLevel(braceSpan.inside).filter(p => !p.startsWith('...'));
      return { kind: 'props', count: propItems.length };
    }
  }

  if (SKIP_PARAM_FN_NAMES.has(fn.name)) return { kind: 'params', count: 0 };
  const effective = rawParams.filter((p, idx) => !(idx === 0 && isReceiverParam(p, ext)) && !(ext === '.py' && (p === '*' || p === '/')));
  return { kind: 'params', count: effective.length };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function companionCorpusExtsFor(ext) {
  if (JS_TS_EXT_SET.has(ext) || ext === '.vue' || ext === '.svelte') {
    return [...JS_TS_EXTS, '.vue', '.svelte'];
  }
  return [ext];
}

function isIntentionalLazyImportCaller(rawText, stem) {
  const stemEsc = escapeRegExp(stem);
  const hasStaticImport = new RegExp(`\\bfrom\\s+['"][^'"]*\\b${stemEsc}(?:\\.[a-z]+)?['"]`).test(rawText);
  if (hasStaticImport) return false;
  return new RegExp(`\\b(?:dynamic|lazy)\\s*\\([\\s\\S]{0,160}\\bimport\\s*\\([^)]*\\b${stemEsc}\\b`).test(rawText);
}

function countCompanionExternalCallers(root, rel, ext, fns, corpusFiles, relPathFn, lexCache) {
  const base = path.basename(rel);
  const stem = base.slice(0, base.length - ext.length);
  const symbolNames = (fns ?? []).map(f => f.name).filter(n => n.length >= 4);
  const terms = [stem, ...symbolNames.slice(0, 24)].map(escapeRegExp);
  const re = new RegExp(`\\b(?:${terms.join('|')})\\b`);
  const callers = [];
  let singleCallerFile = null;
  let singleCallerCached = null;

  for (const file of corpusFiles) {
    const otherRel = relPathFn(root, file);
    if (otherRel === rel) continue;
    const cached = lexCache?.get(otherRel);
    const text = cached?.strippedText ?? cached?.content ?? fs.readFileSync(file, 'utf8');
    if (re.test(text)) {
      callers.push(otherRel);
      if (callers.length === 1) {
        singleCallerFile = file;
        singleCallerCached = cached;
      } else {
        break;
      }
    }
  }
  if (callers.length === 1 && JS_TS_EXT_SET.has(ext) && singleCallerFile) {
    const rawText = singleCallerCached?.content ?? fs.readFileSync(singleCallerFile, 'utf8');
    if (isIntentionalLazyImportCaller(rawText, stem)) return [];
  }
  return callers;
}

export function isFragmentationExempt(rel, sizeExclude, extraExclude) {
  if (isSizeExemptPath(rel, sizeExclude)) return true;
  return extraExclude.some(ex => matchesPathPattern(rel, ex));
}

export function scanFileSignatureBloat(rel, ext, fns, directives, strippedLines, fragCfg) {
  if (!fns?.length || directives?.ignoreFile) return [];
  const hits = [];
  for (const fn of fns) {
    if (
      isLineIgnoredByDirective(directives, fn.startLine, 'fragmentation') ||
      isLineIgnoredByDirective(directives, fn.startLine - 1, 'fragmentation')
    ) {
      continue;
    }
    const sig = inspectFunctionSignature(strippedLines, fn, ext);
    if (!sig) continue;
    const cap = sig.kind === 'props' ? fragCfg.maxProps : fragCfg.maxParams;
    if (sig.count <= cap) continue;
    hits.push({
      file: rel,
      name: fn.name,
      fnKey: `${rel}::${fn.name}`,
      line: fn.startLine,
      kind: sig.kind,
      count: sig.count,
      cap,
    });
  }
  return hits;
}

function scanSignatureBloat(root, config, fragCfg, sizeFiles, options) {
  const { relPath, fnsByFile, lexCache } = options;
  const sizeExclude = config.fileSize?.exclude ?? [];
  const signatureBloat = [];
  const currentSignatureBloat = {};

  for (const file of sizeFiles) {
    const rel = relPath(root, file);
    if (isFragmentationExempt(rel, sizeExclude, fragCfg.exclude)) continue;
    const fns = fnsByFile?.[rel];
    if (!fns?.length) continue;
    const ext = path.extname(rel);
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? fs.readFileSync(file, 'utf8');
    const directives = cached?.directives ?? parseFileDirectives(content);
    if (directives.ignoreFile) continue;
    const strippedLines = cached?.strippedLines ?? stripCodeByLine(content, ext);

    for (const item of scanFileSignatureBloat(rel, ext, fns, directives, strippedLines, fragCfg)) {
      currentSignatureBloat[item.fnKey] = Math.max(currentSignatureBloat[item.fnKey] ?? 0, item.count);
      signatureBloat.push(item);
    }
  }
  return { signatureBloat, currentSignatureBloat };
}

function getLineCount(root, rel, allLineCounts, lexCache) {
  if (typeof allLineCounts?.[rel] === 'number') return allLineCounts[rel];
  const cached = lexCache?.get(rel)?.content;
  if (typeof cached === 'string') return cached.split('\n').length;
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8').split('\n').length;
  } catch {
    return 0;
  }
}

function scanCompanionSplits(root, config, fragCfg, sizeFiles, options) {
  if (!fragCfg.companionWarn || options.skipWarnings) return [];
  const { walkSourceFiles, relPath, fnsByFile, lexCache, allLineCounts } = options;
  const sizeExclude = config.fileSize?.exclude ?? [];
  const allRoots = config.roots ?? ['.'];
  const ignore = config.ignore ?? [];

  const candidates = [];
  for (const file of sizeFiles) {
    const rel = relPath(root, file);
    if (!COMPANION_SPLIT_RE.test(rel) || isFragmentationExempt(rel, sizeExclude, fragCfg.exclude)) continue;
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? fs.readFileSync(file, 'utf8');
    const directives = cached?.directives ?? parseFileDirectives(content);
    if (directives.ignoreFile || isLineIgnoredByDirective(directives, 1, 'fragmentation')) continue;
    const fns = fnsByFile?.[rel] ?? [];
    if (fns.length === 0) continue;
    candidates.push({ rel, ext: path.extname(rel), fns, lines: content.split('\n').length });
  }
  if (candidates.length === 0) return [];

  const corpusByKey = new Map();
  const smells = [];
  for (const cand of candidates) {
    const exts = companionCorpusExtsFor(cand.ext);
    const cacheKey = exts.join(',');
    let corpus = corpusByKey.get(cacheKey);
    if (!corpus) {
      corpus = walkSourceFiles(root, allRoots, exts, ignore, null);
      corpusByKey.set(cacheKey, corpus);
    }
    const callers = countCompanionExternalCallers(root, cand.rel, cand.ext, cand.fns, corpus, relPath, lexCache);
    if (callers.length === 1) {
      const callerRel = callers[0];
      const callerLines = getLineCount(root, callerRel, allLineCounts, lexCache);
      const callerCap = defaultCapForFile(callerRel, config.fileSize);
      if (callerLines + cand.lines > callerCap) continue;
      smells.push({
        file: cand.rel,
        caller: callerRel,
        fnCount: cand.fns.length,
        lines: cand.lines,
      });
    }
  }
  return smells;
}

export function measureFragmentation(root, config, sizeFiles, options) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  if (fragCfg.mode === 'off' && !fragCfg.companionWarn) {
    return { signatureBloat: [], currentSignatureBloat: {}, companionSplits: [] };
  }
  const sigRes = fragCfg.mode === 'off'
    ? { signatureBloat: [], currentSignatureBloat: {} }
    : scanSignatureBloat(root, config, fragCfg, sizeFiles, options);
  const companionSplits = scanCompanionSplits(root, config, fragCfg, sizeFiles, options);
  return { ...sigRes, companionSplits };
}

export function evaluateFragmentation(m, config, filterRelSet, errors, tightenHints) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  if (fragCfg.mode !== 'error') return;
  const baseline = fragCfg.baseline;

  for (const item of m.signatureBloat ?? []) {
    const allowed = baseline[item.fnKey] ?? item.cap;
    if (item.count > allowed) {
      const detail = item.kind === 'props'
        ? `destructures ${item.count} props > cap ${allowed} — prop-drilling / forced-split smell; ` +
          'merge back into cohesive parent or pass a domain model'
        : `takes ${item.count} params > cap ${allowed} — forced-split helper smell; ` +
          'merge back into caller or pass a cohesive context struct';
      errors.push(`[fragmentation] ${item.file}:${item.line} '${item.name}' ${detail}`);
    } else if (baseline[item.fnKey] && item.count < baseline[item.fnKey]) {
      tightenHints.push(`fragmentation ${item.fnKey} reduced to ${item.count} (watermark ${baseline[item.fnKey]})`);
    }
  }

  for (const [fnKey, prev] of Object.entries(baseline)) {
    const file = fnKey.split('::')[0];
    if (filterRelSet && !filterRelSet.has(file)) continue;
    if (!(fnKey in (m.currentSignatureBloat ?? {}))) {
      tightenHints.push(`fragmentation ${fnKey} cleaned (watermark ${prev})`);
    }
  }
}

export function formatFragmentationWarnings(m, config) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  const warnings = [];
  if (fragCfg.mode === 'warn') {
    const baseline = fragCfg.baseline;
    for (const item of m.signatureBloat ?? []) {
      const allowed = baseline[item.fnKey] ?? item.cap;
      if (item.count <= allowed) continue;
      const unit = item.kind === 'props' ? 'props' : 'params';
      warnings.push(
        `[yellow-zone] [fragmentation] ${item.file}:${item.line} '${item.name}' has ${item.count} ${unit} > cap ${allowed} — ` +
          'avoid forced splitting / prop drilling'
      );
    }
  }
  if (fragCfg.companionWarn) {
    for (const s of m.companionSplits ?? []) {
      warnings.push(
        `[fragmentation-warn] ${s.file} (${s.lines}L, ${s.fnCount} fn) is only referenced by '${s.caller}' — ` +
          'suspect forced companion split; consider merging back if cohesive'
      );
    }
  }
  return warnings;
}
