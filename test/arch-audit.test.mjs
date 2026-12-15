import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  approveConfig, parseRatchetConfig, runCheck, tightenConfig,
} from '../src/core.mjs';
import { analyzeArchitecture, formatArchitectureReport } from '../src/arch/index.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { evaluatePreEditResult } from '../src/hooks/pre-edit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'code-ratchet.mjs');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-arch-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function writeConfig(root, cfg) {
  fs.writeFileSync(path.join(root, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
}

function gitInitAndCommit(root, trackedPaths = ['.']) {
  execSync('git init -q', { cwd: root });
  for (const p of trackedPaths) execFileSync('git', ['add', p], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: root });
}

function makeBaseConfig(overrides = {}) {
  return {
    version: 1,
    engineGen: 21,
    roots: overrides.roots ?? ['app', 'components', 'lib', 'scripts'],
    extensions: overrides.extensions ?? ['.ts', '.tsx', '.mjs', '.js', '.py'],
    ignore: [],
    fileSize: { defaultMaxLines: 800, maxLines: {} },
    functionSize: { enabled: false, defaultMaxLines: 180, maxLines: {} },
    complexity: { enabled: false, defaultMaxScore: 40, maxScores: {} },
    patterns: [],
    thinShim: 'off',
    deadExports: { enabled: false },
    duplicateCode: 'off',
    testIntegrity: false,
    hardcoding: 'off',
    docSync: 'off',
    syncIo: 'off',
    antiGaming: { enabled: false },
    ...overrides,
  };
}

function preEdit(repo, toolName, args) {
  return JSON.parse(evaluatePreEditResult(JSON.stringify({
    cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: toolName, args },
  }), { harness: 'antigravity' }).stdout);
}

test('Arch Contract 1: Topology audit detects mixed tracked/untracked data swamp, cross-layer runtime data coupling, flat dirs & orphans (and stays clean on healthy repo)', () => {
  // 1A. Messy data-swamp repo modeled on real multi-lifecycle data/ issues
  withTempDir(repo => {
    const trackedFiles = {
      'package.json': JSON.stringify({ name: 'demo', main: 'lib/index.ts' }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } }),
      'lib/index.ts': 'export { loadItems } from "./store/loader";\n',
      'lib/store/loader.ts': 'import fs from "node:fs";\nexport function loadItems() { return fs.readFileSync("data/curated/items.json", "utf8"); }\n',
      'lib/report.ts': 'import fs from "node:fs";\nimport path from "node:path";\nexport function dump() { return fs.readFileSync(path.join(process.cwd(), "data", "audits/r.json"), "utf8"); }\n',
      'app/page.tsx': 'import { loadItems } from "../lib/index";\nexport default function Page() { fetch("/data/generated/cache.json"); return loadItems(); }\n',
      'scripts/gen.mjs': 'import fs from "node:fs";\nfs.writeFileSync("data/generated/out.json", "{}");\nfs.writeFileSync("tmp/scratch.log", "ok");\n',
      'lib/orphan.ts': 'export const unused = 42;\n',
      // Data URI must NOT trigger data/ coupling!
      'components/icon.tsx': 'export const ICON = "data:image/svg+xml;base64,abc";\n// data/comment-ignored.json\n',
    };
    for (let i = 0; i < 15; i++) trackedFiles[`data/curated/item-${i}.json`] = `{"id":${i}}\n`;
    for (let i = 0; i < 6; i++) trackedFiles[`data/notes/doc-${i}.md`] = `# doc ${i}\n`;
    for (let i = 0; i < 32; i++) trackedFiles[`components/flat/comp-${i}.tsx`] = `export const C${i} = () => null;\n`;
    writeFiles(repo, trackedFiles);
    gitInitAndCommit(repo, ['.']);

    // Add untracked generated/runtime/media files into the SAME data/ dir + tmp/
    const untrackedFiles = {};
    for (let i = 0; i < 20; i++) untrackedFiles[`data/generated/out-${i}.json`] = '{"gen":true}\n';
    for (let i = 0; i < 6; i++) untrackedFiles[`data/media/img-${i}.png`] = 'PNG';
    untrackedFiles['data/runtime.sqlite'] = 'SQLITE';
    untrackedFiles['data/loose.log'] = 'log';
    for (let i = 0; i < 6; i++) untrackedFiles[`tmp/run-${i}.json`] = '{}';
    writeFiles(repo, untrackedFiles);

    const report = analyzeArchitecture(repo);
    assert.equal(report.verdict, 'ARCHITECTURE-FIRST', `expected ARCHITECTURE-FIRST, got ${report.verdict}`);
    const ids = new Set(report.findings.map(f => f.id));
    assert.ok(ids.has('tracked-untracked-mix'), `expected tracked-untracked-mix in ${[...ids]}`);
    assert.ok(ids.has('data-mixing'), `expected data-mixing in ${[...ids]}`);
    assert.ok(ids.has('data-coupling'), `expected data-coupling in ${[...ids]}`);
    assert.ok(ids.has('flat-dir'), `expected flat-dir in ${[...ids]}`);
    assert.ok(ids.has('scratch-dir'), `expected scratch-dir in ${[...ids]}`);
    assert.ok(report.graph.orphans.includes('lib/orphan.ts'), `expected lib/orphan.ts in orphans: ${report.graph.orphans}`);
    assert.ok(!report.graph.orphans.includes('app/page.tsx'), 'Next.js app/page.tsx must be exempt from orphans');

    // Data URI and comment in components/icon.tsx must NOT count as data/ coupling
    const dataRef = report.dataCoupling.find(d => d.dir === 'data');
    assert.ok(dataRef, 'data coupling entry expected');
    assert.ok(!dataRef.files.includes('components/icon.tsx'), 'data: URI & comment must not trigger data-coupling');
    assert.ok(dataRef.files.includes('lib/report.ts'), 'path.join(..., "data", ...) must be detected');
    assert.ok(dataRef.files.includes('app/page.tsx'), 'fetch("/data/...") must be detected');
    assert.ok(dataRef.files.includes('scripts/gen.mjs'), 'fs.writeFileSync("data/...") must be detected');

    // Report renders cleanly & audit CLI works even WITHOUT .ratchet.json
    const lines = formatArchitectureReport(report);
    assert.ok(lines.some(l => l.includes('ARCHITECTURE-FIRST')));
    const cliOut = execFileSync(process.execPath, [CLI, 'audit', repo, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(cliOut);
    assert.equal(parsed.verdict, 'ARCHITECTURE-FIRST');
    assert.equal(fs.existsSync(path.join(repo, '.ratchet.json')), false, 'audit must remain 100% read-only');
  });

  // 1B. Clean layered repo gets CLEAN-SKELETON with 0 false positives
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'clean-demo', main: 'src/index.mjs' }),
      'src/index.mjs': 'import { run } from "./core/engine.mjs";\nexport const start = () => run();\n',
      'src/core/engine.mjs': 'export function run() { return 1; }\n',
      'test/engine.test.mjs': 'import { start } from "../src/index.mjs";\nconsole.log(start());\n',
    });
    gitInitAndCommit(repo, ['.']);
    const report = analyzeArchitecture(repo);
    assert.equal(report.verdict, 'CLEAN-SKELETON', `clean repo had findings: ${JSON.stringify(report.findings)}`);
    assert.equal(report.findings.length, 0);
  });
});

test('Arch Contract 2: boundaries.rules[].denyPaths blocks non-import runtime data/ access in runCheck & PreToolUse with baseline & allowPaths', () => {
  withTempDir(repo => {
    writeFiles(repo, {
      'lib/store/repo.ts': 'import fs from "node:fs";\nexport const read = () => fs.readFileSync("data/curated/a.json", "utf8");\n',
      'lib/legacy.ts': 'import fs from "node:fs";\nexport const old = () => fs.readFileSync("data/curated/legacy.json", "utf8");\n',
      'app/route.ts': [
        'import path from "node:path";',
        'export function bad() {',
        '  const a = path.join(process.cwd(), "data", "raw/x.json");',
        '  const b = "data/schemas/public.json";',
        '  const c = "data:image/png;base64,AAA";',
        '  // data/ignored-comment.json',
        '  const d = "data/ignored-line.json"; // ratchet-ignore:boundaries:no-raw-data',
        '  return [a, b, c, d];',
        '}',
      ].join('\n'),
      'app/clean.ts': 'export const ok = "hello";\n',
    });
    writeConfig(repo, makeBaseConfig({
      boundaries: {
        mode: 'error',
        rules: [
          {
            id: 'no-raw-data',
            from: ['app/**', 'lib/**'],
            fromNot: ['lib/store/**'],
            denyPaths: ['data/**'],
            allowPaths: ['data/schemas/**'],
            message: 'Access data/ only through lib/store/',
          },
        ],
        baseline: { edges: { 'no-raw-data': ['lib/legacy.ts -> path:data/curated/legacy.json'] }, cycles: [] },
      },
    }));

    const res = runCheck(repo);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 1, `expected exactly 1 violation, got:\n${res.errors.join('\n')}`);
    assert.match(res.errors[0], /\[boundaries:no-raw-data\] app\/route\.ts:3 -> path:data\/raw\/x\.json/);

    // PreToolUse blocks newly introduced raw data/ path before disk write
    const cleanAbs = path.join(repo, 'app/clean.ts');
    const denied = preEdit(repo, 'edit_file', {
      Path: cleanAbs, Target: 'export const ok = "hello";', Replacement: 'export const ok = fetch("/data/raw/leak.json");',
    });
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /\[pre-edit:boundaries:no-raw-data\]/);

    // PreToolUse allows allowed path and data: URI
    const allowed = preEdit(repo, 'edit_file', {
      Path: cleanAbs, Target: 'export const ok = "hello";', Replacement: 'export const ok = ["data/schemas/v1.json", "data:text/plain,ok"];',
    });
    assert.equal(allowed.decision, 'allow');

    // Approve freezes current violation, cleaning auto-tightens baseline
    approveConfig(repo);
    assert.equal(runCheck(repo).ok, true);
    fs.writeFileSync(path.join(repo, 'lib/legacy.ts'), 'export const old = () => null;\n');
    const tight = tightenConfig(repo);
    assert.ok(tight.changes.some(c => c.key.includes('lib/legacy.ts') && c.to === null));
  });
});

test('Arch Contract 3: layout directory shape guard runs in CLI check/debt/approve and is strictly SKIPPED in Stop Hook', () => {
  withTempDir(repo => {
    writeFiles(repo, {
      'src/app.mjs': 'export const ok = 1;\n',
      'data/curated/q1.json': '{}\n',
      'data/backups/old.json': '{}\n',
      'data/loose.txt': 'stray\n',
      'data/curated/cache.sqlite': 'db\n',
    });
    gitInitAndCommit(repo, ['.']);
    writeConfig(repo, makeBaseConfig({
      roots: ['src'],
      layout: {
        mode: 'error',
        rules: [
          {
            id: 'data-shape',
            dir: 'data',
            allowSubdirs: ['curated', 'fixtures'],
            denyRootFiles: true,
            denyExtensions: ['.sqlite', '.db', '.log'],
            message: 'Keep data/ clean: only curated/ and fixtures/ subdirs, no loose root files or runtime DBs',
          },
        ],
        baseline: {},
      },
    }));

    // 1. CLI full check enforces layout violations
    const full = runCheck(repo);
    assert.equal(full.ok, false);
    assert.ok(full.errors.some(e => e.includes('[layout:data-shape]') && e.includes('data/backups')), full.errors.join('\n'));
    assert.ok(full.errors.some(e => e.includes('[layout:data-shape]') && e.includes('data/loose.txt')), full.errors.join('\n'));
    assert.ok(full.errors.some(e => e.includes('[layout:data-shape]') && e.includes('data/curated/cache.sqlite')), full.errors.join('\n'));

    // 2. Stop Hook MUST skip layout completely (zero hook overhead/noise!)
    const hookOut = evaluateHookResult(JSON.stringify({ cwd: repo, hook_event_name: 'Stop', stop_hook_active: false }), { harness: 'claude' });
    assert.equal(hookOut.stdout, '', `Stop Hook must NOT block on CLI-only layout rules, got: ${hookOut.stdout}`);
    const hookRun = runCheck(repo, { isHook: true, changedOnly: true });
    assert.equal(hookRun.ok, true);

    // 3. Approve freezes baseline -> passes -> cleaning auto-tightens & surfaces in P1 debt
    approveConfig(repo);
    assert.equal(runCheck(repo).ok, true);
    const debt = analyzeDebt(repo);
    assert.ok(debt.tiers.P1.items.some(i => i.kind === 'layout'), 'frozen layout debt must surface in P1');
    fs.rmSync(path.join(repo, 'data/loose.txt'));
    const tight = tightenConfig(repo);
    assert.ok(tight.changes.some(c => c.kind === 'layout' && c.to === null));
  });
});

test('Arch Contract 4: Crash Early schema validation, anti-gaming config diff, and P1 null-file debt sort regression', () => {
  // Invalid denyPaths / layout schemas must crash loudly with VALIDATION_ERROR
  const badConfigs = [
    { version: 1, boundaries: { mode: 'error', rules: [{ id: 'bad', from: 'src/**', denyPaths: [] }] } },
    { version: 1, boundaries: { mode: 'error', rules: [{ id: 'bad2', from: 'src/**', denyPaths: ['re:['] }] } },
    { version: 1, layout: { mode: 'error', rules: [{ id: 'escape', dir: '../outside', denyRootFiles: true }] } },
    { version: 1, layout: { mode: 'error', rules: [{ id: 'empty', dir: 'data' }] } },
    { version: 1, layout: { mode: 'bogus', rules: [] } },
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => parseRatchetConfig(cfg), err => err?.code === 'VALIDATION_ERROR', `should reject ${JSON.stringify(cfg)}`);
  }

  // Anti-gaming detects weakening denyPaths or layout rules, while allowing tightening
  const base = JSON.stringify({
    version: 1,
    boundaries: { mode: 'error', rules: [{ id: 'r1', from: 'app/**', denyPaths: ['data/**', 'tmp/**'] }] },
    layout: { mode: 'error', rules: [{ id: 'l1', dir: 'data', allowSubdirs: ['curated'], denyRootFiles: true, denyExtensions: ['.db'] }] },
  });
  const weakened = JSON.stringify({
    version: 1,
    boundaries: { mode: 'error', rules: [{ id: 'r1', from: 'app/**', denyPaths: ['data/**'], allowPaths: ['data/raw/**'] }] },
    layout: { mode: 'error', rules: [{ id: 'l1', dir: 'data', allowSubdirs: ['curated', 'hack'], denyRootFiles: false, denyExtensions: [] }] },
  });
  const diffWeak = classifyRatchetConfigEdit(base, weakened);
  assert.equal(diffWeak.allow, false);
  assert.ok(diffWeak.relaxations.some(r => r.includes('denyPaths')));
  assert.ok(diffWeak.relaxations.some(r => r.includes('allowPaths')));
  assert.ok(diffWeak.relaxations.some(r => r.includes('layout')));

  const tightened = JSON.stringify({
    version: 1,
    boundaries: { mode: 'error', rules: [{ id: 'r1', from: 'app/**', denyPaths: ['data/**', 'tmp/**', 'cache/**'] }] },
    layout: { mode: 'error', rules: [{ id: 'l1', dir: 'data', allowSubdirs: ['curated'], denyRootFiles: true, denyExtensions: ['.db', '.log'] }] },
  });
  assert.equal(classifyRatchetConfigEdit(base, tightened).allow, true);

  // Regression: cleaned hardcoding.baseline.spread entries (file === null) must NEVER crash analyzeDebt / formatDebtReport
  withTempDir(repo => {
    writeFiles(repo, { 'src/a.mjs': 'export const a = 1;\n' });
    writeConfig(repo, makeBaseConfig({
      roots: ['src'],
      hardcoding: { mode: 'error', baseline: { files: {}, spread: { 'env:FOO': 2, 'env:BAR': 2 } } },
    }));
    const debt = analyzeDebt(repo);
    assert.equal(debt.enabled, true);
    assert.ok(debt.arch, 'debt report must include arch triage snapshot');
    const lines = formatDebtReport(debt);
    assert.ok(lines.length > 0);
  });
});
