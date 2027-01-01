import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { scanLinesLex } from '../lexer.mjs';
import {
  JS_TS_EXTS, isInRoots, isSizeExemptPath, isTestFilePath,
  matchesPathPattern, placeholderSizeExcludes, resolvePlaceholderRoots,
} from '../rules.mjs';

const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const TEST_INTEGRITY_EXT_SET = new Set([...JS_TS_EXTS, '.py', '.rs', '.go']);
const RUST_TEST_START_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;

const JS_FOCUSED_RE = /\b(?:test|it|describe|suite)\s*\.\s*only\b/;
const JS_CONST_SKIP_RE =
  /\b(?:test|it|describe|suite)\s*\.\s*(?:skipIf\s*\(\s*(?:true|1|!\s*false|!\s*0)\s*\)|runIf\s*\(\s*(?:false|0|!\s*true|!\s*1|null|undefined)\s*\))/;
const JS_DISABLED_RE = /\b(?:(?:test|it|describe|suite)\s*\.\s*(?:skip|todo)\b|(?:xtest|xit|xdescribe)\b)/;
const PY_CONST_SKIP_RE = new RegExp(
  '^\\s*@(?:pytest\\.mark\\.skipif|unittest\\.skipIf)\\s*\\(\\s*(?:True|1|not\\s+False|not\\s+0)\\s*(?:,|\\))' +
    '|^\\s*@unittest\\.skipUnless\\s*\\(\\s*(?:False|0|None|not\\s+True|not\\s+1)\\s*(?:,|\\))'
);
const PY_DISABLED_RE = /(?:^\s*@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip)\b|\b(?:pytest\.skip|self\.skipTest)\s*\()/;
const RUST_DISABLED_RE = /#\[ignore(?:\s*=|\s*\])/;
const GO_DISABLED_RE = /\bt\.Skip(?:f|Now)?\s*\(/;

const TAUTOLOGY_PATTERNS = {
  js: [
    /\bexpect\s*\(\s*(true|false|1|0)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
    /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/,
    /\bexpect\s*\(\s*false\s*\)\s*\.\s*toBeFalsy\s*\(\s*\)/,
    /\bassert\s*(?:\.\s*ok)?\s*\(\s*true\s*\)/,
    /\bassert\s*\.\s*(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*(true|false|1|0)\s*,\s*\1\s*\)/,
  ],
  '.py': [
    /^\s*assert\s+True\b/,
    /\bself\.assertTrue\s*\(\s*True\s*\)/,
    /\bself\.assertFalse\s*\(\s*False\s*\)/,
    /\bself\.assertEqual\s*\(\s*(True|False|1|0)\s*,\s*\1\s*\)/,
  ],
  '.rs': [
    /\bassert!\s*\(\s*true\s*\)/,
    /\bassert_eq!\s*\(\s*(true|false|1|0)\s*,\s*\1\s*\)/,
  ],
  '.go': [],
};

const JS_TEST_CALL_RE = /^\s*(?:test|it)\s*\(/;
const GO_TEST_FN_RE = /^\s*func\s+Test\w*\s*\(/;
const RUST_TEST_ATTR_RE = /^\s*#\[(?:[\w:]+::)?(?:test|rstest)\b/;
const RUST_SHOULD_PANIC_RE = /^\s*#\[[^\]]*\bshould_panic\b/;
const RUST_FN_DECL_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_]\w*/;
const PY_TEST_DEF_RE = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/;

const ASSERT_CUE_RE = new RegExp(
  '\\b(?:(?:debug_|prop_)?assert(?:_\\w+)?|expect|should|verify|check|rejects|throws|fail|panic|matches|' +
    't\\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|pytest\\.(?:raises|warns|fail))\\b',
  'i'
);
const CAMEL_ASSERT_CUE_RE = /\bassert[A-Z]\w*\b/;

function hasAssertionCue(cleaned) {
  return ASSERT_CUE_RE.test(cleaned) || CAMEL_ASSERT_CUE_RE.test(cleaned);
}

export function resolveTestIntegrityConfig(raw) {
  if (raw === false) {
    return {
      enabled: false, disabledMode: 'off', tautology: 'off', emptyTest: 'off',
      noAssertWarn: false, roots: null, exclude: [], baseline: {},
    };
  }
  const obj = typeof raw === 'object' && raw !== null ? raw : {};
  return {
    enabled: obj.enabled !== false,
    disabledMode: obj.disabledMode ?? 'error',
    tautology: obj.tautology ?? 'error',
    emptyTest: obj.emptyTest ?? 'error',
    noAssertWarn: obj.noAssertWarn !== false,
    roots: obj.roots ?? null,
    exclude: obj.exclude ?? [],
    baseline: obj.baseline ?? {},
  };
}

export function isTestIntegrityTarget(rel, ext, config, tiCfg) {
  if (!tiCfg.enabled || !TEST_INTEGRITY_EXT_SET.has(ext)) return false;
  const roots = Array.isArray(tiCfg.roots) && tiCfg.roots.length > 0 ? tiCfg.roots : resolvePlaceholderRoots(config);
  if (!isInRoots(rel, roots)) return false;
  const configExts = config.extensions ?? [];
  if (configExts.length > 0 && !configExts.includes(ext)) return false;
  const nonTestExcludes = placeholderSizeExcludes(config.fileSize?.exclude ?? []);
  if (isSizeExemptPath(rel, nonTestExcludes)) return false;
  if (tiCfg.exclude.some(ex => matchesPathPattern(rel, ex))) return false;
  return isTestFilePath(rel) || ext === '.rs';
}

function isIgnoredLine(directives, lineNum) {
  return (
    isLineIgnoredByDirective(directives, lineNum, 'test-integrity') ||
    isLineIgnoredByDirective(directives, lineNum - 1, 'test-integrity')
  );
}

function detectDisabledOnLine(line, ext) {
  if (JS_TS_EXT_SET.has(ext)) {
    if (JS_FOCUSED_RE.test(line)) return { category: 'focused', kind: 'focused-test' };
    if (JS_CONST_SKIP_RE.test(line)) return { category: 'const-skip', kind: 'constant-skip' };
    if (JS_DISABLED_RE.test(line)) return { category: 'disabled', kind: 'disabled-test' };
    return null;
  }
  if (ext === '.py') {
    if (PY_CONST_SKIP_RE.test(line)) return { category: 'const-skip', kind: 'constant-skip' };
    if (PY_DISABLED_RE.test(line)) return { category: 'disabled', kind: 'disabled-test' };
    return null;
  }
  if (ext === '.rs' && RUST_DISABLED_RE.test(line)) return { category: 'disabled', kind: 'disabled-test' };
  if (ext === '.go' && GO_DISABLED_RE.test(line)) return { category: 'disabled', kind: 'disabled-test' };
  return null;
}

export function formatTestSkipAction(file) {
  if (JS_TS_EXT_SET.has(path.extname(file))) {
    return 'fix and re-enable skipped test(s) (or use dynamic it.runIf(cond)/it.skipIf(!cond) for real env gates)';
  }
  return 'fix and re-enable skipped test(s)';
}

function detectTautologyOnLine(line, ext) {
  const list = JS_TS_EXT_SET.has(ext) ? TAUTOLOGY_PATTERNS.js : (TAUTOLOGY_PATTERNS[ext] ?? []);
  return list.some(re => re.test(line));
}

function extractDelimitedBraceBody(codeLines, openLine, openCol) {
  let depth = 0;
  let body = '';
  for (let k = openLine; k < codeLines.length; k++) {
    const seg = codeLines[k] ?? '';
    const startCol = k === openLine ? openCol : 0;
    for (let c = startCol; c < seg.length; c++) {
      const ch = seg[c];
      if (ch === '{') {
        if (depth > 0) body += ch;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) return { body, endIdx: k };
        body += ch;
      } else if (depth > 0) {
        body += ch;
      }
    }
    body += '\n';
  }
  return null;
}

function extractArrowExprBody(codeLines, startLine, startCol, initParenDepth) {
  let depth = initParenDepth;
  let braceDepth = 0;
  let body = '';
  for (let k = startLine; k < Math.min(codeLines.length, startLine + 8); k++) {
    const seg = codeLines[k] ?? '';
    for (let c = k === startLine ? startCol : 0; c < seg.length; c++) {
      const ch = seg[c];
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth <= 0 && braceDepth === 0) return { body, endIdx: k };
      } else if (ch === ',' && depth === 1 && braceDepth === 0) {
        return { body, endIdx: k };
      }
      body += ch;
    }
    body += '\n';
  }
  return { body, endIdx: startLine };
}

function findNextNonWsPos(codeLines, startLine, startCol, maxLine) {
  for (let k = startLine; k < maxLine; k++) {
    const seg = codeLines[k] ?? '';
    for (let c = k === startLine ? startCol : 0; c < seg.length; c++) {
      if (!/\s/.test(seg[c])) return { line: k, col: c, ch: seg[c] };
    }
  }
  return null;
}

function extractJsTestCallbackBody(codeLines, startIdx) {
  const maxLine = Math.min(codeLines.length, startIdx + 12);
  let callParen = 0;
  let inFnSig = false;
  let fnParen = 0;
  let waitFnBody = false;

  for (let k = startIdx; k < maxLine; k++) {
    const seg = codeLines[k] ?? '';
    for (let c = 0; c < seg.length; c++) {
      const ch = seg[c];
      if (waitFnBody) {
        if (ch === '{') return extractDelimitedBraceBody(codeLines, k, c);
        if (ch === ';' || (ch === ')' && --callParen <= 0)) return null;
        continue;
      }
      if (inFnSig) {
        if (ch === '(') { fnParen++; callParen++; }
        else if (ch === ')') {
          callParen--;
          if (fnParen > 0 && --fnParen === 0) { inFnSig = false; waitFnBody = true; }
        }
        continue;
      }
      if (ch === '(') { callParen++; continue; }
      if (ch === ')') { if (--callParen <= 0) return null; continue; }
      if (callParen !== 1) continue;
      if (ch === '=' && seg[c + 1] === '>') {
        const nextPos = findNextNonWsPos(codeLines, k, c + 2, maxLine);
        if (!nextPos) return null;
        return nextPos.ch === '{'
          ? extractDelimitedBraceBody(codeLines, nextPos.line, nextPos.col)
          : extractArrowExprBody(codeLines, nextPos.line, nextPos.col, callParen);
      }
      if (ch === 'f' && seg.startsWith('function', c) && !/[\w$]/.test(seg[c - 1] ?? '') && !/[\w$]/.test(seg[c + 8] ?? '')) {
        inFnSig = true;
        c += 7;
      }
    }
  }
  return null;
}

function extractBraceBodySpan(codeLines, startIdx, requireCallbackPrefix = false) {
  if (requireCallbackPrefix) return extractJsTestCallbackBody(codeLines, startIdx);
  let parenDepth = 0;
  let sawParen = false;
  for (let k = startIdx; k < Math.min(codeLines.length, startIdx + 8); k++) {
    const seg = codeLines[k] ?? '';
    for (let c = 0; c < seg.length; c++) {
      const ch = seg[c];
      if (ch === '(') { parenDepth++; sawParen = true; }
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{' && parenDepth === 0 && (sawParen || !seg.includes('('))) {
        return extractDelimitedBraceBody(codeLines, k, c);
      } else if (k > startIdx && ch === ';' && parenDepth === 0) {
        return null;
      }
    }
  }
  return null;
}

function extractPythonTestBody(codeLines, startIdx, indent) {
  let bodyStart = startIdx + 1;
  let sigParens = 0;
  for (const ch of codeLines[startIdx] ?? '') {
    if (ch === '(') sigParens++;
    else if (ch === ')') sigParens--;
  }
  while (sigParens > 0 && bodyStart < codeLines.length && bodyStart - startIdx <= 20) {
    for (const ch of codeLines[bodyStart] ?? '') {
      if (ch === '(') sigParens++;
      else if (ch === ')') sigParens--;
    }
    bodyStart++;
  }
  const chunks = [];
  for (let j = bodyStart; j < codeLines.length; j++) {
    const sub = codeLines[j] ?? '';
    if (!sub.trim()) continue;
    const subIndent = sub.match(/^(\s*)/)[1].length;
    if (subIndent <= indent) break;
    chunks.push(sub.trim());
  }
  return chunks.join('\n');
}

function scanRustAttrLine(seg, attrDepth) {
  let depth = attrDepth;
  let badTokenOutsideAttr = false;
  for (let c = 0; c < seg.length; c++) {
    const ch = seg[c];
    if (depth === 0) {
      if (ch === '#' && seg[c + 1] === '[') { depth = 1; c++; continue; }
      if (ch === ';' || ch === '{' || ch === '}') badTokenOutsideAttr = true;
    } else if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
    }
  }
  return { depth, badTokenOutsideAttr };
}

function hasBadRustTokenBackward(prev, closeDepth) {
  let depth = closeDepth;
  let bad = false;
  for (let c = prev.length - 1; c >= 0; c--) {
    const ch = prev[c];
    if (ch === ']') { depth++; continue; }
    if (ch === '[') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && (ch === ';' || ch === '{' || ch === '}')) bad = true;
  }
  return { depth, bad };
}

function extractRustTestBlock(codeLines, i) {
  let hasShouldPanic = RUST_SHOULD_PANIC_RE.test(codeLines[i] ?? '');
  let backDepth = 0;
  for (let p = i - 1; p >= Math.max(0, i - 8); p--) {
    const prev = (codeLines[p] ?? '').trim();
    if (!prev) continue;
    const scan = hasBadRustTokenBackward(prev, backDepth);
    backDepth = scan.depth;
    if (scan.bad || (backDepth === 0 && (RUST_TEST_ATTR_RE.test(prev) || RUST_FN_DECL_RE.test(prev)))) break;
    if (RUST_SHOULD_PANIC_RE.test(prev)) hasShouldPanic = true;
  }
  let attrDepth = scanRustAttrLine(codeLines[i] ?? '', 0).depth;
  const limit = Math.min(codeLines.length, i + 20);
  for (let k = i + 1; k < limit; k++) {
    const seg = codeLines[k] ?? '';
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (attrDepth === 0) {
      if (RUST_TEST_ATTR_RE.test(seg)) return null;
      if (RUST_SHOULD_PANIC_RE.test(seg)) hasShouldPanic = true;
      if (RUST_FN_DECL_RE.test(seg)) {
        const body = extractBraceBodySpan(codeLines, k, false)?.body ?? null;
        return body === null ? null : { body, hasShouldPanic };
      }
    }
    const scan = scanRustAttrLine(seg, attrDepth);
    attrDepth = scan.depth;
    if (scan.badTokenOutsideAttr) return null;
  }
  return null;
}

function inspectBlockAtLine(codeLines, i, ext, tiCfg, hits, warnings) {
  const line = codeLines[i] ?? '';
  const lineNum = i + 1;
  let body = null;
  let attrAsserts = false;
  if (JS_TS_EXT_SET.has(ext) && JS_TEST_CALL_RE.test(line)) {
    body = extractBraceBodySpan(codeLines, i, true)?.body ?? null;
  } else if (ext === '.go' && GO_TEST_FN_RE.test(line)) {
    body = extractBraceBodySpan(codeLines, i, false)?.body ?? null;
  } else if (ext === '.rs' && RUST_TEST_ATTR_RE.test(line)) {
    const rsBlock = extractRustTestBlock(codeLines, i);
    if (rsBlock) { body = rsBlock.body; attrAsserts = rsBlock.hasShouldPanic; }
  } else if (ext === '.py') {
    const m = line.match(PY_TEST_DEF_RE);
    if (m) body = extractPythonTestBody(codeLines, i, m[1].length);
  }
  if (body === null) return;

  const cleaned = ext === '.py'
    ? body.split('\n').map(l => l.trim()).filter(l => l && l !== 'pass' && l !== '...').join('\n')
    : body.replace(/;/g, '').trim();

  if (!cleaned) {
    if (tiCfg.emptyTest !== 'off') {
      hits.push({ line: lineNum, category: 'empty', kind: 'empty-test', detail: line.trim().slice(0, 72) });
    }
    return;
  }
  if (tiCfg.noAssertWarn && !attrAsserts && !hasAssertionCue(cleaned)) {
    warnings.push({ line: lineNum, detail: line.trim().slice(0, 72) });
  }
}

export function scanTestIntegrityInFile(content, ext, precomputedDirectives, precomputedLex, options = {}) {
  const tiCfg = resolveTestIntegrityConfig(options.config);
  if (!tiCfg.enabled) return { hits: [], warnings: [] };
  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return { hits: [], warnings: [] };

  const rawLines = content.split('\n');
  let startIdx = 0;
  if (ext === '.rs' && !options.isTestFile) {
    startIdx = rawLines.findIndex(l => RUST_TEST_START_RE.test(l));
    if (startIdx === -1) return { hits: [], warnings: [] };
  }

  const lex = precomputedLex ?? scanLinesLex(rawLines, { includeHtml: false, ext });
  const hits = [];
  const warnings = [];

  for (let i = startIdx; i < rawLines.length; i++) {
    const lineNum = i + 1;
    if (isIgnoredLine(directives, lineNum)) continue;
    const code = lex.codeLines[i] ?? '';
    if (!code.trim()) continue;

    const dis = detectDisabledOnLine(code, ext);
    if (dis) {
      const mode = dis.category === 'disabled' ? tiCfg.disabledMode : 'error';
      if (mode !== 'off') {
        hits.push({ line: lineNum, ...dis, detail: rawLines[i].trim().slice(0, 72) });
      }
      if (dis.category === 'disabled' || dis.category === 'const-skip') continue;
    }

    if (tiCfg.tautology !== 'off' && detectTautologyOnLine(code, ext)) {
      hits.push({ line: lineNum, category: 'tautology', kind: 'tautological-assert', detail: rawLines[i].trim().slice(0, 72) });
    }
    inspectBlockAtLine(lex.codeLines, i, ext, tiCfg, hits, warnings);
  }

  return { hits, warnings };
}

export function measureTestIntegrity(root, config, options) {
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  const currentTestSkips = {};
  const testIntegrityDetails = {};
  const testIntegrityWarnings = [];
  if (!tiCfg.enabled) {
    return { currentTestSkips, testIntegrityDetails, testIntegrityWarnings, testScannedFiles: [] };
  }

  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = options;
  const scopeSet = filterRelSet ?? changedFilterSet;
  const roots = Array.isArray(tiCfg.roots) && tiCfg.roots.length > 0 ? tiCfg.roots : resolvePlaceholderRoots(config);
  const files = walkSourceFiles(root, roots, config.extensions ?? [], config.ignore ?? [], scopeSet);

  for (const file of files) {
    const rel = relPath(root, file);
    const ext = path.extname(rel);
    if (!isTestIntegrityTarget(rel, ext, config, tiCfg)) continue;

    let entry = lexCache?.get(rel);
    const isTest = isTestFilePath(rel);
    if (!entry) {
      const content = fs.readFileSync(file, 'utf8');
      if (ext === '.rs' && !isTest && !content.includes('#[cfg(')) continue;
      const directives = parseFileDirectives(content, ext);
      const lex = scanLinesLex(content, { includeHtml: false, ext });
      entry = { content, directives, lex, strippedLines: lex.codeLines, strippedText: lex.codeLines.join('\n') };
      lexCache?.set(rel, entry);
    } else if (!entry.lex) {
      if (ext === '.rs' && !isTest && !entry.content.includes('#[cfg(')) continue;
      entry.lex = scanLinesLex(entry.content, { includeHtml: false, ext });
    }

    const res = scanTestIntegrityInFile(entry.content, ext, entry.directives, entry.lex, {
      config: tiCfg,
      isTestFile: isTest,
    });
    const disabledCount = res.hits.filter(h => h.category === 'disabled').length;
    if (disabledCount > 0) currentTestSkips[rel] = disabledCount;
    if (res.hits.length > 0) testIntegrityDetails[rel] = res.hits;
    for (const w of res.warnings) {
      testIntegrityWarnings.push({ file: rel, ...w });
    }
  }
  return { currentTestSkips, testIntegrityDetails, testIntegrityWarnings, testScannedFiles: files };
}

export function evaluateTestIntegrity(m, config, scopeSet, errors, tightenHints) {
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  if (!tiCfg.enabled) return;

  for (const [file, hits] of Object.entries(m.testIntegrityDetails ?? {})) {
    const disabled = hits.filter(h => h.category === 'disabled');
    const allowed = tiCfg.baseline[file] ?? 0;
    if (disabled.length > allowed && tiCfg.disabledMode === 'error') {
      const ex = disabled.slice(0, 3).map(h => `L${h.line} ${h.detail}`).join('; ');
      const fix = JS_TS_EXT_SET.has(path.extname(file))
        ? "FIX: fix failing test and remove skip (for real env/binary gates use dynamic 'it.runIf(cond)' / 'it.skipIf(!cond)', " +
          "never constant true/false; or run 'code-ratchet approve' if user-approved)"
        : "FIX: fix failing test instead of skipping (or run 'code-ratchet approve' if user-approved)";
      errors.push(`[test-integrity] ${file}: ${disabled.length} skipped test(s) > baseline ${allowed} (${ex}) — ${fix}`);
    } else if (disabled.length < allowed) {
      tightenHints.push(`test-integrity · ${file} reduced to ${disabled.length} skip(s) (baseline ${allowed})`);
    }

    for (const h of hits) {
      if (h.category === 'focused') {
        errors.push(`[test-integrity] ${file}:${h.line} focused test '${h.detail}' — FIX: remove .only before finishing`);
      } else if (h.category === 'const-skip') {
        errors.push(
          `[test-integrity] ${file}:${h.line} constant-disabled test '${h.detail}' — ` +
            'FIX: remove constant skip condition; fix the test or gate on a real runtime/env check'
        );
      } else if (h.category === 'tautology' && tiCfg.tautology === 'error') {
        errors.push(`[test-integrity] ${file}:${h.line} tautological assertion '${h.detail}' — FIX: assert real behavior`);
      } else if (h.category === 'empty' && tiCfg.emptyTest === 'error') {
        errors.push(`[test-integrity] ${file}:${h.line} empty test body '${h.detail}' — FIX: write real assertions`);
      }
    }
  }

  for (const [file, allowed] of Object.entries(tiCfg.baseline)) {
    if (scopeSet && !scopeSet.has(file)) continue;
    if (allowed > 0 && !(file in (m.currentTestSkips ?? {}))) {
      tightenHints.push(`test-integrity · ${file} cleaned (baseline ${allowed})`);
    }
  }
}

export function formatTestIntegrityWarnings(m, config) {
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  if (!tiCfg.enabled) return [];
  const warnings = [];
  for (const [file, hits] of Object.entries(m.testIntegrityDetails ?? {})) {
    const disabled = hits.filter(h => h.category === 'disabled');
    const allowed = tiCfg.baseline[file] ?? 0;
    if (tiCfg.disabledMode === 'warn' && disabled.length > allowed) {
      warnings.push(`[yellow-zone] [test-integrity] ${file}: ${disabled.length} skipped test(s) > baseline ${allowed}`);
    }
    for (const h of hits) {
      if (h.category === 'tautology' && tiCfg.tautology === 'warn') {
        warnings.push(`[yellow-zone] [test-integrity] ${file}:${h.line} tautological assertion '${h.detail}'`);
      } else if (h.category === 'empty' && tiCfg.emptyTest === 'warn') {
        warnings.push(`[yellow-zone] [test-integrity] ${file}:${h.line} empty test body '${h.detail}'`);
      }
    }
  }
  for (const w of m.testIntegrityWarnings ?? []) {
    warnings.push(`[yellow-zone] [test-integrity] ${w.file}:${w.line} test has no obvious assertion (${w.detail})`);
  }
  return warnings;
}

function isHardTestIntegrityHit(hit, tiCfg) {
  if (hit.category === 'disabled') return false;
  if (hit.category === 'tautology') return tiCfg.tautology === 'error';
  if (hit.category === 'empty') return tiCfg.emptyTest === 'error';
  return true;
}

export function evaluateTestIntegrityDelta({ hits, oldHits = [], baselineCount = 0, tiCfg, rel, denyErrors, askReasons }) {
  const newHard = hits.filter(h => isHardTestIntegrityHit(h, tiCfg));
  const oldHard = oldHits.filter(h => isHardTestIntegrityHit(h, tiCfg));
  if (newHard.length > oldHard.length) {
    const preview = newHard.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`).join('; ');
    denyErrors.push(
      `[pre-edit:test-integrity] ${rel}: ${preview} — ` +
        'write real active assertions instead of empty/tautological/focused/constant-skipped tests'
    );
  }
  const newDisabled = hits.filter(h => h.category === 'disabled');
  const oldDisabled = oldHits.filter(h => h.category === 'disabled');
  const allowed = Math.max(baselineCount, oldDisabled.length);
  if (newDisabled.length > allowed && tiCfg.disabledMode === 'error') {
    const preview = newDisabled.slice(0, 3).map(h => `L${h.line} ${h.detail}`).join('; ');
    const envHint = JS_TS_EXT_SET.has(path.extname(rel))
      ? "for real env/binary gates use dynamic 'it.runIf(cond)' / 'it.skipIf(!cond)' (no constant true/false); "
      : '';
    askReasons.push(
      `[pre-edit:test-integrity] ${rel}: adding skipped/disabled test(s) (${preview}) — ` +
        `confirm human approval (${envHint}or fix failing test; run 'code-ratchet approve' if approved)`
    );
  }
}
