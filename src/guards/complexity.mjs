import { getLanguageByExt } from '../languages/registry.mjs';
import { stripCodeByLine } from '../lexer.mjs';

export { stripCodeByLine };
export const DEFAULT_MAX_COMPLEXITY = 40;

const NESTING_KEYWORDS = new Set(['if', 'for', 'while', 'do', 'switch', 'match', 'catch']);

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

function measureBraceComplexity(slice, startLine, questionIsTernary = true) {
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
      if (tok === '?' && (!questionIsTernary || !isTernaryQuestion(line, m.index))) continue;
      handleBraceToken(tok, ctx, lineNum);
    }
  }
  return { score: ctx.score, maxNesting: ctx.maxNesting, deepestLine: ctx.deepestLine };
}

export function measureFunctionComplexity(contentOrLines, fn, ext) {
  if (!fn || !fn.startLine || !fn.lines) {
    return { score: 0, maxNesting: 0, deepestLine: fn?.startLine ?? 1 };
  }
  const codeLines = Array.isArray(contentOrLines) ? contentOrLines : stripCodeByLine(contentOrLines, ext);
  const startIdx = Math.max(0, fn.startLine - 1);
  const slice = codeLines.slice(startIdx, startIdx + fn.lines);
  if (slice.length === 0) return { score: 0, maxNesting: 0, deepestLine: fn.startLine };
  const lang = getLanguageByExt(ext);
  if (lang?.complexityStyle === 'indent') return measurePythonComplexity(slice, fn.startLine);
  const questionIsTernary = lang ? lang.questionIsTernary !== false : true;
  return measureBraceComplexity(slice, fn.startLine, questionIsTernary);
}
