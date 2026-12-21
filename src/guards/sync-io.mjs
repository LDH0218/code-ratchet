import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { isIgnoredRelPath } from '../repo-walk.mjs';
import { findRegexLiteralEnd, isSigTypeBrace, scanFileLex } from '../lexer.mjs';
import { isInRoots, isTestFilePath, JS_TS_EXTS, matchesPathPattern, TS_DECL_EXCLUDES } from '../rules.mjs';

const JS_TS_SET = new Set(JS_TS_EXTS);
const SYNC_IO_TEST_RE =
  /\b(?:readFileSync|writeFileSync|appendFileSync|statSync|readdirSync|existsSync|execSync|execFileSync|spawnSync)\s*\(/;
const SYNC_IO_RE = new RegExp(SYNC_IO_TEST_RE.source, 'g');
const EXCLUDED_DIR_RE = /(?:^|\/)(?:scripts|ops|bin|migrations|cli|config|setup)\//;
const EXCLUDED_BASE_RE = /(?:^|[-_.])(?:cli|config|setup|bootstrap|init)\./;
const STMT_START_RE = /^\s*(?:export|import|function|async|class|const|let|var|if|for|while|return|throw|try|switch)\b/;
const LINE_CONT_RE = /(?:=>|&&|\|\||\?\?|[+\-*/?:,(\[.{])\s*$/;
const REGEX_PREV_KW = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else',
]);
const ASYNC_ALLOW_NEXT_RE = /[A-Za-z_$#([<*]/;
const SIG_ABORT_RE = /[&|?+=,;~!%^-]/;
const JSX_CLOSE_TAIL_RE = /^\/(?:[A-Za-z_$][\w$.:-]*\s*)?>/;

function normalizeSubMode(val, fallback) {
  return val === 'off' || val === 'warn' || val === 'error' ? val : fallback;
}

export function resolveSyncIoConfig(raw) {
  const defaults = {
    mode: 'off',
    scope: 'async',
    syncHelperMode: 'off',
    exclude: [],
    baseline: {},
  };
  if (raw === undefined || raw === false) return defaults;
  if (raw === true) return { ...defaults, mode: 'error' };
  if (typeof raw === 'string') return { ...defaults, mode: normalizeSubMode(raw, 'error') };
  const scope = raw.scope === 'runtime' ? 'runtime' : 'async';
  return {
    mode: normalizeSubMode(raw.mode, 'error'),
    scope,
    syncHelperMode: normalizeSubMode(raw.syncHelperMode, scope === 'runtime' ? 'error' : 'off'),
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
    baseline: raw.baseline && typeof raw.baseline === 'object' ? { ...raw.baseline } : {},
  };
}

function isDefaultSyncIoExcluded(rel) {
  if (TS_DECL_EXCLUDES.some(ex => rel.endsWith(ex))) return true;
  if (EXCLUDED_DIR_RE.test(rel)) return true;
  return EXCLUDED_BASE_RE.test(path.posix.basename(rel));
}

function isSyncIoTarget(rel, ext, config, syncCfg) {
  if (!syncCfg || syncCfg.mode === 'off') return false;
  if (!JS_TS_SET.has(ext) || isTestFilePath(rel)) return false;
  if (!isInRoots(rel, config.roots ?? ['.'])) return false;
  if (isDefaultSyncIoExcluded(rel)) return false;
  if (isIgnoredRelPath(rel, config.ignore ?? [])) return false;
  if ((syncCfg.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

function isSyncIoIgnored(directives, lineNum) {
  return (
    isLineIgnoredByDirective(directives, lineNum, 'sync-io') ||
    isLineIgnoredByDirective(directives, lineNum - 1, 'sync-io') ||
    isLineIgnoredByDirective(directives, lineNum, 'sync-io-in-async') ||
    isLineIgnoredByDirective(directives, lineNum - 1, 'sync-io-in-async')
  );
}

function scanLineForSyncIo(line, lineNum, kind, hits) {
  SYNC_IO_RE.lastIndex = 0;
  for (const m of line.matchAll(SYNC_IO_RE)) {
    const api = m[0].replace(/\s*\($/, '');
    hits.push({ line: lineNum, api, kind, detail: `${api}() inside ${kind === 'async' ? 'async function' : 'runtime module'}` });
  }
}

function canStartRegex(prevKind, prevVal) {
  if (!prevKind) return true;
  if (prevKind === 'op') return prevVal !== ')' && prevVal !== ']' && prevVal !== '++' && prevVal !== '--';
  if (prevKind === 'id') return REGEX_PREV_KW.has(prevVal);
  return false;
}

function stripJsRegexLiterals(line) {
  if (!line.includes('/')) return line;
  let out = '';
  let prevKind = null;
  let prevVal = '';
  for (let i = 0; i < line.length;) {
    const ch = line[i];
    if (ch === '/' && canStartRegex(prevKind, prevVal)) {
      const isJsxClose = prevKind === 'op' && prevVal === '<' && JSX_CLOSE_TAIL_RE.test(line.slice(i));
      const end = isJsxClose ? -1 : findRegexLiteralEnd(line, i);
      if (end !== -1) {
        out += ' '.repeat(end - i);
        prevKind = 'lit';
        prevVal = '';
        i = end;
        continue;
      }
    }
    out += ch;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[\w$]/.test(line[j])) j++;
      out += line.slice(i + 1, j);
      prevKind = 'id';
      prevVal = line.slice(i, j);
      i = j;
    } else if (/\d/.test(ch)) {
      prevKind = 'lit';
      prevVal = ch;
      i++;
    } else {
      const two = line.slice(i, i + 2);
      const step = two === '++' || two === '--' ? 2 : 1;
      if (step === 2) out += two[1];
      prevKind = 'op';
      prevVal = step === 2 ? two : ch;
      i += step;
    }
  }
  return out;
}

function peekNextNonWsChar(line, pos) {
  for (let i = pos; i < line.length; i++) {
    if (!/\s/.test(line[i])) return line[i];
  }
  return '';
}

function maybePushAsyncCandidate(state, line, wordStart, wordEnd) {
  let prevNonWs = '';
  for (let q = wordStart - 1; q >= 0; q--) {
    if (!/\s/.test(line[q])) { prevNonWs = line[q]; break; }
  }
  const nextNonWs = peekNextNonWsChar(line, wordEnd);
  if (prevNonWs !== '.' && ASYNC_ALLOW_NEXT_RE.test(nextNonWs)) {
    state.pending.push({
      state: 'sig',
      baseParen: state.parenDepth,
      baseBrace: state.braceDepth,
      angleDepth: 0,
      typeBraceDepth: 0,
      sawParens: false,
      sawArrow: false,
      inReturnType: false,
      exprParen: state.parenDepth,
      exprBrace: state.braceDepth,
      sigStartLine: state.lineIdx,
      sigStartCol: wordStart,
      sigBraces: 0,
    });
  }
}

function handlePendingOnParenClose(state) {
  state.parenDepth = Math.max(0, state.parenDepth - 1);
  while (state.pending.length > 0) {
    const top = state.pending[state.pending.length - 1];
    const expired = top.state === 'sig'
      ? state.parenDepth < top.baseParen
      : state.parenDepth < top.exprParen;
    if (expired) state.pending.pop();
    else break;
  }
}

function handlePendingOnBraceClose(state) {
  while (state.asyncDepths.length > 0 && state.asyncDepths[state.asyncDepths.length - 1] >= state.braceDepth) {
    state.asyncDepths.pop();
  }
  state.braceDepth = Math.max(0, state.braceDepth - 1);
  while (state.pending.length > 0) {
    const top = state.pending[state.pending.length - 1];
    const expired = top.state === 'sig'
      ? state.braceDepth < top.baseBrace
      : state.braceDepth <= top.exprBrace;
    if (expired) state.pending.pop();
    else break;
  }
}

function isAsyncSigTypeBrace(state, top) {
  if (state.prevNonWs !== ':' && state.prevNonWs !== '|' && state.prevNonWs !== '&') return false;
  if (!state.rawLines || top.sigStartLine === undefined) return true;
  const slice = state.rawLines.slice(top.sigStartLine, state.lineIdx + 1);
  if (top.sigStartCol > 0 && slice.length > 0) slice[0] = slice[0].slice(top.sigStartCol);
  return isSigTypeBrace(slice.join('\n'), state.ext, top.sigBraces, { keepTemplateInterpolation: true });
}

function handleSigOpenBrace(state, top) {
  const isCandidate =
    top && top.state === 'sig' && top.inReturnType && !top.sawArrow &&
    state.parenDepth === top.baseParen && top.angleDepth === 0;
  if (isCandidate && isAsyncSigTypeBrace(state, top)) {
    top.typeBraceDepth++;
    top.sigBraces++;
    state.prevNonWs = '{';
    return { step: 1, enteredAsync: false };
  }
  if (top?.state === 'sig') top.sigBraces++;
  state.braceDepth++;
  if (top && top.state === 'sig' && state.parenDepth === top.baseParen && top.angleDepth === 0) {
    state.asyncDepths.push(state.braceDepth);
    state.pending.pop();
    state.prevNonWs = '{';
    return { step: 1, enteredAsync: true };
  }
  state.prevNonWs = '{';
  return { step: 1, enteredAsync: false };
}

function handleArrowToken(state, top, line, j) {
  state.prevNonWs = '>';
  if (!top || top.state !== 'sig' || state.parenDepth !== top.baseParen || top.angleDepth !== 0) {
    return { step: 2, enteredAsync: false };
  }
  top.sawArrow = true;
  top.inReturnType = false;
  const nextCh = peekNextNonWsChar(line, j + 2);
  if (nextCh && nextCh !== '{') {
    top.state = 'arrowExpr';
    top.exprParen = state.parenDepth;
    top.exprBrace = state.braceDepth;
    return { step: 2, enteredAsync: true };
  }
  return { step: 2, enteredAsync: false };
}

function updateSigPunctuation(state, top, ch) {
  const sigAtBase = top && top.state === 'sig' && state.parenDepth === top.baseParen && top.angleDepth === 0;
  if (ch === '(') {
    state.parenDepth++;
    if (top && top.state === 'sig' && state.parenDepth === top.baseParen + 1 && !top.inReturnType) top.sawParens = true;
    return;
  }
  if (ch === ')') return handlePendingOnParenClose(state);
  if (ch === '}') return handlePendingOnBraceClose(state);
  if (ch === '<' && top && top.state === 'sig' && state.parenDepth === top.baseParen && (top.inReturnType || !top.sawParens)) {
    top.angleDepth++;
    return;
  }
  if (ch === '>' && top && top.state === 'sig' && state.parenDepth === top.baseParen && top.angleDepth > 0) {
    top.angleDepth--;
    return;
  }
  if (ch === ':' && sigAtBase && top.sawParens && !top.sawArrow) {
    top.inReturnType = true;
    return;
  }
  const atExprBase = top && top.state === 'arrowExpr' && state.parenDepth <= top.exprParen && state.braceDepth <= top.exprBrace;
  const atSigBase = sigAtBase && state.braceDepth === top.baseBrace;
  if ((ch === ';' && (atSigBase || atExprBase)) || (ch === ',' && atExprBase)) {
    state.pending.pop();
    return;
  }
  const isSigAbort = SIG_ABORT_RE.test(ch) || (top?.sawParens && !top.inReturnType && ch === '.');
  if (atSigBase && !top.sawArrow && ch !== '[' && isSigAbort && (!top.inReturnType || (ch !== '&' && ch !== '|'))) {
    state.pending.pop();
  }
}

function stepAsyncScannerChar(state, line, j) {
  const ch = line[j];
  if (/\s/.test(ch)) return { step: 1, enteredAsync: false };
  const top = state.pending[state.pending.length - 1];
  if (top && top.state === 'sig' && top.typeBraceDepth > 0) {
    if (ch === '{') { top.typeBraceDepth++; top.sigBraces++; }
    else if (ch === '}') top.typeBraceDepth--;
    state.prevNonWs = ch;
    return { step: 1, enteredAsync: false };
  }
  if (ch === '=' && line[j + 1] === '>') return handleArrowToken(state, top, line, j);
  if (/[A-Za-z_$]/.test(ch)) {
    let k = j + 1;
    while (k < line.length && /[\w$]/.test(line[k])) k++;
    if (line.slice(j, k) === 'async') maybePushAsyncCandidate(state, line, j, k);
    state.prevNonWs = line[k - 1];
    return { step: k - j, enteredAsync: false };
  }
  if (ch === '{') return handleSigOpenBrace(state, top);
  updateSigPunctuation(state, top, ch);
  state.prevNonWs = ch;
  return { step: 1, enteredAsync: false };
}

function scanSyncIoInFile(content, ext, directives = null, lexed = null, opts = {}) {
  if (!SYNC_IO_TEST_RE.test(content)) return { hits: [] };
  const dirs = directives ?? parseFileDirectives(content, ext);
  if (dirs.ignoreFile) return { hits: [] };
  const refLines = lexed?.lex?.refCodeLines ?? lexed?.refCodeLines ?? scanFileLex(content, ext).refCodeLines;
  const checkHelpers = opts.scope === 'runtime' || (opts.syncHelperMode && opts.syncHelperMode !== 'off');
  const hits = [];
  const rawLines = content.split('\n');
  const state = { braceDepth: 0, parenDepth: 0, asyncDepths: [], pending: [], prevNonWs: '', rawLines, lineIdx: 0, ext };
  let prevLineStr = '';

  for (let i = 0; i < refLines.length; i++) {
    state.lineIdx = i;
    const rawLine = refLines[i] ?? '';
    if (!rawLine.trim()) continue;
    const line = stripJsRegexLiterals(rawLine);
    const lineNum = i + 1;
    const ignored = isSyncIoIgnored(dirs, lineNum);

    while (state.pending.length > 0 && state.pending[state.pending.length - 1].state === 'arrowExpr') {
      const top = state.pending[state.pending.length - 1];
      if (state.parenDepth === top.exprParen && state.braceDepth === top.exprBrace && (!LINE_CONT_RE.test(prevLineStr) || STMT_START_RE.test(line))) {
        state.pending.pop();
      } else break;
    }

    const abandonedSig = state.pending[state.pending.length - 1];
    if (abandonedSig?.state === 'sig' && !abandonedSig.sawArrow && abandonedSig.angleDepth === 0 &&
      abandonedSig.typeBraceDepth === 0 && state.parenDepth === abandonedSig.baseParen &&
      state.braceDepth === abandonedSig.baseBrace &&
      (STMT_START_RE.test(line) || (abandonedSig.sawParens && !abandonedSig.inReturnType &&
        prevLineStr.trimEnd().endsWith(')') && !/^\s*(?:=>|:|\{)/.test(line)))) {
      state.pending.pop();
    }

    let lineInAsync = state.asyncDepths.length > 0 || state.pending.some(p => p.state === 'arrowExpr');
    for (let j = 0; j < line.length;) {
      const res = stepAsyncScannerChar(state, line, j);
      if (res.enteredAsync) lineInAsync = true;
      j += res.step;
    }

    const tail = state.pending[state.pending.length - 1];
    if (tail && tail.state === 'sig' && tail.sawArrow && state.parenDepth === tail.baseParen && tail.angleDepth === 0) {
      tail.state = 'arrowExpr';
      tail.exprParen = state.parenDepth;
      tail.exprBrace = state.braceDepth;
    }

    if (lineInAsync && !ignored) scanLineForSyncIo(line, lineNum, 'async', hits);
    else if (checkHelpers && !ignored) scanLineForSyncIo(line, lineNum, 'helper', hits);
    prevLineStr = line;
  }
  return { hits };
}

export function measureSyncIo(root, config, deps) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode === 'off') {
    return { currentSyncIo: {}, syncIoDetails: {}, syncIoHelperHits: {} };
  }
  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = deps;
  const targetFilter = filterRelSet ?? changedFilterSet ?? null;
  const files = walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? JS_TS_EXTS, config.ignore ?? [], targetFilter);

  const currentSyncIo = {};
  const syncIoDetails = {};
  const syncIoHelperHits = {};

  for (const file of files) {
    const rel = relPath(root, file);
    const ext = path.extname(rel);
    if (!isSyncIoTarget(rel, ext, config, syncCfg)) continue;
    const lex = lexCache?.get(rel);
    const content = lex?.content ?? deps.readFileSafe?.(file);
    if (content == null || !SYNC_IO_TEST_RE.test(content)) continue;
    const directives = lex?.directives ?? parseFileDirectives(content, ext);
    const { hits } = scanSyncIoInFile(content, ext, directives, lex, syncCfg);
    if (hits.length === 0) continue;

    const asyncHits = hits.filter(h => h.kind === 'async');
    const helperHits = hits.filter(h => h.kind === 'helper');
    const blockingHits = syncCfg.scope === 'runtime' ? hits : asyncHits;
    if (blockingHits.length > 0) {
      currentSyncIo[rel] = blockingHits.length;
      syncIoDetails[rel] = blockingHits;
    }
    if (syncCfg.scope !== 'runtime' && helperHits.length > 0) {
      if (syncCfg.syncHelperMode === 'error') {
        currentSyncIo[rel] = (currentSyncIo[rel] ?? 0) + helperHits.length;
        syncIoDetails[rel] = [...(syncIoDetails[rel] ?? []), ...helperHits];
      } else if (syncCfg.syncHelperMode === 'warn') {
        syncIoHelperHits[rel] = helperHits;
      }
    }
  }

  return { currentSyncIo, syncIoDetails, syncIoHelperHits };
}

function formatSyncIoFix() {
  return "FIX: switch to async 'fs/promises' / async child_process, add an mtime/TTL cache, or move sync I/O to startup initialization";
}

export function evaluateSyncIo(m, config, filterRelSet, errors, tightenHints, warnings = []) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode === 'off') return;

  for (const [file, hits] of Object.entries(m.syncIoDetails ?? {})) {
    const count = hits.length;
    const allowed = syncCfg.baseline[file] ?? 0;
    const preview = hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    if (count > allowed) {
      const msg = `[sync-io] ${file}: ${count} > baseline ${allowed} (${preview}) — ${formatSyncIoFix()}`;
      if (syncCfg.mode === 'warn') warnings.push(msg);
      else errors.push(msg);
    } else if (count < allowed) {
      tightenHints.push(`syncIo · ${file} reduced to ${count} (baseline ${allowed})`);
    }
  }

  for (const [file, hits] of Object.entries(m.syncIoHelperHits ?? {})) {
    const allowed = syncCfg.baseline[file] ?? 0;
    if (hits.length <= allowed) continue;
    const preview = hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    warnings.push(`[sync-io] ${file}: ${hits.length} sync helper I/O (${preview}) — verify not called on async hot path`);
  }

  const cleanedFiles = filterRelSet ? [...filterRelSet] : Object.keys(syncCfg.baseline);
  for (const file of cleanedFiles) {
    const prev = syncCfg.baseline[file] ?? 0;
    if (prev > 0 && !(file in (m.currentSyncIo ?? {}))) {
      tightenHints.push(`syncIo · ${file} cleaned (baseline ${prev})`);
    }
  }
}

export function evaluatePreEditSyncIo(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newLex, config, getOldCtx, denyErrors } = ctx;
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode !== 'error' || !isSyncIoTarget(rel, ext, config, syncCfg)) return;

  const newHits = scanSyncIoInFile(projectedContent, ext, newDirectives, newLex, syncCfg).hits
    .filter(h => syncCfg.scope === 'runtime' || syncCfg.syncHelperMode === 'error' || h.kind === 'async');
  if (newHits.length === 0) return;

  const oldHits = oldContent
    ? scanSyncIoInFile(oldContent, ext, getOldCtx().directives, getOldCtx().lex, syncCfg).hits
      .filter(h => syncCfg.scope === 'runtime' || syncCfg.syncHelperMode === 'error' || h.kind === 'async')
    : [];
  const allowed = Math.max(syncCfg.baseline[rel] ?? 0, oldHits.length);
  if (newHits.length > allowed) {
    const preview = newHits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    denyErrors.push(
      `[pre-edit:sync-io] ${rel}: projected ${newHits.length} > allowed ${allowed} (${preview}) — ${formatSyncIoFix()}`
    );
  }
}
