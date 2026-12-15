import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  approveConfig, initConfig, parseRatchetConfig, runCheck, tightenConfig,
} from '../src/core.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-adv-'));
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

function assertErrors(errors, expect = [], forbid = [], label = '') {
  for (const re of expect) {
    assert.ok(errors.some(e => re.test(e)), `${label}: expected ${re}, got:\n${errors.join('\n')}`);
  }
  for (const re of forbid) {
    assert.ok(!errors.some(e => re.test(e)), `${label}: unexpected ${re}, got:\n${errors.join('\n')}`);
  }
}

function makeConfig(overrides = {}) {
  return {
    version: 1,
    engineGen: 21,
    roots: overrides.roots ?? ['src'],
    extensions: overrides.extensions ?? ['.ts', '.tsx', '.mjs', '.py', '.rs'],
    ignore: [],
    fileSize: { defaultMaxLines: 800, maxLines: {} },
    functionSize: { enabled: false, defaultMaxLines: 180, maxLines: {} },
    complexity: { enabled: false, defaultMaxScore: 40, maxScores: {} },
    patterns: [],
    thinShim: 'off',
    testIntegrity: false,
    antiGaming: { enabled: false },
    ...overrides,
  };
}

function preEdit(repo, toolName, args) {
  return JSON.parse(evaluatePreEditResult(JSON.stringify({
    cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: toolName, args },
  }), { harness: 'antigravity' }).stdout);
}

test('Contract 37: Rust Full-Recall Import Extraction (FN #1, #2, #3)', () => {
  // 1. FN #1: Inline qualified paths WITHOUT `use` (std::fs, crate::, super::) in runCheck & PreToolUse
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/infra/db.rs': 'pub fn open() {}\n',
      'src/core/pool.rs': 'pub fn get() {}\n',
      'src/core/sub.rs': [
        'pub fn run() {',
        '  let _ = std::fs::create_dir_all("/tmp/x");',
        '  crate::infra::db::open();',
        '  super::pool::get();',
        '  // std::fs::read("ignored");',
        '  let _s = "std::fs::read crate::infra::db::open()";',
        '}',
      ].join('\n'),
      'src/core/clean.rs': 'pub fn ok() {\n  /* std::fs::read("x"); */\n  let _s = "std::fs::read";\n}\n',
    });
    writeConfig(repo, makeConfig({
      extensions: ['.rs'],
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'no-fs', from: 'src/core/**', deny: ['std::fs'] },
          { id: 'no-infra', from: 'src/core/**', deny: ['src/infra/**'] },
          { id: 'no-pool', from: 'src/core/sub.rs', deny: ['src/core/pool.rs'] },
        ],
        baseline: { edges: {}, cycles: [] },
      },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false, 'inline qualified Rust paths must be caught');
    assertErrors(res.errors, [
      /\[boundaries:no-fs\] src\/core\/sub\.rs:2 -> std::fs/,
      /\[boundaries:no-infra\] src\/core\/sub\.rs:3 -> src\/infra\/db\.rs/,
      /\[boundaries:no-pool\] src\/core\/sub\.rs:4 -> src\/core\/pool\.rs/,
    ], [/clean\.rs/, /sub\.rs:[56]\b/], 'Rust FN #1');

    const cleanAbs = path.join(repo, 'src/core/clean.rs');
    const denyFs = preEdit(repo, 'edit_file', {
      Path: cleanAbs, Target: 'let _s = "std::fs::read";', Replacement: 'let _ = std::fs::create_dir_all("/tmp/y");',
    });
    assert.equal(denyFs.decision, 'deny');
    assert.match(denyFs.reason, /\[pre-edit:boundaries:no-fs\]/);

    const denyInfra = preEdit(repo, 'edit_file', {
      Path: cleanAbs, Target: 'let _s = "std::fs::read";', Replacement: 'crate::infra::db::open();',
    });
    assert.equal(denyInfra.decision, 'deny');
    assert.match(denyInfra.reason, /\[pre-edit:boundaries:no-infra\]/);
  });

  // 2. FN #2: `use super::Item;` and `use super::*;` resolve to parent `mod.rs` (not fake Item.rs / lib.rs)
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/adapters/mod.rs': 'pub mod child;\nuse self::child::use_parent;\npub struct AntigravityAdapter;\npub fn boot() { let _ = use_parent(); }\n',
      'src/adapters/child.rs': 'use super::AntigravityAdapter;\nuse super::*;\npub fn use_parent() -> AntigravityAdapter { AntigravityAdapter }\n',
    });
    writeConfig(repo, makeConfig({
      extensions: ['.rs'],
      boundaries: {
        mode: 'error',
        noCycles: true,
        rules: [{ id: 'child-no-parent', from: 'src/adapters/child.rs', deny: ['src/adapters/mod.rs'] }],
        baseline: { edges: {}, cycles: [] },
      },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:child-no-parent\] src\/adapters\/child\.rs:1 -> src\/adapters\/mod\.rs/,
      /\[boundaries:child-no-parent\] src\/adapters\/child\.rs:2 -> src\/adapters\/mod\.rs/,
      /\[boundaries:cycle\].*src\/adapters\/child\.rs -> src\/adapters\/mod\.rs -> src\/adapters\/child\.rs/,
    ], [/AntigravityAdapter\.rs/, /adapters\/lib\.rs/], 'Rust FN #2');
  });

  // 3. FN #3: Rust 2018 relative `pub use auth::*;` & `pub use picker::pick;` inside `mod.rs` resolve as internal
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/commands/auth.rs': 'pub fn login() {}\n',
      'src/commands/picker.rs': 'use super::mod_helper;\npub fn pick() { mod_helper(); }\n',
      'src/commands/mod.rs': 'pub mod auth;\npub mod picker;\npub use auth::*;\npub use picker::pick;\npub fn mod_helper() {}\n',
    });
    writeConfig(repo, makeConfig({
      extensions: ['.rs'],
      boundaries: {
        mode: 'error',
        noCycles: true,
        rules: [{ id: 'mod-no-reexport', from: 'src/commands/mod.rs', deny: ['src/commands/auth.rs', 'src/commands/picker.rs'] }],
        baseline: { edges: {}, cycles: [] },
      },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:mod-no-reexport\] src\/commands\/mod\.rs:3 -> src\/commands\/auth\.rs/,
      /\[boundaries:mod-no-reexport\] src\/commands\/mod\.rs:4 -> src\/commands\/picker\.rs/,
      /\[boundaries:cycle\].*src\/commands\/mod\.rs -> src\/commands\/picker\.rs -> src\/commands\/mod\.rs/,
    ], [], 'Rust FN #3');
  });
});

test('Contract 38: denyTransitive, encapsulate & Smarter Layered Auto-Init', () => {
  // 1. Crash Early schema validation for invalid denyTransitive & encapsulate
  const badConfigs = [
    ['denyTransitive non-array', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'src/**', denyTransitive: 'node:fs' }] } }],
    ['denyTransitive bad re:', { version: 1, boundaries: { rules: [{ id: 'r1', from: 'src/**', denyTransitive: ['re:[bad'] }] } }],
    ['encapsulate non-array', { version: 1, boundaries: { encapsulate: 'src/features/*' } }],
    ['encapsulate empty dirs', { version: 1, boundaries: { encapsulate: [{ dirs: '' }] } }],
    ['encapsulate dup id', { version: 1, boundaries: { encapsulate: [{ id: 'e1', dirs: 'a/*' }, { id: 'e1', dirs: 'b/*' }] } }],
    ['encapsulate non-array public', { version: 1, boundaries: { encapsulate: [{ dirs: 'a/*', public: 'index.ts' }] } }],
    ['encapsulate invalid mode', { version: 1, boundaries: { encapsulate: [{ dirs: 'a/*', mode: 'fatal' }] } }],
  ];
  for (const [name, raw] of badConfigs) {
    assert.throws(() => parseRatchetConfig(raw, name), err => err?.code === 'VALIDATION_ERROR', name);
  }
  assert.ok(parseRatchetConfig({
    version: 1,
    boundaries: {
      mode: 'error',
      rules: [{ id: 'tr-only', from: 'components/**', denyTransitive: ['node:fs'] }],
      encapsulate: [{ id: 'feat-lock', dirs: ['src/features/*'], public: ['index.*'] }],
    },
  }));

  // 2. denyTransitive: 2-hop chain caught, frozen as `from ~~> target`, tightened on clean, 1-hop denied in PreToolUse
  withTempDir(repo => {
    writeFiles(repo, {
      'lib/helper.ts': "import fs from 'node:fs';\nexport const read = () => fs;\n",
      'components/Page.tsx': "import { read } from '../lib/helper';\nexport const Page = () => read();\n",
    });
    writeConfig(repo, makeConfig({
      roots: ['components', 'lib'], extensions: ['.ts', '.tsx'],
      boundaries: {
        mode: 'error',
        rules: [{ id: 'ui-no-fs', from: 'components/**', denyTransitive: ['node:fs'] }],
        baseline: { edges: {}, cycles: [] },
      },
    }));

    const first = runCheck(repo);
    assert.equal(first.ok, false);
    assertErrors(first.errors, [
      /\[boundaries:ui-no-fs\] components\/Page\.tsx:1 -> lib\/helper\.ts -> node:fs \(transitive\)/,
    ], [], 'denyTransitive');

    const approved = approveConfig(repo);
    assert.deepEqual(approved.config.boundaries.baseline.edges['ui-no-fs'], ['components/Page.tsx ~~> node:fs']);
    assert.equal(runCheck(repo).ok, true, 'frozen transitive edge passes');

    const directPre = preEdit(repo, 'write_file', {
      Path: path.join(repo, 'components/Direct.tsx'),
      Content: "import fs from 'node:fs';\nexport const Direct = () => fs;\n",
    });
    assert.equal(directPre.decision, 'deny');
    assert.match(directPre.reason, /\[pre-edit:boundaries:ui-no-fs\]/);

    writeFiles(repo, { 'lib/helper.ts': 'export const read = () => 1;\n' });
    assert.deepEqual(tightenConfig(repo).config.boundaries.baseline.edges, {});
  });

  // 3. encapsulate: allows public facades & intra-module imports, blocks cross-module deep imports (TS & Python)
  withTempDir(repo => {
    writeFiles(repo, {
      'src/features/auth/index.ts': "export { db } from './internal/db';\n",
      'src/features/auth/internal/db.ts': 'export const db = 1;\n',
      'src/features/auth/a.ts': "import { db } from './internal/db';\nexport const a = db;\n",
      'src/features/billing/ok.ts': "import { db } from '../auth/index';\nexport const ok = db;\n",
      'src/features/billing/pay.ts': "import { db } from '../auth/internal/db';\nexport const pay = db;\n",
      'pypkg/core/__init__.py': 'from ._private import secret\n',
      'pypkg/core/_private.py': 'secret = 42\n',
      'pypkg/services/ok_svc.py': 'from ..core import secret\nx = secret\n',
      'pypkg/services/s.py': 'from ..core._private import secret\nx = secret\n',
    });
    writeConfig(repo, makeConfig({
      roots: ['src', 'pypkg'], extensions: ['.ts', '.py'],
      boundaries: {
        mode: 'error',
        encapsulate: [{ id: 'mod-facade', dirs: ['src/features/*', 'pypkg/*'] }],
        baseline: { edges: {}, cycles: [] },
      },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:mod-facade\] src\/features\/billing\/pay\.ts:1 -> src\/features\/auth\/internal\/db\.ts/,
      /\[boundaries:mod-facade\] pypkg\/services\/s\.py:1 -> pypkg\/core\/_private\.py/,
    ], [/features\/auth\/a\.ts/, /features\/billing\/ok\.ts/, /services\/ok_svc\.py/], 'encapsulate');

    const denyTs = preEdit(repo, 'write_file', {
      Path: path.join(repo, 'src/features/billing/deep.ts'),
      Content: "import { db } from '../auth/internal/db';\nvoid db;\n",
    });
    assert.equal(denyTs.decision, 'deny');
    assert.match(denyTs.reason, /\[pre-edit:boundaries:mod-facade\]/);

    const denyPy = preEdit(repo, 'write_file', {
      Path: path.join(repo, 'pypkg/services/deep.py'),
      Content: 'from ..core._private import secret\nprint(secret)\n',
    });
    assert.equal(denyPy.decision, 'deny');
    assert.match(denyPy.reason, /\[pre-edit:boundaries:mod-facade\]/);
  });

  // 4. Smarter initConfig auto-preset: Next.js (lib+app+components) & Rust workspace (crates/demo/src/{core,commands})
  const initCases = [
    {
      name: 'Next.js lib + app + components',
      files: {
        'tsconfig.json': '{}',
        'components/Btn.tsx': 'export const Btn = () => null;\n',
        'app/page.tsx': 'export const Page = () => null;\n',
        'lib/legacy.ts': "import { Btn } from '../components/Btn';\nexport const x = Btn;\n",
      },
      expectedFrozen: 'lib/legacy.ts -> components/Btn.tsx',
      newViolation: { 'lib/bad.ts': "import { Page } from '../app/page';\nvoid Page;\n" },
    },
    {
      name: 'Rust workspace crates/demo/src/{core,commands}',
      files: {
        'Cargo.toml': '[workspace]\nmembers = ["crates/demo"]\n',
        'crates/demo/Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'crates/demo/src/commands/cmd.rs': 'pub fn run() {}\n',
        'crates/demo/src/core/legacy.rs': 'use crate::commands::cmd::run;\npub fn f() { run(); }\n',
      },
      expectedFrozen: 'crates/demo/src/core/legacy.rs -> crates/demo/src/commands/cmd.rs',
      newViolation: { 'crates/demo/src/core/bad.rs': 'use crate::commands::cmd::run;\nfn g() { run(); }\n' },
    },
  ];
  for (const tc of initCases) {
    withTempDir(repo => {
      writeFiles(repo, tc.files);
      const { config } = initConfig(repo);
      assert.equal(config.boundaries?.mode, 'error', `${tc.name}: expected boundaries preset`);
      assert.ok((config.boundaries.rules?.length ?? 0) >= 1, `${tc.name}: expected rules`);
      const frozen = Object.values(config.boundaries.baseline?.edges ?? {}).flat();
      assert.ok(frozen.some(e => e.includes(tc.expectedFrozen)), `${tc.name}: expected frozen ${tc.expectedFrozen}, got ${frozen}`);
      assert.equal(runCheck(repo).ok, true, `${tc.name}: initial runCheck must pass`);

      writeFiles(repo, tc.newViolation);
      const next = runCheck(repo);
      assert.equal(next.ok, false, `${tc.name}: new violation must fail`);
      assertErrors(next.errors, [/\[boundaries:/], [], tc.name);
    });
  }

  withTempDir(flat => {
    writeFiles(flat, { 'tsconfig.json': '{}', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    assert.equal(initConfig(flat).config.boundaries, undefined, 'flat src/ repo must not inject boundaries');
  });

  // 5. Cut #1: flat-root bare filenames (`content.js`, `content-*.js`) match internal root files + external `highlight.js` + config-warn
  withTempDir(repo => {
    writeFiles(repo, {
      'content.js': 'export const content = 1;\n',
      'content-panel.js': 'export const panel = 2;\n',
      'other.js': 'export const other = 3;\n',
      'config.json': '{"ok":true}\n',
      'helper.js': "import { content } from './content.js';\nexport const h = content;\n",
      'popup.js': "import { content } from './content.js';\nimport { panel } from './content-panel.js';\nimport hljs from 'highlight.js';\nvoid [content, panel, hljs];\n",
      'alerts.js': "import { h } from './helper.js';\nimport { other } from './other.js';\nvoid [h, other];\n",
    });
    writeConfig(repo, makeConfig({
      roots: ['.'], extensions: ['.js'],
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'no-content', from: ['popup*.js'], deny: ['content.js', 'content-*.js'] },
          { id: 'no-hljs', from: ['popup.js'], deny: ['highlight.js'] },
          { id: 'allow-root', from: ['alerts.js'], allow: ['helper.js'] },
          { id: 'tr-root', from: ['alerts.js'], denyTransitive: ['content.js'] },
          { id: 'bare-json', from: ['popup.js'], deny: ['config.json'] },
        ],
        baseline: { edges: {}, cycles: [] },
      },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:no-content\] popup\.js:1 -> content\.js/,
      /\[boundaries:no-content\] popup\.js:2 -> content-panel\.js/,
      /\[boundaries:no-hljs\] popup\.js:3 -> highlight\.js/,
      /\[boundaries:allow-root\] alerts\.js:2 -> other\.js/,
      /\[boundaries:tr-root\] alerts\.js:1 -> helper\.js -> content\.js \(transitive\)/,
    ], [/\[boundaries:allow-root\] alerts\.js:1 -> helper\.js/], 'flat-root bare targets');
    assertErrors(res.warnings, [/\[boundaries:config-warn\].*bare-json.*config\.json/], [], 'bare root non-code config-warn');

    const pre = preEdit(repo, 'write_file', { Path: path.join(repo, 'popup-new.js'), Content: "import './content.js';\n" });
    assert.equal(pre.decision, 'deny');
    assert.match(pre.reason, /\[pre-edit:boundaries:no-content\]/);
  });
});

test('Contract 39: Lightweight Import-Graph JS/TS deadExports (#6-Lite)', () => {
  // 1. Barrel re-exports, same-name collisions, package.json exports, namespace & star re-exports (engineGen: 21)
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'demo-pkg', exports: { '.': './src/public-entry.mjs' } }),
      'src/public-entry.mjs': 'export function pkgPublicApi() { return 1; }\n',
      'src/impl.ts': 'export function usedHelper() { return 1; }\nexport function unusedHelper() { return 2; }\n',
      'src/barrel.ts': "export { usedHelper, unusedHelper } from './impl';\n",
      'src/star-src.ts': 'export function starLive() { return 3; }\nexport function starDead() { return 4; }\n',
      'src/star-barrel.ts': "export * from './star-src';\n",
      'src/ns-mod.ts': 'export function nsUsed() { return 5; }\n',
      'src/collide-a.ts': 'export const Example = 42;\n',
      'src/collide-b.ts': 'const Example = "unrelated";\nexport function useLocal() { return Example; }\n',
      'src/app.ts': [
        "import { usedHelper } from './barrel';",
        "import { starLive } from './star-barrel';",
        "import * as ns from './ns-mod';",
        "import { useLocal } from './collide-b';",
        'void usedHelper(); void starLive(); void ns.nsUsed(); void useLocal();',
      ].join('\n'),
    });
    writeConfig(repo, makeConfig({
      engineGen: 21,
      roots: ['src'],
      extensions: ['.ts', '.mjs'],
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[dead-exports\] src\/(?:barrel|impl)\.ts:\d+ 'unusedHelper'/,
      /\[dead-exports\] src\/collide-a\.ts:\d+ 'Example'/,
      /\[dead-exports\] src\/star-src\.ts:\d+ 'starDead'/,
    ], [/\bpkgPublicApi\b/, /\busedHelper\b/, /\bstarLive\b/, /\bnsUsed\b/, /\buseLocal\b/], 'import-graph deadExports');
  });

  // 2. Legacy engineGen: 20 read-only compatibility: un-upgraded repo stays green until gen-21
  withTempDir(repo => {
    writeFiles(repo, {
      'src/impl.ts': 'export function unusedBarrel() { return 1; }\n',
      'src/barrel.ts': "export { unusedBarrel } from './impl';\n",
      'src/a.ts': 'export const Example = 1;\n',
      'src/b.ts': 'const Example = 2;\nvoid Example;\n',
    });
    const base = {
      roots: ['src'],
      extensions: ['.ts'],
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
    };
    writeConfig(repo, makeConfig({ ...base, engineGen: 20 }));
    assert.equal(runCheck(repo, { readOnly: true }).ok, true, 'gen-20 read-only scan must stay green');

    writeConfig(repo, makeConfig({ ...base, engineGen: 21 }));
    const gen21 = runCheck(repo, { readOnly: true });
    assert.equal(gen21.ok, false, 'gen-21 scan must catch barrel & collision dead exports');
    assertErrors(gen21.errors, [/unusedBarrel/, /Example/], [], 'gen-21 gate');
  });

  // 3. Vite ssrLoadModule('/src/mod.ts') & root-relative import('/mod.js') in test keep exports testOnly (not hard dead)
  withTempDir(repo => {
    writeFiles(repo, {
      'src/mod.ts': 'export function ssrHelper() { return 1; }\nexport function trulyDead() { return 2; }\n',
      'mod.js': 'export function rootHelper() { return 3; }\n',
      'src/mod.test.mjs': "const m = await server.ssrLoadModule('/src/mod.ts');\n" +
        "const r = await import('/mod.js');\nvoid m.ssrHelper(); void r.rootHelper();\n",
    });
    writeConfig(repo, makeConfig({
      engineGen: 21, roots: ['.'], extensions: ['.ts', '.js', '.mjs'],
      deadExports: { enabled: true, mode: 'strict', testOnlyMode: 'warn', ignore: [], baseline: {} },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [/\[dead-exports\] src\/mod\.ts:\d+ 'trulyDead'/], [/\bssrHelper\b/, /\brootHelper\b/], 'ssrLoadModule');
    assertErrors(res.warnings, [/\[test-only-export\].*'ssrHelper'/, /\[test-only-export\].*'rootHelper'/], [], 'ssrLoadModule testOnly');
  });

  // 4. Manifest-driven dynamic import(expr) keeps manifest-referenced plugin installer alive (0 FP)
  withTempDir(repo => {
    writeFiles(repo, {
      'plugin.js': 'export function installPlugin() { return 1; }\nexport function unusedPluginFn() { return 2; }\n',
      'manifest.js': 'export const MODULES = [{ file: "plugin.js", installer: "installPlugin" }];\n',
      'loader.js': 'import { MODULES } from "./manifest.js";\nfor (const item of MODULES) { const m = await import(`./${item.file}`); m[item.installer](); }\n',
    });
    writeConfig(repo, makeConfig({
      engineGen: 21, roots: ['.'], extensions: ['.js'],
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [/\[dead-exports\] plugin\.js:\d+ 'unusedPluginFn'/], [/\binstallPlugin\b/, /\bMODULES\b/], 'manifest dynamic import');
  });

  // 5. Locally-used TS companion types/interfaces (TS4023) & monorepo contracts / public workspace / bin entries
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'mono-root', private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/contracts/package.json': JSON.stringify({
        name: '@mono/contracts', private: true, exports: { '.': './src/index.ts' },
      }),
      'packages/contracts/src/index.ts': "export * from './pack.ts';\n",
      'packages/contracts/src/pack.ts': 'export interface ExternalSpiContract { id: string }\nexport const ExternalSchema = { ok: true };\n',
      'packages/public-sdk/package.json': JSON.stringify({
        name: '@mono/public-sdk', exports: { '.': './dist/entry.js' },
      }),
      'packages/public-sdk/src/entry.ts': 'export function publishedApi() { return 1; }\n',
      'packages/engine/package.json': JSON.stringify({
        name: '@mono/engine', private: true, exports: { '.': './src/index.ts' },
      }),
      'packages/engine/src/index.ts': "export * from './runner.ts';\n",
      'packages/engine/src/runner.ts': [
        'export interface RunOptions { dryRun: boolean }',
        'export type RunResult = { ok: boolean };',
        'export type ForgottenDeadType = { neverUsed: true };',
        'type AliasOpt = string;',
        'export type { AliasOpt };',
        'export function localOnlyRuntime(x: AliasOpt) { return x; }',
        'export function runEngine(opts: RunOptions): RunResult { return { ok: Boolean(localOnlyRuntime(String(opts.dryRun))) }; }',
      ].join('\n'),
      'apps/cli/package.json': JSON.stringify({ name: '@mono/cli', private: true, bin: { mono: './src/main.ts' } }),
      'apps/cli/src/main.ts': "import { runEngine } from '@mono/engine';\nexport function cliMain() { return runEngine({ dryRun: true }); }\n",
      'apps/web/package.json': JSON.stringify({ name: '@mono/web', private: true }),
      'apps/web/src/dead-ui.ts': 'export function unusedLabel() { return "x"; }\n',
    });
    writeConfig(repo, makeConfig({
      engineGen: 22,
      roots: ['packages', 'apps'],
      extensions: ['.ts'],
      deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(
      res.errors,
      [
        /\[dead-exports\] packages\/engine\/src\/runner\.ts:\d+ 'ForgottenDeadType'/,
        /\[dead-exports\] packages\/engine\/src\/runner\.ts:\d+ 'localOnlyRuntime'/,
        /\[dead-exports\] apps\/web\/src\/dead-ui\.ts:\d+ 'unusedLabel'/,
      ],
      [
        /\bExternalSpiContract\b/,
        /\bExternalSchema\b/,
        /\bpublishedApi\b/,
        /\bRunOptions\b/,
        /\bRunResult\b/,
        /\bAliasOpt\b/,
        /\brunEngine\b/,
        /\bcliMain\b/,
      ],
      'TS companion types & monorepo contracts/workspace entries'
    );
  });

  // 6. Test-double fail-loud stubs in *.test.ts must not false-trigger placeholder (while TODO/prod stubs still block)
  withTempDir(repo => {
    writeFiles(repo, {
      'src/prod.ts': 'export function bad() { throw new Error("stub impl"); }\n',
      'src/service.test.ts': [
        'function unusedStubMethod() { throw new Error("Unused method in telemetry stub"); }',
        'function lazyTest() { throw new Error("TODO: finish assertion"); }',
        'void unusedStubMethod; void lazyTest;',
      ].join('\n'),
    });
    writeConfig(repo, makeConfig({
      engineGen: 22,
      roots: ['src'],
      extensions: ['.ts'],
      placeholder: { enabled: true, exclude: [], baseline: {} },
    }));
    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(
      res.errors,
      [/\[placeholder\] src\/prod\.ts: 1 > baseline 0 \(L1 /, /\[placeholder\] src\/service\.test\.ts: 1 > baseline 0 \(L2 /],
      [/unusedStubMethod|telemetry stub/],
      'test-double stub vs real TODO placeholder'
    );
  });
});

test('Contract 40: Rust Workspace [lib] name & #[path] Parent super:: Resolution', () => {
  // 1. Cargo workspace [lib] name (plus custom [lib] path & [[bin]] isolation): use + inline resolve as internal
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/foo-core/Cargo.toml': [
        '[package]',
        'name = "foo-core"',
        'version = "0.1.0"',
        '',
        '[lib]',
        'name = "foo_lib"',
        '',
        '[[bin]]',
        'name = "foo-cli"',
        'path = "bin/cli.rs"',
      ].join('\n'),
      'crates/foo-core/src/lib.rs': 'pub mod mod_a;\npub mod mod_b;\n',
      'crates/foo-core/src/mod_a.rs': 'pub const X: i32 = 1;\n',
      'crates/foo-core/src/mod_b.rs': 'pub fn run() {}\n',
      'crates/bar-core/Cargo.toml': [
        '[package]',
        'name = "bar-core"',
        'version = "0.1.0"',
        '',
        '[lib]',
        'name = "bar-lib"',
        'path = "custom/entry.rs"',
      ].join('\n'),
      'crates/bar-core/custom/entry.rs': 'pub mod sub;\npub struct BarRoot;\n',
      'crates/bar-core/custom/sub.rs': 'pub fn call() {}\n',
      'crates/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
      'crates/app/src/main.rs': [
        'use foo_lib::mod_a::X;',
        'use foo_core::mod_a::X as Y;',
        'use bar_lib::sub::call;',
        'use bar_lib::BarRoot;',
        'pub fn entry() {',
        '  let _ = (X, Y);',
        '  foo_lib::mod_b::run();',
        '  bar_lib::sub::call();',
        '  call();',
        '  let _ = foo_cli::ignored();',
        '}',
      ].join('\n'),
      'crates/app/src/clean.rs': 'pub fn ok() { let _s = "foo_lib::mod_b::run()"; }\n',
    });
    writeConfig(repo, makeConfig({
      roots: ['crates'],
      extensions: ['.rs'],
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'app-no-foo', from: 'crates/app/**', deny: ['crates/foo-core/**'] },
          { id: 'app-no-bar', from: 'crates/app/**', deny: ['crates/bar-core/**'] },
        ],
        baseline: { edges: {}, cycles: [] },
      },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false, 'workspace [lib] name imports must resolve internally and fail deny rule');
    assertErrors(res.errors, [
      /\[boundaries:app-no-foo\] crates\/app\/src\/main\.rs:1 -> crates\/foo-core\/src\/mod_a\.rs/,
      /\[boundaries:app-no-foo\] crates\/app\/src\/main\.rs:2 -> crates\/foo-core\/src\/mod_a\.rs/,
      /\[boundaries:app-no-bar\] crates\/app\/src\/main\.rs:3 -> crates\/bar-core\/custom\/sub\.rs/,
      /\[boundaries:app-no-bar\] crates\/app\/src\/main\.rs:4 -> crates\/bar-core\/custom\/entry\.rs/,
      /\[boundaries:app-no-foo\] crates\/app\/src\/main\.rs:7 -> crates\/foo-core\/src\/mod_b\.rs/,
      /\[boundaries:app-no-bar\] crates\/app\/src\/main\.rs:8 -> crates\/bar-core\/custom\/sub\.rs/,
    ], [/clean\.rs/, /main\.rs:10\b/], 'Rust workspace [lib] name');

    const cleanAbs = path.join(repo, 'crates/app/src/clean.rs');
    const preDeny = preEdit(repo, 'edit_file', {
      Path: cleanAbs,
      Target: 'let _s = "foo_lib::mod_b::run()";',
      Replacement: 'foo_lib::mod_b::run();',
    });
    assert.equal(preDeny.decision, 'deny');
    assert.match(preDeny.reason, /\[pre-edit:boundaries:app-no-foo\]/);
  });

  // 2. Sibling #[path = "..."] mod sub; parent-module super:: resolution (local item, sibling #[path] mod, super::super::, #[cfg(test)], chained #[path])
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/lib.rs': 'pub mod cdp;\n',
      'src/cdp/aaa_comments.rs': [
        '// #[path = "managed_process.rs"]',
        '// mod fake;',
        'pub const DOC: &str = r#"',
        '#[path = "managed_process.rs"]',
        'mod fake;',
        '"#;',
      ].join('\n'),
      'src/cdp/mod.rs': 'pub mod aaa_comments;\npub mod managed_cdp;\npub mod types;\npub fn cdp_root_fn() {}\n',
      'src/cdp/types.rs': 'pub struct Err;\npub fn relay_err() -> Err { Err }\n',
      'src/cdp/managed_cdp/regular_sub.rs': 'pub fn sub_fn() {}\n',
      'src/cdp/managed_cdp.rs': [
        '#[path = "managed_process.rs"]',
        'mod process;',
        '#[path = "team_bots.rs"]',
        'pub(crate) mod bots;',
        'mod regular_sub;',
        'pub struct LocalItem;',
        'pub fn local_helper() {}',
        '#[cfg(test)]',
        '#[path = "managed_cdp_tests.rs"]',
        'mod tests;',
      ].join('\n'),
      'src/cdp/team_bots.rs': 'pub fn validate_teammate() {}\n',
      'src/cdp/managed_process.rs': [
        '#[path = "managed_worker.rs"] mod worker;',
        'use super::LocalItem;',
        'use super::local_helper;',
        'use super::bots::validate_teammate;',
        'use super::regular_sub::sub_fn;',
        'use super::super::types::Err;',
        'pub fn run() -> Err {',
        '  let _ = LocalItem;',
        '  local_helper();',
        '  validate_teammate();',
        '  sub_fn();',
        '  super::bots::validate_teammate();',
        '  super::super::types::relay_err()',
        '}',
      ].join('\n'),
      'src/cdp/managed_worker.rs': [
        'use super::*;',
        'use super::super::LocalItem;',
        'use super::super::bots::validate_teammate;',
        'use super::super::super::types::Err;',
        'pub fn work() -> Err { let _ = LocalItem; validate_teammate(); Err }',
      ].join('\n'),
      'src/cdp/managed_cdp_tests.rs': [
        'use super::LocalItem;',
        'use super::bots::validate_teammate;',
        'use super::super::types::Err;',
        'pub fn check() -> Err { let _ = LocalItem; validate_teammate(); Err }',
      ].join('\n'),
    });
    writeConfig(repo, makeConfig({
      extensions: ['.rs'],
      boundaries: {
        mode: 'error',
        includeTests: true,
        noCycles: true,
        rules: [
          {
            id: 'proc-targets',
            from: ['src/cdp/managed_process.rs', 'src/cdp/managed_worker.rs', 'src/cdp/managed_cdp_tests.rs'],
            deny: [
              'src/cdp/managed_cdp.rs',
              'src/cdp/managed_process.rs',
              'src/cdp/team_bots.rs',
              'src/cdp/managed_cdp/regular_sub.rs',
              'src/cdp/types.rs',
              'src/cdp/mod.rs',
              'src/cdp/aaa_comments.rs',
              'src/cdp/bots.rs',
              'src/types.rs',
            ],
          },
        ],
        baseline: { edges: {}, cycles: [] },
      },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assertErrors(res.errors, [
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:2 -> src\/cdp\/managed_cdp\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:3 -> src\/cdp\/managed_cdp\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:4 -> src\/cdp\/team_bots\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:5 -> src\/cdp\/managed_cdp\/regular_sub\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:6 -> src\/cdp\/types\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:12 -> src\/cdp\/team_bots\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_process\.rs:13 -> src\/cdp\/types\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_worker\.rs:1 -> src\/cdp\/managed_process\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_worker\.rs:2 -> src\/cdp\/managed_cdp\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_worker\.rs:3 -> src\/cdp\/team_bots\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_worker\.rs:4 -> src\/cdp\/types\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_cdp_tests\.rs:1 -> src\/cdp\/managed_cdp\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_cdp_tests\.rs:2 -> src\/cdp\/team_bots\.rs/,
      /\[boundaries:proc-targets\] src\/cdp\/managed_cdp_tests\.rs:3 -> src\/cdp\/types\.rs/,
    ], [
      /src\/cdp\/mod\.rs/,
      /src\/cdp\/aaa_comments\.rs/,
      /src\/cdp\/bots\.rs/,
      /src\/types\.rs/,
      /LocalItem\.rs/,
      /\[boundaries:cycle\]/,
    ], 'Rust #[path] parent super:: resolution');
  });
});
