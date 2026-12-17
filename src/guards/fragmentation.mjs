import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { stripCodeByLine } from '../lexer.mjs';
import { JS_TS_EXTS, defaultCapForFile, isSizeExemptPath, matchesPathPattern } from '../rules.mjs';
import { scanFunctions } from '../scanner.mjs';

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

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function buildCompanionTermIndex(cands) {
  const termToCands = new Map();
  for (let idx = 0; idx < cands.length; idx++) {
    const cand = cands[idx];
    const base = path.basename(cand.rel);
    const stem = base.slice(0, base.length - cand.ext.length);
    cand.stem = stem;
    cand.callers = [];
    cand.singleCallerFile = null;
    cand.singleCallerCached = null;
    const terms = [stem, ...cand.fns.map(f => f.name).filter(n => n.length >= 4).slice(0, 24)];
    for (const term of terms) {
      let set = termToCands.get(term);
      if (!set) { set = new Set(); termToCands.set(term, set); }
      set.add(idx);
    }
  }
  return termToCands;
}

function buildTermRegexChunks(terms) {
  const chunks = [];
  for (let i = 0; i < terms.length; i += 80) {
    const slice = terms.slice(i, i + 80).map(escapeRegExp);
    chunks.push(new RegExp(`\\b(?:${slice.join('|')})\\b`, 'g'));
  }
  return chunks;
}

function indexCorpusGroupCallers(root, cands, corpus, relPathFn, lexCache) {
  const termToCands = buildCompanionTermIndex(cands);
  const regexChunks = buildTermRegexChunks([...termToCands.keys()]);
  let remaining = cands.length;

  for (const file of corpus) {
    if (remaining === 0) break;
    const otherRel = relPathFn(root, file);
    const cached = lexCache?.get(otherRel);
    const text = cached?.strippedText ?? cached?.content ?? readFileOrNull(file);
    if (text === null) continue;
    const hitCands = new Set();
    for (const re of regexChunks) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const owners = termToCands.get(m[0]);
        if (owners) for (const idx of owners) hitCands.add(idx);
      }
    }
    for (const idx of hitCands) {
      const cand = cands[idx];
      if (cand.rel === otherRel || cand.callers.length >= 2) continue;
      cand.callers.push(otherRel);
      if (cand.callers.length === 1) {
        cand.singleCallerFile = file;
        cand.singleCallerCached = cached;
      } else {
        remaining--;
      }
    }
  }
}

function isFragmentationExempt(rel, sizeExclude, extraExclude) {
  if (isSizeExemptPath(rel, sizeExclude)) return true;
  return extraExclude.some(ex => matchesPathPattern(rel, ex));
}

function scanFileSignatureBloat(rel, ext, fns, directives, strippedLines, fragCfg) {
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
    if (options.filterRelSet && !options.filterRelSet.has(rel)) continue;
    if (isFragmentationExempt(rel, sizeExclude, fragCfg.exclude)) continue;
    const fns = fnsByFile?.[rel];
    if (!fns?.length) continue;
    const ext = path.extname(rel);
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? readFileOrNull(file);
    if (content === null) continue;
    const directives = cached?.directives ?? parseFileDirectives(content, ext);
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
  if (!fragCfg.companionWarn || options.skipWarnings || options.skipCompanion) return [];
  const { walkSourceFiles, relPath, fnsByFile, lexCache, allLineCounts } = options;
  const sizeExclude = config.fileSize?.exclude ?? [];
  const allRoots = config.roots ?? ['.'];
  const ignore = config.ignore ?? [];

  const candidates = [];
  for (const file of sizeFiles) {
    const rel = relPath(root, file);
    if (!COMPANION_SPLIT_RE.test(rel) || isFragmentationExempt(rel, sizeExclude, fragCfg.exclude)) continue;
    const ext = path.extname(rel);
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? readFileOrNull(file);
    if (content === null) continue;
    const directives = cached?.directives ?? parseFileDirectives(content, ext);
    if (directives.ignoreFile || isLineIgnoredByDirective(directives, 1, 'fragmentation')) continue;
    const fns = fnsByFile?.[rel] ?? [];
    if (fns.length === 0) continue;
    candidates.push({ rel, ext, fns, lines: content.split('\n').length });
  }
  if (candidates.length === 0) return [];

  const groupsByKey = new Map();
  for (const cand of candidates) {
    const exts = companionCorpusExtsFor(cand.ext);
    const cacheKey = exts.join(',');
    let grp = groupsByKey.get(cacheKey);
    if (!grp) { grp = { exts, cands: [] }; groupsByKey.set(cacheKey, grp); }
    grp.cands.push(cand);
  }

  const smells = [];
  for (const { exts, cands } of groupsByKey.values()) {
    const corpus = walkSourceFiles(root, allRoots, exts, ignore, null);
    indexCorpusGroupCallers(root, cands, corpus, relPath, lexCache);
    for (const cand of cands) {
      if (cand.callers.length !== 1) continue;
      if (JS_TS_EXT_SET.has(cand.ext) && cand.singleCallerFile) {
        const rawText = cand.singleCallerCached?.content ?? readFileOrNull(cand.singleCallerFile) ?? '';
        if (isIntentionalLazyImportCaller(rawText, cand.stem)) continue;
      }
      const callerRel = cand.callers[0];
      const callerLines = getLineCount(root, callerRel, allLineCounts, lexCache);
      const callerCap = defaultCapForFile(callerRel, config.fileSize);
      if (callerLines + cand.lines > callerCap) continue;
      smells.push({ file: cand.rel, caller: callerRel, fnCount: cand.fns.length, lines: cand.lines });
    }
  }
  return smells;
}

export function measureFragmentation(root, config, sizeFiles, options = {}) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  const runCompanion = fragCfg.companionWarn && !options.skipCompanion && !options.skipWarnings;
  if (fragCfg.mode === 'off' && !runCompanion) {
    return { signatureBloat: [], currentSignatureBloat: {}, companionSplits: [] };
  }
  const sigRes = fragCfg.mode === 'off'
    ? { signatureBloat: [], currentSignatureBloat: {} }
    : scanSignatureBloat(root, config, fragCfg, sizeFiles, options);
  const companionSplits = runCompanion
    ? scanCompanionSplits(root, config, fragCfg, sizeFiles, options)
    : [];
  return { ...sigRes, companionSplits };
}

function formatSignatureBloatDetail(item, allowed) {
  return item.kind === 'props'
    ? `destructures ${item.count} props > cap ${allowed} — prop-drilling / forced-split smell; ` +
      'merge back into cohesive parent or pass a domain model'
    : `takes ${item.count} params > cap ${allowed} — forced-split helper smell; ` +
      'merge back into caller or pass a cohesive context struct';
}

export function evaluatePreEditSignatureBloat(ctx) {
  const {
    rel, ext, oldContent, projectedContent, newDirectives, newStripped, newFns,
    config, inSizeScope, sizeExclude, getOldCtx, denyErrors,
  } = ctx;
  if (!inSizeScope || newDirectives?.ignoreFile) return;
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  if (fragCfg.mode !== 'error') return;
  if (isFragmentationExempt(rel, sizeExclude ?? config.fileSize?.exclude ?? [], fragCfg.exclude)) return;

  const fns = Array.isArray(newFns)
    ? newFns
    : scanFunctions(projectedContent, ext, newDirectives, newStripped);
  const hits = scanFileSignatureBloat(rel, ext, fns, newDirectives, newStripped, fragCfg);
  if (hits.length === 0) return;

  const baseline = fragCfg.baseline;
  let oldCountByKey = null;
  const getOldCountByKey = () => {
    if (oldCountByKey !== null) return oldCountByKey;
    oldCountByKey = new Map();
    if (!oldContent) return oldCountByKey;
    const old = getOldCtx();
    const oldFns = Array.isArray(old?.fns)
      ? old.fns
      : scanFunctions(oldContent, ext, old?.directives, old?.stripped);
    for (const item of scanFileSignatureBloat(rel, ext, oldFns, old?.directives, old?.stripped, fragCfg)) {
      oldCountByKey.set(item.fnKey, Math.max(oldCountByKey.get(item.fnKey) ?? 0, item.count));
    }
    return oldCountByKey;
  };

  for (const item of hits) {
    const baseCap = baseline[item.fnKey] ?? item.cap;
    if (item.count <= baseCap) continue;
    const oldCount = getOldCountByKey().get(item.fnKey) ?? 0;
    const allowed = Math.max(baseCap, oldCount);
    if (item.count > allowed) {
      denyErrors.push(
        `[pre-edit:fragmentation] ${item.file}:${item.line} '${item.name}' ${formatSignatureBloatDetail(item, allowed)}`
      );
    }
  }
}

export function evaluateFragmentation(m, config, filterRelSet, errors, tightenHints) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  if (fragCfg.mode !== 'error') return;
  const baseline = fragCfg.baseline;

  for (const item of m.signatureBloat ?? []) {
    const allowed = baseline[item.fnKey] ?? item.cap;
    if (item.count > allowed) {
      errors.push(`[fragmentation] ${item.file}:${item.line} '${item.name}' ${formatSignatureBloatDetail(item, allowed)}`);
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
