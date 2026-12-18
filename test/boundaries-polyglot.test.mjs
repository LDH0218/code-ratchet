import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CURRENT_ENGINE_GEN, approveConfig, initConfig, maybeAutoEvolveRepo, maybeAutoTightenAfterPass,
  parseRatchetConfig, reconcileBudgets, runCheck, tightenConfig,
} from '../src/core.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-poly-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

const writeConfig = (root, cfg) => fs.writeFileSync(path.join(root, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);

function initGitRepo(repo) {
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo, stdio: 'ignore' });
}

function commitAll(repo, msg = 'init') {
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', msg], { cwd: repo, stdio: 'ignore' });
}

function assertErrors(errors, expect = [], forbid = [], label = '') {
  for (const re of expect) {
    assert.ok(errors.some(e => re.test(e)), `${label}: expected ${re}, got:\n${errors.join('\n')}`);
  }
  for (const re of forbid) {
    assert.ok(!errors.some(e => re.test(e)), `${label}: unexpected ${re}, got:\n${errors.join('\n')}`);
  }
}

function makeBoundaryConfig(boundaries, overrides = {}) {
  return {
    version: 1, roots: overrides.roots ?? ['src'],
    extensions: overrides.extensions ?? ['.ts', '.py', '.go', '.rs', '.c', '.cpp', '.h', '.hpp'], ignore: [],
    fileSize: { defaultMaxLines: 800, maxLines: {} },
    functionSize: { enabled: false, defaultMaxLines: 180, maxLines: {} },
    complexity: { enabled: false, defaultMaxScore: 40, maxScores: {} },
    patterns: [], thinShim: 'off', testIntegrity: false, antiGaming: { enabled: false },
    boundaries, ...overrides,
  };
}

function makeNestedIfBody(depth = 9, leaf = 'n += 1;') {
  const open = Array.from({ length: depth }, (_, i) => `${'  '.repeat(i + 2)}if (n > ${i}) {`);
  const close = Array.from({ length: depth }, (_, i) => `${'  '.repeat(depth + 1 - i)}}`);
  return [...open, `${'  '.repeat(depth + 2)}${leaf}`, ...close].join('\n');
}

const makeLongBody = (lines = 185, stmt = 'n += 1;') => Array.from({ length: lines }, () => `  ${stmt}`).join('\n');

test('Contract 33: Language Adapter Registry & Polyglot Patterns', async () => {
  const { createLanguageRegistry, getLanguageByExt, getDefaultSourceExts, getTierCaps } =
    await import('../src/languages/registry.mjs');

  const badAdapters = [
    ['missing id', [{ extensions: ['.foo'], lex: {}, caps: { maxLines: 800 } }]],
    ['empty extensions', [{ id: 'foo', extensions: [], lex: {}, caps: { maxLines: 800 } }]],
    ['missing lex', [{ id: 'foo', extensions: ['.foo'], caps: { maxLines: 800 } }]],
    ['missing caps', [{ id: 'foo', extensions: ['.foo'], lex: {} }]],
    ['duplicate ext', [
      { id: 'alpha', extensions: ['.dup'], lex: {}, caps: { maxLines: 800 } },
      { id: 'beta', extensions: ['.dup'], lex: {}, caps: { maxLines: 800 } },
    ]],
  ];
  for (const [name, adapters] of badAdapters) {
    assert.throws(() => createLanguageRegistry(adapters), err => err?.code === 'VALIDATION_ERROR', name);
  }

  const defaultExts = getDefaultSourceExts();
  for (const ext of ['.ts', '.tsx', '.py', '.rs', '.go', '.c', '.cpp', '.h', '.hpp']) {
    assert.ok(defaultExts.includes(ext), `defaultExts should include ${ext}`);
  }
  for (const ext of ['.java', '.kt', '.cs', '.swift', '.dart', '.sh', '.sql', '.html']) {
    assert.ok(!defaultExts.includes(ext), `defaultExts should exclude ${ext}`);
  }
  for (const dropped of ['.java', '.kt', '.cs', '.swift', '.dart']) {
    assert.equal(getLanguageByExt(dropped), null, `dropped ext ${dropped} must return null`);
  }
  const tierCaps = getTierCaps();
  for (const ext of ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']) {
    assert.equal(getLanguageByExt(ext)?.id, 'c-cpp');
    assert.equal(tierCaps.tierMaxLines[ext], 1000);
  }

  withTempDir(repo => {
    writeFiles(repo, {
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)\nproject(demo)\n',
      'src/engine.cpp': 'int ok_cpp(int n) { return n; }\n',
    });
    const { stackTags } = initConfig(repo);
    assert.ok(stackTags.includes('c-cpp'), `expected c-cpp stack tag, got ${JSON.stringify(stackTags)}`);
    assert.equal(runCheck(repo).ok, true, 'C/C++ clean seed must pass');

    writeFiles(repo, {
      'src/engine.cpp': `int big_cpp(int n) {\n${makeLongBody(185, 'n += 1;')}\n  return n;\n}\n` +
        `int complex_cpp(int n) {\n  try { work(); } catch (...) {}\n` +
        `  try { work(); } catch (...) { /* intentional */ }\n  const char* lit = "catch (...) {}";\n` +
        `${makeNestedIfBody(9, 'n += 1;')}\n  return n;\n}\n`,
    });
    const res = runCheck(repo);
    assert.equal(res.ok, false, 'C/C++ mutated fixture must fail');
    assertErrors(res.errors, [
      /\[cpp-empty-catch\] src\/engine\.cpp: 1 > baseline 0/,
      /\[function-size\] src\/engine\.cpp::big_cpp:/,
      /\[complexity\] src\/engine\.cpp::complex_cpp:/,
    ], [], 'C/C++ polyglot check');
  });
});

test('Contract 34: Polyglot Static Imports & boundaries Rule Engine + Crash Early', () => {
  const invalidBoundaries = [
    ['invalid shorthand mode', { version: 1, boundaries: 'strict' }],
    ['invalid object mode', { version: 1, boundaries: { mode: 'bogus', rules: [] } }],
    ['empty rule id', { version: 1, boundaries: { rules: [{ id: '', from: 'src/**', deny: ['fs'] }] } }],
    ['duplicate rule id', {
      version: 1,
      boundaries: { rules: [{ id: 'dup', from: 'src/**', deny: ['fs'] }, { id: 'dup', from: 'src/**', deny: ['os'] }] },
    }],
    ['missing from', { version: 1, boundaries: { rules: [{ id: 'r1', deny: ['fs'] }] } }],
    ['missing deny & allow', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'src/**' }] } }],
    ['invalid re: in from', { version: 1, boundaries: { rules: [{ id: 'r1', from: 're:[unclosed', deny: ['fs'] }] } }],
    ['invalid re: in deny', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'src/**', deny: ['re:[unclosed'] }] } }],
    ['invalid noCycles string', { version: 1, boundaries: { noCycles: 'always' } }],
    ['invalid noCycles.mode', { version: 1, boundaries: { noCycles: { enabled: true, mode: 'fatal' } } }],
    ['invalid noCycles.ignoreTypeImports', { version: 1, boundaries: { noCycles: { enabled: true, ignoreTypeImports: 'yes' } } }],
    ['invalid fromNot type', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'app/**', fromNot: 123, deny: ['fs'] }] } }],
    ['invalid re: in fromNot', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'app/**', fromNot: ['re:[bad'], deny: ['fs'] }] } }],
    ['invalid baseline.edges', { version: 1, boundaries: { baseline: { edges: { r1: 'bad' } } } }],
    ['invalid baseline.cycles', { version: 1, boundaries: { baseline: { cycles: 'bad' } } }],
  ];
  for (const [name, raw] of invalidBoundaries) {
    assert.throws(() => parseRatchetConfig(raw, name), err => err?.code === 'VALIDATION_ERROR', name);
  }
  assert.ok(parseRatchetConfig({
    version: 1,
    boundaries: {
      mode: 'error', noCycles: true,
      rules: [{ id: 'core-pure', from: 'src/core/**', deny: ['src/services/**', 'fs'] }],
      baseline: { edges: { 'core-pure': ['src/core/a.ts -> src/services/b.ts'] }, cycles: [] },
    },
  }));

  const boundaryMatrix = [
    {
      name: 'TS tsconfig paths, node:fs/fs normalization, import type default-blocked & uncreated targets',
      files: {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
        'src/services/db.ts': 'export const db = 1;\nexport type User = { id: string };\n',
        'src/core/domain.ts': [
          "import { db } from '@/services/db';",
          "import fs from 'node:fs';",
          "import { readFileSync } from 'fs';",
          "import type { User } from '../services/db';",
          "import { ghost } from '../services/not-created';",
          "import { phantom } from '@/services/future';",
          'void db; void fs; void readFileSync; void ghost; void phantom; export type U = User;',
        ].join('\n'),
      },
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'no-svc', from: 'src/core/**', deny: ['src/services/**'] },
          { id: 'no-fs-bare', from: 'src/core/**', deny: ['fs'] },
          { id: 'no-fs-node', from: 'src/core/**', deny: ['node:fs'] },
        ],
      },
      expectOk: false,
      expect: [
        /\[boundaries:no-svc\] src\/core\/domain\.ts:1 -> src\/services\/db\.ts/,
        /\[boundaries:no-fs-bare\] src\/core\/domain\.ts:2 -> node:fs/,
        /\[boundaries:no-fs-node\] src\/core\/domain\.ts:3 -> node:fs/,
        /\[boundaries:no-svc\] src\/core\/domain\.ts:4 -> src\/services\/db\.ts/,
        /\[boundaries:no-svc\] src\/core\/domain\.ts:5 -> src\/services\/not-created/,
        /\[boundaries:no-svc\] src\/core\/domain\.ts:6 -> src\/services\/future/,
      ],
    },
    {
      name: 'TS ignoreTypeImports: true + comments & multiline templates yield 0 false positives',
      files: {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
        'src/services/db.ts': 'export type User = { id: string };\n',
        'src/core/clean.ts': "import type { User } from '@/services/db';\n// import fs from 'fs';\n" +
          "/* import { db } from '../services/db'; */\nconst doc = `\nimport fs from 'node:fs';\n" +
          "import { x } from '../services/db';\n`;\nexport type U = User; export const s = doc;\n",
      },
      boundaries: {
        mode: 'error', ignoreTypeImports: true,
        rules: [{ id: 'core-pure', from: 'src/core/**', deny: ['src/services/**', 'node:fs'] }],
      },
      expectOk: true,
    },
    {
      name: 'Python pyproject.toml source root, relative import, pathlib deny & triple-quote docstring ignored',
      files: {
        'pyproject.toml': '[tool.setuptools.packages.find]\nwhere = ["src"]\n',
        'src/services/db.py': 'def connect(): return 1\n',
        'src/services/repo.py': 'def fetch(): return 2\n',
        'src/core/logic.py': '"""\nimport pathlib\nfrom ..services import db\n"""\n' +
          'from ..services import db\nfrom services import repo\nimport pathlib\nx = (db, repo, pathlib)\n',
        'src/core/doc_only.py': '"""\nimport pathlib\nfrom ..services import db\n"""\nVALUE = 1\n',
      },
      boundaries: { mode: 'error', rules: [{ id: 'py-pure', from: 'src/core/**', deny: ['src/services/**', 'pathlib'] }] },
      expectOk: false,
      expect: [
        /\[boundaries:py-pure\] src\/core\/logic\.py:5 -> src\/services\/db/,
        /\[boundaries:py-pure\] src\/core\/logic\.py:6 -> src\/services\/repo/,
        /\[boundaries:py-pure\] src\/core\/logic\.py:7 -> pathlib/,
      ],
      forbid: [/doc_only\.py/, /logic\.py:[23]\b/],
    },
    {
      name: 'Go go.mod prefix matches internal/infra & internal/infra/** + os/exec stdlib deny',
      roots: ['internal'],
      files: {
        'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        'internal/infra/store.go': 'package infra\nfunc Save() {}\n',
        'internal/core/calc.go': 'package core\nimport (\n  "example.com/demo/internal/infra"\n  "os/exec"\n)\n' +
          'func Run() { infra.Save(); _ = exec.Command("true") }\n',
      },
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'go-exact', from: 'internal/core/**', deny: ['internal/infra'] },
          { id: 'go-glob', from: 'internal/core/**', deny: ['internal/infra/**'] },
          { id: 'go-exec', from: 'internal/core/**', deny: ['os/exec'] },
        ],
      },
      expectOk: false,
      expect: [
        /\[boundaries:go-exact\] internal\/core\/calc\.go:3 -> internal\/infra/,
        /\[boundaries:go-glob\] internal\/core\/calc\.go:3 -> internal\/infra/,
        /\[boundaries:go-exec\] internal\/core\/calc\.go:4 -> os\/exec/,
      ],
    },
    {
      name: 'Rust Cargo.toml nested use crate::{...}, mod, std::fs deny & #[cfg(test)] ignored',
      files: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'src/domain/a.rs': 'pub fn a() {}\n',
        'src/infra/b.rs': 'pub fn b() {}\n',
        'src/infra/c.rs': 'pub fn c() {}\n',
        'src/core/secret.rs': 'pub fn s() {}\n',
        'src/core/mod.rs': 'mod secret;\nuse crate::{domain::a, infra::{b, c}};\nuse std::fs;\n' +
          '#[cfg(test)]\nmod tests {\n  use std::fs;\n  use crate::infra::b;\n}\n',
      },
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'rs-no-infra', from: 'src/core/**', deny: ['src/infra/**', 'src/core/secret**'] },
          { id: 'rs-no-fs', from: 'src/core/**', deny: ['std::fs'] },
        ],
      },
      expectOk: false,
      expect: [
        /\[boundaries:rs-no-infra\] src\/core\/mod\.rs:1 -> src\/core\/secret/,
        /\[boundaries:rs-no-infra\] src\/core\/mod\.rs:2 -> src\/infra\/b/,
        /\[boundaries:rs-no-infra\] src\/core\/mod\.rs:2 -> src\/infra\/c/,
        /\[boundaries:rs-no-fs\] src\/core\/mod\.rs:3 -> std::fs/,
      ],
      forbid: [/domain\/a/, /mod\.rs:[67]\b/],
    },
    {
      name: 'C/C++ local & uncreated #include, fstream/sys/socket.h stdlib deny; comments & string literals ignored',
      files: {
        'src/infra/db.h': '#pragma once\nint db_connect(void);\n',
        'src/core/calc.cpp': '#include "../infra/db.h"\n#include "../infra/uncreated.h"\n#include <fstream>\n' +
          '#include <sys/socket.h>\n// #include <fstream>\n/* #include "../infra/db.h" */\n' +
          'const char* lit = "#include <stdio.h>";\nint calc() { return 0; }\n',
        'src/core/clean.cpp': '// #include <fstream>\nconst char* s = "#include <stdio.h>";\nint ok() { return 1; }\n',
      },
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'cpp-infra', from: 'src/core/**', deny: ['src/infra/**'] },
          { id: 'cpp-std', from: 'src/core/**', deny: ['fstream', 'sys/socket.h', 'stdio.h'] },
        ],
      },
      expectOk: false,
      expect: [
        /\[boundaries:cpp-infra\] src\/core\/calc\.cpp:1 -> src\/infra\/db\.h/,
        /\[boundaries:cpp-infra\] src\/core\/calc\.cpp:2 -> src\/infra\/uncreated\.h/,
        /\[boundaries:cpp-std\] src\/core\/calc\.cpp:3 -> fstream/,
        /\[boundaries:cpp-std\] src\/core\/calc\.cpp:4 -> sys\/socket\.h/,
      ],
      forbid: [/clean\.cpp/, /calc\.cpp:[567]\b/],
    },
    {
      name: 'Sibling isolation (*)/$1, pure allowlist (denyExternal false vs true) & inline ratchet-ignore',
      files: {
        'src/features/auth/helper.ts': 'export const ok = 1;\n',
        'src/features/billing/charge.ts': 'export const bill = 2;\n',
        'src/features/auth/view.ts': "import { ok } from './helper';\nimport { bill } from '../billing/charge';\n" +
          "// ratchet-ignore:boundaries\nimport { bill as exempt } from '../billing/charge';\nvoid ok; void bill; void exempt;\n",
        'src/domain/a.ts': "import { x } from './b';\nimport lodash from 'lodash';\nvoid x; void lodash;\n",
        'src/domain/b.ts': 'export const x = 1;\n',
        'src/strict/a.ts': "import lodash from 'lodash';\nvoid lodash;\n",
      },
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'feature-iso', from: 'src/features/(*)/**', deny: ['src/features/**'], allow: ['src/features/$1/**'] },
          { id: 'domain-allow', from: 'src/domain/**', allow: ['src/domain/**'], denyExternal: false },
          { id: 'strict-allow', from: 'src/strict/**', allow: ['src/strict/**'], denyExternal: true },
        ],
      },
      expectOk: false,
      expect: [
        /\[boundaries:feature-iso\] src\/features\/auth\/view\.ts:2 -> src\/features\/billing\/charge\.ts/,
        /\[boundaries:strict-allow\] src\/strict\/a\.ts:1 -> lodash/,
      ],
      forbid: [/helper\.ts/, /view\.ts:4\b/, /src\/domain\/a\.ts/],
    },
    {
      name: 'Per-rule fromNot excludes app/api/** while blocking app/page.ts',
      roots: ['app'],
      files: {
        'app/api/route.ts': "import fs from 'node:fs';\nexport const ok = fs;\n",
        'app/page.ts': "import fs from 'node:fs';\nexport const bad = fs;\n",
      },
      boundaries: { mode: 'error', rules: [{ id: 'app-no-fs', from: 'app/**', fromNot: ['app/api/**'], deny: ['node:fs'] }] },
      expectOk: false,
      expect: [/\[boundaries:app-no-fs\] app\/page\.ts:1 -> node:fs/],
      forbid: [/app\/api\/route\.ts/],
    },
  ];

  for (const tc of boundaryMatrix) {
    withTempDir(repo => {
      writeFiles(repo, tc.files);
      writeConfig(repo, makeBoundaryConfig(tc.boundaries, tc.roots ? { roots: tc.roots } : {}));
      const res = runCheck(repo);
      assert.equal(res.ok, tc.expectOk, `${tc.name}: expected ok=${tc.expectOk}, errors:\n${res.errors.join('\n')}`);
      assertErrors(res.errors, tc.expect, tc.forbid, tc.name);
    });
  }
});

test('Contract 35: Two-Stage Hooks, Tarjan Cycles, Ratchet Tighten, P1 Debt & Auto-Init', () => {
  // 1. PreToolUse: allows editing legacy file with baseline edge; denies NEW violation (even uncreated target)
  withTempDir(repo => {
    writeFiles(repo, {
      'src/infra/db.ts': 'export const db = 1;\n',
      'src/core/legacy.ts': "import { db } from '../infra/db';\nexport const v = db;\n",
    });
    writeConfig(repo, makeBoundaryConfig({
      mode: 'error',
      rules: [{ id: 'core-no-infra', from: 'src/core/**', deny: ['src/infra/**'] }],
      baseline: { edges: { 'core-no-infra': ['src/core/legacy.ts -> src/infra/db.ts'] }, cycles: [] },
    }));
    const legacyPath = path.join(repo, 'src/core/legacy.ts');
    const preEdit = Replacement => JSON.parse(evaluatePreEditResult(JSON.stringify({
      cwd: repo, hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: legacyPath, Target: 'export const v = db;', Replacement } },
    }), { harness: 'antigravity' }).stdout);

    assert.equal(preEdit('export const v = db + 1;').decision, 'allow');
    const denied = preEdit("import { ghost } from '../infra/uncreated-client';\nexport const v = db + ghost;");
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /\[pre-edit:boundaries:core-no-infra\].*src\/core\/legacy\.ts/);
  });

  // 2. Stop Hook & runCheck: TS 3-file cycle + Go cross-package cycle (and same-package Go non-cycle)
  const cycleCases = [
    {
      name: 'TS cross-file cycle a -> b -> c -> a',
      roots: ['src'], extensions: ['.ts'],
      seed: {
        'src/a.ts': "import { b } from './b';\nexport const a = b + 1;\n",
        'src/b.ts': "import { c } from './c';\nexport const b = c + 1;\n",
        'src/c.ts': 'export const c = 1;\n',
      },
      closeCycle: { 'src/c.ts': "import { a } from './a';\nexport const c = a + 1;\n" },
      expectCycle: /\[boundaries:cycle\].*src\/a\.ts -> src\/b\.ts -> src\/c\.ts -> src\/a\.ts/,
    },
    {
      name: 'Go cross-package cycle pkgA -> pkgB -> pkgA (same-package non-cycle passes)',
      roots: ['internal'], extensions: ['.go'],
      seed: {
        'go.mod': 'module example.com/cyc\n\ngo 1.22\n',
        'internal/same/one.go': 'package same\nfunc One() int { return Two() }\n',
        'internal/same/two.go': 'package same\nfunc Two() int { return 1 }\n',
        'internal/pkga/a.go': 'package pkga\nimport "example.com/cyc/internal/pkgb"\nfunc A() int { return pkgb.B() }\n',
        'internal/pkgb/b.go': 'package pkgb\nfunc B() int { return 1 }\n',
      },
      closeCycle: { 'internal/pkgb/b.go': 'package pkgb\nimport "example.com/cyc/internal/pkga"\nfunc B() int { return pkga.A() }\n' },
      expectCycle: /\[boundaries:cycle\].*internal\/pkga -> internal\/pkgb -> internal\/pkga/,
    },
    {
      name: 'C/C++ header cycle src/a.h -> src/b.h -> src/a.h',
      roots: ['src'], extensions: ['.h', '.cpp'],
      seed: { 'src/a.h': '#include "b.h"\nint a(void);\n', 'src/b.h': 'int b(void);\n' },
      closeCycle: { 'src/b.h': '#include "a.h"\nint b(void);\n' },
      expectCycle: /\[boundaries:cycle\].*src\/a\.h -> src\/b\.h -> src\/a\.h/,
    },
  ];
  for (const tc of cycleCases) {
    withTempDir(repo => {
      initGitRepo(repo);
      writeFiles(repo, tc.seed);
      writeConfig(repo, makeBoundaryConfig(
        { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
        { roots: tc.roots, extensions: tc.extensions }
      ));
      commitAll(repo);
      assert.equal(runCheck(repo).ok, true, `${tc.name}: acyclic seed must pass`);

      writeFiles(repo, tc.closeCycle);
      const chk = runCheck(repo);
      assert.equal(chk.ok, false);
      assertErrors(chk.errors, [tc.expectCycle], [], tc.name);

      const stopOut = evaluateHookResult(
        JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }),
        { harness: 'claude', disableAutoEvolve: true }
      );
      assert.ok(stopOut.stdout.trim().length > 0, `${tc.name}: Stop hook must block cycle`);
      assert.match(JSON.parse(stopOut.stdout).reason, /\[boundaries:cycle\]/);
    });
  }

  // 2b. noCycles.ignoreTypeImports (default true vs explicit false) + Rust parent mod child 0-cycle
  withTempDir(repo => {
    writeFiles(repo, {
      'src/a.ts': "import type { B } from './b';\nexport type A = { b?: B };\n",
      'src/b.ts': "import type { A } from './a';\nexport type B = { a?: A };\n",
    });
    writeConfig(repo, makeBoundaryConfig({ mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } }));
    assert.equal(runCheck(repo).ok, true, 'default noCycles (ignoreTypeImports: true) must ignore type-only TS cycle');

    writeConfig(repo, makeBoundaryConfig({
      mode: 'error', noCycles: { enabled: true, ignoreTypeImports: false }, rules: [], baseline: { edges: {}, cycles: [] },
    }));
    const typeChk = runCheck(repo);
    assert.equal(typeChk.ok, false, 'explicit ignoreTypeImports: false must catch type-only TS cycle');
    assertErrors(typeChk.errors, [/\[boundaries:cycle\].*src\/a\.ts -> src\/b\.ts -> src\/a\.ts/], [], 'type-only cycle');
  });

  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/lib.rs': 'pub mod child;\npub struct Thing;\n',
      'src/child.rs': 'use crate::Thing;\npub fn make() -> Thing { Thing }\n',
    });
    writeConfig(repo, makeBoundaryConfig(
      { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
      { roots: ['src'], extensions: ['.rs'] }
    ));
    assert.equal(runCheck(repo).ok, true, 'Rust lib.rs mod child + child use crate::Thing must produce 0 cycles');
  });

  // 3. Ratchet lifecycle (legacy config without boundaries, reconcileBudgets, approveConfig, tightenConfig) + P1 debt
  assert.equal(parseRatchetConfig({ version: 1, roots: ['src'], extensions: ['.ts'], patterns: [] }).boundaries, undefined);

  const recCfg = parseRatchetConfig(makeBoundaryConfig({
    mode: 'error', noCycles: true,
    rules: [{ id: 'r1', from: 'src/core/**', deny: ['src/infra/**'] }],
    baseline: { edges: { r1: ['src/core/a.ts -> src/infra/old.ts', 'src/core/a.ts -> src/infra/gone.ts'] }, cycles: ['a -> b -> a'] },
  }));
  const recM = {
    currentMaxLines: {}, currentMaxFnLines: {}, patternResults: [],
    currentBoundaryEdges: { r1: ['src/core/a.ts -> src/infra/old.ts', 'src/core/a.ts -> src/infra/new.ts'] },
    currentBoundaryCycles: ['m -> n -> m'],
  };
  assert.deepEqual(reconcileBudgets(recCfg, recM, { mode: 'tighten' }).config.boundaries.baseline, {
    edges: { r1: ['src/core/a.ts -> src/infra/old.ts'] }, cycles: [],
  });
  assert.deepEqual(reconcileBudgets(recCfg, recM, { mode: 'update' }).config.boundaries.baseline, {
    edges: { r1: ['src/core/a.ts -> src/infra/new.ts', 'src/core/a.ts -> src/infra/old.ts'] }, cycles: ['m -> n -> m'],
  });

  withTempDir(repo => {
    writeFiles(repo, {
      'src/core/a.ts': "import { b } from '../infra/b';\nexport const a = b;\n",
      'src/infra/b.ts': "import { a } from '../core/a';\nexport const b = a;\n",
    });
    writeConfig(repo, makeBoundaryConfig({
      mode: 'error', noCycles: true,
      rules: [{ id: 'core-no-infra', from: 'src/core/**', deny: ['src/infra/**'] }],
      baseline: { edges: {}, cycles: [] },
    }));
    assert.equal(runCheck(repo).ok, false);
    approveConfig(repo);
    assert.equal(runCheck(repo).ok, true, 'approveConfig freezes legacy edge & cycle');

    const debt = analyzeDebt(repo);
    assert.ok(debt.tiers.P1.items.some(i => /boundar/i.test(`${i.kind ?? ''} ${i.ruleId ?? ''}`) && /src\/core\/a\.ts/.test(`${i.file ?? ''} ${i.target ?? ''}`)));
    assert.ok(debt.tiers.P1.items.some(i => /cycle/i.test(`${i.kind ?? ''} ${i.ruleId ?? ''} ${i.target ?? ''}`)));
    const formatted = formatDebtReport(debt).join('\n');
    assert.match(formatted, /P1 \[High ROI/);
    assert.match(formatted, /boundar/i);
    assert.match(formatted, /cycle/i);

    writeFiles(repo, { 'src/core/a.ts': 'export const a = 1;\n', 'src/infra/b.ts': 'export const b = 2;\n' });
    assert.deepEqual(tightenConfig(repo).config.boundaries.baseline, { edges: {}, cycles: [] });
  });

  // 4. Auto-init: layered repo auto-presets boundaries & freezes legacy edges; flat repo does NOT
  withTempDir(layered => {
    writeFiles(layered, {
      'tsconfig.json': '{}',
      'src/services/api.ts': 'export const api = () => 1;\n',
      'src/core/domain.ts': "import { api } from '../services/api';\nexport const run = () => api();\n",
    });
    const { config } = initConfig(layered);
    assert.equal(config.boundaries?.mode, 'error');
    assert.ok(config.boundaries.noCycles === true || config.boundaries.noCycles?.enabled === true);
    assert.ok((config.boundaries.rules?.length ?? 0) >= 1);
    assert.ok(Object.values(config.boundaries.baseline?.edges ?? {}).flat().some(e => e.includes('src/core/domain.ts -> src/services/api.ts')));
    assert.equal(runCheck(layered).ok, true);

    writeFiles(layered, { 'src/core/new_file.ts': "import { api } from '../services/api';\nvoid api;\n" });
    const nextRes = runCheck(layered);
    assert.equal(nextRes.ok, false);
    assertErrors(nextRes.errors, [/\[boundaries:/], [], 'auto-init blocks new violation');
  });

  withTempDir(flat => {
    writeFiles(flat, { 'tsconfig.json': '{}', 'src/index.ts': 'export const main = 1;\n', 'src/utils.ts': 'export const util = 2;\n' });
    assert.equal(initConfig(flat).config.boundaries, undefined, 'flat src/ repo must not inject boundaries');
  });
});

test('Contract 36: Polyglot deadExports & thinShim Conservative Matrix', () => {
  const cases = [
    {
      name: 'Python dead def, __all__ dead export & 1-line shim; exempts @app.route, __init__.py, scripts/, __main__ & local helpers',
      roots: ['src', 'scripts'], extensions: ['.py'],
      files: {
        'src/__init__.py': 'def pkg_public_api():\n    return 42\n',
        'scripts/tool.py': 'def cli_step():\n    return 1\n',
        'src/cli_entry.py': 'def helper():\n    return 1\nif __name__ == "__main__":\n    helper()\n',
        'src/helpers.py': 'def real_work(x, y):\n    return x + y\n',
        'src/worker.py': 'from .helpers import real_work\ndef unused_py_fn(x):\n    return x * 2\n' +
          'def _internal_step():\n    return 1\ndef used_locally():\n    return _internal_step()\n' +
          'def run_local():\n    return used_locally()\ndef shim_work(x, y):\n    return real_work(x, y)\n' +
          '@app.route("/health")\ndef health_handler():\n    return "ok"\n',
        'src/explicit_all.py': '__all__ = ["exported_ghost", "exported_live"]\ndef exported_ghost():\n    return 1\n' +
          'def exported_live():\n    return 2\ndef unlisted_helper():\n    return 3\n',
        'src/caller.py': 'from .worker import run_local, shim_work\nfrom .explicit_all import exported_live\n' +
          'from .helpers import real_work\ndef _entry():\n    return run_local() + shim_work(1, 2) + exported_live() + real_work(3, 4)\n',
      },
      expect: [
        /\[dead-exports\] src\/worker\.py:\d+ 'unused_py_fn'/,
        /\[dead-exports\] src\/explicit_all\.py:\d+ 'exported_ghost'/,
        /\[thin-shim\] src\/worker\.py:\d+ 'shim_work'/,
      ],
      forbid: [
        /health_handler/, /pkg_public_api/, /__init__\.py/, /unlisted_helper/, /exported_live/,
        /cli_step/, /scripts\/tool\.py/, /cli_entry\.py/, /helper/, /used_locally/, /_internal_step/,
      ],
    },
    {
      name: 'Rust dead/local-only pub fn, format!("{IDENT}") ref & shim; exempts FFI/test/lib.rs',
      roots: ['src'], extensions: ['.rs'],
      files: {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'src/core.rs': 'pub const API_URL: &str = "https://example.com";\npub fn real_compute(a: i32, b: i32) -> i32 { a + b }\n',
        'src/service.rs': 'use crate::core::real_compute;\nuse crate::core::*;\n' +
          'pub fn local_only_rust() -> i32 { 9 }\npub fn build_url() -> String { format!("{API_URL}/v1/{}", local_only_rust()) }\n' +
          'pub fn unused_rust_fn(x: i32) -> i32 { x + 1 }\npub fn shim_compute(a: i32, b: i32) -> i32 { real_compute(a, b) }\n' +
          '#[tauri::command]\npub fn tauri_cmd() -> i32 { 1 }\n#[no_mangle]\npub fn c_abi_hook() -> i32 { 2 }\n' +
          '#[cfg(test)]\nmod tests {\n  pub fn test_only_helper() -> i32 { 3 }\n}\n',
        'src/lib.rs': 'pub mod core;\npub mod service;\n' +
          'pub fn crate_root_api() -> i32 { let _ = service::build_url(); service::shim_compute(1, 2) + core::real_compute(3, 4) }\n',
      },
      expect: [
        /\[dead-exports\] src\/service\.rs:\d+ 'unused_rust_fn'/,
        /\[dead-exports\] src\/service\.rs:\d+ 'local_only_rust'.*drop 'pub'/,
        /\[thin-shim\] src\/service\.rs:\d+ 'shim_compute'/,
      ],
      forbid: [/API_URL/, /tauri_cmd/, /c_abi_hook/, /test_only_helper/, /crate_root_api/, /lib\.rs/],
    },
    {
      name: 'Go dead exported func & forwarding shim; exempts receiver methods, //export, main.go, cmd/',
      roots: ['.'], extensions: ['.go'],
      files: {
        'go.mod': 'module example.com/demo\n\ngo 1.22\n',
        'internal/core/core.go': 'package core\nfunc RealAdd(a int, b int) int { return a + b }\n',
        'internal/svc/svc.go': 'package svc\nimport "example.com/demo/internal/core"\nfunc UnusedGoFn(x int) int { return x + 1 }\n' +
          'func ShimAdd(a int, b int) int { return core.RealAdd(a, b) }\ntype Svc struct{}\nfunc (s *Svc) Foo() int { return 1 }\n' +
          '//export CgoCallback\nfunc CgoCallback() int { return 2 }\n',
        'main.go': 'package main\nimport ("example.com/demo/internal/core"; "example.com/demo/internal/svc")\n' +
          'func MainHelper() int { var _ svc.Svc; return svc.ShimAdd(1, 2) + core.RealAdd(3, 4) }\n',
        'cmd/tool/cli.go': 'package main\nfunc CmdEntry() int { return 7 }\n',
      },
      expect: [/\[dead-exports\] internal\/svc\/svc\.go:\d+ 'UnusedGoFn'/, /\[thin-shim\] internal\/svc\/svc\.go:\d+ 'ShimAdd'/],
      forbid: [/Foo/, /CgoCallback/, /MainHelper/, /main\.go/, /CmdEntry/, /cmd\/tool\/cli\.go/],
    },
  ];

  for (const tc of cases) {
    withTempDir(repo => {
      writeFiles(repo, tc.files);
      writeConfig(repo, makeBoundaryConfig(undefined, {
        engineGen: 20, roots: tc.roots, extensions: tc.extensions,
        deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
        thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
      }));
      const res = runCheck(repo);
      assert.equal(res.ok, false, `${tc.name}: expected violations, got ok=true`);
      assertErrors(res.errors, tc.expect, tc.forbid, tc.name);
    });
  }

  // Legacy gen-19 read-only compatibility: un-upgraded repos do not false-fail on .rs/.py symbols
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "legacy"\nversion = "0.1.0"\n',
      'src/old.rs': 'pub fn legacy_rs_dead() -> i32 { 1 }\n',
      'src/old.py': 'def legacy_py_dead():\n    return 1\n',
    });
    const base = {
      roots: ['src'], extensions: ['.rs', '.py'],
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
      thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
    };
    writeConfig(repo, makeBoundaryConfig(undefined, { ...base, engineGen: 19 }));
    assert.equal(runCheck(repo, { readOnly: true }).ok, true, 'gen-19 read-only scan must stay green');
    writeConfig(repo, makeBoundaryConfig(undefined, { ...base, engineGen: 20 }));
    const gen20 = runCheck(repo, { readOnly: true });
    assert.equal(gen20.ok, false, 'gen-20 scan must catch polyglot dead exports');
    assertErrors(gen20.errors, [/legacy_rs_dead/, /legacy_py_dead/], [], 'gen-20 polyglot gate');
  });
});

test('Contract 41: SCC Envelope Ratchet (Hydra-Proof Shrink/Split, Schema, Anti-Tamper, Gen 23 & re: raw)', async () => {
  // 1. Pure SCC primitive (public summarizeTarjanSccs boundary)
  const { summarizeTarjanSccs } = await import('../src/arch/scc.mjs');
  const adj = new Map([
    ['b/x.ts', ['b/y.ts', 'b/x.ts']],
    ['b/y.ts', ['b/x.ts']],
    ['a/1.ts', ['a/2.ts', 'a/3.ts']],
    ['a/2.ts', ['a/3.ts', 'a/1.ts']],
    ['a/3.ts', ['a/1.ts']],
    ['solo.ts', ['a/1.ts']],
  ]);
  const summaries = summarizeTarjanSccs(adj, {
    folderForNode: n => (n.includes('/') ? n.split('/')[0] : '.'),
    maxHubs: 2,
  });
  assert.deepEqual(summaries.map(s => s.nodes), [
    ['a/1.ts', 'a/2.ts', 'a/3.ts'],
    ['b/x.ts', 'b/y.ts'],
  ]);
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].size, 3);
  assert.equal(summaries[0].internalEdges, 5);
  assert.deepEqual(summaries[0].folders, ['a']);
  assert.deepEqual(summaries[0].hubs, [
    { node: 'a/1.ts', inDeg: 2, outDeg: 2 },
    { node: 'a/3.ts', inDeg: 2, outDeg: 1 },
  ]);
  assert.equal(summaries[1].size, 2);
  assert.equal(summaries[1].internalEdges, 2);

  // 2. Crash-Early schema validation for boundaries.baseline.sccs
  const badSccs = [
    ['non-array sccs', { sccs: {} }],
    ['non-object entry', { sccs: ['bad'] }],
    ['fewer than 3 nodes', { sccs: [{ nodes: ['src/a.ts', 'src/b.ts'], edges: 2 }] }],
    ['duplicate nodes', { sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/a.ts'], edges: 3 }] }],
    ['empty node string', { sccs: [{ nodes: ['src/a.ts', '', 'src/c.ts'], edges: 3 }] }],
    ['non-string node', { sccs: [{ nodes: ['src/a.ts', 42, 'src/c.ts'], edges: 3 }] }],
    ['edges < nodes.length', { sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: 2 }] }],
    ['non-integer edges', { sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: 3.5 }] }],
    ['string edges', { sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: '3' }] }],
  ];
  for (const [name, baseline] of badSccs) {
    assert.throws(
      () => parseRatchetConfig({ version: 1, boundaries: { mode: 'error', noCycles: true, baseline } }, name),
      err => err?.code === 'VALIDATION_ERROR',
      name
    );
  }
  assert.ok(parseRatchetConfig({
    version: 1,
    boundaries: {
      mode: 'error', noCycles: true,
      baseline: { edges: {}, cycles: [], sccs: [{ nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: 3 }] },
    },
  }));

  // 3. Hydra-proof 10-node SCC (> MAX_CYCLES_PER_SCC=8, truncated: true): shrink, auto-tighten, split & regression blocks
  const makeBiRing = (count, links) => {
    const outMap = new Map(Array.from({ length: count }, (_, i) => [i, new Set()]));
    for (const [u, v] of links) outMap.get(u).add(v);
    const files = {};
    for (let i = 0; i < count; i++) {
      const name = `n${String(i).padStart(2, '0')}`;
      const imps = [...outMap.get(i)].sort((a, b) => a - b).map(t => {
        const tn = `n${String(t).padStart(2, '0')}`;
        return `import { ${tn} } from './${tn}';`;
      });
      const refs = [...outMap.get(i)].sort((a, b) => a - b).map(t => `n${String(t).padStart(2, '0')}`);
      files[`src/${name}.ts`] = `${imps.join('\n')}${imps.length ? '\n' : ''}export const ${name} = [${refs.join(', ')}].length;\n`;
    }
    return files;
  };

  withTempDir(repo => {
    // 10-node bidirectional ring -> 20 directed edges, 10 edge-disjoint 2-cycles (>8 -> truncated: true)
    const ring10 = [];
    for (let i = 0; i < 10; i++) {
      ring10.push([i, (i + 1) % 10], [(i + 1) % 10, i]);
    }
    writeFiles(repo, makeBiRing(10, ring10));
    writeConfig(repo, makeBoundaryConfig(
      { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
      { extensions: ['.ts'] }
    ));

    const initial = runCheck(repo, { includeMeasurement: true });
    assert.equal(initial.ok, false);
    assert.equal(initial.measurement.boundarySccs.length, 1);
    assert.equal(initial.measurement.boundarySccs[0].size, 10);
    assert.equal(initial.measurement.boundarySccs[0].internalEdges, 20);
    assert.equal(initial.measurement.boundarySccs[0].truncated, true);
    assert.equal(initial.measurement.boundaryCycleDetails[0].sccSize, 10);
    assert.equal(initial.measurement.boundaryCycleDetails[0].sccTruncated, true);
    assert.ok(initial.measurement.boundaryCycleDetails[0].sccHub);

    const approved = approveConfig(repo);
    assert.equal(approved.config.boundaries.baseline.sccs.length, 1);
    assert.equal(approved.config.boundaries.baseline.sccs[0].nodes.length, 10);
    assert.equal(approved.config.boundaries.baseline.sccs[0].edges, 20);
    assert.equal(approved.config.boundaries.baseline.cycles.includes('src/n08.ts -> src/n09.ts -> src/n08.ts'), false);
    assert.equal(runCheck(repo).ok, true, 'approved 10-node SCC must pass');

    // Decouple n00 & n01 -> leaves 8-node SCC (n02..n09, 14 edges) and UNMASKS hidden cycle n08 <-> n09!
    const shrunk8 = [];
    for (let i = 2; i < 9; i++) shrunk8.push([i, i + 1], [i + 1, i]);
    writeFiles(repo, makeBiRing(10, shrunk8));

    const afterShrink = runCheck(repo, { includeMeasurement: true });
    assert.equal(afterShrink.ok, true, `shrinking SCC must not trigger Hydra false error, got:\n${afterShrink.errors.join('\n')}`);
    assert.ok(afterShrink.measurement.currentBoundaryCycles.includes('src/n08.ts -> src/n09.ts -> src/n08.ts'));
    assert.ok(afterShrink.tightenHints.some(h => h.includes('boundaries:scc 10n/20e shrank')));

    const autoChanges = [];
    const tightenedCount = maybeAutoTightenAfterPass(repo, afterShrink, { autoTighten: true }, autoChanges);
    assert.ok(tightenedCount > 0, 'auto-tighten must tighten shrunk SCC immediately');
    assert.ok(autoChanges.some(c => c.kind === 'boundariesScc'));
    const cfgAfterShrink = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(cfgAfterShrink.boundaries.baseline.sccs.length, 1);
    assert.equal(cfgAfterShrink.boundaries.baseline.sccs[0].nodes.length, 8);
    assert.equal(cfgAfterShrink.boundaries.baseline.sccs[0].edges, 14);
    assert.ok(cfgAfterShrink.boundaries.baseline.cycles.includes('src/n08.ts -> src/n09.ts -> src/n08.ts'));

    // Split n02..n09 by cutting n05 <-> n06 -> two 4-node SCCs (6 edges each, 12 <= 14)
    const split4x2 = shrunk8.filter(([u, v]) => !((u === 5 && v === 6) || (u === 6 && v === 5)));
    writeFiles(repo, makeBiRing(10, split4x2));
    const afterSplit = runCheck(repo);
    assert.equal(afterSplit.ok, true, `splitting SCC must pass, got:\n${afterSplit.errors.join('\n')}`);
    assert.ok(afterSplit.tightenHints.some(h => h.includes('boundaries:scc 8n/14e shrank')));
    const tightenedSplit = tightenConfig(repo);
    assert.equal(tightenedSplit.config.boundaries.baseline.sccs.length, 2);
    assert.deepEqual(tightenedSplit.config.boundaries.baseline.sccs.map(s => [s.nodes.length, s.edges]), [[4, 6], [4, 6]]);

    // Regression A: re-adding freed node n01 into first SCC MUST FAIL
    writeFiles(repo, makeBiRing(10, [...split4x2, [1, 2], [2, 1]]));
    const regExpand = runCheck(repo);
    assert.equal(regExpand.ok, false, 're-adding freed node to SCC must fail');
    assertErrors(regExpand.errors, [/\[boundaries:cycle\] SCC expanded \(\+1 node\(s\): src\/n01\.ts/], [], 're-add node');

    // Regression B: adding intra-SCC edge n02 -> n04 (7 > 6 internal edges) MUST FAIL
    writeFiles(repo, makeBiRing(10, [...split4x2, [2, 4]]));
    const regDense = runCheck(repo);
    assert.equal(regDense.ok, false, 'adding intra-SCC edge must fail');
    assertErrors(regDense.errors, [/\[boundaries:cycle\] SCC grew denser \(7 > baseline 6 internal edges/], [], 'denser SCC');

    // Regression C: merging two split SCCs back together (n05 <-> n06) MUST FAIL
    writeFiles(repo, makeBiRing(10, shrunk8));
    const regMerge = runCheck(repo);
    assert.equal(regMerge.ok, false, 'merging two split SCCs must fail');
    assertErrors(regMerge.errors, [/\[boundaries:cycle\] SCC expanded/], [], 'merge split SCCs');
  });

  // 4. Shrinking a 3-node SCC to a 2-node cycle drops baseline.sccs cleanly while preserving 2-node cycle
  withTempDir(repo => {
    writeFiles(repo, {
      'src/a.ts': "import { b } from './b';\nexport const a = b + 1;\n",
      'src/b.ts': "import { a } from './a';\nimport { c } from './c';\nexport const b = a + c;\n",
      'src/c.ts': "import { a } from './a';\nexport const c = a + 1;\n",
    });
    writeConfig(repo, makeBoundaryConfig(
      { mode: 'error', noCycles: true, rules: [], baseline: { edges: {}, cycles: [] } },
      { extensions: ['.ts'] }
    ));
    const approved = approveConfig(repo);
    assert.equal(approved.config.boundaries.baseline.sccs.length, 1);

    writeFiles(repo, {
      'src/b.ts': "import { a } from './a';\nexport const b = a + 1;\n",
      'src/c.ts': 'export const c = 1;\n',
    });
    const shrunkRes = runCheck(repo);
    assert.equal(shrunkRes.ok, true, `3-node -> 2-node shrink must pass, got:\n${shrunkRes.errors.join('\n')}`);
    assert.ok(shrunkRes.tightenHints.some(h => h.includes('boundaries:scc 3n/4e shrank')));

    const tightened = tightenConfig(repo);
    assert.equal(tightened.config.boundaries.baseline.sccs, undefined, 'empty sccs must be omitted from baseline');
    assert.deepEqual(tightened.config.boundaries.baseline.cycles, ['src/a.ts -> src/b.ts -> src/a.ts']);
    assert.equal(runCheck(repo).ok, true, '2-node cycle remains allowed after dropping baseline.sccs');

    writeFiles(repo, {
      'src/b.ts': "import { a } from './a';\nimport { c } from './c';\nexport const b = a + c;\n",
      'src/c.ts': "import { a } from './a';\nexport const c = a + 1;\n",
    });
    assert.equal(runCheck(repo).ok, false, 're-adding 3rd node after dropping baseline.sccs must fail');
  });

  // 5. classifyRatchetConfigEdit anti-tamper for boundaries.baseline.sccs
  const mkCfgStr = sccs => JSON.stringify({
    version: 1,
    boundaries: {
      mode: 'error', noCycles: true,
      baseline: { edges: {}, cycles: [], ...(sccs !== undefined ? { sccs } : {}) },
    },
  });
  const baseSix = [{ nodes: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'], edges: 10 }];
  const diffCases = [
    ['shrink nodes and edges allowed', baseSix, [{ nodes: ['a.ts', 'b.ts', 'c.ts'], edges: 4 }], true],
    ['split within edge budget allowed', baseSix, [
      { nodes: ['a.ts', 'b.ts', 'c.ts'], edges: 5 },
      { nodes: ['d.ts', 'e.ts', 'f.ts'], edges: 5 },
    ], true],
    ['removing sccs allowed', baseSix, undefined, true],
    ['adding sccs when absent blocked', undefined, [{ nodes: ['a.ts', 'b.ts', 'c.ts'], edges: 3 }], false],
    ['widening nodes blocked', baseSix, [{ nodes: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'], edges: 10 }], false],
    ['raising edges blocked', baseSix, [{ nodes: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'], edges: 11 }], false],
    ['split exceeding edge sum blocked', baseSix, [
      { nodes: ['a.ts', 'b.ts', 'c.ts'], edges: 6 },
      { nodes: ['d.ts', 'e.ts', 'f.ts'], edges: 5 },
    ], false],
    ['merging split sccs blocked', [
      { nodes: ['a.ts', 'b.ts', 'c.ts'], edges: 4 },
      { nodes: ['d.ts', 'e.ts', 'f.ts'], edges: 4 },
    ], [{ nodes: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'], edges: 8 }], false],
  ];
  for (const [name, oldSccs, newSccs, expectAllow] of diffCases) {
    const res = classifyRatchetConfigEdit(mkCfgStr(oldSccs), mkCfgStr(newSccs));
    assert.equal(res.allow, expectAllow, `${name}: expected allow=${expectAllow}, relaxations=${JSON.stringify(res.relaxations)}`);
  }

  // 6. engineGen 22 -> 23 auto-upgrade seeds baseline.sccs for clean 3+ node SCCs only (skips dirty SCCs)
  withTempDir(repo => {
    initGitRepo(repo);
    writeFiles(repo, {
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/b.ts': "import { c } from './c';\nexport const b = c;\n",
      'src/c.ts': "import { a } from './a';\nexport const c = a;\n",
      'src/x.ts': "import { y } from './y';\nexport const x = y;\n",
      'src/y.ts': "import { z } from './z';\nexport const y = z;\n",
      'src/z.ts': "import { x } from './x';\nexport const z = x;\n",
    });
    writeConfig(repo, makeBoundaryConfig({
      mode: 'error', noCycles: true, rules: [],
      baseline: {
        edges: {},
        cycles: ['src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts', 'src/x.ts -> src/y.ts -> src/z.ts -> src/x.ts'],
      },
    }, { engineGen: 22, extensions: ['.ts'] }));
    commitAll(repo);

    // Dirty one node in the x/y/z SCC so only clean a/b/c SCC should be seeded
    writeFiles(repo, { 'src/x.ts': "import { y } from './y';\nexport const x = y + 1;\n" });
    const evolved = maybeAutoEvolveRepo(repo);
    assert.equal(evolved.autoUpgraded, true);
    const upCfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
    assert.equal(upCfg.engineGen, CURRENT_ENGINE_GEN);
    assert.equal(CURRENT_ENGINE_GEN, 24);
    assert.deepEqual(upCfg.boundaries.baseline.sccs, [
      { nodes: ['src/a.ts', 'src/b.ts', 'src/c.ts'], edges: 3 },
    ]);
  });

  // 7. re: boundary pattern matches both edge.target AND edge.raw (direct + transitive)
  withTempDir(repo => {
    writeFiles(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@secret/*': ['src/secret/*'] } } }),
      'src/secret/vault.ts': 'export const vault = 1;\n',
      'src/mid/bridge.ts': "import { vault } from '@secret/vault';\nexport const bridge = vault;\n",
      'src/core/direct.ts': "import { vault } from '@secret/vault';\nexport const direct = vault;\n",
      'src/core/via.ts': "import { bridge } from '../mid/bridge';\nexport const via = bridge;\n",
    });
    writeConfig(repo, makeBoundaryConfig({
      mode: 'error', noCycles: false,
      rules: [
        { id: 're-raw', from: 'src/core/direct.ts', deny: ['re:^@secret/'] },
        { id: 're-target', from: 'src/core/direct.ts', deny: ['re:^src/secret/'] },
        { id: 're-trans-raw', from: 'src/core/via.ts', denyTransitive: ['re:^@secret/'] },
      ],
    }, { extensions: ['.ts'] }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:re-raw\] src\/core\/direct\.ts:1 -> src\/secret\/vault\.ts/,
      /\[boundaries:re-target\] src\/core\/direct\.ts:1 -> src\/secret\/vault\.ts/,
      /\[boundaries:re-trans-raw\] src\/core\/via\.ts:1 -> src\/mid\/bridge\.ts -> src\/secret\/vault\.ts \(transitive\)/,
    ], [], 're: raw + target matching');
  });
});

test('Contract 42: JS/TS and Rust resolvers never pollute ancestor directory caches', async () => {
  const { createProjectResolver, extractFileImports } = await import('../src/imports/index.mjs');

  // 1. JS/TS: subdirectory tsconfig must not pollute root dir cache on shared ProjectResolver
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'root-pkg', imports: { '#shared': './src/root-shared.ts' } }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/root/*'] } } }),
      'src/root/foo.ts': 'export const rootFoo = 1;\n',
      'src/root-shared.ts': 'export const shared = 1;\n',
      'web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } }),
      'web/src/foo.ts': 'export const webFoo = 2;\n',
      'web/app.ts': "import { webFoo } from '@app/foo';\nimport { shared } from '#shared';\nexport const x = [webFoo, shared];\n",
      'main.ts': "import { rootFoo } from '@app/foo';\nexport const y = rootFoo;\n",
    });
    const resolver = createProjectResolver(repo);
    const webEdges = extractFileImports(fs.readFileSync(path.join(repo, 'web/app.ts'), 'utf8'), 'web/app.ts', '.ts', resolver);
    const rootEdges = extractFileImports(fs.readFileSync(path.join(repo, 'main.ts'), 'utf8'), 'main.ts', '.ts', resolver);

    assert.ok(webEdges.some(e => e.raw === '@app/foo' && e.target === 'web/src/foo.ts'), `web edges: ${JSON.stringify(webEdges)}`);
    assert.ok(webEdges.some(e => e.raw === '#shared' && e.target === 'src/root-shared.ts'), `web #shared: ${JSON.stringify(webEdges)}`);
    assert.ok(rootEdges.some(e => e.raw === '@app/foo' && e.target === 'src/root/foo.ts'), `root edges: ${JSON.stringify(rootEdges)}`);
  });

  // 2. JS/TS reverse: single root tsconfig caches across nested subdirectories
  withTempDir(repo => {
    writeFiles(repo, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@core/*': ['src/core/*'] } } }),
      'src/core/util.ts': 'export const util = 1;\n',
      'src/a/b/one.ts': "import { util } from '@core/util';\nexport const one = util;\n",
      'src/a/two.ts': "import { util } from '@core/util';\nexport const two = util;\n",
    });
    const resolver = createProjectResolver(repo);
    const e1 = extractFileImports(fs.readFileSync(path.join(repo, 'src/a/b/one.ts'), 'utf8'), 'src/a/b/one.ts', '.ts', resolver);
    const e2 = extractFileImports(fs.readFileSync(path.join(repo, 'src/a/two.ts'), 'utf8'), 'src/a/two.ts', '.ts', resolver);

    assert.equal(e1[0]?.target, 'src/core/util.ts');
    assert.equal(e2[0]?.target, 'src/core/util.ts');
    assert.strictEqual(resolver.cache.jsTs.get('src/a/b'), resolver.cache.jsTs.get('src/a'));
  });

  // 3. Rust: fallback crate without Cargo.toml must not pollute ancestor or sibling directories
  withTempDir(repo => {
    writeFiles(repo, {
      'alpha/helper.rs': 'use crate::root_util;\n',
      'alpha/src/util.rs': 'pub fn a() {}\n',
      'alpha/src/main.rs': 'use crate::util;\n',
      'beta/src/util.rs': 'pub fn b() {}\n',
      'beta/src/main.rs': 'use crate::util;\n',
    });
    const resolver = createProjectResolver(repo);
    extractFileImports('use crate::root_util;\n', 'alpha/helper.rs', '.rs', resolver);
    const alphaEdges = extractFileImports('use crate::util;\n', 'alpha/src/main.rs', '.rs', resolver);
    const betaEdges = extractFileImports('use crate::util;\n', 'beta/src/main.rs', '.rs', resolver);

    assert.equal(alphaEdges[0]?.target, 'alpha/src/util.rs');
    assert.equal(betaEdges[0]?.target, 'beta/src/util.rs');
    assert.equal(resolver.cache.rust.has('.'), false, 'fallback crate must not pollute root cache');
  });

  // 4. Rust reverse: single Cargo.toml caches crate across nested subdirs
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/util.rs': 'pub fn u() {}\n',
      'src/a/b/mod.rs': 'use crate::util;\n',
      'src/a/c.rs': 'use crate::util;\n',
    });
    const resolver = createProjectResolver(repo);
    const e1 = extractFileImports('use crate::util;\n', 'src/a/b/mod.rs', '.rs', resolver);
    const e2 = extractFileImports('use crate::util;\n', 'src/a/c.rs', '.rs', resolver);

    assert.equal(e1[0]?.target, 'src/util.rs');
    assert.equal(e2[0]?.target, 'src/util.rs');
    assert.strictEqual(resolver.cache.rust.get('src/a/b'), resolver.cache.rust.get('src/a'));
  });
});
