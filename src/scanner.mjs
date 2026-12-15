import { getFnDirectiveCap, isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { stripCodeByLine } from './lexer.mjs';
import { JS_TS_EXTS } from './rules.mjs';

const BRACE_FN_EXTS = new Set([...JS_TS_EXTS, '.rs', '.go']);
const CODE_ONLY_PATTERN_IDS = new Set([
  'ts-explicit-any', 'ts-empty-catch', 'rust-unwrap', 'rust-silent-discard', 'go-panic', 'python-bare-except',
]);

const RUST_FN_RE = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/;
const GO_FN_RE = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;
const JS_FN_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const JS_CONST_HEAD_RE = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)/;
const LONG_LINE_RE = /^\^\.\{(\d+),\}\$$/;
const SVG_PRIMITIVE_TAG_RE = /<(?:path|rect|circle|ellipse|polygon|polyline|line|text)\b/g;
const SVG_INLINE_BLOCK_PRIMITIVE_CAP = 25;
const MAX_ARROW_LINE_LEN = 4096;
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

function skipBalancedDelim(str, idx, openCh, closeCh) {
  let depth = 0;
  for (let i = idx; i < str.length; i++) {
    if (str[i] === openCh) depth++;
    else if (str[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function skipWs(str, i) {
  while (i < str.length && /\s/.test(str[i])) i++;
  return i;
}

function findEqualsAtDepthZero(str, start) {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '=' && str[i + 1] !== '>' && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    }
  }
  return -1;
}

function matchJsArrowFn(trimmed) {
  if (trimmed.length > MAX_ARROW_LINE_LEN || !trimmed.includes('=>')) return null;
  const m = trimmed.match(JS_CONST_HEAD_RE);
  if (!m) return null;
  const eqIdx = findEqualsAtDepthZero(trimmed, m[0].length);
  if (eqIdx === -1) return null;
  let i = skipWs(trimmed, eqIdx + 1);
  if (trimmed.startsWith('async', i) && /\s/.test(trimmed[i + 5] ?? '')) i = skipWs(trimmed, i + 5);
  if (trimmed[i] === '<') {
    i = skipBalancedDelim(trimmed, i, '<', '>');
    if (i === -1) return null;
    i = skipWs(trimmed, i);
  }
  if (trimmed[i] === '(') {
    i = skipBalancedDelim(trimmed, i, '(', ')');
    if (i === -1) return null;
  } else {
    const idMatch = trimmed.slice(i).match(/^[A-Za-z_$][\w$]*/);
    if (!idMatch) return null;
    i += idMatch[0].length;
  }
  i = skipWs(trimmed, i);
  if (trimmed.startsWith('=>', i)) return m[1];
  if (trimmed[i] !== ':') return null;
  return hasArrowAfterReturnType(trimmed, i + 1) ? m[1] : null;
}

function hasArrowAfterReturnType(str, start) {
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
    else if ((ch === ')' || ch === '}' || ch === ']' || ch === '>') && depth > 0) depth--;
    else if (depth === 0) {
      if (ch === '=' && str[i + 1] === '>') return true;
      if (ch === ';') return false;
    }
  }
  return false;
}

function detectBraceFnName(trimmed, ext) {
  const m = ext === '.rs' ? trimmed.match(RUST_FN_RE) : ext === '.go' ? trimmed.match(GO_FN_RE) : trimmed.match(JS_FN_RE);
  if (m) return m[1];
  if (ext === '.rs' || ext === '.go') return null;
  return matchJsArrowFn(trimmed);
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

function findFnOpenBraceLoc(stripped, startIdx, maxEnd, isConstArrow, isJsxExt) {
  let startedSig = false;
  let parenDepth = 0;
  let sawParamClose = false;
  let afterArrow = false;
  let skipBraceDepth = 0;
  let prevNonWs = '';
  const startLineText = stripped[startIdx] ?? '';
  const eqPos = isConstArrow ? findEqualsAtDepthZero(startLineText, 0) : -1;

  for (let k = startIdx; k < maxEnd; k++) {
    const seg = stripped[k] ?? '';
    let c = k === startIdx && eqPos !== -1 ? eqPos + 1 : 0;
    for (; c < seg.length; c++) {
      const ch = seg[c];
      if (/\s/.test(ch)) continue;
      if (skipBraceDepth > 0) {
        if (ch === '{') skipBraceDepth++;
        else if (ch === '}') { skipBraceDepth--; prevNonWs = '}'; }
        continue;
      }
      if (!startedSig && parenDepth === 0) {
        if (ch === '(') { startedSig = true; parenDepth = 1; prevNonWs = '('; continue; }
        if (isConstArrow && ch === '=' && seg[c + 1] === '>') {
          startedSig = true; sawParamClose = true; afterArrow = true; c++; prevNonWs = '>'; continue;
        }
        if (ch === ';') return null;
        prevNonWs = ch;
        continue;
      }
      if (parenDepth > 0) {
        if (ch === '(') parenDepth++;
        else if (ch === ')' && --parenDepth === 0) sawParamClose = true;
        prevNonWs = ch;
        continue;
      }
      if (ch === '=' && seg[c + 1] === '>') { afterArrow = true; c++; prevNonWs = '>'; continue; }
      if (ch === ';') return null;
      if (ch === '{') {
        if (sawParamClose && (prevNonWs === ':' || prevNonWs === '|' || prevNonWs === '&')) {
          skipBraceDepth = 1;
          continue;
        }
        if (isConstArrow && !afterArrow) {
          skipBraceDepth = 1;
          continue;
        }
        return { kind: 'brace', line: k, col: c };
      }
      if (afterArrow) {
        const exprEnd = findArrowExprEndLine(stripped, k, c, maxEnd, isJsxExt);
        return exprEnd !== -1 ? { kind: 'expr', line: exprEnd } : null;
      }
      prevNonWs = ch;
    }
  }
  return null;
}

function findBraceFnEndLine(lines, stripped, startIdx, _sigDepth, rustTestStop, isConstArrow = false, isJsxExt = false) {
  const openLoc = findFnOpenBraceLoc(stripped, startIdx, Math.min(lines.length, startIdx + 30), isConstArrow, isJsxExt);
  if (!openLoc) return -1;
  if (openLoc.kind === 'expr') return openLoc.line;
  let depth = 0;
  for (let k = openLoc.line; k < lines.length; k++) {
    if (rustTestStop && k > openLoc.line && rustTestStop.test(lines[k])) return openLoc.line;
    const seg = stripped[k] ?? '';
    const startCol = k === openLoc.line ? openLoc.col : 0;
    for (let c = startCol; c < seg.length; c++) {
      if (seg[c] === '{') depth++;
      else if (seg[c] === '}' && --depth === 0) return k;
    }
  }
  return openLoc.line;
}

/**
 * Scan function definitions and line spans across JS/TS, Rust, Go, and Python sources.
 */
export function scanFunctions(content, ext, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return [];
  const lines = content.split('\n');
  const rustTestStop = ext === '.rs' ? /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/ : null;

  const stripped = precomputedStripped ?? stripCodeByLine(content, ext);

  if (ext === '.py') return scanPythonFunctions(lines, stripped, directives);

  if (!BRACE_FN_EXTS.has(ext)) return [];

  const fns = [];
  let braceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    if (rustTestStop && rustTestStop.test(lines[i])) break;
    const cleaned = stripped[i] ?? '';
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const candidateName = braceDepth <= 1 ? detectBraceFnName(trimmed, ext) : null;

    if (
      candidateName &&
      !isLineIgnoredByDirective(directives, lineNum, 'function-size') &&
      !isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      const isConstArrow = ext !== '.rs' && ext !== '.go' && JS_CONST_HEAD_RE.test(trimmed);
      const isJsxExt = ext === '.tsx' || ext === '.jsx';
      const endLine = findBraceFnEndLine(lines, stripped, i, braceDepth, rustTestStop, isConstArrow, isJsxExt);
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

function scanInlineSvgBlocks(lines, directives, rule, stopRe, existingHitLines) {
  const hits = [];
  let svgDepth = 0;
  let inOpeningSvgTag = false;
  let startLine = 0;
  let ignored = false;
  let primitives = 0;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    if (stopRe && stopRe.test(rawLine)) break;
    if (rule.skipCommentLines !== false && /^\s*(\/\/|#|\/\*|\*|--\s)/.test(rawLine)) continue;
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

function finalizePatternHits(hits, content, lines, directives, rule, stopRe) {
  if (rule.id !== 'svg-inline-bloat' || !content.includes('<svg')) return hits;
  const existingHitLines = new Set(hits.map(h => h.line));
  const scanLines = lines ?? content.split('\n');
  hits.push(...scanInlineSvgBlocks(scanLines, directives, rule, stopRe, existingHitLines));
  return hits;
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
  const isEmptyCatch = rule.id === 'ts-empty-catch';
  const codeOnly = Boolean(rule.codeOnly || CODE_ONLY_PATTERN_IDS.has(rule.id));
  let stripped = precomputedStripped ?? null;
  if (!longLineMinLen && !stopRe && !rule.pattern.includes('^') && !rule.pattern.includes('$')) {
    const quickRe = getCachedRegExp(rule.pattern, rawFlags.replace(/g/g, ''));
    if (!quickRe.test(content)) return finalizePatternHits([], content, null, directives, rule, stopRe);
  }
  const hits = [];
  const lines = content.split('\n');
  let commentMarked = null;
  if (codeOnly) stripped ??= stripCodeByLine(content, ext);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    if (stopRe && stopRe.test(rawLine)) break;
    if (isLineIgnoredByDirective(directives, i + 1, rule.id)) continue;
    if (rule.skipCommentLines !== false && /^\s*(\/\/|#|\/\*|\*|--\s)/.test(rawLine)) continue;
    let scanTarget = codeOnly ? (stripped[i] ?? '') : rawLine;
    if (longLineMinLen) {
      if (scanTarget.length >= longLineMinLen) {
        if (skipProse && !/[A-Za-z0-9_$]/.test((stripped ??= stripCodeByLine(content, ext))[i] ?? '')) continue;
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
      if (skipProse && !/[A-Za-z0-9_$]/.test((stripped ??= stripCodeByLine(content, ext))[i] ?? '')) continue;
      hits.push({ line: i + 1, match: m[0] });
    }
  }
  return finalizePatternHits(hits, content, lines, directives, rule, stopRe);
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
