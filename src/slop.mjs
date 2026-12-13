import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { scanFileLex, scanLinesLex } from './lexer.mjs';
import { JS_TS_EXTS, matchesPathPattern, placeholderSizeExcludes, resolvePlaceholderRoots } from './rules.mjs';
import { resolveGitDir } from './stats.mjs';

const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const DEFAULT_DUP_MIN_LINES = 10;
const DEFAULT_DUP_MIN_BODY_LINES = 8;
const DEFAULT_DUP_MIN_TOKENS = 40;
const CACHE_VERSION = 1;
const CACHE_FILENAME = 'code-ratchet.cache.json';

const RUST_TEST_STOP_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;
const PLACEHOLDER_THROW_RE =
  /\bthrow\s+new\s+\w*Error\s*\(\s*['"`][^'"`]*(?:\btodo\b|not\s+implemented|unimplemented|\bplaceholder\b|\bstub\b|\bfixme\b)/i;
const RUST_TODO_RE = /\b(?:todo|unimplemented)!\s*\(/;
const GO_TODO_PANIC_RE =
  /\bpanic\s*\(\s*["'`][^"'`]*(?:\btodo\b|not\s+implemented|unimplemented|\bplaceholder\b|\bstub\b)/i;
const PY_TODO_RAISE_RE =
  /\braise\s+NotImplementedError\s*\(\s*['"][^'"]*(?:\btodo\b|\bplaceholder\b|\bstub\b|\bfixme\b)/i;
const LAZY_COMMENT_RE = new RegExp(
  '(?:\\.\\.\\.\\s*(?:existing|rest\\s+of|remaining|unchanged|omitted|same\\s+as|implement\\s+here|' +
    'insert\\s+[\\w\\s]+here)|(?:existing\\s+code|rest\\s+of\\s+(?:the\\s+)?(?:file|code|implementation)|' +
    'unchanged\\s+code|omitted\\s+for\\s+brevity)\\s*\\.\\.\\.)',
  'i'
);
const NOOP_NAME_RE = /(?:^|_)(?:noop|no_?op|empty)(?:$|_)/i;

const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'return',
  'throw', 'try', 'catch', 'finally', 'const', 'let', 'var', 'function', 'async', 'await', 'class',
  'new', 'typeof', 'instanceof', 'in', 'of', 'void', 'delete', 'yield', 'true', 'false', 'null',
  'undefined', 'this', 'super', 'import', 'export', 'from', 'as', 'type', 'interface', 'enum',
  'fn', 'pub', 'mut', 'match', 'impl', 'struct', 'trait', 'use', 'mod', 'ref', 'self', 'Self',
  'Some', 'None', 'Ok', 'Err', 'where', 'loop', 'func', 'package', 'defer', 'go', 'chan', 'select',
  'range', 'make', 'len', 'cap', 'nil', 'err', 'def', 'elif', 'except', 'pass', 'raise', 'with',
  'lambda', 'True', 'False', 'and', 'or', 'not', 'is',
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchingDelim(str, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === openCh) depth++;
    else if (str[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractBraceFunctionBody(bodyLines, ext) {
  if (ext === '.py') return bodyLines.slice(1).join('\n');
  const joined = bodyLines.join('\n');
  const openParen = joined.indexOf('(');
  if (openParen !== -1) {
    const closeParen = findMatchingDelim(joined, openParen, '(', ')');
    if (closeParen === -1) return null;
    const firstBrace = joined.indexOf('{', closeParen + 1);
    const arrowIdx = joined.indexOf('=>', closeParen + 1);
    const openBrace =
      arrowIdx !== -1 && (firstBrace === -1 || arrowIdx < firstBrace)
        ? joined.indexOf('{', arrowIdx + 2)
        : firstBrace;
    if (openBrace === -1) return null;
    const closeBrace = findMatchingDelim(joined, openBrace, '{', '}');
    return closeBrace === -1 ? null : joined.slice(openBrace + 1, closeBrace);
  }
  const openBrace = joined.indexOf('{');
  if (openBrace === -1) return null;
  const closeBrace = findMatchingDelim(joined, openBrace, '{', '}');
  return closeBrace === -1 ? null : joined.slice(openBrace + 1, closeBrace);
}

function detectCodePlaceholderOnLine(raw, code, ext) {
  if (ext === '.rs') return RUST_TODO_RE.test(code) ? 'rust-todo-macro' : null;
  if (ext === '.go') return GO_TODO_PANIC_RE.test(raw) && /\bpanic\s*\(/.test(code) ? 'go-todo-panic' : null;
  if (ext === '.py') return PY_TODO_RAISE_RE.test(raw) && /\braise\b/.test(code) ? 'py-todo-raise' : null;
  if (JS_TS_EXT_SET.has(ext) && PLACEHOLDER_THROW_RE.test(raw) && /\bthrow\b/.test(code)) {
    return 'js-todo-throw';
  }
  return null;
}

function isEmptyExportedStub(codeLines, fn, ext, directives) {
  if (!JS_TS_EXT_SET.has(ext) || NOOP_NAME_RE.test(fn.name)) return false;
  if (isLineIgnoredByDirective(directives, fn.startLine, 'placeholder')) return false;
  if (isLineIgnoredByDirective(directives, fn.startLine - 1, 'placeholder')) return false;
  const firstTrim = (codeLines[fn.startLine - 1] ?? '').trim();
  if (!firstTrim.startsWith('export ')) return false;
  const body = codeLines.slice(fn.startLine - 1, fn.startLine - 1 + Math.max(fn.lines, 12));
  const inner = extractBraceFunctionBody(body, ext);
  return inner !== null && inner.trim() === '';
}

export function scanPlaceholdersInFile(content, ext, fns, precomputedDirectives, precomputedLex) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const rawLines = content.split('\n');
  const lex = precomputedLex ?? scanLinesLex(rawLines, { includeHtml: true, ext });
  const hits = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (ext === '.rs' && RUST_TEST_STOP_RE.test(raw)) break;
    const lineNum = i + 1;
    if (isLineIgnoredByDirective(directives, lineNum, 'placeholder')) continue;
    if (isLineIgnoredByDirective(directives, lineNum - 1, 'placeholder')) continue;

    const comment = lex.commentLines[i] ?? '';
    if (comment && LAZY_COMMENT_RE.test(comment)) {
      hits.push({ line: lineNum, kind: 'lazy-omission-comment', detail: comment.trim().slice(0, 72) });
      continue;
    }
    const kind = detectCodePlaceholderOnLine(raw, lex.codeLines[i] ?? '', ext);
    if (kind) hits.push({ line: lineNum, kind, detail: raw.trim().slice(0, 72) });
  }

  for (const fn of fns ?? []) {
    if (isEmptyExportedStub(lex.codeLines, fn, ext, directives)) {
      hits.push({ line: fn.startLine, kind: 'empty-exported-fn', detail: `empty body in '${fn.name}'` });
    }
  }
  return hits;
}

function canonicalFunctionHash(bodyLines, ext, minBodyLines, minTokens) {
  const inner = extractBraceFunctionBody(bodyLines, ext);
  if (inner === null) return null;
  const nonEmptyLines = inner.split('\n').map(l => l.trim()).filter(Boolean);
  if (nonEmptyLines.length < minBodyLines) return null;

  const tokens = inner.match(/[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|===|!==|==|!=|<=|>=|=>|&&|\|\||\?\?|\.\.\.|[^\s]/g);
  if (!tokens || tokens.length < minTokens) return null;

  const symMap = new Map();
  let nextId = 0;
  let anchor = '';
  const norm = new Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (/^\d/.test(tok)) {
      norm[i] = '0';
    } else if (/^[A-Za-z_$]/.test(tok)) {
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const isObjKey = (prev === '{' || prev === ',') && next === ':';
      if (KEYWORDS.has(tok) || prev === '.' || prev === '?.' || next === '(' || isObjKey) {
        norm[i] = tok;
        if (!KEYWORDS.has(tok) && tok.length > anchor.length && tok.length >= 4) anchor = tok;
      } else {
        let id = symMap.get(tok);
        if (!id) {
          id = `$${nextId++}`;
          symMap.set(tok, id);
        }
        norm[i] = id;
      }
    } else {
      norm[i] = tok;
    }
  }
  const hash = crypto.createHash('sha1').update(norm.join(' ')).digest('hex').slice(0, 16);
  return { hash, tokens: tokens.length, anchor };
}

function resolvePlaceholderConfig(raw) {
  if (!raw) return { enabled: false, exclude: [], baseline: {} };
  return { enabled: raw.enabled !== false, exclude: raw.exclude ?? [], baseline: raw.baseline ?? {} };
}

function resolveDuplicateCodeConfig(raw) {
  const defaults = {
    mode: 'warn', minLines: DEFAULT_DUP_MIN_LINES, minTokens: DEFAULT_DUP_MIN_TOKENS, exclude: [], baseline: [],
  };
  if (raw === undefined) return defaults;
  if (typeof raw === 'string') return { ...defaults, mode: raw };
  return {
    mode: raw.mode ?? 'error',
    minLines: raw.minLines ?? DEFAULT_DUP_MIN_LINES,
    minTokens: raw.minTokens ?? DEFAULT_DUP_MIN_TOKENS,
    exclude: raw.exclude ?? [],
    baseline: raw.baseline ?? [],
  };
}

export function formatDuplicatePairKey(a, b) {
  const left = `${a.file}::${a.name}`;
  const right = `${b.file}::${b.name}`;
  return left <= right ? `${left}<==>${right}` : `${right}<==>${left}`;
}

function resolveGitCachePath(root) {
  const gitDir = resolveGitDir(root);
  return gitDir ? path.join(gitDir, CACHE_FILENAME) : null;
}

function readDiskDupCache(cachePath, dupCfg) {
  if (!cachePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (
      parsed?.v === CACHE_VERSION &&
      parsed.minLines === dupCfg.minLines &&
      parsed.minTokens === dupCfg.minTokens &&
      parsed.files &&
      typeof parsed.files === 'object'
    ) {
      return parsed.files;
    }
  } catch {
    /* fail-open on missing or corrupt cache */
  }
  return null;
}

function writeDiskDupCache(cachePath, dupCfg, filesMap) {
  if (!cachePath) return;
  try {
    const payload = JSON.stringify({
      v: CACHE_VERSION, minLines: dupCfg.minLines, minTokens: dupCfg.minTokens, files: filesMap,
    });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    /* ignore read-only or concurrent cache write failures */
  }
}

function getOrBuildFullEntry(file, rel, ext, cache, scanFunctionsFn) {
  let entry = cache.get(rel);
  if (!entry) {
    const content = fs.readFileSync(file, 'utf8');
    const directives = parseFileDirectives(content);
    const lex = scanFileLex(content, ext);
    entry = {
      content,
      directives,
      lex,
      strippedLines: lex.codeLines,
      strippedText: lex.codeLines.join('\n'),
      refText: lex.refCodeLines.join('\n'),
      codeWithStringsLines: lex.codeWithStringsLines,
    };
    cache.set(rel, entry);
  }
  if (!entry.directives) entry.directives = parseFileDirectives(entry.content);
  if (!entry.lex) {
    const lex = scanFileLex(entry.content, ext);
    entry.lex = lex;
    entry.strippedLines ??= lex.codeLines;
    entry.strippedText ??= lex.codeLines.join('\n');
    entry.refText ??= lex.refCodeLines.join('\n');
    entry.codeWithStringsLines ??= lex.codeWithStringsLines;
  }
  if (!entry.strippedLines) {
    entry.strippedLines = entry.lex.codeLines;
    entry.strippedText = entry.strippedLines.join('\n');
  }
  if (!entry.fns) entry.fns = scanFunctionsFn(entry.content, ext, entry.directives, entry.strippedLines);
  return entry;
}

function fingerprintFileFunctions(file, rel, ext, dupCfg, cache, scanFunctionsFn) {
  const entry = getOrBuildFullEntry(file, rel, ext, cache, scanFunctionsFn);
  if (entry.directives.ignoreFile) return [];
  const minBodyLines = Math.min(DEFAULT_DUP_MIN_BODY_LINES, Math.max(4, dupCfg.minLines - 2));
  const out = [];
  for (const fn of entry.fns) {
    if (fn.lines < dupCfg.minLines) continue;
    if (isLineIgnoredByDirective(entry.directives, fn.startLine, 'duplicate-code')) continue;
    if (isLineIgnoredByDirective(entry.directives, fn.startLine - 1, 'duplicate-code')) continue;
    const body = entry.strippedLines.slice(fn.startLine - 1, fn.startLine - 1 + fn.lines);
    const fp = canonicalFunctionHash(body, ext, minBodyLines, dupCfg.minTokens);
    if (fp) out.push({ file: rel, name: fn.name, line: fn.startLine, lines: fn.lines, ...fp });
  }
  return out;
}

function statSafe(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function loadOrComputeFileFns(file, rel, dupCfg, state) {
  const st = statSafe(file);
  const cached = st && state.diskFiles?.[rel];
  if (cached && cached.m === st.mtimeMs && cached.s === st.size) {
    state.nextDiskFiles[rel] = cached;
    return cached.fns.map(f => ({ file: rel, ...f }));
  }
  if (state.anchorRe && !state.forceCacheBuild) {
    const raw = state.lexCache.get(rel)?.content ?? fs.readFileSync(file, 'utf8');
    if (!state.anchorRe.test(raw)) return [];
  }
  const recs = fingerprintFileFunctions(file, rel, path.extname(rel), dupCfg, state.lexCache, state.scanFunctions);
  if (st) {
    state.nextDiskFiles[rel] = {
      m: st.mtimeMs,
      s: st.size,
      fns: recs.map(({ name, line, lines, tokens, hash, anchor }) => ({ name, line, lines, tokens, hash, anchor })),
    };
    state.cacheDirty = true;
  }
  return recs;
}

function buildAnchorRegex(targetRecs) {
  const anchors = new Set();
  for (const rec of targetRecs) {
    if (!rec.anchor) return null;
    anchors.add(rec.anchor);
  }
  if (anchors.size === 0) return null;
  return new RegExp([...anchors].map(escapeRegExp).join('|'));
}

function buildPairsFromGroups(groups) {
  const pairs = [];
  const pairKeys = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => `${a.file}::${a.name}`.localeCompare(`${b.file}::${b.name}`));
    const primary = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const key = formatDuplicatePairKey(primary, sorted[i]);
      pairs.push({ a: primary, b: sorted[i], key });
      pairKeys.push(key);
    }
  }
  return { duplicatePairs: pairs, currentDuplicatePairs: [...new Set(pairKeys)].sort() };
}

function collectDuplicatePairs(root, config, dupCfg, options, lexCache) {
  const { walkSourceFiles, relPath, isSizeExemptPath, scanFunctions, filterRelSet, changedFilterSet } = options;
  const sizeExclude = config.fileSize?.exclude ?? [];
  const allEligible = walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? []).filter(
    file => {
      const rel = relPath(root, file);
      if (isSizeExemptPath(rel, sizeExclude)) return false;
      return !dupCfg.exclude.some(ex => matchesPathPattern(rel, ex));
    }
  );

  const cachePath = resolveGitCachePath(root);
  const diskFiles = readDiskDupCache(cachePath, dupCfg);
  const scopeSet = filterRelSet ?? changedFilterSet;
  const state = {
    diskFiles,
    nextDiskFiles: diskFiles ? { ...diskFiles } : {},
    cacheDirty: !diskFiles,
    forceCacheBuild: !scopeSet,
    anchorRe: null,
    lexCache,
    scanFunctions,
  };

  const groups = new Map();
  const addRec = rec => {
    let list = groups.get(rec.hash);
    if (!list) {
      list = [];
      groups.set(rec.hash, list);
    }
    list.push(rec);
  };

  let targetHashes = null;
  if (scopeSet) {
    targetHashes = new Set();
    const targetRecs = [];
    for (const file of allEligible) {
      const rel = relPath(root, file);
      if (!scopeSet.has(rel)) continue;
      for (const rec of loadOrComputeFileFns(file, rel, dupCfg, state)) {
        targetHashes.add(rec.hash);
        targetRecs.push(rec);
        addRec(rec);
      }
    }
    if (targetHashes.size === 0) return { duplicatePairs: [], currentDuplicatePairs: [] };
    if (!diskFiles) state.anchorRe = buildAnchorRegex(targetRecs);
  }

  for (const file of allEligible) {
    const rel = relPath(root, file);
    if (scopeSet && scopeSet.has(rel)) continue;
    for (const rec of loadOrComputeFileFns(file, rel, dupCfg, state)) {
      if (targetHashes && !targetHashes.has(rec.hash)) continue;
      addRec(rec);
    }
  }

  if (state.cacheDirty && !options.readOnly && (!scopeSet || Boolean(diskFiles))) {
    writeDiskDupCache(cachePath, dupCfg, state.nextDiskFiles);
  }
  return buildPairsFromGroups(groups);
}

export function measureSlopAndDuplicates(root, config, options) {
  const cache = options.lexCache ?? new Map();
  const placeholderCfg = resolvePlaceholderConfig(config.placeholder);
  const dupCfg = resolveDuplicateCodeConfig(config.duplicateCode);

  const currentPlaceholders = {};
  const placeholderDetails = {};

  if (placeholderCfg.enabled) {
    const { walkSourceFiles, relPath, isSizeExemptPath, scanFunctions, filterRelSet, changedFilterSet } = options;
    const scopeSet = filterRelSet ?? changedFilterSet;
    const phExcludes = placeholderSizeExcludes(config.fileSize?.exclude ?? []);
    const files = walkSourceFiles(root, resolvePlaceholderRoots(config), config.extensions ?? [], config.ignore ?? [], scopeSet).filter(
      file => {
        const rel = relPath(root, file);
        if (isSizeExemptPath(rel, phExcludes)) return false;
        return !placeholderCfg.exclude.some(ex => matchesPathPattern(rel, ex));
      }
    );
    for (const file of files) {
      const rel = relPath(root, file);
      const ext = path.extname(rel);
      const entry = getOrBuildFullEntry(file, rel, ext, cache, scanFunctions);
      const hits = scanPlaceholdersInFile(entry.content, ext, entry.fns, entry.directives, entry.lex);
      if (hits.length > 0) {
        currentPlaceholders[rel] = hits.length;
        placeholderDetails[rel] = hits;
      }
    }
  }

  const skipDup = dupCfg.mode === 'off' || (options.skipWarnings && dupCfg.mode === 'warn');
  const dupRes = skipDup
    ? { duplicatePairs: [], currentDuplicatePairs: [] }
    : collectDuplicatePairs(root, config, dupCfg, options, cache);

  return { currentPlaceholders, placeholderDetails, ...dupRes };
}

function evaluatePlaceholderBudget(m, pCfg, scopeSet, errors, tightenHints) {
  for (const [file, hits] of Object.entries(m.placeholderDetails ?? {})) {
    const allowed = pCfg.baseline[file] ?? 0;
    if (hits.length > allowed) {
      const examples = hits.slice(0, 4).map(h => `L${h.line} [${h.kind}] ${h.detail}`).join('; ');
      errors.push(
        `[placeholder] ${file}: ${hits.length} > baseline ${allowed} (${examples}) — ` +
          'FIX: replace stub/placeholder with real implementation before finishing'
      );
    } else if (hits.length < allowed) {
      tightenHints.push(`placeholder · ${file} reduced to ${hits.length} (baseline ${allowed})`);
    }
  }
  for (const [file, allowed] of Object.entries(pCfg.baseline)) {
    if (scopeSet && !scopeSet.has(file)) continue;
    if (allowed > 0 && !(file in (m.currentPlaceholders ?? {}))) {
      tightenHints.push(`placeholder · ${file} cleaned (baseline ${allowed})`);
    }
  }
}

function pairTouchesScope(pairKey, scopeSet) {
  if (!scopeSet) return true;
  const [left, right] = pairKey.split('<==>');
  const fileA = left?.split('::')[0];
  const fileB = right?.split('::')[0];
  return Boolean((fileA && scopeSet.has(fileA)) || (fileB && scopeSet.has(fileB)));
}

export function evaluateSlopAndDuplicates(m, config, scopeSet, errors, tightenHints) {
  const pCfg = resolvePlaceholderConfig(config.placeholder);
  if (pCfg.enabled) evaluatePlaceholderBudget(m, pCfg, scopeSet, errors, tightenHints);

  const dupCfg = resolveDuplicateCodeConfig(config.duplicateCode);
  if (dupCfg.mode !== 'error') return;
  const allowedSet = new Set(dupCfg.baseline);
  const currentSet = new Set(m.currentDuplicatePairs ?? []);
  for (const { a, b, key } of m.duplicatePairs ?? []) {
    if (allowedSet.has(key)) continue;
    errors.push(
      `[duplicate-code] ${a.file}:${a.line}::${a.name} duplicates ${b.file}:${b.line}::${b.name} ` +
        `(${a.lines} lines, ${a.tokens} tokens) — FIX: extract a shared helper instead of copy-pasting logic`
    );
  }
  for (const prevKey of dupCfg.baseline) {
    if (pairTouchesScope(prevKey, scopeSet) && !currentSet.has(prevKey)) {
      tightenHints.push(`duplicate-code ${prevKey} cleaned`);
    }
  }
}

export function formatDuplicateWarnings(m, config) {
  const dupCfg = resolveDuplicateCodeConfig(config.duplicateCode);
  if (dupCfg.mode !== 'warn') return [];
  const allowedSet = new Set(dupCfg.baseline);
  return (m.duplicatePairs ?? [])
    .filter(({ key }) => !allowedSet.has(key))
    .map(
      ({ a, b }) =>
        `[yellow-zone] [duplicate-code] ${a.file}:${a.line}::${a.name} duplicates ${b.file}:${b.line}::${b.name} ` +
        `(${a.lines} lines, ${a.tokens} tokens) — FIX: extract a shared helper instead of copy-pasting logic`
    );
}
