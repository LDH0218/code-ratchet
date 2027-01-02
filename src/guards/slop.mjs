import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { findMatchingDelim, isSigTypeBrace, scanFileLex } from '../lexer.mjs';
import { JS_TS_EXTS, isTestFilePath, matchesPathPattern, placeholderSizeExcludes, resolvePlaceholderRoots } from '../rules.mjs';
import { resolveGitDir } from '../env-paths.mjs';

const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
export const DEFAULT_DUP_MIN_LINES = 10;
const DEFAULT_DUP_MIN_BODY_LINES = 8;
export const DEFAULT_DUP_MIN_TOKENS = 40;
const CACHE_VERSION = 3;
const CACHE_FILENAME = 'code-ratchet.cache.json';
const MAX_CACHE_ENTRIES = 10000;

const RUST_TEST_STOP_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;
const PLACEHOLDER_THROW_RE =
  /\bthrow\s+new\s+\w*Error\s*\(\s*(['"`])(?:\\.|(?!\1)[^\\])*(?:\btodo\b|not\s+implemented|unimplemented|\bplaceholder\b|\bstub\b|\bfixme\b)/i;
const PLACEHOLDER_THROW_TEST_RE =
  /\bthrow\s+new\s+\w*Error\s*\(\s*(['"`])(?:\\.|(?!\1)[^\\])*(?:\btodo\b|not\s+implemented|unimplemented|\bplaceholder\b|\bfixme\b)/i;
const RUST_TODO_RE = /\b(?:todo|unimplemented)!\s*\(/;
const PY_TODO_RAISE_RE =
  /\braise\s+NotImplementedError\s*\(\s*(['"])(?:\\.|(?!\1)[^\\])*(?:\btodo\b|\bplaceholder\b|\bstub\b|\bfixme\b)/i;
const PY_TODO_RAISE_TEST_RE =
  /\braise\s+NotImplementedError\s*\(\s*(['"])(?:\\.|(?!\1)[^\\])*(?:\btodo\b|\bplaceholder\b|\bfixme\b)/i;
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

function findBraceSigStart(joined) {
  if (!/^(?:export\s+)?const\s+/.test(joined.trimStart())) return 0;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '=' && joined[i + 1] !== '>' && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      return i + 1;
    }
  }
  return 0;
}

function countBracesInRange(text, from, to) {
  let n = 0;
  for (let j = from; j < to; j++) {
    if (text[j] === '{') n++;
  }
  return n;
}

function isBodyTypeBrace(prevNonWs, rawSlice, ext, braceOrdinal) {
  if (prevNonWs !== ':' && prevNonWs !== '|' && prevNonWs !== '&') return false;
  return !rawSlice || isSigTypeBrace(rawSlice, ext, braceOrdinal);
}

function findBodyOpenBraceAfterSig(joined, startPos, isArrowFn, rawSlice = null, ext = '') {
  let prevNonWs = '';
  let sawArrow = false;
  let paren = 0;
  let angle = 0;
  let braceOrdinal = rawSlice ? countBracesInRange(joined, 0, startPos) : 0;
  for (let i = startPos; i < joined.length; i++) {
    const ch = joined[i];
    if (/\s/.test(ch)) continue;
    if (paren > 0) {
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === '{') braceOrdinal++;
      prevNonWs = ch;
      continue;
    }
    if (ch === '<') { angle++; prevNonWs = ch; continue; }
    if (ch === '>' && angle > 0) { angle--; prevNonWs = ch; continue; }
    if (ch === '(') { paren = 1; prevNonWs = ch; continue; }
    if (ch === '=' && joined[i + 1] === '>') { sawArrow = true; i++; prevNonWs = '>'; continue; }
    if (ch === ';') return -1;
    if (ch === '{' && angle === 0) {
      if (isBodyTypeBrace(prevNonWs, rawSlice, ext, braceOrdinal) || (isArrowFn && !sawArrow)) {
        const end = findMatchingDelim(joined, i, '{', '}');
        if (end === -1) return -1;
        if (rawSlice) braceOrdinal += countBracesInRange(joined, i, end + 1);
        i = end;
        prevNonWs = '}';
        continue;
      }
      return i;
    }
    if (ch === '{') braceOrdinal++;
    if (sawArrow) return -1;
    prevNonWs = ch;
  }
  return -1;
}

function extractBraceFunctionBody(bodyLines, ext, rawBodyLines = null) {
  if (ext === '.py') return bodyLines.slice(1).join('\n');
  const joined = bodyLines.join('\n');
  const rawSlice = rawBodyLines ? rawBodyLines.join('\n') : null;
  const isConstArrow = /^(?:export\s+)?const\s+/.test(joined.trimStart());
  const sigStart = findBraceSigStart(joined);
  let scanPos = sigStart;
  const openParen = joined.indexOf('(', sigStart);
  const arrowFirst = joined.indexOf('=>', sigStart);
  const braceFirst = joined.indexOf('{', sigStart);
  if (openParen !== -1 && (arrowFirst === -1 || openParen < arrowFirst) && (braceFirst === -1 || openParen < braceFirst)) {
    const closeParen = findMatchingDelim(joined, openParen, '(', ')');
    if (closeParen === -1) return null;
    scanPos = closeParen + 1;
  }
  const openBrace = findBodyOpenBraceAfterSig(joined, scanPos, isConstArrow, rawSlice, ext);
  if (openBrace === -1) return null;
  const closeBrace = findMatchingDelim(joined, openBrace, '{', '}');
  return closeBrace === -1 ? null : joined.slice(openBrace + 1, closeBrace);
}

function detectCodePlaceholderOnLine(raw, code, ext, isTestFile = false) {
  if (ext === '.rs') return RUST_TODO_RE.test(code) ? 'rust-todo-macro' : null;
  if (ext === '.py') {
    const re = isTestFile ? PY_TODO_RAISE_TEST_RE : PY_TODO_RAISE_RE;
    return re.test(raw) && /\braise\b/.test(code) ? 'py-todo-raise' : null;
  }
  const jsRe = isTestFile ? PLACEHOLDER_THROW_TEST_RE : PLACEHOLDER_THROW_RE;
  if (JS_TS_EXT_SET.has(ext) && jsRe.test(raw) && /\bthrow\b/.test(code)) {
    return 'js-todo-throw';
  }
  return null;
}

function isEmptyExportedStub(codeLines, fn, ext, directives, rawLines = null) {
  if (!JS_TS_EXT_SET.has(ext) || NOOP_NAME_RE.test(fn.name)) return false;
  if (isLineIgnoredByDirective(directives, fn.startLine, 'placeholder')) return false;
  if (isLineIgnoredByDirective(directives, fn.startLine - 1, 'placeholder')) return false;
  const firstTrim = (codeLines[fn.startLine - 1] ?? '').trim();
  if (!firstTrim.startsWith('export ')) return false;
  const endIdx = fn.startLine - 1 + Math.max(fn.lines, 12);
  const body = codeLines.slice(fn.startLine - 1, endIdx);
  const rawBody = rawLines ? rawLines.slice(fn.startLine - 1, endIdx) : null;
  const inner = extractBraceFunctionBody(body, ext, rawBody);
  return inner !== null && inner.trim() === '';
}

export function scanPlaceholdersInFile(content, ext, fns, precomputedDirectives, precomputedLex, isTestFile = false) {
  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return [];
  const rawLines = content.split('\n');
  const lex = precomputedLex?.codeWithStringsLines ? precomputedLex : scanFileLex(rawLines, ext);
  const hits = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (ext === '.rs' && RUST_TEST_STOP_RE.test(lex.codeLines[i] ?? '')) break;
    const lineNum = i + 1;
    if (isLineIgnoredByDirective(directives, lineNum, 'placeholder')) continue;
    if (isLineIgnoredByDirective(directives, lineNum - 1, 'placeholder')) continue;

    const comment = lex.commentLines[i] ?? '';
    if (comment && LAZY_COMMENT_RE.test(comment)) {
      hits.push({ line: lineNum, kind: 'lazy-omission-comment', detail: comment.trim().slice(0, 72) });
      continue;
    }
    const kind = detectCodePlaceholderOnLine(lex.codeWithStringsLines[i] ?? '', lex.codeLines[i] ?? '', ext, isTestFile);
    if (kind) hits.push({ line: lineNum, kind, detail: raw.trim().slice(0, 72) });
  }

  for (const fn of fns ?? []) {
    if (isEmptyExportedStub(lex.codeLines, fn, ext, directives, rawLines)) {
      hits.push({ line: fn.startLine, kind: 'empty-exported-fn', detail: `empty body in '${fn.name}'` });
    }
  }
  return hits;
}

function canonicalFunctionHash(bodyLines, ext, minBodyLines, minTokens, rawBodyLines = null) {
  const inner = extractBraceFunctionBody(bodyLines, ext, rawBodyLines);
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

function formatDuplicatePairKey(a, b) {
  const left = `${a.file}::${a.name}`;
  const right = `${b.file}::${b.name}`;
  return left <= right ? `${left}<==>${right}` : `${right}<==>${left}`;
}

function resolveGitCachePath(root) {
  const gitDir = resolveGitDir(root);
  return gitDir ? path.join(gitDir, CACHE_FILENAME) : null;
}

function isSafeDupCachePath(cachePath, { requireExists = false } = {}) {
  if (!cachePath) return false;
  try {
    const dirSt = fs.lstatSync(path.dirname(cachePath));
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    const fileSt = fs.lstatSync(cachePath);
    return !fileSt.isSymbolicLink() && fileSt.isFile();
  } catch (err) {
    if (err?.code === 'ENOENT') return !requireExists;
    return false;
  }
}

function readDiskDupCache(cachePath, dupCfg) {
  if (!isSafeDupCachePath(cachePath, { requireExists: true })) return null;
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

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function writeDiskDupCache(cachePath, dupCfg, filesMap) {
  if (!isSafeDupCachePath(cachePath, { requireExists: false })) return;
  const tmp = `${cachePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const entries = Object.entries(filesMap);
    const capped = entries.length > MAX_CACHE_ENTRIES
      ? Object.fromEntries(entries.slice(0, MAX_CACHE_ENTRIES))
      : filesMap;
    const payload = JSON.stringify({
      v: CACHE_VERSION, minLines: dupCfg.minLines, minTokens: dupCfg.minTokens, files: capped,
    });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, cachePath);
  } catch {
    /* ignore read-only or concurrent cache write failures */
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}

function getOrBuildFullEntry(file, rel, ext, cache, scanFunctionsFn) {
  let entry = cache.get(rel);
  if (!entry) {
    const content = readFileOrNull(file);
    if (content === null) return null;
    const directives = parseFileDirectives(content, ext);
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
  if (!entry.directives) entry.directives = parseFileDirectives(entry.content, ext);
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
  if (!entry || entry.directives.ignoreFile) return [];
  const rawLines = entry.content.split('\n');
  const minBodyLines = Math.min(DEFAULT_DUP_MIN_BODY_LINES, Math.max(4, dupCfg.minLines - 2));
  const out = [];
  for (const fn of entry.fns) {
    if (fn.lines < dupCfg.minLines) continue;
    if (isLineIgnoredByDirective(entry.directives, fn.startLine, 'duplicate-code')) continue;
    if (isLineIgnoredByDirective(entry.directives, fn.startLine - 1, 'duplicate-code')) continue;
    const body = entry.strippedLines.slice(fn.startLine - 1, fn.startLine - 1 + fn.lines);
    const rawBody = rawLines.slice(fn.startLine - 1, fn.startLine - 1 + fn.lines);
    const fp = canonicalFunctionHash(body, ext, minBodyLines, dupCfg.minTokens, rawBody);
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

function isValidCachedFileEntry(cached, st) {
  if (!cached || cached.m !== st.mtimeMs || cached.s !== st.size || !Array.isArray(cached.fns)) return false;
  return cached.fns.every(f => f && typeof f === 'object' && typeof f.hash === 'string' && typeof f.line === 'number');
}

function loadOrComputeFileFns(file, rel, dupCfg, state) {
  const st = statSafe(file);
  const cached = st && state.diskFiles?.[rel];
  if (isValidCachedFileEntry(cached, st)) {
    state.nextDiskFiles[rel] = cached;
    return cached.fns.map(f => ({ file: rel, ...f }));
  }
  if (state.anchorRe && !state.forceCacheBuild) {
    const raw = state.lexCache.get(rel)?.content ?? readFileOrNull(file);
    if (raw === null || !state.anchorRe.test(raw)) return [];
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
  const filterEligible = files => files.filter(file => {
    const rel = relPath(root, file);
    if (isSizeExemptPath(rel, sizeExclude)) return false;
    return !dupCfg.exclude.some(ex => matchesPathPattern(rel, ex));
  });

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
    const targetFiles = filterEligible(
      walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? [], scopeSet)
    );
    for (const file of targetFiles) {
      const rel = relPath(root, file);
      for (const rec of loadOrComputeFileFns(file, rel, dupCfg, state)) {
        targetHashes.add(rec.hash);
        targetRecs.push(rec);
        addRec(rec);
      }
    }
    if (targetHashes.size === 0) return { duplicatePairs: [], currentDuplicatePairs: [] };
    if (!diskFiles) state.anchorRe = buildAnchorRegex(targetRecs);
  }

  const allEligible = filterEligible(
    walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? [])
  );
  const eligibleRelSet = new Set();
  for (const file of allEligible) {
    const rel = relPath(root, file);
    eligibleRelSet.add(rel);
    if (scopeSet && scopeSet.has(rel)) continue;
    for (const rec of loadOrComputeFileFns(file, rel, dupCfg, state)) {
      if (targetHashes && !targetHashes.has(rec.hash)) continue;
      addRec(rec);
    }
  }
  for (const cachedRel of Object.keys(state.nextDiskFiles)) {
    if (!eligibleRelSet.has(cachedRel)) {
      delete state.nextDiskFiles[cachedRel];
      state.cacheDirty = true;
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
  let placeholderScannedFiles = [];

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
    placeholderScannedFiles = files;
    for (const file of files) {
      const rel = relPath(root, file);
      const ext = path.extname(rel);
      const entry = getOrBuildFullEntry(file, rel, ext, cache, scanFunctions);
      if (!entry) continue;
      const hits = scanPlaceholdersInFile(entry.content, ext, entry.fns, entry.directives, entry.lex, isTestFilePath(rel));
      if (hits.length > 0) {
        currentPlaceholders[rel] = hits.length;
        placeholderDetails[rel] = hits;
      }
    }
  }

  const skipDup = Boolean(options.skipDuplicates) || dupCfg.mode === 'off' || (options.skipWarnings && dupCfg.mode === 'warn');
  const dupRes = skipDup
    ? { duplicatePairs: [], currentDuplicatePairs: [] }
    : collectDuplicatePairs(root, config, dupCfg, options, cache);

  return { currentPlaceholders, placeholderDetails, placeholderScannedFiles, ...dupRes };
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

export function evaluateSlopAndDuplicates(m, config, scopeSet, errors, tightenHints, options = {}) {
  const pCfg = resolvePlaceholderConfig(config.placeholder);
  if (pCfg.enabled) evaluatePlaceholderBudget(m, pCfg, scopeSet, errors, tightenHints);
  if (options.skipDuplicates) return;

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
