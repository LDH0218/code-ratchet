import { getFnDirectiveCap, isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { findEqualsAtDepthZero } from './languages/builtin-web.mjs';
import { getCodeOnlyPatternIds, getLanguageByExt } from './languages/registry.mjs';
import { isSigTypeBrace, scanLinesLex, stripCodeByLine } from './lexer.mjs';

const LONG_LINE_RE = /^\^\.\{(\d+),\}\$$/;
const SVG_PRIMITIVE_TAG_RE = /<(?:path|rect|circle|ellipse|polygon|polyline|line|text)\b/g;
const SVG_INLINE_BLOCK_PRIMITIVE_CAP = 25;
const REGEX_CACHE_MAX = 256;
const regexCache = new Map();

function getCachedRegExp(pattern, flags = '') {
  const key = `${flags}\0${pattern}`;
  let re = regexCache.get(key);
  if (re) return re;
  re = new RegExp(pattern, flags);
  if (regexCache.size >= REGEX_CACHE_MAX) {
    regexCache.delete(regexCache.keys().next().value);
  }
  regexCache.set(key, re);
  return re;
}

function countParens(str) {
  let delta = 0;
  for (const ch of str) {
    if (ch === '(') delta++;
    else if (ch === ')') delta--;
  }
  return delta;
}

function scanPythonFunctions(lines, stripped, directives) {
  const fns = [];
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (
      isLineIgnoredByDirective(directives, lineNum, 'function-size') ||
      isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      continue;
    }
    const cleanHead = stripped[i] ?? '';
    const m = cleanHead.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[2];
    const customCap = getFnDirectiveCap(directives, lineNum);
    let bodyStart = i + 1;
    let sigDepth = countParens(cleanHead);
    while (sigDepth > 0 && bodyStart < lines.length && bodyStart - i <= 25) {
      sigDepth += countParens(stripped[bodyStart] ?? '');
      bodyStart++;
    }
    let lastCodeLine = bodyStart - 1;
    for (let j = bodyStart; j < lines.length; j++) {
      const sub = stripped[j] ?? '';
      if (!sub.trim()) continue;
      const subIndent = sub.match(/^(\s*)/)[1].length;
      if (subIndent <= indent) break;
      lastCodeLine = j;
    }
    fns.push({ name, startLine: lineNum, lines: lastCodeLine - i + 1, customCap });
  }
  return fns;
}

function findArrowExprEndLine(stripped, arrowLine, arrowCol, maxEnd, isJsxExt) {
  let parenDepth = 0;
  let braceDepth = 0;
  let sawStart = false;
  let firstNonWs = '';
  for (let k = arrowLine; k < maxEnd; k++) {
    const seg = stripped[k] ?? '';
    for (let c = k === arrowLine ? arrowCol : 0; c < seg.length; c++) {
      const ch = seg[c];
      if (/\s/.test(ch)) continue;
      if (!sawStart) {
        sawStart = true;
        firstNonWs = ch;
        if (!isJsxExt && ch !== '<') return -1;
        if (ch !== '(' && ch !== '<') return -1;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        if (parenDepth > 0 && --parenDepth === 0 && firstNonWs === '(' && braceDepth === 0) return k;
      } else if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === ';' && parenDepth === 0 && braceDepth === 0) return k;
    }
    if (sawStart && firstNonWs === '<' && parenDepth === 0 && braceDepth === 0 && seg.trimEnd().endsWith('>')) {
      return k;
    }
  }
  return -1;
}

function isCandidateTypeBrace(st, fnOpts, rawCtx, lineIdx, braceOrdinal) {
  if (!(st.sawParamClose && (st.prevNonWs === ':' || st.prevNonWs === '|' || st.prevNonWs === '&'))) return false;
  if (!rawCtx) return true;
  const slice = rawCtx.lines.slice(rawCtx.startIdx, lineIdx + 1);
  if (rawCtx.startCol > 0 && slice.length > 0) slice[0] = slice[0].slice(rawCtx.startCol);
  return isSigTypeBrace(slice.join('\n'), rawCtx.ext, braceOrdinal);
}

function stepOpenBraceState(st, ch, next, fnOpts, braceCtx = null, lineIdx = 0, braceOrdinal = 0) {
  if (st.skipBraceDepth > 0) {
    if (ch === '{') st.skipBraceDepth++;
    else if (ch === '}') { st.skipBraceDepth--; st.prevNonWs = '}'; }
    return 'continue';
  }
  if (!st.startedSig && st.parenDepth === 0) {
    if (ch === '(') { st.startedSig = true; st.parenDepth = 1; st.prevNonWs = '('; return 'continue'; }
    if (fnOpts.isConstArrow && ch === '=' && next === '>') {
      st.startedSig = true; st.sawParamClose = true; st.afterArrow = true; st.prevNonWs = '>';
      return 'skip2';
    }
    if (ch === ';') return 'abort';
    st.prevNonWs = ch;
    return 'continue';
  }
  if (st.parenDepth > 0) {
    if (ch === '(') st.parenDepth++;
    else if (ch === ')' && --st.parenDepth === 0) st.sawParamClose = true;
    st.prevNonWs = ch;
    return 'continue';
  }
  if (ch === '=' && next === '>') { st.afterArrow = true; st.prevNonWs = '>'; return 'skip2'; }
  if (ch === ';' || ch === '}') return 'abort';
  if (ch === '{') {
    const isTypeBrace = isCandidateTypeBrace(st, fnOpts, braceCtx, lineIdx, braceOrdinal);
    if (isTypeBrace || (fnOpts.isConstArrow && !st.afterArrow)) {
      st.skipBraceDepth = 1;
      return 'continue';
    }
    return 'brace';
  }
  if (st.afterArrow) return 'expr';
  st.prevNonWs = ch;
  return 'continue';
}

function findFnOpenBraceLoc(stripped, startIdx, maxEnd, fnOpts, rawCtx = null) {
  const st = {
    startedSig: false,
    parenDepth: 0,
    sawParamClose: false,
    afterArrow: false,
    skipBraceDepth: 0,
    prevNonWs: '',
  };
  const startLineText = stripped[startIdx] ?? '';
  const eqPos = fnOpts.isConstArrow ? findEqualsAtDepthZero(startLineText, 0) : -1;
  const startCol = eqPos !== -1 ? eqPos + 1 : 0;
  const braceCtx = rawCtx ? { ...rawCtx, startIdx, startCol } : null;
  let braceOrdinal = 0;

  for (let k = startIdx; k < maxEnd; k++) {
    const seg = stripped[k] ?? '';
    let c = k === startIdx ? startCol : 0;
    for (; c < seg.length; c++) {
      const ch = seg[c];
      if (/\s/.test(ch)) continue;
      const action = stepOpenBraceState(st, ch, seg[c + 1], fnOpts, braceCtx, k, braceOrdinal);
      if (ch === '{') braceOrdinal++;
      if (action === 'abort') return null;
      if (action === 'skip2') { c++; continue; }
      if (action === 'brace') return { kind: 'brace', line: k, col: c };
      if (action === 'expr') {
        const exprEnd = findArrowExprEndLine(stripped, k, c, maxEnd, Boolean(fnOpts.isJsxExt));
        return exprEnd !== -1 ? { kind: 'expr', line: exprEnd } : null;
      }
    }
  }
  return null;
}

function findBraceFnEndLine(lines, stripped, startIdx, fnOpts) {
  const openLoc = findFnOpenBraceLoc(stripped, startIdx, Math.min(lines.length, startIdx + 30), fnOpts, {
    lines, ext: fnOpts.ext ?? '',
  });
  if (!openLoc) return -1;
  if (openLoc.kind === 'expr') return openLoc.line;
  const testStop = fnOpts.testStop ?? null;
  let depth = 0;
  for (let k = openLoc.line; k < lines.length; k++) {
    const seg = stripped[k] ?? '';
    if (testStop && k > openLoc.line && testStop.test(seg)) return openLoc.line;
    const startCol = k === openLoc.line ? openLoc.col : 0;
    for (let c = startCol; c < seg.length; c++) {
      if (seg[c] === '{') depth++;
      else if (seg[c] === '}' && --depth === 0) return k;
    }
  }
  return openLoc.line;
}

/**
 * Scan function definitions and line spans across registered polyglot sources.
 */
export function scanFunctions(content, ext, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return [];
  const lang = getLanguageByExt(ext);
  if (!lang || lang.fnStyle === 'none') return [];

  const lines = content.split('\n');
  const stripped = precomputedStripped ?? stripCodeByLine(content, ext);

  if (lang.fnStyle === 'indent') return scanPythonFunctions(lines, stripped, directives);
  if (lang.fnStyle !== 'brace' || typeof lang.detectFnName !== 'function') return [];

  const testStop = lang.testStopPattern ?? null;
  const maxBraceDepth = lang.maxFnBraceDepth ?? 1;
  const normExt = typeof ext === 'string' ? ext.toLowerCase() : '';
  const isJsxExt = Boolean(lang.markupExts?.includes(normExt));

  const fns = [];
  let braceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripped[i] ?? '';
    if (testStop && testStop.test(cleaned)) break;
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const candidateName = braceDepth <= maxBraceDepth ? lang.detectFnName(trimmed) : null;

    if (
      candidateName &&
      !isLineIgnoredByDirective(directives, lineNum, 'function-size') &&
      !isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      const isConstArrow = Boolean(lang.isConstArrow?.(trimmed));
      const endLine = findBraceFnEndLine(lines, stripped, i, {
        testStop,
        isConstArrow,
        isJsxExt,
        ext,
      });
      if (endLine !== -1) {
        const customCap = getFnDirectiveCap(directives, lineNum);
        fns.push({
          name: candidateName,
          startLine: lineNum,
          lines: endLine - i + 1,
          customCap,
        });
      }
    }

    for (const ch of cleaned) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return fns;
}

function countSvgTagDelta(rawLine, inOpeningSvgTag) {
  let opens = 0;
  let nextInOpen = inOpeningSvgTag;
  if (nextInOpen) {
    const closeIdx = rawLine.indexOf('>');
    if (closeIdx !== -1) {
      if (closeIdx > 0 && rawLine[closeIdx - 1] === '/') opens -= 1;
      nextInOpen = false;
    }
  }
  for (const m of rawLine.matchAll(/<svg\b/g)) {
    const gt = rawLine.indexOf('>', m.index + 4);
    if (gt === -1) {
      opens += 1;
      nextInOpen = true;
    } else if (rawLine[gt - 1] !== '/') {
      opens += 1;
    }
  }
  const closes = (rawLine.match(/<\/svg\s*>/g) ?? []).length;
  return { delta: opens - closes, nextInOpen };
}

const LEADING_COMMENT_CANDIDATE_RE = /^\s*(\/\/|#|\/\*|\*|--\s|<!--)/;

function isPureLeadingCommentLine(rawLine, i, getStripped, getCommentLines = null) {
  if ((getStripped()[i] ?? '').trim().length !== 0) return false;
  if (LEADING_COMMENT_CANDIDATE_RE.test(rawLine)) return true;
  if (!getCommentLines || !rawLine.trim()) return false;
  return (getCommentLines()[i] ?? '').trim().length > 0;
}

function scanInlineSvgBlocks(lines, existingHitLines, ctx) {
  const { directives, rule, stopRe, getStripped, getCommentLines } = ctx;
  const hits = [];
  let svgDepth = 0;
  let inOpeningSvgTag = false;
  let startLine = 0;
  let ignored = false;
  let primitives = 0;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    if (stopRe && stopRe.test(getStripped()[i] ?? '')) break;
    if (rule.skipCommentLines !== false && isPureLeadingCommentLine(rawLine, i, getStripped, getCommentLines)) continue;
    const prevDepth = svgDepth;
    const { delta, nextInOpen } = countSvgTagDelta(rawLine, inOpeningSvgTag);
    inOpeningSvgTag = nextInOpen;
    if (prevDepth === 0 && delta > 0) {
      startLine = i + 1;
      ignored =
        isLineIgnoredByDirective(directives, startLine, rule.id) ||
        isLineIgnoredByDirective(directives, startLine - 1, rule.id);
      primitives = 0;
    }
    svgDepth = Math.max(0, prevDepth + delta);
    if (prevDepth > 0 || svgDepth > 0) {
      const m = rawLine.match(SVG_PRIMITIVE_TAG_RE);
      if (m) primitives += m.length;
    }
    if (prevDepth > 0 && svgDepth === 0) {
      if (!ignored && primitives >= SVG_INLINE_BLOCK_PRIMITIVE_CAP && !existingHitLines.has(startLine)) {
        hits.push({ line: startLine, match: `<svg> block (${primitives} hardcoded primitives)` });
      }
      primitives = 0;
    }
  }
  return hits;
}

function finalizePatternHits(hits, content, lines, ctx) {
  if (ctx.rule.id !== 'svg-inline-bloat' || !content.includes('<svg')) return hits;
  const existingHitLines = new Set(hits.map(h => h.line));
  const scanLines = lines ?? content.split('\n');
  hits.push(...scanInlineSvgBlocks(scanLines, existingHitLines, ctx));
  return hits;
}

const BASE64_DATA_URI_RE = /data:(?:image|font|audio|video|application)\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]{40,}/;

function isSkippedLongLine(rawLine, i, getStripped) {
  return BASE64_DATA_URI_RE.test(rawLine) || !/[A-Za-z0-9_$]/.test(getStripped()[i] ?? '');
}

function createPatternLexAccessors(content, precomputedStripped, ext) {
  let stripped = precomputedStripped ?? null;
  const hasBlockComment = content.includes('/*') || content.includes('<!--');
  let commentLines = null;
  const ensureLex = () => {
    const lex = scanLinesLex(content, { includeHtml: true, ext });
    stripped ??= lex.codeLines;
    commentLines ??= lex.commentLines;
  };
  const getStripped = () => {
    if (stripped === null) {
      if (hasBlockComment) ensureLex();
      else stripped = stripCodeByLine(content, ext, { includeHtml: true });
    }
    return stripped;
  };
  const getCommentLines = hasBlockComment
    ? () => {
      if (commentLines === null) ensureLex();
      return commentLines;
    }
    : null;
  return { getStripped, getCommentLines };
}

/**
 * Scan a source file against a single pattern rule, honoring comments and inline ignore directives.
 */
export function scanPattern(content, rule, precomputedDirectives, precomputedStripped, ext = '') {
  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return [];
  const rawFlags = rule.flags ?? 'g';
  const globalFlags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`;
  const longMatch = rule.pattern.match(LONG_LINE_RE);
  const longLineMinLen = longMatch ? Number(longMatch[1]) : 0;
  const re = longLineMinLen ? null : getCachedRegExp(rule.pattern, globalFlags);
  const stopRe = rule.stopAtPattern ? getCachedRegExp(rule.stopAtPattern) : null;
  const skipProse = rule.id === 'long-line';
  const isEmptyCatch = typeof rule.id === 'string' && rule.id.endsWith('-empty-catch');
  const codeOnly = Boolean(rule.codeOnly || getCodeOnlyPatternIds().has(rule.id));
  const { getStripped, getCommentLines } = createPatternLexAccessors(content, precomputedStripped, ext);
  const finalCtx = { directives, rule, stopRe, getStripped, getCommentLines };
  if (!longLineMinLen && !stopRe && !rawFlags.includes('y') && !rule.pattern.includes('^') && !rule.pattern.includes('$')) {
    const quickRe = getCachedRegExp(rule.pattern, rawFlags.replace(/[gy]/g, ''));
    quickRe.lastIndex = 0;
    if (!quickRe.test(content)) return finalizePatternHits([], content, null, finalCtx);
  }
  const hits = [];
  const lines = content.split('\n');
  let commentMarked = null;
  const stripped = codeOnly || stopRe ? getStripped() : null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    if (stopRe && stopRe.test(stripped[i] ?? '')) break;
    if (isLineIgnoredByDirective(directives, i + 1, rule.id)) continue;
    if (rule.skipCommentLines !== false && isPureLeadingCommentLine(rawLine, i, getStripped, getCommentLines)) continue;
    let scanTarget = codeOnly ? (stripped[i] ?? '') : rawLine;
    if (longLineMinLen) {
      if (scanTarget.length >= longLineMinLen && !(skipProse && isSkippedLongLine(rawLine, i, getStripped))) {
        hits.push({ line: i + 1, match: scanTarget });
      }
      continue;
    }
    re.lastIndex = 0;
    if (isEmptyCatch && codeOnly && rawLine.includes('/*') && re.test(scanTarget)) {
      commentMarked ??= stripCodeByLine(content, ext, { keepBlockCommentMarker: true });
      scanTarget = commentMarked[i] ?? scanTarget;
    }
    re.lastIndex = 0;
    for (const m of scanTarget.matchAll(re)) {
      if (skipProse && isSkippedLongLine(rawLine, i, getStripped)) continue;
      hits.push({ line: i + 1, match: m[0] });
    }
  }
  return finalizePatternHits(hits, content, lines, finalCtx);
}

/**
 * Detect nested interactive <button> or role="button" elements inside markup sources.
 */
export function scanNestedButton(content, precomputedDirectives) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const issues = [];
  const lines = content.split('\n');
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\/\//.test(line) || isLineIgnoredByDirective(directives, i + 1, 'nested-button')) continue;
    const opens = [...line.matchAll(/<button(?=\s|>|$)/g)].length;
    const closes = [...line.matchAll(/<\/button>/g)].length;
    const nestedRole =
      (depth > 0 && /role=["']button["']/.test(line)) ||
      (opens > 0 && /<button[^>]*>.*role=["']button["']/.test(line));
    if (depth > 0 && opens > 0) {
      issues.push({ line: i + 1, message: 'Nested <button> element detected' });
    }
    if (opens > 1 && closes === 0) {
      issues.push({ line: i + 1, message: 'Unclosed nested <button> on single line' });
    }
    if (nestedRole) {
      issues.push({ line: i + 1, message: 'Nested role="button" inside <button> detected' });
    }
    depth = Math.max(0, depth + opens - closes);
  }
  return issues;
}
