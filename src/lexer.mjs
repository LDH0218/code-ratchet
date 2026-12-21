import { getLexConfig } from './languages/registry.mjs';

const REGEX_PREV_KW = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do',
]);
const JSX_CLOSE_TAIL_RE = /^\/(?:\s*>|[A-Za-z_$][\w$.:-]*\s*>)/;
const CSS_HEX_RE = /^#[0-9a-fA-F]{3,8}(?![0-9A-Za-z_])/;
const RUST_HEX_CHAR_RE = /^[0-9a-fA-F]{2}'/;
const RUST_UNICODE_CHAR_RE = /^[0-9a-fA-F_]{1,8}\}'/;

function findQuoteEnd(line, start, quote) {
  for (let i = start + 1; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === quote) return i;
  }
  return -1;
}

function findRustCharLiteralEnd(line, start) {
  const next = line[start + 1];
  if (!next) return -1;
  if (next === '\\') {
    const esc = line[start + 2];
    if (!esc) return -1;
    if (esc === 'x' && RUST_HEX_CHAR_RE.test(line.slice(start + 3, start + 6))) return start + 5;
    if (esc === 'u' && line[start + 3] === '{') {
      const m = RUST_UNICODE_CHAR_RE.exec(line.slice(start + 4, start + 14));
      if (m) return start + 4 + m[0].length - 1;
    }
    return line[start + 3] === "'" ? start + 3 : -1;
  }
  if (next === "'") return -1;
  const cp = line.codePointAt(start + 1);
  const charLen = cp !== undefined && cp > 0xffff ? 2 : 1;
  return line[start + 1 + charLen] === "'" ? start + 1 + charLen : -1;
}

function findMatchQuoteEnd(line, i, quote, state, opts) {
  if (opts.isRust && quote === "'") return findRustCharLiteralEnd(line, i);
  if (state.unclosedQuote[quote]) return -1;
  const close = findQuoteEnd(line, i, quote);
  if (close === -1) state.unclosedQuote[quote] = true;
  return close;
}

function canStartRegex(state, line, i) {
  const next = line[i + 1];
  if (!next || next === '/' || next === '*') return false;
  const { prevKind, prevVal } = state;
  if (!prevKind) return true;
  if (prevKind === 'op') {
    if (prevVal === '<' && JSX_CLOSE_TAIL_RE.test(line.slice(i))) return false;
    return prevVal !== ')' && prevVal !== ']' && prevVal !== '++' && prevVal !== '--';
  }
  if (prevKind === 'id') return REGEX_PREV_KW.has(prevVal);
  return false;
}

export function findMatchingDelim(str, openIdx, openCh, closeCh) {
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

export function findRegexLiteralEnd(line, slashPos) {
  let j = slashPos + 1;
  let inClass = false;
  while (j < line.length) {
    const rc = line[j];
    if (rc === '\\') {
      j += 2;
      continue;
    }
    if (rc === '[') inClass = true;
    else if (rc === ']' && inClass) inClass = false;
    else if (rc === '/' && !inClass) {
      j++;
      while (j < line.length && /[a-z]/i.test(line[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

function setPrevLit(state) {
  state.prevKind = 'lit';
  state.prevVal = '';
}

function updatePrevTokenFromSegment(seg, state) {
  let end = seg.length - 1;
  while (end >= 0 && /\s/.test(seg[end])) end--;
  if (end < 0) return;
  const ch = seg[end];
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let wStart = end;
    while (wStart > 0 && /[\w$]/.test(seg[wStart - 1])) wStart--;
    if (/\d/.test(seg[wStart]) || (wStart > 0 && seg[wStart - 1] === '.')) {
      setPrevLit(state);
    } else {
      state.prevKind = 'id';
      state.prevVal = seg.slice(wStart, end + 1);
    }
    return;
  }
  const two = end > 0 ? seg.slice(end - 1, end + 1) : '';
  state.prevKind = 'op';
  state.prevVal = two === '++' || two === '--' ? two : ch;
}

function isHashCommentStart(line, i, lineIdx, opts) {
  if (lineIdx === 0 && i === 0 && line[1] === '!' && line[2] !== '[') return true;
  if (opts.hashComment) return true;
  if (opts.ext !== '') return false;
  if (line[i + 1] === '[') return false;
  if (i > 0 && line[i - 1] === '.') return false;
  if (i > 0 && CSS_HEX_RE.test(line.slice(i))) return false;
  return true;
}

function isLineCommentStart(line, i, lineIdx, opts) {
  const ch = line[i];
  const next = line[i + 1];
  if (ch === '/' && next === '/') return true;
  if (ch === '#') return isHashCommentStart(line, i, lineIdx, opts);
  return Boolean(opts.includeSql && ch === '-' && next === '-' && /\s/.test(line[i + 2] ?? ' '));
}

function consumeOpenComment(line, i, closeSeq, state, stateKey) {
  const end = line.indexOf(closeSeq, i);
  if (end === -1) return { nextI: line.length, code: '', ref: '', str: '', comment: line.slice(i) };
  state[stateKey] = false;
  return {
    nextI: end + closeSeq.length,
    code: ' ',
    ref: ' ',
    str: ' ',
    comment: line.slice(i, end + closeSeq.length),
  };
}

function consumeOpenRawString(line, i, closeSeq, state, stateKey, keepStrings) {
  const end = line.indexOf(closeSeq, i);
  if (end === -1) {
    const rest = line.slice(i);
    return { nextI: line.length, code: keepStrings ? rest : '', ref: '', str: rest, comment: '' };
  }
  state[stateKey] = null;
  setPrevLit(state);
  const seg = line.slice(i, end + closeSeq.length);
  return { nextI: end + closeSeq.length, code: keepStrings ? seg : ' ', ref: ' ', str: seg, comment: '' };
}

function consumeOpenTick(line, i, state, opts) {
  if (opts.tickEscapes && line[i] === '\\') {
    const seg = line.slice(i, i + 2);
    return { nextI: i + 2, code: opts.keepStrings ? seg : ' ', ref: ' ', str: seg, comment: '' };
  }
  if (opts.templateInterpolation && line[i] === '$' && line[i + 1] === '{') {
    state.inTick = false;
    state.tickExprDepths.push(1);
    state.prevKind = 'op';
    state.prevVal = '{';
    return { nextI: i + 2, code: opts.keepStrings ? '${' : '  ', ref: '  ', str: '${', comment: '' };
  }
  if (line[i] === '`') {
    state.inTick = false;
    setPrevLit(state);
  }
  return { nextI: i + 1, code: opts.keepStrings ? line[i] : ' ', ref: ' ', str: line[i], comment: '' };
}

function consumeOpenState(line, i, state, opts) {
  if (state.inBlock) return consumeOpenComment(line, i, '*/', state, 'inBlock');
  if (state.inHtml) return consumeOpenComment(line, i, '-->', state, 'inHtml');
  if (state.tripleQuote) return consumeOpenRawString(line, i, state.tripleQuote, state, 'tripleQuote', opts.keepStrings);
  if (state.rustRawClose) return consumeOpenRawString(line, i, state.rustRawClose, state, 'rustRawClose', opts.keepStrings);
  if (state.inTick) return consumeOpenTick(line, i, state, opts);
  return null;
}

function consumeDelimitedComment(line, i, closeSeq, state, stateKey, opts) {
  const openLen = closeSeq === '*/' ? 2 : 4;
  const end = line.indexOf(closeSeq, i + openLen);
  if (end === -1) {
    state[stateKey] = true;
    return { nextI: line.length, code: ' ', ref: ' ', str: ' ', comment: line.slice(i) };
  }
  const inner = closeSeq === '*/' && opts?.keepBlockCommentMarker ? line.slice(i + 2, end) : '';
  const code = inner && /[^\s*]/.test(inner) ? '/*_*/' : ' ';
  return { nextI: end + closeSeq.length, code, ref: code, str: code, comment: line.slice(i, end + closeSeq.length) };
}

function matchRustRawStringStart(line, i, allowZeroHash, fullText) {
  if (i > 0 && /[A-Za-z0-9_$]/.test(line[i - 1])) return null;
  let pos = -1;
  if (line[i] === 'r') pos = i + 1;
  else if ((line[i] === 'b' || line[i] === 'c') && line[i + 1] === 'r') pos = i + 2;
  if (pos === -1) return null;

  let hashes = 0;
  while (line[pos + hashes] === '#') hashes++;
  if (line[pos + hashes] !== '"') return null;
  if (hashes === 0 && !allowZeroHash) return null;

  const closeSeq = `"${'#'.repeat(hashes)}`;
  if (!allowZeroHash && fullText && !fullText.includes(closeSeq)) return null;
  return { nextI: pos + hashes + 1, closeSeq };
}

function consumeQuoteOrTick(line, i, state, opts, inExpr) {
  const ch = line[i];
  if (opts.rustRawStrings) {
    const rawStart = matchRustRawStringStart(line, i, opts.allowZeroHashRaw, opts.fullText);
    if (rawStart) {
      state.rustRawClose = rawStart.closeSeq;
      const seg = line.slice(i, rawStart.nextI);
      return { nextI: rawStart.nextI, code: opts.keepStrings ? seg : ' ', ref: ' ', str: seg, comment: '' };
    }
  }
  if (opts.tripleQuotes && (ch === '"' || ch === "'") && line.slice(i, i + 3) === ch.repeat(3)) {
    const tq = ch.repeat(3);
    state.tripleQuote = tq;
    return { nextI: i + 3, code: opts.keepStrings ? tq : ' ', ref: ' ', str: tq, comment: '' };
  }
  if (ch === '`') {
    state.inTick = true;
    return { nextI: i + 1, code: opts.keepStrings ? '`' : ' ', ref: ' ', str: '`', comment: '' };
  }
  if (ch === '"' || ch === "'") {
    const close = findMatchQuoteEnd(line, i, ch, state, opts);
    if (close !== -1) {
      setPrevLit(state);
      const seg = line.slice(i, close + 1);
      const code = opts.keepStrings ? seg : (inExpr ? ' '.repeat(seg.length) : ' ');
      return { nextI: close + 1, code, ref: ' ', str: seg, comment: '' };
    }
  }
  return null;
}

function consumeDelimitedOrComment(line, i, lineIdx, state, opts, inExpr) {
  const ch = line[i];
  const next = line[i + 1];
  const quoted = consumeQuoteOrTick(line, i, state, opts, inExpr);
  if (quoted) return quoted;
  if (ch === '/' && next === '*') return consumeDelimitedComment(line, i, '*/', state, 'inBlock', opts);
  if (opts.includeHtml && ch === '<' && line.slice(i, i + 4) === '<!--') {
    return consumeDelimitedComment(line, i, '-->', state, 'inHtml');
  }
  if (isLineCommentStart(line, i, lineIdx, opts)) {
    return { nextI: line.length, code: '', ref: '', str: '', comment: line.slice(i) };
  }
  if (opts.regexLiterals && ch === '/' && canStartRegex(state, line, i)) {
    const end = findRegexLiteralEnd(line, i);
    if (end !== -1) {
      setPrevLit(state);
      const seg = line.slice(i, end);
      const code = opts.keepStrings ? seg : (inExpr ? ' '.repeat(seg.length) : ' ');
      return { nextI: end, code, ref: ' ', str: seg, comment: '' };
    }
  }
  return null;
}

function consumePlainToken(line, i, state, opts, inExpr) {
  const ch = line[i];
  const next = line[i + 1];
  if (inExpr) {
    if (ch === '{') state.tickExprDepths[state.tickExprDepths.length - 1] += 1;
    else if (ch === '}') {
      state.tickExprDepths[state.tickExprDepths.length - 1] -= 1;
      if (state.tickExprDepths[state.tickExprDepths.length - 1] === 0) {
        state.tickExprDepths.pop();
        state.inTick = true;
        setPrevLit(state);
        return { nextI: i + 1, code: opts.keepStrings ? '}' : ' ', ref: ' ', str: '}', comment: '' };
      }
    }
  }
  if (/\s/.test(ch)) return { nextI: i + 1, code: inExpr ? ' ' : ch, ref: ch, str: ch, comment: '' };
  if (/[A-Za-z_$]/.test(ch)) {
    let k = i + 1;
    while (k < line.length && /[\w$]/.test(line[k])) k++;
    const word = line.slice(i, k);
    if (state.prevKind === 'op' && state.prevVal === '.') setPrevLit(state);
    else { state.prevKind = 'id'; state.prevVal = word; }
    return { nextI: k, code: inExpr ? ' '.repeat(word.length) : word, ref: word, str: word, comment: '' };
  }
  if (/\d/.test(ch)) {
    setPrevLit(state);
    return { nextI: i + 1, code: inExpr ? ' ' : ch, ref: ch, str: ch, comment: '' };
  }
  const two = (ch === '+' && next === '+') || (ch === '-' && next === '-') ? `${ch}${ch}` : null;
  const tok = two ?? ch;
  state.prevKind = 'op';
  state.prevVal = tok;
  return { nextI: i + tok.length, code: inExpr ? ' '.repeat(tok.length) : tok, ref: tok, str: tok, comment: '' };
}

function createLexOptions(lines, options = {}) {
  const ext = options.ext ?? '';
  const lexCfg = getLexConfig(ext);
  const isRust = (Boolean(ext) && lexCfg.rustRawStrings) || Boolean(options.rustRawStrings);
  const rustRawStrings = lexCfg.rustRawStrings || Boolean(options.rustRawStrings);
  const allowZeroHashRaw = isRust;
  const includeSql = lexCfg.sqlComment || Boolean(options.includeSql && !ext);
  return {
    ext,
    isRust,
    hashComment: lexCfg.hashComment,
    includeHtml: Boolean(options.includeHtml),
    includeSql,
    tickEscapes: lexCfg.tickEscapes,
    templateInterpolation: Boolean(options.keepTemplateInterpolation) && lexCfg.templateInterpolation,
    keepBlockCommentMarker: Boolean(options.keepBlockCommentMarker),
    keepStrings: Boolean(options.keepStrings),
    tripleQuotes: lexCfg.tripleQuotes,
    regexLiterals: lexCfg.regexLiterals,
    rustRawStrings,
    allowZeroHashRaw,
    fullText: rustRawStrings && !allowZeroHashRaw ? lines.join('\n') : '',
  };
}

function createLexState() {
  return {
    inBlock: false,
    inHtml: false,
    inTick: false,
    tickExprDepths: [],
    tripleQuote: null,
    rustRawClose: null,
    prevKind: null,
    prevVal: '',
    unclosedQuote: { "'": false, '"': false },
  };
}

function lexLine(line, lineIdx, state, opts) {
  state.unclosedQuote["'"] = false;
  state.unclosedQuote['"'] = false;
  let code = '';
  let comment = '';
  let i = 0;
  while (i < line.length) {
    const inExpr = state.tickExprDepths.length > 0;
    const step =
      consumeOpenState(line, i, state, opts) ??
      consumeDelimitedOrComment(line, i, lineIdx, state, opts, false) ??
      consumePlainToken(line, i, state, opts, inExpr);
    code += opts.templateInterpolation ? step.ref : step.code;
    comment += step.comment;
    i = step.nextI;
  }
  return { code, comment };
}

export function scanLinesLex(linesOrContent, options = {}) {
  const lines = Array.isArray(linesOrContent) ? linesOrContent : linesOrContent.split('\n');
  const opts = createLexOptions(lines, options);
  const state = createLexState();
  const codeLines = new Array(lines.length);
  const commentLines = new Array(lines.length);
  for (let idx = 0; idx < lines.length; idx++) {
    const res = lexLine(lines[idx], idx, state, opts);
    codeLines[idx] = res.code;
    commentLines[idx] = res.comment;
  }
  return { codeLines, commentLines };
}

export function scanCommentSlicesByLine(lines, ext = '') {
  return scanFileLex(lines, ext).commentLines;
}

export function stripCodeByLine(content, ext, options = {}) {
  return scanLinesLex(content, ext ? { ...options, ext } : options).codeLines;
}

export function stripCommentsByLine(content, ext, options = {}) {
  const opts = { includeHtml: true, ...options, keepStrings: true };
  return scanLinesLex(content, ext ? { ...opts, ext } : opts).codeLines;
}

const PLAIN_RUN_STOP_RE = /['"`/#<{}-]/;
const PLAIN_RUN_STOP_RUST_RE = /['"`/#<{}rbc-]/;
const TICK_RUN_STOP_RE = /[\\$`]/;

function findPlainRunEnd(line, start, rustRawStrings) {
  const stopRe = rustRawStrings ? PLAIN_RUN_STOP_RUST_RE : PLAIN_RUN_STOP_RE;
  const idx = line.slice(start).search(stopRe);
  return idx === -1 ? line.length : start + idx;
}

function findTickRunEnd(line, start) {
  const idx = line.slice(start).search(TICK_RUN_STOP_RE);
  return idx === -1 ? line.length : start + idx;
}

function scanLexLineAll(line, lineIdx, state, opts) {
  let code = '';
  let ref = '';
  let str = '';
  let comment = '';
  let i = 0;
  state.unclosedQuote["'"] = false;
  state.unclosedQuote['"'] = false;
  while (i < line.length) {
    if (!state.inBlock && !state.inHtml && !state.tripleQuote && !state.rustRawClose) {
      if (state.inTick) {
        const runEnd = findTickRunEnd(line, i);
        if (runEnd > i) {
          const pad = ' '.repeat(runEnd - i);
          code += pad;
          ref += pad;
          str += line.slice(i, runEnd);
          i = runEnd;
          continue;
        }
      } else {
        const runEnd = findPlainRunEnd(line, i, opts.rustRawStrings);
        if (runEnd > i) {
          const seg = line.slice(i, runEnd);
          updatePrevTokenFromSegment(seg, state);
          code += state.tickExprDepths.length > 0 ? ' '.repeat(runEnd - i) : seg;
          ref += seg;
          str += seg;
          i = runEnd;
          continue;
        }
      }
    }
    const inExpr = state.tickExprDepths.length > 0;
    const step =
      consumeOpenState(line, i, state, opts) ??
      consumeDelimitedOrComment(line, i, lineIdx, state, opts, inExpr) ??
      consumePlainToken(line, i, state, opts, inExpr);
    code += step.code;
    ref += step.ref;
    str += step.str;
    comment += step.comment;
    i = step.nextI;
  }
  return { code, ref, str, comment };
}

export function scanFileLex(linesOrContent, ext = '') {
  const lines = Array.isArray(linesOrContent) ? linesOrContent : linesOrContent.split('\n');
  const opts = createLexOptions(lines, {
    ext,
    includeHtml: true,
    keepTemplateInterpolation: true,
  });
  const state = createLexState();
  const codeLines = new Array(lines.length);
  const commentLines = new Array(lines.length);
  const codeWithStringsLines = new Array(lines.length);
  const refCodeLines = new Array(lines.length);
  for (let idx = 0; idx < lines.length; idx++) {
    const res = scanLexLineAll(lines[idx], idx, state, opts);
    codeLines[idx] = res.code;
    commentLines[idx] = res.comment;
    codeWithStringsLines[idx] = res.str;
    refCodeLines[idx] = res.ref;
  }
  return { codeLines, commentLines, codeWithStringsLines, refCodeLines };
}

function updateSigBraceScan(seg, active, braceOrdinal, scanState) {
  if (!active) return null;
  for (let k = 0; k < seg.length; k++) {
    const ch = seg[k];
    if (/\s/.test(ch)) continue;
    if (ch === '{') {
      if (scanState.seen === braceOrdinal) {
        return scanState.prevNonWs === ':' || scanState.prevNonWs === '|' || scanState.prevNonWs === '&';
      }
      scanState.seen++;
    }
    scanState.prevNonWs = ch;
  }
  return null;
}

/**
 * Determine whether the N-th non-string, non-regex '{' in a raw signature slice is directly
 * preceded by a TS type operator (':', '|', '&') rather than a literal/identifier.
 */
export function isSigTypeBrace(rawSlice, ext, braceOrdinal = 0, options = {}) {
  if (!rawSlice) return false;
  const lines = rawSlice.split('\n');
  const keepInterp = Boolean(options.keepTemplateInterpolation);
  const opts = createLexOptions(lines, { ext, includeHtml: true, keepTemplateInterpolation: true });
  const state = createLexState();
  const scanState = { seen: 0, prevNonWs: '' };
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    state.unclosedQuote["'"] = false;
    state.unclosedQuote['"'] = false;
    for (let i = 0; i < line.length;) {
      const inExpr = state.tickExprDepths.length > 0;
      const wasInTick = state.inTick;
      const step =
        consumeOpenState(line, i, state, opts) ??
        consumeDelimitedOrComment(line, i, lineIdx, state, opts, inExpr) ??
        consumePlainToken(line, i, state, opts, inExpr);
      const seg = keepInterp ? step.ref : step.code;
      if (seg.trim()) {
        const hit = updateSigBraceScan(seg, !inExpr || keepInterp, braceOrdinal, scanState);
        if (hit !== null) return hit;
      } else if (step.str.trim() && !step.comment) {
        const enteredInterp = wasInTick && !state.inTick && state.tickExprDepths.length > 0;
        const exitedInterp = !wasInTick && state.inTick && inExpr;
        if (!enteredInterp && !exitedInterp && (!inExpr || keepInterp)) {
          scanState.prevNonWs = '_';
        }
      }
      i = step.nextI;
    }
  }
  return false;
}
