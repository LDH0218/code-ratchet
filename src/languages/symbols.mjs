import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { findMatchingDelim, scanFileLex, stripCodeByLine } from '../lexer.mjs';

export const POLYGLOT_EXTRA_SYMBOL_EXTS = ['.py', '.rs', '.go'];

const PY_EXEMPT = new Set('__init__.py __main__.py conftest.py setup.py manage.py wsgi.py asgi.py cli.py main.py app.py'.split(' '));
const RS_EXEMPT = new Set(['lib.rs', 'main.rs', 'mod.rs', 'build.rs', 'tests.rs']);
const GO_EXEMPT = new Set(['main.go', 'doc.go']);
const PY_STDLIB = new Set((
  '__future__ abc argparse asyncio base64 bisect collections concurrent configparser contextlib copy csv dataclasses datetime decimal enum ' +
  'errno fnmatch fractions functools gc getpass glob hashlib heapq http importlib inspect io itertools json logging math multiprocessing ' +
  'operator os pathlib pickle platform pprint queue random re shutil signal socket sqlite3 stat statistics string struct subprocess sys ' +
  'tempfile textwrap threading time traceback types typing typing_extensions unittest urllib uuid warnings weakref'
).split(' '));
const GO_STDLIB = new Set((
  'archive bufio bytes cmp compress container context crypto database debug embed encoding errors expvar flag fmt go hash html image ' +
  'index io iter log maps math mime net os path plugin reflect regexp runtime slices sort strconv strings structs sync syscall testing ' +
  'text time unicode unique unsafe weak'
).split(' '));

const IDENT_RE = /^[A-Za-z_]\w*$/;
const PY_ALL_ASSIGN_RE = /^__all__\s*(?::[^=]+)?=/;
const PY_ALL_MUTATION_RE = /\b__all__\s*(?:\+=|\.\s*(?:append|extend)\s*\()/;
const PY_DEF_OR_CLASS_RE = /^(?:(?:async\s+)?def\s+([A-Za-z]\w*)\s*(?:\[[^\]]*\]\s*)?\(|class\s+([A-Za-z]\w*)(?=[\s:(\[]|$))/;
const PY_DEF_RE = /^(async\s+)?def\s+([A-Za-z]\w*)\s*(?:\[[^\]]*\]\s*)?\(/;
const RUST_CFG_TEST_RE = /#\[\s*cfg\s*\(\s*(?:test\b|all\s*\([^)]*\btest\b)/;
const RUST_SKIP_ATTR_RE = new RegExp(
  '\\b(?:no_mangle|export_name|tauri::command|wasm_bindgen|pyfunction|pyclass|pymethods|napi|' +
  'proc_macro(?:_derive|_attribute)?|serde)\\b|\\ballow\\s*\\([^)]*\\bdead_code\\b',
);
const RUST_PUB_DECL_RE = new RegExp(
  '^pub(?:\\s*\\(\\s*crate\\s*\\))?\\s+(?:(?:(?:const|async|unsafe)\\s+)*fn|(?:unsafe\\s+)?trait|struct|enum|type|' +
  'const(?!\\s+fn\\b))\\s+([A-Za-z_]\\w*)(?![A-Za-z0-9_])',
);
const RUST_PUB_FN_RE = /^pub(?:\s*\(\s*crate\s*\))?\s+((?:(?:const|async|unsafe)\s+)*)fn\s+([A-Za-z_]\w*)\s*(?=[<(])/;
const GO_FUNC_RE = /^func\s+([A-Z][A-Za-z0-9_]*)\s*(?:\[|\()/;
const GO_TYPE_RE = /^type\s+([A-Z][A-Za-z0-9_]*)(?=\s|\[|$)/;
const GO_SKIP_PREFIX_RE = /^(?:Test|Benchmark|Example|Fuzz)/;
const GO_STD_IFACE = new Set('String Error ServeHTTP MarshalJSON UnmarshalJSON Close Read Write'.split(' '));

function isPolyglotExemptPath(rel, ext, isDeadExport = false) {
  const norm = String(rel ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  const extLower = (ext || path.posix.extname(norm)).toLowerCase(), lower = path.posix.basename(norm).toLowerCase();
  if (extLower === '.py') {
    if (isDeadExport && (norm.startsWith('scripts/') || norm.includes('/scripts/'))) return true;
    return PY_EXEMPT.has(lower) || lower.startsWith('test_') || lower.endsWith('_test.py');
  }
  if (extLower === '.rs') {
    return RS_EXEMPT.has(lower) || lower.endsWith('_test.rs') || lower.endsWith('_tests.rs') || /(?:^|\/)bin\/[^/]+\.rs$/i.test(norm);
  }
  return extLower === '.go' && (GO_EXEMPT.has(lower) || lower.endsWith('_test.go') || norm.startsWith('cmd/') || norm.includes('/cmd/'));
}
export function isPolyglotDeadExportExemptPath(rel, ext) { return isPolyglotExemptPath(rel, ext, true); }
export function isPolyglotThinShimExemptPath(rel, ext) { return isPolyglotExemptPath(rel, ext, false); }

const isIgnored = (d, ln, id) => isLineIgnoredByDirective(d, ln, id) || isLineIgnoredByDirective(d, ln - 1, id);
const countNl = (text, offset) => (text.slice(0, offset).match(/\n/g) ?? []).length;

function recordExport(map, name, line, dedupeOnly = false, implicitExport = false) {
  if (!name || name === '_') return;
  const prev = map.get(name);
  if (prev) { if (!dedupeOnly) prev.declCount += 1; return; }
  const entry = { name, localName: name, line, declCount: 1, fromList: false, isReexport: false };
  if (implicitExport) entry.implicitExport = true;
  map.set(name, entry);
}
function updateDepth(line, depth, openChs, closeChs) {
  let d = depth;
  for (const ch of line) d = openChs.includes(ch) ? d + 1 : closeChs.includes(ch) ? Math.max(0, d - 1) : d;
  return d;
}
function splitNonEmptyList(text) {
  const t = text.trim();
  if (!t) return [];
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < t.length; i++) {
    if ('({[<'.includes(t[i])) depth++;
    else if (')}]>'.includes(t[i])) depth = Math.max(0, depth - 1);
    else if (t[i] === ',' && depth === 0) { parts.push(t.slice(start, i)); start = i + 1; }
  }
  parts.push(t.slice(start));
  if (parts.length > 1 && parts[parts.length - 1].trim() === '') parts.pop();
  return parts;
}
function matchPassthroughCall(expr, strText, targetRe, params, isValidTarget) {
  const cm = expr.match(targetRe);
  if (!cm || !isValidTarget(cm[1], cm)) return null;
  const target = cm[1], callOpen = expr.indexOf('(', target.length);
  const callClose = findMatchingDelim(expr, callOpen, '(', ')');
  if (callClose !== expr.length - 1) return null;
  const args = splitNonEmptyList(expr.slice(callOpen + 1, callClose));
  if (args.length !== params.length || args.some((a, i) => a.trim() !== params[i])) return null;
  const sm = new RegExp(`(?<![A-Za-z0-9_.])${target.replace('.', '\\.')}\\s*\\(`).exec(strText);
  if (!sm) return null;
  const sOpen = strText.indexOf('(', sm.index + target.length), sClose = findMatchingDelim(strText, sOpen, '(', ')');
  return /["'`]/.test(sClose !== -1 ? strText.slice(sOpen + 1, sClose) : strText.slice(sOpen + 1)) ? null : target;
}
function extractBraceFnBody(codeLines, strLines, startIdx, fnName, parseParams, skipGenerics) {
  const win = codeLines.slice(startIdx, startIdx + 14).join('\n');
  let cur = win.indexOf(fnName) + fnName.length;
  while (cur < win.length && /\s/.test(win[cur])) cur++;
  if (skipGenerics && win[cur] === '<') {
    const gt = findMatchingDelim(win, cur, '<', '>');
    if (gt === -1) return null;
    cur = gt + 1;
    while (cur < win.length && /\s/.test(win[cur])) cur++;
  }
  const closeParen = win[cur] === '(' ? findMatchingDelim(win, cur, '(', ')') : -1;
  const params = closeParen !== -1 ? parseParams(win.slice(cur + 1, closeParen)) : null;
  if (!params) return null;
  const afterSig = win.slice(closeParen + 1), braceRel = afterSig.indexOf('{'), semiRel = afterSig.indexOf(';');
  if (braceRel === -1 || (semiRel !== -1 && semiRel < braceRel)) return null;
  const openBrace = closeParen + 1 + braceRel, closeBrace = findMatchingDelim(win, openBrace, '{', '}');
  const rawBody = closeBrace !== -1 ? win.slice(openBrace + 1, closeBrace) : '', body = rawBody.trim();
  if (!body || rawBody.includes('{') || rawBody.includes('}') || body.replace(/;$/, '').includes(';')) return null;
  return { params, body, strText: strLines.slice(startIdx + countNl(win, openBrace), startIdx + countNl(win, closeBrace) + 1).join('\n') };
}

// --- Python ---
function walkPythonTopLevel(codeLines, onTopLine) {
  let depth = 0, inDec = false, decorated = false;
  for (let i = 0; i < codeLines.length; i++) {
    const clean = (codeLines[i] ?? '').replace(/\r$/, '');
    if (!clean.trim()) continue;
    const nextDepth = updateDepth(clean, depth, '([{', ')]}'), cont = /\\\s*$/.test(clean);
    if (inDec) { if (nextDepth === 0 && !cont) inDec = false; }
    else if (depth === 0 && clean.startsWith('@')) { decorated = true; inDec = nextDepth > 0 || cont; }
    else {
      const isTop = depth === 0 && !/^\s/.test(clean), wasDec = decorated;
      if (depth === 0) decorated = false;
      if (isTop && !wasDec) onTopLine(clean, i);
    }
    depth = nextDepth;
  }
}
function locateStaticPythonAll(codeLines) {
  let allIdx = -1, assignCount = 0;
  for (let i = 0; i < codeLines.length; i++) {
    const line = (codeLines[i] ?? '').replace(/\r$/, '');
    if (PY_ALL_MUTATION_RE.test(line)) return { handled: true, span: null };
    if (/^\s*__all__\s*(?::[^=]+)?=(?!=)/.test(line)) { assignCount++; if (allIdx === -1 && PY_ALL_ASSIGN_RE.test(line)) allIdx = i; }
  }
  if (assignCount === 0) return { handled: false, span: null };
  if (assignCount > 1 || allIdx === -1) return { handled: true, span: null };
  const tail = codeLines.slice(allIdx).join('\n');
  let openIdx = tail.indexOf('=') + 1;
  while (openIdx < tail.length && /\s/.test(tail[openIdx])) openIdx++;
  const openCh = tail[openIdx], closeCh = openCh === '[' ? ']' : openCh === '(' ? ')' : '';
  const closeIdx = closeCh ? findMatchingDelim(tail, openIdx, openCh, closeCh) : -1;
  if (closeIdx === -1 || !/^[\s,]*$/.test(tail.slice(openIdx + 1, closeIdx))) return { handled: true, span: null };
  const nl = tail.indexOf('\n', closeIdx);
  const trailing = (nl === -1 ? tail.slice(closeIdx + 1) : tail.slice(closeIdx + 1, nl)).trim();
  if (trailing && trailing !== ';') return { handled: true, span: null };
  return { handled: true, span: { allIdx, openCh, closeCh, startLine: allIdx + countNl(tail, openIdx), endLine: allIdx + countNl(tail, closeIdx) } };
}
function extractPythonAllExports(codeLines, strLines, directives) {
  const { handled, span } = locateStaticPythonAll(codeLines);
  if (!handled || !span) return { handled, exports: [] };
  const headerIgnored = isIgnored(directives, span.allIdx + 1, 'dead-exports'), byName = new Map();
  for (let k = span.startLine; k <= span.endLine; k++) {
    let seg = strLines[k] ?? '';
    if (k === span.startLine) {
      const pos = seg.indexOf(span.openCh, k === span.allIdx ? seg.indexOf('=') + 1 : 0);
      if (pos === -1) return { handled: true, exports: [] };
      seg = seg.slice(pos + 1);
    }
    if (k === span.endLine) { const pos = seg.lastIndexOf(span.closeCh); if (pos !== -1) seg = seg.slice(0, pos); }
    if (headerIgnored || isIgnored(directives, k + 1, 'dead-exports')) continue;
    for (const m of seg.matchAll(/(['"])([A-Za-z_]\w*)\1/g)) if (!/^__.*__$/.test(m[2])) recordExport(byName, m[2], k + 1, true);
  }
  return { handled: true, exports: [...byName.values()] };
}
const PY_MAIN_GUARD_RE = /^if\s+\(?\s*(?:__name__\s*==\s*['"]__main__['"]|['"]__main__['"]\s*==\s*__name__)\s*\)?\s*:/;
function hasPythonMainGuard(codeLines, strLines) {
  for (let i = 0; i < strLines.length; i++) {
    if (/^if\b/.test(codeLines[i] ?? '') && PY_MAIN_GUARD_RE.test((strLines[i] ?? '').replace(/\r$/, ''))) return true;
  }
  return false;
}
function extractPythonExports(content, directives, precomputedStripped, precomputedLex) {
  const hasAll = content.includes('__all__'), hasMain = content.includes('__main__');
  const lex = precomputedLex ?? (hasAll || hasMain ? scanFileLex(content, '.py') : null);
  const codeLines = lex?.codeLines ?? precomputedStripped ?? stripCodeByLine(content, '.py');
  if (hasMain && lex && hasPythonMainGuard(codeLines, lex.codeWithStringsLines)) return [];
  if (hasAll && lex) { const r = extractPythonAllExports(codeLines, lex.codeWithStringsLines, directives); if (r.handled) return r.exports; }
  const byName = new Map();
  walkPythonTopLevel(codeLines, (clean, i) => {
    const m = clean.match(PY_DEF_OR_CLASS_RE);
    if (m && !isIgnored(directives, i + 1, 'dead-exports')) recordExport(byName, m[1] ?? m[2], i + 1, false, true);
  });
  return [...byName.values()];
}
function extractPythonLocalImports(codeLines) {
  const imported = new Set();
  for (let i = 0; i < codeLines.length; i++) {
    const line = (codeLines[i] ?? '').replace(/\r$/, '');
    if (!/^from\s+/.test(line)) continue;
    let stmt = line.trim(), parens = updateDepth(stmt, 0, '(', ')');
    while (i + 1 < codeLines.length && (parens > 0 || /\\\s*$/.test(stmt))) {
      const next = (codeLines[++i] ?? '').replace(/\r$/, '').trim();
      stmt = `${stmt.replace(/\\\s*$/, '')} ${next}`;
      parens = updateDepth(next, parens, '(', ')');
    }
    const m = stmt.match(/^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+([\s\S]+)$/);
    if (!m || (!m[1].startsWith('.') && PY_STDLIB.has(m[1].split('.')[0]))) continue;
    for (const part of m[2].trim().replace(/^\(/, '').replace(/\)$/, '').split(',')) {
      const pm = part.trim().match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
      if (pm) imported.add(pm[2] ?? pm[1]);
    }
  }
  return imported;
}
function parsePythonParams(paramText) {
  const names = [];
  for (const part of splitNonEmptyList(paramText)) {
    const t = part.trim();
    if (!t || t === '/' || t === '*' || t.includes('=')) return null;
    const head = t.split(':')[0].trim();
    if (!/^(?:\*{1,2})?[A-Za-z_]\w*$/.test(head)) return null;
    names.push(head);
  }
  return names;
}
function inspectPythonShim(codeLines, strLines, startIdx, fnName, isAsync, imported) {
  const win = codeLines.slice(startIdx, startIdx + 12).join('\n');
  const openParen = win.indexOf('(', win.indexOf(fnName) + fnName.length);
  const closeParen = openParen !== -1 ? findMatchingDelim(win, openParen, '(', ')') : -1;
  const params = closeParen !== -1 ? parsePythonParams(win.slice(openParen + 1, closeParen)) : null;
  const colonIdx = params ? win.indexOf(':', closeParen + 1) : -1;
  if (colonIdx === -1) return null;
  const sigEndIdx = startIdx + countNl(win, colonIdx), nlAfter = win.indexOf('\n', colonIdx);
  let bodyCode = (nlAfter === -1 ? win.slice(colonIdx + 1) : win.slice(colonIdx + 1, nlAfter)).trim();
  let strText = strLines[sigEndIdx] ?? '';
  if (!bodyCode) {
    const bodyIdx = [];
    for (let k = sigEndIdx + 1; k < codeLines.length; k++) {
      const clean = (codeLines[k] ?? '').replace(/\r$/, '');
      if (!clean.trim()) continue;
      if (!/^\s/.test(clean)) break;
      if (bodyIdx.push(k) > 6) return null;
    }
    if (bodyIdx.length === 0) return null;
    bodyCode = bodyIdx.map(k => (codeLines[k] ?? '').trim()).join(' ');
    strText = bodyIdx.map(k => strLines[k] ?? '').join('\n');
  }
  if (bodyCode.includes(';') || !/^return\s+/.test(bodyCode)) return null;
  let expr = bodyCode.slice(6).trim();
  if (isAsync && /^await\s+/.test(expr)) expr = expr.slice(5).trim();
  return matchPassthroughCall(expr, strText, /^([A-Za-z_]\w*)\s*\(/, params, t => t !== fnName && imported.has(t));
}
function scanPythonThinShims(content, directives, _precomputedStripped, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, '.py'), imported = extractPythonLocalImports(lex.codeLines);
  if (imported.size === 0) return [];
  const shims = [];
  walkPythonTopLevel(lex.codeLines, (clean, i) => {
    const m = clean.match(PY_DEF_RE);
    if (!m || isIgnored(directives, i + 1, 'thin-shim')) return;
    const target = inspectPythonShim(lex.codeLines, lex.codeWithStringsLines, i, m[2], Boolean(m[1]), imported);
    if (target) shims.push({ name: m[2], target, line: i + 1 });
  });
  return shims;
}

// --- Rust ---
function consumeRustAttrLine(trimmed, state) {
  if (state.inAttr) {
    state.pendingAttr += ` ${trimmed}`;
    state.attrDepth = updateDepth(trimmed, state.attrDepth, '[', ']');
    if (state.attrDepth === 0) { state.inAttr = false; if (RUST_CFG_TEST_RE.test(state.pendingAttr)) return { stop: true, rest: '' }; }
    return { stop: false, rest: '' };
  }
  let rest = trimmed;
  while (rest.startsWith('#[')) {
    const close = findMatchingDelim(rest, 1, '[', ']'), chunk = close === -1 ? rest : rest.slice(0, close + 1);
    if (RUST_CFG_TEST_RE.test(chunk)) return { stop: true, rest: '' };
    state.pendingAttr += ` ${chunk}`;
    if (close === -1) { state.attrDepth = updateDepth(rest, 0, '[', ']'); state.inAttr = state.attrDepth > 0; return { stop: false, rest: '' }; }
    rest = rest.slice(close + 1).trimStart();
  }
  return { stop: false, rest };
}
function walkRustTopLevel(codeLines, onTopItem) {
  const state = { braceDepth: 0, inAttr: false, attrDepth: 0, pendingAttr: '' };
  for (let i = 0; i < codeLines.length; i++) {
    const cleaned = codeLines[i] ?? '', trimmed = cleaned.trim();
    if (!trimmed) continue;
    if (state.braceDepth === 0) {
      const step = consumeRustAttrLine(trimmed, state);
      if (step.stop) break;
      if (step.rest) { if (!RUST_SKIP_ATTR_RE.test(state.pendingAttr)) onTopItem(step.rest, i); state.pendingAttr = ''; }
    }
    state.braceDepth = updateDepth(cleaned, state.braceDepth, '{', '}');
  }
}
function collectRustUseLeaves(treeText, out) {
  for (const part of splitNonEmptyList(treeText)) {
    const braceIdx = part.indexOf('{');
    if (braceIdx !== -1) {
      const closeIdx = findMatchingDelim(part, braceIdx, '{', '}');
      if (closeIdx !== -1) collectRustUseLeaves(part.slice(braceIdx + 1, closeIdx), out);
      continue;
    }
    const cleaned = part.trim(), alias = cleaned.match(/\bas\s+([A-Za-z_]\w*)$/);
    const leaf = alias ? alias[1] : cleaned.split('::').map(s => s.trim()).filter(Boolean).pop();
    if (leaf && leaf !== '_' && leaf !== '*' && leaf !== 'self' && IDENT_RE.test(leaf)) out.add(leaf);
  }
}
function extractRustLocalUses(codeLines) {
  const imported = new Set();
  for (let i = 0, depth = 0; i < codeLines.length; i++) {
    const cleaned = codeLines[i] ?? '', trimmed = cleaned.trim();
    if (depth === 0 && RUST_CFG_TEST_RE.test(trimmed)) break;
    if (depth === 0 && /^use\s+(?:crate|super)::/.test(trimmed)) {
      let stmt = trimmed;
      while (i + 1 < codeLines.length && !stmt.includes(';')) stmt += ` ${(codeLines[++i] ?? '').trim()}`;
      const semi = stmt.indexOf(';');
      if (semi !== -1) collectRustUseLeaves(stmt.slice(stmt.indexOf('use') + 3, semi).trim(), imported);
    } else depth = updateDepth(cleaned, depth, '{', '}');
  }
  return imported;
}
function parseRustParams(paramText) {
  const names = [];
  for (const part of splitNonEmptyList(paramText)) {
    const t = part.trim();
    let depth = 0, colonIdx = -1;
    for (let i = 0; i < t.length && colonIdx === -1; i++) {
      depth += '([{<'.includes(t[i]) ? 1 : ')]}>'.includes(t[i]) && depth > 0 ? -1 : 0;
      if (t[i] === ':' && depth === 0) colonIdx = i;
    }
    const pat = colonIdx !== -1 ? t.slice(0, colonIdx).trim().replace(/^mut\s+/, '') : '';
    if (!IDENT_RE.test(pat) || pat === '_') return null;
    names.push(pat);
  }
  return names;
}
function extractRustExports(content, directives, precomputedStripped, precomputedLex) {
  const byName = new Map();
  walkRustTopLevel(precomputedLex?.codeLines ?? precomputedStripped ?? stripCodeByLine(content, '.rs'), (rest, i) => {
    const m = rest.match(RUST_PUB_DECL_RE);
    if (m && !isIgnored(directives, i + 1, 'dead-exports')) recordExport(byName, m[1], i + 1);
  });
  return [...byName.values()];
}
function collectRustFmtIdents(body, out) {
  if (!body.includes('{')) return;
  const cleaned = body.replace(/\{\{|\}\}/g, '');
  for (const m of cleaned.matchAll(/\{([A-Za-z_]\w*)(?::([^{}\n]*))?\}/g)) {
    out.add(m[1]);
    if (m[2]) for (const w of m[2].matchAll(/([A-Za-z_]\w*)\$/g)) out.add(w[1]);
  }
}
export function extractRustFormatIdentRefs(lex) {
  const lines = lex?.codeWithStringsLines;
  if (!lines?.length) return [];
  const text = lines.join('\n');
  if (!text.includes('{') || !text.includes('"')) return [];
  const out = new Set();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && text[i + 1] === '"' && text[i + 2] === "'") { i += 2; continue; }
    const isRaw = (ch === 'r' || ((ch === 'b' || ch === 'c') && text[i + 1] === 'r')) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]));
    if (isRaw) {
      let pos = ch === 'r' ? i + 1 : i + 2, hashes = 0;
      while (text[pos + hashes] === '#') hashes++;
      if (text[pos + hashes] === '"') {
        const closeSeq = `"${'#'.repeat(hashes)}`, end = text.indexOf(closeSeq, pos + hashes + 1);
        if (end === -1) break;
        collectRustFmtIdents(text.slice(pos + hashes + 1, end), out);
        i = end + closeSeq.length - 1;
        continue;
      }
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j < text.length) collectRustFmtIdents(text.slice(i + 1, j), out);
      i = j;
    }
  }
  return [...out];
}
function scanRustThinShims(content, directives, _precomputedStripped, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, '.rs'), imported = extractRustLocalUses(lex.codeLines);
  if (imported.size === 0) return [];
  const shims = [];
  walkRustTopLevel(lex.codeLines, (rest, i) => {
    const m = rest.match(RUST_PUB_FN_RE);
    if (!m || isIgnored(directives, i + 1, 'thin-shim')) return;
    const parsed = extractBraceFnBody(lex.codeLines, lex.codeWithStringsLines, i, m[2], parseRustParams, true);
    if (!parsed) return;
    let expr = parsed.body.replace(/^return\s+/, '').replace(/;$/, '').trim();
    if (/\basync\b/.test(m[1]) && expr.endsWith('.await')) expr = expr.slice(0, -6).trim();
    const target = matchPassthroughCall(expr, parsed.strText, /^([A-Za-z_]\w*)\s*\(/, parsed.params, t => t !== m[2] && imported.has(t));
    if (target) shims.push({ name: m[2], target, line: i + 1 });
  });
  return shims;
}

// --- Go ---
function walkGoTopLevel(codeLines, commentLines, onTopLine) {
  let depth = 0;
  for (let i = 0; i < codeLines.length; i++) {
    const cleaned = codeLines[i] ?? '', trimmed = cleaned.trim();
    if (trimmed && depth === 0) {
      let hasDir = false;
      for (let j = i - 1; commentLines && j >= 0; j--) {
        if ((codeLines[j] ?? '').trim()) break;
        const c = (commentLines[j] ?? '').trim();
        if (!c) break;
        if (/^\/\/(?:export\b|go:)/.test(c)) { hasDir = true; break; }
      }
      if (!hasDir) onTopLine(trimmed, i);
    }
    depth = updateDepth(cleaned, depth, '{', '}');
  }
}
function parseGoImportSpec(specLine, out) {
  const m = specLine.trim().match(/^(?:([A-Za-z_]\w*|\.|_)\s+)?(["`])([^"`]+)\2/);
  if (!m || m[1] === '_' || m[1] === '.') return;
  const slashIdx = m[3].indexOf('/');
  if (slashIdx === -1 || (!m[3].slice(0, slashIdx).includes('.') && GO_STDLIB.has(m[3].slice(0, slashIdx)))) return;
  if (m[1]) { out.add(m[1]); return; }
  const segs = m[3].split('/').filter(Boolean);
  let leaf = segs[segs.length - 1];
  if (/^v\d+$/.test(leaf) && segs.length >= 2) leaf = segs[segs.length - 2];
  if (IDENT_RE.test(leaf)) out.add(leaf);
}
function extractGoLocalPackages(codeLines, strLines) {
  const pkgs = new Set();
  for (let i = 0; i < codeLines.length; i++) {
    const trimmed = (codeLines[i] ?? '').trim();
    if (!/^import\b/.test(trimmed)) continue;
    if (!/^import\s*\(/.test(trimmed)) { parseGoImportSpec((strLines[i] ?? '').trim().slice(6), pkgs); continue; }
    if (trimmed.includes(')')) {
      const s = strLines[i] ?? '', o = s.indexOf('('), c = s.indexOf(')', o + 1);
      if (o !== -1 && c !== -1) parseGoImportSpec(s.slice(o + 1, c), pkgs);
    } else while (++i < codeLines.length && !(codeLines[i] ?? '').trim().startsWith(')')) parseGoImportSpec(strLines[i] ?? '', pkgs);
  }
  return pkgs;
}
function parseGoParams(paramText) {
  const raw = splitNonEmptyList(paramText), entries = [];
  if (raw.length === 0) return [];
  for (const part of raw) {
    const m = part.trim().match(/^([A-Za-z_]\w*)(?:\s+([\s\S]+))?$/);
    if (!m || m[1] === '_') return null;
    const typeSpec = (m[2] ?? '').trim();
    entries.push({ name: m[1], hasType: Boolean(typeSpec), variadic: typeSpec.startsWith('...') });
  }
  return entries[entries.length - 1].hasType ? entries.map(e => (e.variadic ? `${e.name}...` : e.name)) : null;
}
function extractGoExports(content, directives, precomputedStripped, precomputedLex) {
  const lex = precomputedLex ?? (content.includes('//export') || content.includes('//go:') ? scanFileLex(content, '.go') : null);
  const byName = new Map();
  walkGoTopLevel(lex?.codeLines ?? precomputedStripped ?? stripCodeByLine(content, '.go'), lex?.commentLines ?? null, (trimmed, i) => {
    const m = trimmed.match(GO_FUNC_RE) || trimmed.match(GO_TYPE_RE);
    if (m && !GO_SKIP_PREFIX_RE.test(m[1]) && !GO_STD_IFACE.has(m[1]) && !isIgnored(directives, i + 1, 'dead-exports')) {
      recordExport(byName, m[1], i + 1);
    }
  });
  return [...byName.values()];
}
function scanGoThinShims(content, directives, _precomputedStripped, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, '.go'), importedPkgs = extractGoLocalPackages(lex.codeLines, lex.codeWithStringsLines);
  if (importedPkgs.size === 0) return [];
  const shims = [];
  walkGoTopLevel(lex.codeLines, lex.commentLines, (trimmed, i) => {
    const m = trimmed.match(/^func\s+([A-Z][A-Za-z0-9_]*)\s*\(/);
    if (!m || GO_SKIP_PREFIX_RE.test(m[1]) || GO_STD_IFACE.has(m[1]) || isIgnored(directives, i + 1, 'thin-shim')) return;
    const parsed = extractBraceFnBody(lex.codeLines, lex.codeWithStringsLines, i, m[1], parseGoParams, false);
    if (!parsed || parsed.body.includes('\n')) return;
    const target = matchPassthroughCall(
      parsed.body.replace(/^return\s+/, '').trim(), parsed.strText, /^(([A-Za-z_]\w*)\.[A-Za-z_]\w*)\s*\(/,
      parsed.params, (_t, cm) => importedPkgs.has(cm[2]),
    );
    if (target) shims.push({ name: m[1], target, line: i + 1 });
  });
  return shims;
}

const EXPORT_HANDLERS = { '.py': extractPythonExports, '.rs': extractRustExports, '.go': extractGoExports };
const SHIM_HANDLERS = { '.py': scanPythonThinShims, '.rs': scanRustThinShims, '.go': scanGoThinShims };

function runPolyglot(handlers, content, ext, precomputedDirectives, precomputedStripped, precomputedLex) {
  const extLower = String(ext ?? '').toLowerCase(), handler = content ? handlers[extLower] : null;
  if (!handler) return [];
  const directives = precomputedDirectives ?? parseFileDirectives(content, extLower);
  return directives.ignoreFile ? [] : handler(content, directives, precomputedStripped, precomputedLex);
}
export function extractPolyglotNamedExports(content, ext, precomputedDirectives, precomputedStripped, precomputedLex) {
  return runPolyglot(EXPORT_HANDLERS, content, ext, precomputedDirectives, precomputedStripped, precomputedLex);
}
export function scanPolyglotThinShims(content, ext, precomputedDirectives, precomputedStripped, precomputedLex) {
  return runPolyglot(SHIM_HANDLERS, content, ext, precomputedDirectives, precomputedStripped, precomputedLex);
}
