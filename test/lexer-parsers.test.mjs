import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  isSigTypeBrace,
  scanCommentSlicesByLine,
  scanFileLex,
  scanLinesLex,
  stripCodeByLine,
  stripCommentsByLine,
} from '../src/lexer.mjs';
import { scanFunctions, scanPattern } from '../src/scanner.mjs';
import { measureFunctionComplexity } from '../src/guards/complexity.mjs';
import { scanTestIntegrityInFile, measureTestIntegrity } from '../src/guards/test-integrity.mjs';
import { computeDeadExportsCacheSig, extractManifestBasenames } from '../src/guards/dead-exports-cache.mjs';
import { checkTauriIpcWithHelpers } from '../src/guards/tauri-ipc.mjs';
import { isInRoots, matchesPathPattern } from '../src/rules.mjs';
import { reconcileBudgets } from '../src/reconcile.mjs';
import { parseFileDirectives, parseRatchetConfig, parseToolSuppressions } from '../src/contracts.mjs';
import { createProjectResolver, extractFileImports } from '../src/imports/index.mjs';
import { extractNamedExports, measureDeadExportsAndShims } from '../src/guards/dead-exports.mjs';
import { collectDocSyncReminder } from '../src/guards/doc-sync.mjs';
import { evaluatePreEditHardcoding, measureHardcoding } from '../src/guards/hardcoding.mjs';
import { measureSlopAndDuplicates, scanPlaceholdersInFile } from '../src/guards/slop.mjs';
import { measureSyncIo } from '../src/guards/sync-io.mjs';
import { measureFragmentation } from '../src/guards/fragmentation.mjs';
import {
  relPath, runCheck, walkSourceFiles, isSizeExemptPath,
} from '../src/core.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-lp-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('B-01 + E-07: language-aware lexer handles JS/TS regex literals, # private fields, SQL --, Rust lifetimes, and O(L) unclosed quotes', () => {
  // 1. JS regex literals containing backtick or /* must not poison inTick/inBlock
  const jsRegexSrc = [
    'const TICK_RUN_STOP_RE = /[\\\\$`]/;',
    'const SLASH_STAR_RE = /\\/*/g;',
    'const divResult = a / b + c / d;',
    'function afterRegex() {',
    '  const x = /`/.test("a") ? 1 : 2;',
    '  return x;',
    '}',
  ].join('\n');

  const lex = scanFileLex(jsRegexSrc, '.mjs');
  assert.deepEqual(lex.codeLines, stripCodeByLine(jsRegexSrc, '.mjs'));
  assert.deepEqual(lex.commentLines, scanLinesLex(jsRegexSrc, { includeHtml: true, ext: '.mjs' }).commentLines);
  assert.deepEqual(lex.codeWithStringsLines, stripCommentsByLine(jsRegexSrc, '.mjs'));
  assert.deepEqual(lex.refCodeLines, stripCodeByLine(jsRegexSrc, '.mjs', { keepTemplateInterpolation: true }));

  const fns = scanFunctions(jsRegexSrc, '.mjs', null, lex.codeLines);
  assert.deepEqual(fns.map(f => [f.name, f.lines]), [['afterRegex', 4]]);

  // Also ensure src/lexer.mjs itself scans scanFileLex properly!
  const selfLexerPath = path.resolve(process.cwd(), 'src/lexer.mjs');
  const selfSrc = fs.readFileSync(selfLexerPath, 'utf8');
  const selfFns = scanFunctions(selfSrc, '.mjs');
  assert.ok(selfFns.some(f => f.name === 'scanFileLex'), 'scanFunctions must detect scanFileLex in src/lexer.mjs');

  // 2. JSX closing tags must not be treated as regex literals
  const jsxSrc = [
    'export function Page() {',
    '  return (<div>hello</div><span>world</span>);',
    '}',
  ].join('\n');
  const jsxLex = scanFileLex(jsxSrc, '.tsx');
  assert.ok(jsxLex.codeLines[1].includes('<div>hello</div><span>world</span>'));

  // 3. JS/TS # private fields and -- decrement are NOT comments
  const privateFieldSrc = [
    '#!/usr/bin/env node',
    'class Counter {',
    '  #ready = false;',
    '  dec(i) {',
    '    if (i-- > 0) { this.#ready = true; }',
    '    return this.#ready;',
    '  }',
    '}',
  ].join('\n');
  const privLex = scanFileLex(privateFieldSrc, '.js');
  assert.equal(privLex.commentLines[0], '#!/usr/bin/env node');
  assert.ok(privLex.codeLines[2].includes('#ready = false;'));
  assert.ok(privLex.codeLines[4].includes('i-- > 0') && privLex.codeLines[4].includes('this.#ready = true;'));
  assert.equal(privLex.commentLines[4], '');

  // Unknown ext === '' must not treat .# or CSS hex as comment, and scanCommentSlicesByLine must not treat JS i-- > 0 as SQL comment
  const unknownExtJs = [
    'this.#x = "ratchet-ignore-file"; // real comment',
    'const color = "#fff"; const css = color_#abc123;',
    'if (i-- > 0) { /* ratchet-ignore:long-line */ }',
  ].join('\n');
  const unknownLex = scanFileLex(unknownExtJs, '');
  assert.ok(unknownLex.codeLines[0].includes('this.#x ='));
  assert.equal(unknownLex.commentLines[0], '// real comment');
  const commentSlices = scanCommentSlicesByLine(unknownExtJs.split('\n'));
  assert.match(commentSlices[2], /ratchet-ignore:long-line/);

  // # comments work in Python/Shell/YAML/etc. and -- works in .sql
  const pyLex = scanFileLex('x = 1 # python comment\n', '.py');
  assert.equal(pyLex.commentLines[0], '# python comment');
  const sqlLex = scanFileLex('SELECT 1 -- sql comment\n', '.sql');
  assert.equal(sqlLex.commentLines[0], '-- sql comment');
  assert.equal(scanCommentSlicesByLine(['SELECT 1 -- ratchet-ignore:long-line'], '.sql')[0], '-- ratchet-ignore:long-line');

  // 4. Rust lifetimes vs char literals (and #![allow] at line 0)
  const rustSrc = [
    "#![allow(dead_code)]",
    "pub fn parse<'a, 'b>(x: &'a str, y: &'b str) -> &'a str {",
    "  let chs = ('a', '\\n', '\\x7f', '\\u{1F600}', '\\'');",
    "  if x.len() > y.len() { x } else { y }",
    "}",
  ].join('\n');
  const rustLex = scanFileLex(rustSrc, '.rs');
  assert.equal(rustLex.commentLines[0], '');
  assert.ok(rustLex.codeLines[1].includes("(x: &'a str, y: &'b str)"), 'lifetimes must remain in codeLines');
  assert.equal(rustLex.codeLines[2].includes("'a'"), false);
  const rustFns = scanFunctions(rustSrc, '.rs', null, rustLex.codeLines);
  assert.deepEqual(rustFns.map(f => [f.name, f.lines]), [['parse', 4]]);

  // 5. E-07 O(L) unclosed quotes on 100 KB line
  const pathologicalLine = `const s = "${'\\"'.repeat(50000)}`;
  const t0 = performance.now();
  const pathoLex = scanFileLex(pathologicalLine, '.js');
  const pathoLines = scanLinesLex(pathologicalLine, { ext: '.js' });
  const elapsed = performance.now() - t0;
  assert.equal(pathoLex.codeLines.length, 1);
  assert.equal(pathoLines.codeLines.length, 1);
  assert.ok(elapsed < 250, `Expected < 250ms for 100KB unclosed quote line, got ${elapsed.toFixed(1)}ms`);
});

test('B-03 + B-07 + S-09 + S-11 + E-08: scanner & complexity boundaries', () => {
  // B-03: multiline destructured parameters must not truncate function line span
  const tsComponent = [
    'export function UserCard({',
    '  name,',
    '  role,',
    '}: Props): {',
    '  ok: boolean;',
    '} {',
    ...Array.from({ length: 40 }, (_, i) => `  const v${i} = ${i};`),
    '  return { ok: true };',
    '}',
  ].join('\n');
  const fns = scanFunctions(tsComponent, '.ts');
  assert.deepEqual(fns.map(f => [f.name, f.lines]), [['UserCard', 48]]);

  // B-07: CRLF long-line detection & Rust ? not counted as ternary
  const longCode = `const x = "${'a'.repeat(170)}";`;
  const crlfContent = `${longCode}\r\nconst ok = 1;\r\n`;
  const longHits = scanPattern(crlfContent, {
    id: 'long-line',
    pattern: '^.{161,}$',
    skipCommentLines: true,
  }, null, null, '.ts');
  assert.equal(longHits.length, 1);
  assert.equal(longHits[0].line, 1);

  const rustFn = [
    'pub fn load(a: Option<i32>, b: Option<i32>) -> Option<i32> {',
    '  let x = a? + b?;',
    '  Some(x)',
    '}',
  ].join('\n');
  const rFns = scanFunctions(rustFn, '.rs');
  const rComp = measureFunctionComplexity(rustFn, rFns[0], '.rs');
  assert.equal(rComp.score, 0, 'Rust ? operator must not inflate complexity');

  // S-09: JS_ARROW_RE quadratic backtracking guard on 40k whitespace line
  const longSpaces = `export const foo: Bar${' '.repeat(40000)}`;
  const t0 = performance.now();
  const arrowRes = scanFunctions(longSpaces, '.ts');
  const elapsed = performance.now() - t0;
  assert.deepEqual(arrowRes, []);
  assert.ok(elapsed < 100, `Expected < 100ms on 40k space line, got ${elapsed.toFixed(1)}ms`);

  // S-11: scanPattern without 'g' flag must not throw TypeError
  const noG = scanPattern('const Foo = 1;\nconst foo = 2;\n', {
    id: 'custom-case',
    pattern: '\\bfoo\\b',
    flags: 'i',
  });
  assert.equal(noG.length, 2);
});

test('TS string/template literal union return types do not swallow following functions or trigger false duplicate-code', () => {
  const tsSrc = [
    'function resolveFillDirection(side: string, dir: string): "long" | "short" {',
    '  const s = side.toUpperCase();',
    '  if (s === "B") return "long";',
    '  if (s === "A") return "short";',
    '  const isBuy = (dir.includes("Long") && dir.startsWith("Open"))',
    '    || (dir.includes("Short") && dir.startsWith("Close"));',
    '  const res = isBuy ? "long" : "short";',
    '  const checked = res.length > 0 ? res : "short";',
    '  const finalDir = checked === "long" ? "long" : "short";',
    '  return finalDir;',
    '}',
    '',
    'function processFillRecord(px: number, sz: number): void {',
    '  const notional = px * sz;',
    '  const fee = notional * 0.001;',
    '  const net = notional - fee;',
    '  const ratio = net / Math.max(notional, 1);',
    '  const capped = Math.min(Math.max(ratio, 0), 1);',
    '  const scaled = capped * 100;',
    '  const rounded = Math.round(scaled * 100) / 100;',
    '  const label = rounded > 50 ? "high" : "low";',
    '  if (label === "high" && px > 0 && sz > 0) {',
    '    void (rounded + net);',
    '  }',
    '}',
    '',
    'function singleLiteral(): "ok" {',
    '  return "ok";',
    '}',
    '',
    'function templateLiteral(id: string): `item_${string}` {',
    '  return `item_${id}`;',
    '}',
    '',
    'function defaultBrace(x = "{"): "a" | "b" {',
    '  return x ? "a" : "b";',
    '}',
    '',
    'function objReturn(): {',
    '  ok: boolean;',
    '} {',
    '  const v = true;',
    '  return { ok: v };',
    '}',
    '',
    'function unionObjReturn(flag: boolean): "long" | {',
    '  ok: boolean;',
    '} {',
    '  return flag ? "long" : { ok: true };',
    '}',
    '',
    'function intersectObjReturn(flag: boolean): { a: number } & {',
    '  b: string;',
    '} {',
    '  return { a: flag ? 1 : 0, b: "x" };',
    '}',
  ].join('\n');

  const lex = scanFileLex(tsSrc, '.ts');
  const fns = scanFunctions(tsSrc, '.ts', null, lex.codeLines);
  assert.deepEqual(
    fns.map(f => [f.name, f.lines]),
    [
      ['resolveFillDirection', 11],
      ['processFillRecord', 13],
      ['singleLiteral', 3],
      ['templateLiteral', 3],
      ['defaultBrace', 3],
      ['objReturn', 6],
      ['unionObjReturn', 5],
      ['intersectObjReturn', 5],
    ]
  );

  // Verify duplicate-code guard does not collide adjacent functions on string-literal union return types
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-ts-union-dup-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'fills.ts'), tsSrc + '\n');
    const res = measureSlopAndDuplicates(dir, {
      roots: ['src'],
      extensions: ['.ts'],
      duplicateCode: { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] },
    }, {
      walkSourceFiles: () => [path.join(dir, 'src', 'fills.ts')],
      relPath: (root, file) => path.relative(root, file).replace(/\\/g, '/'),
      isSizeExemptPath: () => false,
      scanFunctions,
      readOnly: true,
    });
    assert.deepEqual(res.duplicatePairs, [], `Expected 0 duplicate pairs, got: ${JSON.stringify(res.duplicatePairs)}`);

    // Verify sync-io detects sync I/O inside async functions with string-literal union return types
    const asyncSrc = [
      'import fs from "node:fs";',
      'export async function loadDirMode(flag: boolean): "long" | "short" {',
      '  const raw = fs.readFileSync("/tmp/mode", "utf8");',
      '  return flag && raw ? "long" : "short";',
      '}',
      'export async function loadObjMode(flag: boolean): { ok: boolean } {',
      '  const raw = fs.readFileSync("/tmp/ok", "utf8");',
      '  return { ok: flag && Boolean(raw) };',
      '}',
    ].join('\n');
    const asyncFile = path.join(dir, 'src', 'async-mode.ts');
    fs.writeFileSync(asyncFile, asyncSrc + '\n');
    const syncRes = measureSyncIo(dir, {
      roots: ['src'],
      extensions: ['.ts'],
      syncIo: { mode: 'error', scope: 'async', baseline: {} },
    }, {
      walkSourceFiles: () => [asyncFile],
      relPath: (root, file) => path.relative(root, file).replace(/\\/g, '/'),
      readFileSafe: f => fs.readFileSync(f, 'utf8'),
      lexCache: new Map(),
    });
    const asyncHits = syncRes.syncIoDetails?.['src/async-mode.ts'] ?? [];
    assert.deepEqual(asyncHits.map(h => h.line), [3, 7], `Expected async sync-io hits on lines [3, 7], got: ${JSON.stringify(asyncHits)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B-04: test-integrity extractBraceBodySpan handles destructured args, options {}, and expression arrows', () => {
  const testCode = [
    "test('playwright destructured', async ({ page }) => {",
    "  await expect(page).toHaveTitle(/ok/);",
    '});',
    "test('options before callback', { timeout: 1000 }, () => {",
    '  expect(res).toBe(42);',
    '});',
    "it('expression arrow with empty object', () => expect(parse({})).toEqual({}));",
    "test('function keyword destructured', function ({ page }) {",
    '  expect(page).toBeDefined();',
    '});',
    "test('real empty block', () => {});",
    "test('real missing assert', () => {",
    '  const x = 1 + 2;',
    '});',
  ].join('\n');

  const res = scanTestIntegrityInFile(testCode, '.ts', null, null, { config: true, isTestFile: true });
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].kind, 'empty-test');
  assert.equal(res.hits[0].line, 11);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].line, 12);
});

test('test-integrity Python unittest & pytest assertion cues (positive + negative boundaries)', () => {
  const pyCode = [
    'import unittest',
    'import pytest',
    '',
    'class TestBudget(unittest.TestCase):',
    '    def test_unittest_methods(self) -> None:',
    '        self.assertEqual(1 + 1, 2)',
    '        self.assertIsNone(None)',
    '        self.assertAlmostEqual(0.1 + 0.2, 0.3)',
    '',
    '    async def test_async_assert_raises_and_logs(self) -> None:',
    '        with self.assertLogs("app", level="WARNING"):',
    '            pass',
    '        with self.assertRaises(ValueError):',
    '            raise ValueError("boom")',
    '',
    '    def test_multiline_sig_unittest(',
    '        self,',
    '    ) -> None:',
    '        self.assertIn("ok", ["ok"])',
    '',
    '    def test_mock_snake_assert(self, mock_fn) -> None:',
    '        mock_fn.assert_called_once_with(42)',
    '',
    '    def test_pytest_raises_and_warns() -> None:',
    '        with pytest.raises(KeyError):',
    '            {}["missing"]',
    '',
    '    def test_pytest_warns_only() -> None:',
    '        with pytest.warns(UserWarning):',
    '            emit_warning()',
    '',
    '    def test_empty_pass(self) -> None:',
    '        """Docstring only should still count as empty."""',
    '        pass',
    '',
    '    def test_no_assert_body(self) -> None:',
    '        value = compute_only(1, 2)',
    '        return value',
    '',
    '    def test_lowercase_assertion_var_not_a_cue(self) -> None:',
    '        assertion = compute_only(1, 2)',
    '        return assertion',
    '',
    '    def test_commented_assert_not_a_cue(self) -> None:',
    '        # self.assertEqual(1, 1)',
    '        compute_only(1, 2)',
  ].join('\n');

  const res = scanTestIntegrityInFile(pyCode, '.py', null, null, { config: true, isTestFile: true });
  assert.deepEqual(
    res.hits.map(h => ({ kind: h.kind, line: h.line })),
    [{ kind: 'empty-test', line: 32 }]
  );
  assert.deepEqual(
    res.warnings.map(w => w.line),
    [36, 40, 44]
  );
});

test('test-integrity Rust should_panic, debug_assert!/prop_assert!, and #[rstest] (positive + negative boundaries)', () => {
  const rsCode = [
    '#[cfg(test)]',
    'mod tests {',
    '    #[test]',
    '    #[should_panic(expected = "bad")]',
    '    fn panics_after_attr() { trigger_bad(); }',
    '',
    '    #[should_panic(',
    '        expected = "bad"',
    '    )]',
    '    #[test]',
    '    fn panics_before_attr() { trigger_bad(); }',
    '',
    '    #[test]',
    '    fn uses_debug_and_prop_assert() {',
    '        debug_assert_eq!(1 + 1, 2);',
    '        prop_assert!(true || compute());',
    '    }',
    '',
    '    #[rstest]',
    '    #[case(1, 2)]',
    '    #[case(2, 3)]',
    '    fn parameterized_ok(#[case] a: i32, #[case] b: i32) { assert_eq!(a + 1, b); }',
    '',
    '    #[test]',
    '    #[should_panic]',
    '    fn empty_should_panic_still_flagged() {}',
    '',
    '    #[test]',
    '    fn no_assert_after_panic_test() { compute_only(); }',
    '',
    '    #[rstest]',
    '    #[case(1)]',
    '    fn rstest_missing_assert(#[case] a: i32) { let _x = a + 1; }',
    '}',
  ].join('\n');

  const res = scanTestIntegrityInFile(rsCode, '.rs', null, null, { config: true, isTestFile: false });
  assert.deepEqual(
    res.hits.map(h => ({ kind: h.kind, line: h.line })),
    [{ kind: 'empty-test', line: 24 }]
  );
  assert.deepEqual(
    res.warnings.map(w => w.line),
    [28, 31]
  );
});

test('S-09 + B-11: rules.mjs linear-time glob matching & ./ root normalization', () => {
  // B-11: leading ./ in roots
  assert.equal(isInRoots('src/a.ts', ['./src']), true);
  assert.equal(isInRoots('src/a.ts', ['./']), true);
  assert.equal(isInRoots('other/a.ts', ['./src']), false);

  // Preserve exact glob semantics
  assert.equal(matchesPathPattern('src/components/ui/card.tsx', 'components/ui/**'), true);
  assert.equal(matchesPathPattern('src/components/uikit/card.tsx', 'components/ui/**'), false);
  assert.equal(matchesPathPattern('scripts/templates/math1/generated_v2/q.py', 'scripts/templates/**/generated*/'), true);
  assert.equal(matchesPathPattern('scripts/templates/generated/q.py', 'scripts/templates/**/generated*/'), true);
  assert.equal(matchesPathPattern('scripts/templates/math1/generator.py', 'scripts/templates/**/generated*/'), false);
  assert.equal(matchesPathPattern('generated_out/types.ts', '/generated*/'), true);
  assert.equal(matchesPathPattern('src/Button.stories.tsx', '*.stories.*'), true);

  // S-09: pathological glob finishes in < 5ms instead of 4.5s
  const evilGlob = '**/**/**/**/**/*a*a*a*a*a*a*b';
  const evilPath = 'a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/c';
  const t0 = performance.now();
  const matched = matchesPathPattern(evilPath, evilGlob);
  const elapsed = performance.now() - t0;
  assert.equal(matched, false);
  assert.ok(elapsed < 10, `Expected < 10ms for pathological glob, got ${elapsed.toFixed(1)}ms`);
});

test('B-05 + B-09 + S-11 + E-06: reconcileBudgets shorthand normalization, baselinePending safety, flags validation & directives fast path', () => {
  // B-05: shorthand configs normalize to object form with baselines on update/tighten
  const shorthandCfg = parseRatchetConfig({
    version: 1,
    thinShim: 'error',
    duplicateCode: 'warn',
    testIntegrity: true,
    fragmentation: 'error',
    hardcoding: 'error',
    syncIo: true,
    noUndef: 'error',
  });
  const measurement = {
    currentMaxLines: {},
    currentMaxFnLines: {},
    currentMaxComplexity: {},
    patternResults: [],
    currentThinShims: { 'src/a.ts': ['shimFn'] },
    currentDuplicatePairs: ['src/a.ts::f<==>src/b.ts::g'],
    currentTestSkips: { 'tests/a.test.ts': 2 },
    currentSignatureBloat: { 'src/a.ts::big': 9 },
    currentHardcodingFiles: { 'src/a.ts': 1 },
    currentHardcodingSpread: { 'env:FOO': 2 },
    currentSyncIo: { 'src/a.ts': 3 },
    currentNoUndef: { 'src/a.mjs': 1 },
    noUndefSkippedReason: null,
  };
  const updated = reconcileBudgets(shorthandCfg, measurement, { mode: 'update' });
  assert.deepEqual(updated.config.thinShim, { mode: 'error', baseline: { 'src/a.ts': ['shimFn'] } });
  assert.deepEqual(updated.config.duplicateCode, { mode: 'warn', baseline: ['src/a.ts::f<==>src/b.ts::g'] });
  assert.deepEqual(updated.config.testIntegrity, { enabled: true, baseline: { 'tests/a.test.ts': 2 } });
  assert.deepEqual(updated.config.fragmentation, { mode: 'error', baseline: { 'src/a.ts::big': 9 } });
  assert.deepEqual(updated.config.hardcoding, {
    mode: 'error',
    baseline: { files: { 'src/a.ts': 1 }, spread: { 'env:FOO': 2 } },
  });
  assert.deepEqual(updated.config.syncIo, { mode: 'error', baseline: { 'src/a.ts': 3 } });
  assert.deepEqual(updated.config.noUndef, { mode: 'error', baseline: { 'src/a.mjs': 1 } });
  assert.doesNotThrow(() => parseRatchetConfig(updated.config));

  // B-09: baselinePending must NOT clear on skipped or partial measurement
  const pendingCfg = {
    fileSize: { defaultMaxLines: 700, maxLines: {} },
    noUndef: { mode: 'auto', baselinePending: true, exclude: [], baseline: {} },
  };
  const skippedReconcile = reconcileBudgets(
    pendingCfg,
    { currentNoUndef: {}, noUndefSkippedReason: 'no-target-files' },
    { mode: 'tighten' }
  );
  assert.equal(skippedReconcile.config.noUndef.baselinePending, true);

  const partialReconcile = reconcileBudgets(
    pendingCfg,
    { currentNoUndef: { 'src/a.mjs': 1 }, noUndefSkippedReason: null, noUndefPartial: true },
    { mode: 'tighten' }
  );
  assert.equal(partialReconcile.config.noUndef.baselinePending, true);

  const fullReconcile = reconcileBudgets(
    pendingCfg,
    { currentNoUndef: { 'src/a.mjs': 1 }, noUndefSkippedReason: null },
    { mode: 'tighten' }
  );
  assert.equal(fullReconcile.config.noUndef.baselinePending, undefined);
  assert.deepEqual(fullReconcile.config.noUndef.baseline, { 'src/a.mjs': 1 });

  // S-11: flags validation rejects invalid/duplicate flags
  assert.throws(
    () => parseRatchetConfig({ patterns: [{ id: 'bad', pattern: 'foo', flags: 'iz' }] }),
    err => err.code === 'VALIDATION_ERROR'
  );
  assert.throws(
    () => parseRatchetConfig({ patterns: [{ id: 'dup', pattern: 'foo', flags: 'ii' }] }),
    err => err.code === 'VALIDATION_ERROR'
  );
  assert.doesNotThrow(() => parseRatchetConfig({ patterns: [{ id: 'ok', pattern: 'foo', flags: 'i' }] }));

  // E-06: parseFileDirectives fast-path and language-aware comment extraction
  const bigClean = 'export const x = 1;\n'.repeat(2000);
  const t0 = performance.now();
  const emptyDir = parseFileDirectives(bigClean, '.ts');
  const elapsed = performance.now() - t0;
  assert.equal(emptyDir.total, 0);
  assert.ok(elapsed < 5, `Expected < 5ms fast-path, got ${elapsed.toFixed(1)}ms`);
});

test('B-06 + E-03: dead-exports handles $ symbols and honors wildcard ignore patterns in reference corpus', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src', 'generated'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'store.ts'), [
      'export const $store = { count: 0 };',
      'export const stream$ = { next: () => {} };',
      'export function unused$() { return 1; }',
      'export function dead$helper() { return 2; }',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'consumer.ts'), [
      "import { $store, stream$ } from './store';",
      'export function run() { return $store.count + (stream$ ? 1 : 0); }',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'generated', 'ignored.ts'), [
      "import { dead$helper } from '../store';",
      'void dead$helper;',
    ].join('\n'));

    const exps = extractNamedExports(fs.readFileSync(path.join(repo, 'src', 'store.ts'), 'utf8'));
    assert.deepEqual(exps.map(e => e.name), ['$store', 'stream$', 'unused$', 'dead$helper']);

    const cfg = {
      roots: ['src'],
      extensions: ['.ts'],
      ignore: ['**/generated/**'],
      deadExports: { enabled: true, mode: 'strict', exclude: [], ignore: [], baseline: {} },
    };
    const m = measureDeadExportsAndShims(repo, cfg, {
      walkSourceFiles,
      relPath,
      isSizeExemptPath,
      filterRelSet: new Set(['src/store.ts']),
      deadExportFilterSet: new Set(['src/store.ts']),
      lexCache: new Map(),
    });
    assert.deepEqual(m.currentDeadExports['src/store.ts'], ['dead$helper', 'unused$']);
  });
});

test('S-09 + E-03 + E-04 + E-07: hardcoding ReDoS fix, scoped walk avoidance, pre-edit short-circuit & O(L) quotes', () => {
  // S-09: RUST_ENV_FALLBACK_RE cubic ReDoS eliminated
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const evilRust = `let v = std::env::var("MY_API_KEY").unwrap_or_else(${'1 + '.repeat(600)}0;\n`;
    fs.writeFileSync(path.join(repo, 'src', 'lib.rs'), evilRust);
    const t0 = performance.now();
    const res = measureHardcoding(repo, {
      roots: ['src'],
      extensions: ['.rs'],
      hardcoding: { mode: 'error' },
    }, {
      walkSourceFiles,
      relPath,
      lexCache: new Map(),
    });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 100, `Expected < 100ms on pathological Rust unwrap_or line, got ${elapsed.toFixed(1)}ms`);
    assert.deepEqual(res.currentHardcodingFiles, {});

    // Real Rust env fallback still detected
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      'let v = std::env::var("MY_API_KEY").unwrap_or_else(|_| "secret".to_string());\n'
    );
    const hitRes = measureHardcoding(repo, {
      roots: ['src'],
      extensions: ['.rs'],
      hardcoding: { mode: 'error' },
    }, {
      walkSourceFiles,
      relPath,
      lexCache: new Map(),
    });
    assert.equal(hitRes.currentHardcodingFiles['src/lib.rs'], 1);
  });

  // E-03: scoped measureHardcoding does not walk entire repo when scopeSet has 0 spread keys
  let walkCalls = 0;
  const mockWalk = (root, roots, exts, ignore, filter) => {
    walkCalls++;
    assert.ok(filter instanceof Set, 'first walkSourceFiles call must pass scopeSet');
    return [];
  };
  measureHardcoding('/nonexistent', {
    roots: ['src'],
    extensions: ['.ts'],
    hardcoding: { mode: 'error' },
  }, {
    walkSourceFiles: mockWalk,
    relPath: (r, f) => f,
    filterRelSet: new Set(['src/clean.ts']),
    lexCache: new Map(),
  });
  assert.equal(walkCalls, 1);

  // E-04: evaluatePreEditHardcoding skips getOldCtx() when newHits === 0
  let oldCtxCalled = false;
  const denyErrors = [];
  evaluatePreEditHardcoding({
    rel: 'src/a.ts',
    ext: '.ts',
    oldContent: 'export const x = 1;\n',
    projectedContent: 'export const x = 2;\n',
    newDirectives: parseFileDirectives('export const x = 2;\n', '.ts'),
    newCodeWithStringsLines: ['export const x = 2;', ''],
    config: { roots: ['src'], extensions: ['.ts'], hardcoding: { mode: 'error' } },
    getOldCtx: () => {
      oldCtxCalled = true;
      return { directives: { ignoreFile: false }, lex: { codeWithStringsLines: [] } };
    },
    denyErrors,
  });
  assert.equal(oldCtxCalled, false);
  assert.equal(denyErrors.length, 0);
});

test('B-12 + E-03 + O-10: slop inline TS object return types, scoped walk avoidance, and disk cache pruning/guard', () => {
  // B-12: inline TS object return types must not trigger false empty-exported-fn
  const tsSrc = [
    'export function buildObj(x: number): {} { return { x }; }',
    'export function buildObj2(x: number): { a: number } { return { a: x }; }',
    'export const arrowObj = (x: number): {} => { return { x }; };',
    'export const realEmpty = (x: number): {} => {};',
  ].join('\n');
  const fns = scanFunctions(tsSrc, '.ts');
  const hits = scanPlaceholdersInFile(tsSrc, '.ts', fns);
  assert.deepEqual(hits.map(h => h.detail), ["empty body in 'realEmpty'"]);

  // E-03: scoped collectDuplicatePairs with 0 target hashes avoids full-repo walk
  let dupWalkCount = 0;
  measureSlopAndDuplicates('/nonexistent', {
    roots: ['src'],
    extensions: ['.ts'],
    placeholder: { enabled: false },
    duplicateCode: { mode: 'error' },
  }, {
    walkSourceFiles: (root, roots, exts, ignore, filter) => {
      dupWalkCount++;
      assert.ok(filter instanceof Set);
      return [];
    },
    relPath: (r, f) => f,
    isSizeExemptPath: () => false,
    scanFunctions,
    filterRelSet: new Set(['src/tiny.ts']),
    lexCache: new Map(),
  });
  assert.equal(dupWalkCount, 1);

  // O-10: corrupt/malformed fns in disk cache does not crash and stale deleted entries are pruned
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, '.git', 'objects'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const alivePath = path.join(repo, 'src', 'alive.ts');
    fs.writeFileSync(alivePath, 'export function ok() { return 1; }\n');
    const st = fs.statSync(alivePath);
    const cachePath = path.join(repo, '.git', 'code-ratchet.cache.json');
    fs.writeFileSync(cachePath, JSON.stringify({
      v: 1,
      minLines: 10,
      minTokens: 40,
      files: {
        'src/alive.ts': { m: st.mtimeMs, s: st.size, fns: 'corrupt-not-array' },
        'src/deleted.ts': { m: 123, s: 45, fns: [] },
      },
    }));

    assert.doesNotThrow(() => measureSlopAndDuplicates(repo, {
      roots: ['src'],
      extensions: ['.ts'],
      placeholder: { enabled: false },
      duplicateCode: { mode: 'error', minLines: 10, minTokens: 40 },
    }, {
      walkSourceFiles,
      relPath,
      isSizeExemptPath,
      scanFunctions,
      lexCache: new Map(),
    }));

    const pruned = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal('src/deleted.ts' in pruned.files, false);
    assert.ok(Array.isArray(pruned.files['src/alive.ts']?.fns));
  });
});

test('E-05 + B-13 + E-12: sync-io pre-filter, intersection/multiline return types, ASI async(x) & fragmentation companion index', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    // 1. E-05: clean file without Sync() skips lexing cleanly
    const cleanFile = path.join(repo, 'src', 'clean.ts');
    fs.writeFileSync(cleanFile, 'export async function ok() { return 1; }\n');

    // 2. B-13a: async function & multiline arrow with intersection / inline {} return type catches sync IO inside body
    const retTypeFile = path.join(repo, 'src', 'ret-type.ts');
    fs.writeFileSync(retTypeFile, [
      "import fs from 'node:fs';",
      'export async function loadA(p: string): Promise<string> & {',
      '  meta: boolean;',
      '} {',
      "  return fs.readFileSync(p, 'utf8');",
      '}',
      'export const loadB = async (',
      '  p: string',
      '): {',
      '  data: string;',
      '} => {',
      "  return fs.readFileSync(p, 'utf8');",
      '};',
    ].join('\n'));

    // 3. B-13b: ASI async(x)\nif (...) must NOT falsely treat if-block as async body
    const asiFile = path.join(repo, 'src', 'asi.ts');
    fs.writeFileSync(asiFile, [
      "import fs from 'node:fs';",
      'declare function async(x: number): void;',
      'export function run(x: number, cond: boolean) {',
      '  async(x)',
      "  if (cond) { return fs.readFileSync('a.txt', 'utf8'); }",
      '  return "";',
      '}',
    ].join('\n'));

    const syncRes = measureSyncIo(repo, {
      roots: ['src'],
      extensions: ['.ts'],
      syncIo: { mode: 'error', scope: 'async' },
    }, {
      walkSourceFiles,
      relPath,
      readFileSafe: f => fs.readFileSync(f, 'utf8'),
      lexCache: new Map(),
    });
    assert.equal(syncRes.currentSyncIo['src/clean.ts'], undefined);
    assert.equal(syncRes.currentSyncIo['src/ret-type.ts'], 2);
    assert.equal(syncRes.currentSyncIo['src/asi.ts'], undefined);

    // 4. E-12: fragmentation companion split detection works via single-pass index
    const helperFile = path.join(repo, 'src', 'math_helpers.ts');
    const callerFile = path.join(repo, 'src', 'math.ts');
    fs.writeFileSync(helperFile, 'export function computeBonus(a: number) { return a * 2; }\n');
    fs.writeFileSync(callerFile, "import { computeBonus } from './math_helpers';\nexport const x = computeBonus(5);\n");
    const sizeFiles = [helperFile, callerFile];
    const fnsByFile = {
      'src/math_helpers.ts': scanFunctions(fs.readFileSync(helperFile, 'utf8'), '.ts'),
      'src/math.ts': [],
    };
    const fragRes = measureFragmentation(repo, {
      roots: ['src'],
      extensions: ['.ts'],
      fragmentation: { mode: 'error', companionWarn: true },
    }, sizeFiles, {
      walkSourceFiles,
      relPath,
      fnsByFile,
      allLineCounts: { 'src/math_helpers.ts': 1, 'src/math.ts': 2 },
      lexCache: new Map(),
    });
    assert.equal(fragRes.companionSplits.length, 1);
    assert.equal(fragRes.companionSplits[0].file, 'src/math_helpers.ts');
    assert.equal(fragRes.companionSplits[0].caller, 'src/math.ts');
  });
});

test('P0 #4: scanPattern and scanInlineSvgBlocks do not skip lines with leading block comment or # followed by code', () => {
  const tsAnyRule = { id: 'ts-any', pattern: '\\bany\\b', codeOnly: true };
  const emptyCatchRule = {
    id: 'ts-empty-catch',
    pattern: '(?:\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\})',
    codeOnly: true,
  };
  const svgRule = {
    id: 'svg-inline-bloat',
    pattern: '<svg\\b(?=[^\\n]{180,})[^\\n]*<(?:path|rect|circle)\\b',
  };

  // Positive: code after leading /* */ and JS private field #x: any and Rust #[...] must be scanned
  const hitsAny = scanPattern('/* */ const x: any = 1;\nclass C { #x: any = 1; }\n', tsAnyRule, null, null, '.ts');
  assert.equal(hitsAny.length, 2, `expected 2 hits for leading comment + private field, got ${JSON.stringify(hitsAny)}`);

  const hitsCatch = scanPattern('/* */ try { f(); } catch (e) {}\n', emptyCatchRule, null, null, '.ts');
  assert.equal(hitsCatch.length, 1, 'leading /* */ must not bypass ts-empty-catch');

  const primitives = Array.from({ length: 30 }, (_, idx) => `<path d="M${idx} 0" />`).join('\n');
  const svgSrc = `/* */ <svg viewBox="0 0 10 10">\n${primitives}\n</svg>\n`;
  const hitsSvg = scanPattern(svgSrc, svgRule, null, null, '.tsx');
  assert.equal(hitsSvg.length, 1, 'leading /* */ before <svg> must not bypass scanInlineSvgBlocks');

  const rustAttrRule = { id: 'rust-allow', pattern: 'allow\\(dead_code\\)' };
  const hitsRust = scanPattern('#[allow(dead_code)]\nfn f() {}\n', rustAttrRule, null, null, '.rs');
  assert.equal(hitsRust.length, 1, 'Rust #[...] attribute must not be skipped as comment');

  // Negative: pure comment lines remain skipped with zero false positives
  const pureComments = [
    '// const x: any = 1;',
    '/* const y: any = 2; */',
    '/**',
    ' * const z: any = 3;',
    ' */',
  ].join('\n');
  assert.equal(scanPattern(pureComments, tsAnyRule, null, null, '.ts').length, 0);
  assert.equal(scanPattern('# any python comment\n', { id: 'py-any', pattern: '\\bany\\b' }, null, null, '.py').length, 0);

  // Sticky 'y' flag must not be skipped or leak lastIndex across files in fast-path
  const stickyRule = { id: 'sticky-foo', pattern: 'foo', flags: 'y' };
  const stickyMultiLine = scanPattern('bar\nfoo = 1;\n', stickyRule, null, null, '.ts');
  assert.equal(stickyMultiLine.length, 1, 'sticky y flag must still detect match on line 2');
  assert.equal(scanPattern('foo = 1;\n', stickyRule, null, null, '.ts').length, 1);
  assert.equal(scanPattern('foo = 2;\n', stickyRule, null, null, '.ts').length, 1, 'sticky y flag must not leak lastIndex to next file');
});

test('P1 #1: isSigTypeBrace aligns regex literals and template interpolation with lexer views', () => {
  // Unit-level positive & negative boundary checks
  assert.equal(isSigTypeBrace('function f(): "long" | "short" {', '.ts', 0), false);
  assert.equal(isSigTypeBrace('function f(): { ok: boolean } {', '.ts', 0), true);
  assert.equal(isSigTypeBrace('function f(): "a" | { ok: boolean } {', '.ts', 0), true);
  assert.equal(isSigTypeBrace('function f(re = /\\{/, x = 1): { ok: boolean } {', '.ts', 0), true);
  assert.equal(isSigTypeBrace('function f(re = /"/): { ok: boolean } {', '.ts', 0), true);
  assert.equal(
    isSigTypeBrace('async function badTpl(a = `${{x:1}}`): { ok: boolean } {', '.ts', 0, { keepTemplateInterpolation: true }),
    false
  );
  assert.equal(
    isSigTypeBrace('async function badTpl(a = `${{x:1}}`): { ok: boolean } {', '.ts', 1, { keepTemplateInterpolation: true }),
    true
  );
  assert.equal(
    isSigTypeBrace('function stub(a = `${{x:1}}`): { ok: boolean } {', '.ts', 0),
    true
  );

  // Integration: sync-io catches all 3 refCodeLines counterexamples & does not misflag string-union return type
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'bad-regex.ts'), [
      "import fs from 'node:fs';",
      "export async function badRegex(re = /\\{/, x = 1): { ok: boolean } { fs.readFileSync('/tmp/a', 'utf8'); return { ok: Boolean(re && x) }; }",
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'bad-quote-re.ts'), [
      "import fs from 'node:fs';",
      "export async function badQuoteInRe(re = /\"/): { ok: boolean } { fs.readFileSync('/tmp/a', 'utf8'); return { ok: Boolean(re) }; }",
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'bad-tpl.ts'), [
      "import fs from 'node:fs';",
      "export async function badTpl(a = `${{x:1}}`): { ok: boolean } { fs.readFileSync('/tmp/a', 'utf8'); return { ok: Boolean(a) }; }",
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'union-ret.ts'), [
      'export async function unionRet(): "long" | "short" { return "long"; }',
    ].join('\n'));
    const syncRes = measureSyncIo(repo, {
      roots: ['src'],
      extensions: ['.ts'],
      syncIo: { mode: 'error', scope: 'async' },
    }, {
      walkSourceFiles,
      relPath,
      readFileSafe: f => fs.readFileSync(f, 'utf8'),
      lexCache: new Map(),
    });
    assert.equal(syncRes.currentSyncIo['src/bad-regex.ts'], 1);
    assert.equal(syncRes.currentSyncIo['src/bad-quote-re.ts'], 1);
    assert.equal(syncRes.currentSyncIo['src/bad-tpl.ts'], 1);
    assert.equal(syncRes.currentSyncIo['src/union-ret.ts'], undefined);
  });

  // Integration: slop catches empty stub with regex '{' & ignores non-empty arrow with template interpolation
  const slopSrc = [
    'export function stub(re = /\\{/): { ok: boolean } {}',
    'export const okTplArrow = (a = `${{x:1}}`): { ok: boolean } => { return { ok: Boolean(a) }; };',
    'export const okUnionRet = (): "long" | "short" => { return "long"; };',
  ].join('\n');
  const hits = scanPlaceholdersInFile(slopSrc, '.ts', scanFunctions(slopSrc, '.ts'));
  assert.deepEqual(hits.map(h => h.detail), ["empty body in 'stub'"]);
});

test('test-integrity #17: Rust #[rstest] with struct literal attributes catches empty/no-assert and passes real assert', () => {
  const rsCode = [
    '#[cfg(test)]',
    'mod tests {',
    '    #[rstest]',
    '    #[case(Cfg { a: 1 })]',
    '    fn empty_struct_case(#[case] c: Cfg) {}',
    '',
    '    #[rstest]',
    '    #[case(Cfg {',
    '        a: 1,',
    '    })]',
    '    fn no_assert_multiline_struct_case(#[case] c: Cfg) { let _x = c.a + 1; }',
    '',
    '    #[rstest]',
    '    #[case(Cfg { a: 1 })]',
    '    fn valid_struct_case(#[case] c: Cfg) { assert_eq!(c.a, 1); }',
    '}',
  ].join('\n');

  const res = scanTestIntegrityInFile(rsCode, '.rs', null, null, { config: true, isTestFile: false });
  assert.deepEqual(res.hits.map(h => ({ kind: h.kind, line: h.line })), [{ kind: 'empty-test', line: 3 }]);
  assert.deepEqual(res.warnings.map(w => w.line), [7]);
});

test('doc-sync:ref #15: detects unstaged export deletion (commit -a) and ignores comment/string fake exports', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    const apiPath = path.join(repo, 'src', 'api.ts');
    fs.writeFileSync(apiPath, 'export const keep = 1;\nexport const dropMe = 2;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agent\n\nSee `src/api.ts` for exports.\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const cfg = { docSync: { mode: 'error', checkPaths: true } };

    // Reverse: adding fake export inside block comment / string literal must NOT trigger doc-sync:ref
    fs.writeFileSync(
      apiPath,
      'export const keep = 1;\nexport const dropMe = 2;\n/* export const fakeComment = 3; */\nconst s = "export const fakeStr = 4;";\nvoid s;\n'
    );
    assert.equal(collectDocSyncReminder(new Set(['src/api.ts']), cfg, repo), null);

    // Positive: unstaged working-tree export deletion (index still equals HEAD) MUST trigger doc-sync:ref
    fs.writeFileSync(apiPath, 'export const keep = 1;\n');
    const reminder = collectDocSyncReminder(new Set(['src/api.ts']), cfg, repo);
    assert.ok(reminder && reminder.kind === 'ref', `expected doc-sync:ref reminder, got ${JSON.stringify(reminder)}`);
  });
});

test('Slice A parser & glob regressions: anyDirs slash boundary, template regex imports, stripped stopAtPattern/block comments, markdown/JS directives', () => {
  // 1. Glob anyDirs enforces '/' segment boundary
  assert.equal(matchesPathPattern('a/xb', 'a/**/b'), false);
  assert.equal(matchesPathPattern('src/not_index.ts', '**/index.ts'), false);
  assert.equal(matchesPathPattern('src/mytest.ts', 'src/**/test.ts'), false);
  assert.equal(matchesPathPattern('a/b', 'a/**/b'), true);
  assert.equal(matchesPathPattern('a/x/b', 'a/**/b'), true);
  assert.equal(matchesPathPattern('index.ts', '**/index.ts'), true);
  assert.equal(matchesPathPattern('src/sub/index.ts', '**/index.ts'), true);
  assert.equal(matchesPathPattern('src/test.ts', 'src/**/test.ts'), true);
  assert.equal(matchesPathPattern('src/a/test.ts', 'src/**/test.ts'), true);

  // 2. JS/TS imports: regex literal inside template expression preserves subsequent imports; division still works
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export const c = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'rules.mjs'), 'export const r = 2;\n');
    const resolver = createProjectResolver(repo);
    const src = [
      'const x = `${/{/.test(a)}`;',
      'const y = `${a / b} ${c / d}`;',
      'import secret from "./core.mjs";',
      'export { r } from "./rules.mjs";',
    ].join('\n');
    const edges = extractFileImports(src, 'src/entry.mjs', '.mjs', resolver);
    assert.deepEqual(edges.map(e => e.target).sort(), ['src/core.mjs', 'src/rules.mjs']);
  });

  // 3. scanner: stopAtPattern / testStop uses stripped code; unstarred multiline block comments skipped while multiline strings still scanned
  const rustWithCommentCfg = [
    '/*',
    '#[cfg(test)]',
    '*/',
    'const S: &str = r#"',
    '#[cfg(test)]',
    '"#;',
    'pub fn prod_fn() {',
    '  let v = risky().unwrap();',
    '}',
    '#[cfg(test)]',
    'mod tests {',
    '  fn test_only() { let _ = risky().unwrap(); }',
    '}',
  ].join('\n');
  const rustFns = scanFunctions(rustWithCommentCfg, '.rs');
  assert.deepEqual(rustFns.map(f => f.name), ['prod_fn']);
  const unwrapHits = scanPattern(rustWithCommentCfg, {
    id: 'rust-unwrap',
    pattern: '\\.unwrap\\(',
    stopAtPattern: '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)',
    codeOnly: true,
  }, undefined, undefined, '.rs');
  assert.deepEqual(unwrapHits.map(h => h.line), [8]);

  const tsxBlockVsTpl = [
    '/*',
    '  rounded-[14px] text-[13px]',
    '*/',
    'const s = `',
    '  rounded-[14px]',
    '`;',
  ].join('\n');
  const twHits = scanPattern(tsxBlockVsTpl, {
    id: 'tailwind-arbitrary-px',
    pattern: 'rounded-\\[\\d+px\\]',
    skipCommentLines: true,
  }, undefined, undefined, '.tsx');
  assert.deepEqual(twHits.map(h => h.line), [5]);

  // 4. contracts: Markdown inline code after closing HTML comment ignored; unstarred block comment eslint-disable caught
  assert.equal(parseFileDirectives('<!-- header\nend --> see `<!-- ratchet-ignore-file -->`\n', '.md').ignoreFile, false);
  assert.equal(parseFileDirectives('<!-- header\nend --> <!-- ratchet-ignore-file -->\n', '.md').ignoreFile, true);
  const blockDisable = parseToolSuppressions('/*\n  eslint-disable\n*/\nconst x = 1;\n', '.js');
  assert.equal(blockDisable.count, 1);
  assert.equal(blockDisable.fileWide, true);
  const blockProse = parseToolSuppressions('/*\n  note about eslint-disable\n*/\nconst x = 1;\n', '.js');
  assert.equal(blockProse.count, 0);
});

test('Slice A guards accuracy regressions: slop comments/apostrophe, hardcoding peer lex, dead-exports cache/graph, doc-sync ext, tauri-ipc comments, test-integrity ENOENT', () => {
  // 1. slop: ignore trailing comments and catch apostrophe inside double-quoted placeholder throw
  const commentOnly = scanPlaceholdersInFile(
    'if (!ok) throw new Error("bad input"); // replaces throw new Error("not implemented")\n',
    '.ts',
    []
  );
  assert.equal(commentOnly.length, 0);
  const pyCommentOnly = scanPlaceholdersInFile(
    'raise ValueError("bad") # replaces raise NotImplementedError("todo")\n',
    '.py',
    []
  );
  assert.equal(pyCommentOnly.length, 0);
  const apostropheBypass = scanPlaceholdersInFile(
    'throw new Error("don\'t forget: TODO implement");\n',
    '.ts',
    []
  );
  assert.equal(apostropheBypass.length, 1);
  assert.equal(apostropheBypass[0].kind, 'js-todo-throw');
  const rustCommentCfg = scanPlaceholdersInFile(
    '/*\n#[cfg(test)]\n*/\nfn prod() { todo!(); }\n',
    '.rs',
    []
  );
  assert.equal(rustCommentCfg.length, 1);

  // 2. hardcoding: changedOnly peer spread populates lex so multiline template literal does not false-positive
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const check = (n: number) => n > 7777;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const doc = `\n  threshold > 7777\n`;\n');
    const cfg = {
      roots: ['src'],
      extensions: ['.ts'],
      hardcoding: { mode: 'error', numericSpread: 'error', minNumericFiles: 2 },
    };
    const incrTpl = measureHardcoding(repo, cfg, {
      walkSourceFiles,
      relPath,
      filterRelSet: new Set(['src/a.ts']),
      lexCache: new Map(),
    });
    assert.deepEqual(incrTpl.currentHardcodingSpread, {});

    // Reverse: real numeric code in peer file DOES trigger numericSpread
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const other = (n: number) => n > 7777;\n');
    const incrReal = measureHardcoding(repo, cfg, {
      walkSourceFiles,
      relPath,
      filterRelSet: new Set(['src/a.ts']),
      lexCache: new Map(),
    });
    assert.equal(incrReal.currentHardcodingSpread['num:7777'], 2);
  });

  // 3. dead-exports-cache: pnpm-workspace.yaml invalidates sig; manifest basenames preserve [id].ts and +server.ts
  withTempDir(repo => {
    fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    const sig1 = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels: ['src/a.ts'] });
    fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n');
    const sig2 = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels: ['src/a.ts'] });
    assert.notEqual(sig1, sig2);
  });
  assert.deepEqual(
    extractManifestBasenames('const routes = ["src/routes/[id].ts", "src/routes/+server.ts"];'),
    ['[id].ts', '+server.ts']
  );

  // 4. dead-exports-graph: mixed external + internal imports on the same line keep cursor aligned
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const bar = 1;\nexport const dead = 2;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'a.js'),
      'import { readFileSync } from "node:fs"; import { bar } from "./b.js";\nconsole.log(readFileSync, bar);\n'
    );
    const res = measureDeadExportsAndShims(
      repo,
      { roots: ['src'], extensions: ['.js'], deadExports: { enabled: true, mode: 'strict' } },
      { walkSourceFiles, relPath, isSizeExemptPath, readOnly: true }
    );
    assert.deepEqual(res.currentDeadExports['src/b.js'], ['dead']);
  });

  // 5. doc-sync:ref ignores private uppercase const rename in .ts while catching real export rename
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    const f = path.join(repo, 'src', 'cfg.ts');
    fs.writeFileSync(f, 'const MAX_RETRIES = 3;\nexport const run = () => MAX_RETRIES;\n');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Doc\nSee `src/cfg.ts`.\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const docCfg = { docSync: { mode: 'error', checkPaths: true } };
    fs.writeFileSync(f, 'const MAX_ATTEMPTS = 3;\nexport const run = () => MAX_ATTEMPTS;\n');
    assert.equal(collectDocSyncReminder(new Set(['src/cfg.ts']), docCfg, repo), null);

    fs.writeFileSync(f, 'const MAX_ATTEMPTS = 3;\nexport const execute = () => MAX_ATTEMPTS;\n');
    const rem = collectDocSyncReminder(new Set(['src/cfg.ts']), docCfg, repo);
    assert.ok(rem && rem.kind === 'ref');
  });

  // 6. tauri-ipc: strips line & block comments in JS/TS invoke calls and Rust generate_handler!
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src-tauri', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src-tauri', 'src', 'lib.rs'),
      'fn main() { tauri::generate_handler![/* old_cmd, */ real_cmd]; }\n'
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      '// invoke("removed_cmd")\n/* invoke("also_removed") */\ninvoke("real_cmd");\n'
    );
    const clean = checkTauriIpcWithHelpers(repo, {}, walkSourceFiles, relPath);
    assert.deepEqual(clean.errors, []);

    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'invoke("real_cmd");\ninvoke("missing_cmd");\n');
    const bad = checkTauriIpcWithHelpers(repo, {}, walkSourceFiles, relPath);
    assert.equal(bad.errors.length, 1);
    assert.match(bad.errors[0], /missing_cmd/);
  });

  // 7. test-integrity: safely skips TOCTOU-deleted test file without throwing ENOENT
  withTempDir(repo => {
    const missing = path.join(repo, 'src', 'gone.test.ts');
    const res = measureTestIntegrity(
      repo,
      { roots: ['src'], extensions: ['.ts'], testIntegrity: { enabled: true } },
      { walkSourceFiles: () => [missing], relPath, lexCache: new Map() }
    );
    assert.deepEqual(res.currentTestSkips, {});
    assert.deepEqual(res.testIntegrityDetails, {});
  });
});
