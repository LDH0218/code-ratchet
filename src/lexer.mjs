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

function consumeOpenState(line, i, state, opts) {
  if (state.inBlock) {
    const end = line.indexOf('*/', i);
    if (end === -1) return { nextI: line.length, code: '', comment: line.slice(i) };
    state.inBlock = false;
    return { nextI: end + 2, code: ' ', comment: line.slice(i, end + 2) };
  }
  if (state.inHtml) {
    const end = line.indexOf('-->', i);
    if (end === -1) return { nextI: line.length, code: '', comment: line.slice(i) };
    state.inHtml = false;
    return { nextI: end + 3, code: ' ', comment: line.slice(i, end + 3) };
  }
  if (state.tripleQuote) {
    const end = line.indexOf(state.tripleQuote, i);
    if (end === -1) return { nextI: line.length, code: opts.keepStrings ? line.slice(i) : '', comment: '' };
    state.tripleQuote = null;
    return { nextI: end + 3, code: opts.keepStrings ? line.slice(i, end + 3) : ' ', comment: '' };
  }
  if (state.rustRawClose) {
    const end = line.indexOf(state.rustRawClose, i);
    if (end === -1) return { nextI: line.length, code: opts.keepStrings ? line.slice(i) : '', comment: '' };
    const closeLen = state.rustRawClose.length;
    state.rustRawClose = null;
    return { nextI: end + closeLen, code: opts.keepStrings ? line.slice(i, end + closeLen) : ' ', comment: '' };
  }
  if (state.inTick) {
    if (opts.tickEscapes && line[i] === '\\') {
      return { nextI: i + 2, code: opts.keepStrings ? line.slice(i, i + 2) : ' ', comment: '' };
    }
    if (opts.templateInterpolation && line[i] === '$' && line[i + 1] === '{') {
      state.inTick = false;
      state.tickExprDepths.push(1);
      return { nextI: i + 2, code: opts.keepStrings ? '${' : '  ', comment: '' };
    }
    if (line[i] === '`') state.inTick = false;
    return { nextI: i + 1, code: opts.keepStrings ? line[i] : ' ', comment: '' };
  }
  return null;
}

function consumeDelimitedComment(line, i, closeSeq, state, stateKey, opts) {
  const openLen = closeSeq === '*/' ? 2 : 4;
  const end = line.indexOf(closeSeq, i + openLen);
  if (end === -1) {
    state[stateKey] = true;
    return { nextI: line.length, code: ' ', comment: line.slice(i) };
  }
  const inner = closeSeq === '*/' && opts?.keepBlockCommentMarker ? line.slice(i + 2, end) : '';
  const code = inner && /[^\s*]/.test(inner) ? '/*_*/' : ' ';
  return { nextI: end + closeSeq.length, code, comment: line.slice(i, end + closeSeq.length) };
}

function isLineCommentStart(line, i, includeSql) {
  const ch = line[i];
  const next = line[i + 1];
  if (ch === '/' && next === '/') return true;
  if (ch === '#' && next !== '[') return true;
  return Boolean(includeSql && ch === '-' && next === '-' && /\s/.test(line[i + 2] ?? ' '));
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

function consumeCodeChar(line, i, state, opts) {
  const ch = line[i];
  const next = line[i + 1];

  if (opts.rustRawStrings) {
    const rawStart = matchRustRawStringStart(line, i, opts.allowZeroHashRaw, opts.fullText);
    if (rawStart) {
      state.rustRawClose = rawStart.closeSeq;
      return { nextI: rawStart.nextI, code: opts.keepStrings ? line.slice(i, rawStart.nextI) : ' ', comment: '' };
    }
  }

  if ((ch === '"' || ch === "'") && line.slice(i, i + 3) === ch.repeat(3)) {
    state.tripleQuote = ch.repeat(3);
    return { nextI: i + 3, code: opts.keepStrings ? line.slice(i, i + 3) : ' ', comment: '' };
  }
  if (ch === '`') {
    state.inTick = true;
    return { nextI: i + 1, code: opts.keepStrings ? '`' : ' ', comment: '' };
  }
  if (ch === '"' || ch === "'") {
    const close = findQuoteEnd(line, i, ch);
    if (close !== -1) return { nextI: close + 1, code: opts.keepStrings ? line.slice(i, close + 1) : ' ', comment: '' };
  }
  if (ch === '/' && next === '*') {
    return consumeDelimitedComment(line, i, '*/', state, 'inBlock', opts);
  }
  if (opts.includeHtml && ch === '<' && line.slice(i, i + 4) === '<!--') {
    return consumeDelimitedComment(line, i, '-->', state, 'inHtml');
  }
  if (isLineCommentStart(line, i, opts.includeSql)) {
    return { nextI: line.length, code: '', comment: line.slice(i) };
  }
  if (state.tickExprDepths.length > 0) {
    if (ch === '{') state.tickExprDepths[state.tickExprDepths.length - 1] += 1;
    else if (ch === '}') {
      state.tickExprDepths[state.tickExprDepths.length - 1] -= 1;
      if (state.tickExprDepths[state.tickExprDepths.length - 1] === 0) {
        state.tickExprDepths.pop();
        state.inTick = true;
        return { nextI: i + 1, code: opts.keepStrings ? '}' : ' ', comment: '' };
      }
    }
  }
  return { nextI: i + 1, code: ch, comment: '' };
}

function lexLine(line, state, opts) {
  let code = '';
  let comment = '';
  let i = 0;
  while (i < line.length) {
    const step = consumeOpenState(line, i, state, opts) ?? consumeCodeChar(line, i, state, opts);
    code += step.code;
    comment += step.comment;
    i = step.nextI;
  }
  return { code, comment };
}

export function scanLinesLex(linesOrContent, options = {}) {
  const lines = Array.isArray(linesOrContent) ? linesOrContent : linesOrContent.split('\n');
  const ext = options.ext ?? '';
  const isRust = ext === '.rs' || Boolean(options.rustRawStrings);
  const rustRawStrings = isRust || !ext;
  const allowZeroHashRaw = isRust;
  const opts = {
    includeHtml: Boolean(options.includeHtml),
    includeSql: Boolean(options.includeSql),
    tickEscapes: ext !== '.go',
    templateInterpolation: Boolean(options.keepTemplateInterpolation) && ext !== '.go' && ext !== '.rs' && ext !== '.py',
    keepBlockCommentMarker: Boolean(options.keepBlockCommentMarker),
    keepStrings: Boolean(options.keepStrings),
    rustRawStrings,
    allowZeroHashRaw,
    fullText: rustRawStrings && !allowZeroHashRaw ? lines.join('\n') : '',
  };
  const state = { inBlock: false, inHtml: false, inTick: false, tickExprDepths: [], tripleQuote: null, rustRawClose: null };
  const codeLines = new Array(lines.length);
  const commentLines = new Array(lines.length);
  for (let idx = 0; idx < lines.length; idx++) {
    const res = lexLine(lines[idx], state, opts);
    codeLines[idx] = res.code;
    commentLines[idx] = res.comment;
  }
  return { codeLines, commentLines };
}

export function scanCommentSlicesByLine(lines) {
  return scanLinesLex(lines, { includeHtml: true, includeSql: true }).commentLines;
}

export function stripCodeByLine(content, ext, options = {}) {
  return scanLinesLex(content, ext ? { ...options, ext } : options).codeLines;
}

export function stripCommentsByLine(content, ext, options = {}) {
  const opts = { includeHtml: true, ...options, keepStrings: true };
  return scanLinesLex(content, ext ? { ...opts, ext } : opts).codeLines;
}
