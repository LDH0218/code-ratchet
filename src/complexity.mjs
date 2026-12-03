export const DEFAULT_MAX_COMPLEXITY = 20;

const NESTING_KEYWORDS = new Set(['if', 'for', 'while', 'do', 'switch', 'match', 'catch']);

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

function advanceStrippedState(line, state) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.inBlock) {
      const end = line.indexOf('*/', i);
      if (end === -1) break;
      state.inBlock = false;
      i = end + 2;
      out += ' ';
      continue;
    }
    if (state.tripleQuote) {
      const end = line.indexOf(state.tripleQuote, i);
      if (end === -1) break;
      state.tripleQuote = null;
      i = end + 3;
      out += ' ';
      continue;
    }
    if (state.inTick) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === '`') state.inTick = false;
      i++;
      out += ' ';
      continue;
    }
    const ch = line[i];
    const next = line[i + 1];
    if ((ch === '"' || ch === "'") && line.slice(i, i + 3) === ch.repeat(3)) {
      state.tripleQuote = ch.repeat(3);
      i += 3;
      out += ' ';
      continue;
    }
    if (ch === '`') {
      state.inTick = true;
      i++;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      const close = findQuoteEnd(line, i, ch);
      if (close !== -1) {
        i = close + 1;
        out += ' ';
        continue;
      }
    }
    if (ch === '/' && next === '*') {
      state.inBlock = true;
      i += 2;
      out += ' ';
      continue;
    }
    if ((ch === '/' && next === '/') || (ch === '#' && next !== '[')) break;
    out += ch;
    i++;
  }
  return out;
}

export function stripCodeByLine(content) {
  const lines = content.split('\n');
  const state = { inBlock: false, inTick: false, tripleQuote: null };
  return lines.map(line => advanceStrippedState(line, state));
}

function scorePythonBoolOps(line) {
  let score = 0;
  let lastOp = null;
  for (const m of line.matchAll(/\b(and|or)\b/g)) {
    if (m[1] !== lastOp) {
      score++;
      lastOp = m[1];
    }
  }
  return score;
}

function measurePythonComplexity(slice, startLine) {
  let score = 0;
  let maxNesting = 0;
  let deepestLine = startLine;
  const indentStack = [];

  for (let i = 1; i < slice.length; i++) {
    const raw = slice[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    while (indentStack.length > 0 && indentStack[indentStack.length - 1] >= indent) {
      indentStack.pop();
    }
    const lineNum = startLine + i;
    if (/^(?:elif|else)\b/.test(trimmed)) {
      score += 1;
      indentStack.push(indent);
    } else if (/^(?:async\s+)?(?:if|for|while|except|match)\b/.test(trimmed)) {
      const nest = indentStack.length;
      score += 1 + nest;
      if (nest + 1 > maxNesting) {
        maxNesting = nest + 1;
        deepestLine = lineNum;
      }
      indentStack.push(indent);
    }
    score += scorePythonBoolOps(trimmed);
  }
  return { score, maxNesting, deepestLine };
}

function recordDepth(ctx, depth, lineNum) {
  if (depth > ctx.maxNesting) {
    ctx.maxNesting = depth;
    ctx.deepestLine = lineNum;
  }
}

function handleBraceToken(token, ctx, lineNum) {
  if (token === '{') {
    ctx.braceDepth++;
    if (!ctx.bodyEntered) {
      ctx.bodyEntered = true;
      ctx.bodyDepth = ctx.braceDepth;
      return;
    }
    if (ctx.sawElse) {
      ctx.score += 1;
      ctx.sawElse = false;
      ctx.pendingNest = true;
    }
    if (ctx.pendingNest) {
      ctx.nestStack.push(ctx.braceDepth);
      recordDepth(ctx, ctx.nestStack.length, lineNum);
      ctx.pendingNest = false;
    }
    ctx.lastBoolOp = null;
    return;
  }
  if (token === '}') {
    ctx.braceDepth = Math.max(0, ctx.braceDepth - 1);
    while (ctx.nestStack.length > 0 && ctx.nestStack[ctx.nestStack.length - 1] > ctx.braceDepth) {
      ctx.nestStack.pop();
    }
    ctx.pendingNest = false;
    ctx.sawElse = false;
    ctx.lastBoolOp = null;
    return;
  }
  if (!ctx.bodyEntered) return;

  if (token === ';') {
    if (ctx.sawElse) {
      ctx.score += 1;
      ctx.sawElse = false;
    }
    ctx.pendingNest = false;
    ctx.lastBoolOp = null;
    return;
  }
  if (token === '&&' || token === '||') {
    if (token !== ctx.lastBoolOp) {
      ctx.score += 1;
      ctx.lastBoolOp = token;
    }
    return;
  }
  if (token === '=>') {
    ctx.pendingNest = true;
    return;
  }
  if (token === '?') {
    const nest = ctx.nestStack.length;
    ctx.score += 1 + nest;
    recordDepth(ctx, nest + 1, lineNum);
    return;
  }
  if (token === 'else') {
    ctx.sawElse = true;
    return;
  }
  if (token === 'if') {
    const nest = ctx.nestStack.length;
    if (ctx.sawElse) {
      ctx.score += 1;
      ctx.sawElse = false;
    } else {
      ctx.score += 1 + nest;
      recordDepth(ctx, nest + 1, lineNum);
    }
    ctx.pendingNest = true;
    return;
  }
  if (NESTING_KEYWORDS.has(token)) {
    const nest = ctx.nestStack.length;
    ctx.score += 1 + nest;
    recordDepth(ctx, nest + 1, lineNum);
    ctx.pendingNest = true;
  }
}

const BRACE_TOKEN_RE = /&&|\|\||=>|[{}?;]|\b(?:if|else|for|while|do|switch|match|catch)\b/g;

function isTernaryQuestion(line, idx) {
  const prev = line[idx - 1] ?? '';
  const next = line[idx + 1] ?? '';
  if (prev === '?' || next === '?' || next === '.' || next === ':') return false;
  if (next === '' || next === ';' || next === ')' || next === ',' || next === '}' || next === ']') return false;
  return true;
}

function measureBraceComplexity(slice, startLine) {
  const ctx = {
    score: 0,
    maxNesting: 0,
    deepestLine: startLine,
    braceDepth: 0,
    bodyEntered: false,
    bodyDepth: 0,
    nestStack: [],
    pendingNest: false,
    sawElse: false,
    lastBoolOp: null,
  };

  for (let i = 0; i < slice.length; i++) {
    const line = slice[i];
    const lineNum = startLine + i;
    BRACE_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = BRACE_TOKEN_RE.exec(line)) !== null) {
      const tok = m[0];
      if (tok === '?' && !isTernaryQuestion(line, m.index)) continue;
      handleBraceToken(tok, ctx, lineNum);
    }
  }
  return { score: ctx.score, maxNesting: ctx.maxNesting, deepestLine: ctx.deepestLine };
}

export function measureFunctionComplexity(contentOrLines, fn, ext) {
  if (!fn || !fn.startLine || !fn.lines) {
    return { score: 0, maxNesting: 0, deepestLine: fn?.startLine ?? 1 };
  }
  const codeLines = Array.isArray(contentOrLines) ? contentOrLines : stripCodeByLine(contentOrLines);
  const startIdx = Math.max(0, fn.startLine - 1);
  const slice = codeLines.slice(startIdx, startIdx + fn.lines);
  if (slice.length === 0) return { score: 0, maxNesting: 0, deepestLine: fn.startLine };
  if (ext === '.py') return measurePythonComplexity(slice, fn.startLine);
  return measureBraceComplexity(slice, fn.startLine);
}
