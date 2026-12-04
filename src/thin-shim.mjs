import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { stripCodeByLine } from './lexer.mjs';

const EXPORT_FN_DECL_RE = /^export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/;
const EXPORT_ARROW_RE = /^export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

function isInternalImportSpecifier(spec) {
  if (!spec || spec.startsWith('node:')) return false;
  return spec.startsWith('.') || spec.startsWith('@/') || spec.startsWith('~/') || spec.startsWith('#');
}

function parseImportBindings(clause, targetSet) {
  const cleaned = clause.trim();
  if (!cleaned || /^type\s+/.test(cleaned)) return;
  const braceStart = cleaned.indexOf('{');
  const braceEnd = cleaned.lastIndexOf('}');
  const beforeBrace = braceStart !== -1 ? cleaned.slice(0, braceStart).replace(/,\s*$/, '').trim() : cleaned;
  if (beforeBrace && !beforeBrace.startsWith('*') && IDENT_RE.test(beforeBrace)) {
    targetSet.add(beforeBrace);
  }
  if (braceStart === -1 || braceEnd <= braceStart) return;
  for (const part of cleaned.slice(braceStart + 1, braceEnd).split(',')) {
    const seg = part.trim();
    if (!seg || /^type\s+/.test(seg)) continue;
    const m = seg.match(/^(?:[A-Za-z_$][\w$]*\s+as\s+)?([A-Za-z_$][\w$]*)$/);
    if (m) targetSet.add(m[1]);
  }
}

function extractInternalImports(content) {
  const imported = new Set();
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('import ') && !trimmed.startsWith('import{')) continue;
    let stmt = trimmed;
    let k = i;
    while (k < lines.length - 1 && !/\bfrom\s*['"][^'"]+['"]/.test(stmt) && !stmt.endsWith(';')) {
      k++;
      stmt += ` ${lines[k].trim()}`;
    }
    i = k;
    const m = stmt.match(/^import\s+([\s\S]+?)\s+from\s+['"]([^'"]+)['"]/);
    if (!m || !isInternalImportSpecifier(m[2])) continue;
    parseImportBindings(m[1], imported);
  }
  return imported;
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

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === '}' || ch === ']' || ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts.map(p => p.trim()).filter(Boolean);
}

function extractParamNames(paramText) {
  const names = new Set();
  const trimmed = paramText.trim();
  if (!trimmed) return names;
  for (const part of splitTopLevelCommas(trimmed)) {
    const clean = part.replace(/^\.\.\./, '').trim();
    if (clean.startsWith('{') || clean.startsWith('[')) return null;
    const head = clean.split(/[=:?]/)[0].trim();
    if (!IDENT_RE.test(head)) return null;
    names.add(head);
  }
  return names;
}

function isPurePassthroughCall(expr, importedSet, paramNames) {
  let s = expr.trim().replace(/;+$/, '').trim();
  while (s.startsWith('(') && findMatchingDelim(s, 0, '(', ')') === s.length - 1) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^await\s+/, '').trim();
  const m = s.match(/^([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*\(/);
  if (!m || !importedSet.has(m[1])) return null;
  const openIdx = s.indexOf('(', m[1].length);
  const closeIdx = findMatchingDelim(s, openIdx, '(', ')');
  if (closeIdx !== s.length - 1) return null;

  const argsStr = s.slice(openIdx + 1, closeIdx).trim();
  if (!argsStr) return paramNames.size === 0 ? m[1] : null;
  for (const arg of splitTopLevelCommas(argsStr)) {
    const name = arg.replace(/^\.\.\./, '').trim();
    if (!IDENT_RE.test(name) || !paramNames.has(name)) return null;
  }
  return m[1];
}

function readWindowText(strippedLines, startIdx, maxLines) {
  const end = Math.min(strippedLines.length, startIdx + maxLines);
  const chunks = [];
  for (let k = startIdx; k < end; k++) chunks.push(strippedLines[k] ?? '');
  return chunks.join('\n');
}

function extractSingleStatementBlock(text, openBraceIdx) {
  const closeBraceIdx = findMatchingDelim(text, openBraceIdx, '{', '}');
  if (closeBraceIdx === -1) return null;
  const nonEmpty = text.slice(openBraceIdx + 1, closeBraceIdx).split('\n').map(l => l.trim()).filter(Boolean);
  if (nonEmpty.length !== 1 || !/^return\b/.test(nonEmpty[0])) return null;
  return nonEmpty[0].slice('return'.length);
}

function inspectExportedFunctionShim(strippedLines, startIdx, fnName, importedSet) {
  const windowText = readWindowText(strippedLines, startIdx, 12);
  const openParen = windowText.indexOf('(', windowText.indexOf(fnName) + fnName.length);
  if (openParen === -1) return null;
  const closeParen = findMatchingDelim(windowText, openParen, '(', ')');
  if (closeParen === -1) return null;

  const paramNames = extractParamNames(windowText.slice(openParen + 1, closeParen));
  if (paramNames === null) return null;

  const afterSig = windowText.slice(closeParen + 1);
  const braceRel = afterSig.indexOf('{');
  const semiRel = afterSig.indexOf(';');
  if (braceRel === -1 || (semiRel !== -1 && semiRel < braceRel)) return null;

  const retExpr = extractSingleStatementBlock(windowText, closeParen + 1 + braceRel);
  return retExpr ? isPurePassthroughCall(retExpr, importedSet, paramNames) : null;
}

function parseArrowParams(bodyRhs) {
  if (bodyRhs.startsWith('(')) {
    const closeParen = findMatchingDelim(bodyRhs, 0, '(', ')');
    if (closeParen === -1) return null;
    const paramNames = extractParamNames(bodyRhs.slice(1, closeParen));
    return paramNames ? { paramNames, afterParams: bodyRhs.slice(closeParen + 1) } : null;
  }
  const single = bodyRhs.match(/^([A-Za-z_$][\w$]*)\s*=>/);
  if (!single) return null;
  return { paramNames: new Set([single[1]]), afterParams: bodyRhs.slice(single[1].length) };
}

function inspectExportedArrowShim(strippedLines, startIdx, fnName, importedSet) {
  const windowText = readWindowText(strippedLines, startIdx, 10);
  const eqIdx = windowText.indexOf('=', windowText.indexOf(fnName) + fnName.length);
  if (eqIdx === -1) return null;
  const rhs = windowText.slice(eqIdx + 1).trimStart();
  const bodyRhs = /^async[\s(]/.test(rhs) ? rhs.slice(5).trimStart() : rhs;
  const parsed = parseArrowParams(bodyRhs);
  if (!parsed) return null;

  const arrowIdx = parsed.afterParams.indexOf('=>');
  if (arrowIdx === -1) return null;
  const afterArrow = parsed.afterParams.slice(arrowIdx + 2).trimStart();
  if (afterArrow.startsWith('{')) {
    const retExpr = extractSingleStatementBlock(afterArrow, 0);
    return retExpr ? isPurePassthroughCall(retExpr, importedSet, parsed.paramNames) : null;
  }
  const stmtLines = [];
  for (const line of afterArrow.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('export ')) break;
    stmtLines.push(t);
    if (t.endsWith(';')) break;
  }
  return isPurePassthroughCall(stmtLines.join(' '), importedSet, parsed.paramNames);
}

function detectShimAtLine(strippedLines, idx, trimmed, imported) {
  const mFn = trimmed.match(EXPORT_FN_DECL_RE);
  if (mFn) {
    const target = inspectExportedFunctionShim(strippedLines, idx, mFn[1], imported);
    return target && target !== mFn[1] ? { name: mFn[1], target, line: idx + 1 } : null;
  }
  const mArrow = trimmed.match(EXPORT_ARROW_RE);
  if (!mArrow) return null;
  const target = inspectExportedArrowShim(strippedLines, idx, mArrow[1], imported);
  return target && target !== mArrow[1] ? { name: mArrow[1], target, line: idx + 1 } : null;
}

export function scanThinShims(content, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const imported = extractInternalImports(content);
  if (imported.size === 0) return [];

  const strippedLines = precomputedStripped ?? stripCodeByLine(content);
  const shims = [];
  let braceDepth = 0;

  for (let i = 0; i < strippedLines.length; i++) {
    const cleaned = strippedLines[i] ?? '';
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const isTopExport = (braceDepth === 0 || cleaned.startsWith('export ')) && trimmed.startsWith('export ');
    const ignored =
      isTopExport &&
      (isLineIgnoredByDirective(directives, lineNum, 'thin-shim') ||
        isLineIgnoredByDirective(directives, lineNum - 1, 'thin-shim'));
    if (isTopExport && !ignored) {
      const hit = detectShimAtLine(strippedLines, i, trimmed, imported);
      if (hit) shims.push(hit);
    }

    for (const ch of cleaned) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return shims;
}

export function resolveThinShimConfig(rawThinShim) {
  if (rawThinShim === undefined) return { mode: 'warn', exclude: [], ignore: [], baseline: {} };
  if (typeof rawThinShim === 'string') return { mode: rawThinShim, exclude: [], ignore: [], baseline: {} };
  return {
    mode: rawThinShim.mode ?? 'error',
    exclude: rawThinShim.exclude ?? [],
    ignore: rawThinShim.ignore ?? [],
    baseline: rawThinShim.baseline ?? {},
  };
}

export function isThinShimIndexOrConfig(rel) {
  const base = path.basename(rel);
  if (/\.config\.[^.]+$/i.test(base)) return true;
  const stem = base.slice(0, base.length - path.extname(base).length).toLowerCase();
  return stem === 'index';
}
