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
const JS_ARROW_RE = new RegExp(
  '^(?:export\\s+)?const\\s+([A-Za-z_$][\\w$]*)(?:\\s*:\\s*[A-Za-z_$][\\w$.<>\\[\\]|&\\s,]*)?\\s*=\\s*' +
    '(?:async\\s*)?(?:<[^>\\n]+>\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)(?:\\s*:\\s*(?:(?!=>)[^\\n{])+)?\\s*=>'
);

function detectBraceFnName(trimmed, ext) {
  const m = ext === '.rs' ? trimmed.match(RUST_FN_RE) : ext === '.go' ? trimmed.match(GO_FN_RE) : trimmed.match(JS_FN_RE) || trimmed.match(JS_ARROW_RE);
  return m ? m[1] : null;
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

function findBraceFnEndLine(lines, stripped, startIdx, sigDepth, rustTestStop) {
  let openLine = -1;
  for (let k = startIdx; k < Math.min(lines.length, startIdx + 20); k++) {
    const seg = stripped[k] ?? '';
    if (seg.includes('{')) {
      openLine = k;
      break;
    }
    if (seg.trimEnd().endsWith(';')) return -1;
  }
  if (openLine === -1) return -1;
  let depth = sigDepth;
  for (let k = openLine; k < lines.length; k++) {
    if (rustTestStop && k > openLine && rustTestStop.test(lines[k])) return openLine;
    for (const ch of stripped[k] ?? '') {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    if (depth <= sigDepth) return k;
  }
  return openLine;
}

/**
 * Scan function definitions and line spans across JS/TS, Rust, Go, and Python sources.
 */
export function scanFunctions(content, ext, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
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
      const endLine = findBraceFnEndLine(lines, stripped, i, braceDepth, rustTestStop);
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

/**
 * Scan a source file against a single pattern rule, honoring comments and inline ignore directives.
 */
export function scanPattern(content, rule, precomputedDirectives, precomputedStripped, ext = '') {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const re = new RegExp(rule.pattern, rule.flags ?? 'g');
  const stopRe = rule.stopAtPattern ? new RegExp(rule.stopAtPattern) : null;
  const skipProse = rule.id === 'long-line';
  const isEmptyCatch = rule.id === 'ts-empty-catch';
  const codeOnly = Boolean(rule.codeOnly || CODE_ONLY_PATTERN_IDS.has(rule.id));
  let stripped = precomputedStripped ?? null;
  if (!stopRe && !rule.pattern.includes('^') && !rule.pattern.includes('$')) {
    const quickRe = new RegExp(rule.pattern, (rule.flags ?? 'g').replace(/g/g, ''));
    if (!quickRe.test(content)) return [];
  }
  const hits = [];
  const lines = content.split('\n');
  let commentMarked = null;
  if (codeOnly) stripped ??= stripCodeByLine(content, ext);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (stopRe && stopRe.test(rawLine)) break;
    if (isLineIgnoredByDirective(directives, i + 1, rule.id)) continue;
    if (rule.skipCommentLines !== false && /^\s*(\/\/|#|\/\*|\*|--\s)/.test(rawLine)) continue;
    let scanTarget = codeOnly ? (stripped[i] ?? '') : rawLine;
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
  return hits;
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
