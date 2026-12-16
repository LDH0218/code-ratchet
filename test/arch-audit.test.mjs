import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  approveConfig, detectProjectProfile, parseRatchetConfig, relPath, runCheck, tightenConfig, walkSourceFiles,
} from '../src/core.mjs';
import {
  analyzeArchitecture,
  assessRecastReadiness,
  buildArchitectureBrief,
  buildRecastDossier,
  formatArchitectureBrief,
  formatArchitectureReport,
  formatArchTriageLines,
  formatRecastReport,
  loadRecastPlaybook,
} from '../src/arch/index.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { formatDebtReport } from '../src/telemetry/debt-format.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import {
  buildCodexSkillMarkdown,
  buildSlashCommandMarkdown,
  installHarness,
  uninstallHarness,
} from '../src/hooks/installer.mjs';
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

test('Arch Contract 5: X-Ray signals (mutualFolders, sparseCrossLinks, mixedRoleDirs) and CLI audit --brief packet', () => {
  // 5A. Repo with mixed-role root dir, sparse cross-drawer leak, and healthy stable foundation leaf
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'xray-demo', type: 'module', main: 'src/core.mjs' }),
      // Stable leaf foundation (src/leaf/base.mjs): I=0 -> must NOT be flagged as sparse cross-drawer leak
      'src/leaf/base.mjs': 'export const LEAF = 1;\n',
      // Layer-0 hub inside src/ root (Ca >= 4, I <= 0.3)
      'src/hub.mjs': 'export const HUB = 1;\n',
      // Telemetry domain with misplaced helper (Ca=1 from arch, Ce=3 -> I=0.75 > 0.25)
      'src/telemetry/stats.mjs': [
        'import { HUB } from "../hub.mjs";',
        'import { g1 } from "../guards/g1.mjs";',
        'import { g2 } from "../guards/g2.mjs";',
        'export const resolveGit = () => HUB + g1 + g2;',
      ].join('\n'),
      // Arch domain leaking into telemetry via misplaced helper (sparse cross-drawer leak!)
      'src/arch/graph.mjs': [
        'import { HUB } from "../hub.mjs";',
        'import { LEAF } from "../leaf/base.mjs";',
        'import { resolveGit } from "../telemetry/stats.mjs";',
        'export const g = () => HUB + LEAF + resolveGit();',
      ].join('\n'),
      // Guards domain depending on hub + leaf (healthy)
      'src/guards/g1.mjs': 'import { HUB } from "../hub.mjs";\nimport { LEAF } from "../leaf/base.mjs";\nexport const g1 = HUB + LEAF;\n',
      'src/guards/g2.mjs': 'import { HUB } from "../hub.mjs";\nimport { LEAF } from "../leaf/base.mjs";\nexport const g2 = HUB + LEAF;\n',
      'src/guards/g3.mjs': 'import { HUB } from "../hub.mjs";\nexport const g3 = HUB;\n',
      'src/guards/g4.mjs': 'import { HUB } from "../hub.mjs";\nexport const g4 = HUB;\n',
      'src/guards/g5.mjs': 'import { HUB } from "../hub.mjs";\nexport const g5 = HUB;\n',
      'src/guards/g6.mjs': 'import { HUB } from "../hub.mjs";\nexport const g6 = HUB;\n',
      'src/guards/g7.mjs': 'import { HUB } from "../hub.mjs";\nexport const g7 = HUB;\n',
      // Top orchestrator parked in the SAME src/ root (Ce >= 8, I >= 0.65) -> triggers mixedRoleDirs + mutualFolders(src <-> src/guards)
      'src/core.mjs': [
        'import { g } from "./arch/graph.mjs";',
        'import { g1 } from "./guards/g1.mjs";',
        'import { g2 } from "./guards/g2.mjs";',
        'import { g3 } from "./guards/g3.mjs";',
        'import { g4 } from "./guards/g4.mjs";',
        'import { g5 } from "./guards/g5.mjs";',
        'import { g6 } from "./guards/g6.mjs";',
        'import { g7 } from "./guards/g7.mjs";',
        'export const run = () => g() + g1 + g2 + g3 + g4 + g5 + g6 + g7;',
      ].join('\n'),
    });

    const arch = analyzeArchitecture(repo);
    assert.ok(
      arch.graph.mutualFolders.some(m => (m.a === 'src' && m.b === 'src/guards')),
      `expected mutualFolders src <-> src/guards, got ${JSON.stringify(arch.graph.mutualFolders)}`
    );
    assert.ok(
      arch.graph.sparseCrossLinks.some(l => l.from === 'src/arch' && l.to === 'src/telemetry'),
      `expected sparseCrossLinks src/arch -> src/telemetry, got ${JSON.stringify(arch.graph.sparseCrossLinks)}`
    );
    assert.ok(
      !arch.graph.sparseCrossLinks.some(l => l.to === 'src/leaf'),
      `stable leaf foundation src/leaf must NOT trigger sparseCrossLinks: ${JSON.stringify(arch.graph.sparseCrossLinks)}`
    );
    assert.ok(
      arch.graph.mixedRoleDirs.some(m => m.folder === 'src'),
      `expected mixedRoleDirs for src/, got ${JSON.stringify(arch.graph.mixedRoleDirs)}`
    );

    // Brief object & CLI text/json modes
    const brief = buildArchitectureBrief(arch);
    assert.ok(brief.focalFiles.length >= 2 && brief.focalFiles.length <= 8);
    assert.equal(brief.rubric.length, 5);
    assert.ok(brief.rubric.some(r => r.id === 'recast-vs-patch'));
    const briefText = formatArchitectureBrief(arch).join('\n');
    assert.match(briefText, /Architecture X-Ray Brief/);
    assert.match(briefText, /Must-Read Focal Files/);
    assert.match(briefText, /src\/arch -> src\/telemetry/);
    assert.ok(briefText.length < 5000, `brief packet must stay compact (<5KB), got ${briefText.length}`);

    const cliJson = JSON.parse(execFileSync('node', [CLI, 'audit', repo, '--brief', '--json'], { encoding: 'utf8' }));
    assert.equal(cliJson.verdict, arch.verdict);
    assert.ok(Array.isArray(cliJson.focalFiles) && cliJson.focalFiles.length > 0);
    assert.ok(cliJson.sparseCrossLinks.some(l => l.from === 'src/arch' && l.to === 'src/telemetry'));
  });

  // 5B. Clean strictly layered acyclic repo has 0 mutualFolders, 0 sparseCrossLinks, 0 mixedRoleDirs
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'layered-demo', type: 'module', main: 'src/app/index.mjs' }),
      'src/core/base.mjs': 'export const BASE = 1;\n',
      'src/domain/svc.mjs': 'import { BASE } from "../core/base.mjs";\nexport const svc = () => BASE;\n',
      'src/app/index.mjs': 'import { svc } from "../domain/svc.mjs";\nexport const main = () => svc();\n',
    });
    const arch = analyzeArchitecture(repo);
    assert.equal(arch.graph.mutualFolders.length, 0);
    assert.equal(arch.graph.sparseCrossLinks.length, 0);
    assert.equal(arch.graph.mixedRoleDirs.length, 0);
  });

  // 5C. Multiline importScripts() & bundler build scripts (entryPoints) must not false-flag orphans
  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'ext-and-bundler', type: 'module' }),
      'service-worker.js': 'importScripts(\n  "worker-a.js",\n  "worker-b.js"\n);\n',
      'worker-a.js': 'globalThis.A = 1;\n',
      'worker-b.js': 'globalThis.B = 2;\n',
      'plugins/demo/scripts/build.mjs': 'export const opts = { entryPoints: [join(srcDir, "app-client.mjs")] };\n',
      'plugins/demo/src/app-client.mjs': 'console.log("bundle");\n',
      'plugins/demo/src/truly-dead.mjs': 'export const dead = 1;\n',
    });
    const arch = analyzeArchitecture(repo);
    assert.deepEqual(arch.graph.orphans, ['plugins/demo/src/truly-dead.mjs']);
  });
});

test('Arch Contract 6: JS/TS monorepo workspace resolution (@scope/pkg + subpaths) and barrel/dirname mixedRoleDirs accuracy', () => {
  withTempDir(repo => {
    const files = {
      'package.json': JSON.stringify({
        name: 'mono-demo',
        private: true,
        workspaces: ['packages/*', 'apps/*'],
      }),
      'packages/contracts/package.json': JSON.stringify({
        name: '@mono/contracts',
        exports: {
          '.': { types: './src/index.ts', default: './src/index.ts' },
          './user': { types: './src/user.ts', default: './src/user.ts' },
        },
      }),
      'packages/contracts/src/common.ts': 'export const C = 1;\n',
      'packages/contracts/src/user.ts': 'import { C } from "./common.ts";\nexport const U = C + 1;\n',
      // Barrel re-exporting >= 8 local modules must NOT false-trigger mixedRoleDirs
      'packages/contracts/src/index.ts': [
        'export { C } from "./common.ts";',
        'export { a1 } from "./m1.ts";',
        'export { a2 } from "./m2.ts";',
        'export { a3 } from "./m3.ts";',
        'export { a4 } from "./m4.ts";',
        'export { a5 } from "./m5.ts";',
        'export { a6 } from "./m6.ts";',
        'export { a7 } from "./m7.ts";',
      ].join('\n'),
      'packages/storage/package.json': JSON.stringify({
        name: '@mono/storage',
        exports: {
          '.': './dist/index.js', // unbuilt dist -> must fallback to ./src/index.ts
        },
      }),
      'packages/storage/src/index.ts': 'import { C } from "@mono/contracts";\nexport const load = () => C;\n',
      'apps/web/package.json': JSON.stringify({ name: '@app/web' }),
      // Separate subdirs inside apps/web/src/ (shared/ vs client/) must NOT false-trigger mixedRoleDirs
      'apps/web/src/shared/api-types.ts': 'import { C } from "@mono/contracts";\nexport type T = typeof C;\n',
      'apps/web/src/client/page.ts': [
        'import { load } from "@mono/storage";',
        'import { U } from "@mono/contracts/user";',
        'import type { T } from "../shared/api-types.ts";',
        'import { c1 } from "./c1.ts";',
        'import { c2 } from "./c2.ts";',
        'import { c3 } from "./c3.ts";',
        'import { c4 } from "./c4.ts";',
        'import { c5 } from "./c5.ts";',
        'import { c6 } from "./c6.ts";',
        'export const run = (): T => (load() + U + c1 + c2 + c3 + c4 + c5 + c6) as T;',
      ].join('\n'),
    };
    for (let i = 1; i <= 7; i++) files[`packages/contracts/src/m${i}.ts`] = `import { C } from "./common.ts";\nexport const a${i} = C + ${i};\n`;
    for (let i = 1; i <= 6; i++) files[`apps/web/src/client/c${i}.ts`] = `import type { T } from "../shared/api-types.ts";\nexport const c${i} = ${i} as T;\n`;
    writeFiles(repo, files);

    const arch = analyzeArchitecture(repo);
    const fmByName = new Map(arch.graph.folderMetrics.map(m => [m.folder, m]));
    assert.ok(fmByName.has('packages/contracts'), `expected packages/contracts in folderMetrics: ${JSON.stringify(arch.graph.folderMetrics)}`);
    assert.equal(fmByName.get('packages/contracts').instability, 0, 'Layer 0 contracts package must have I=0');
    assert.ok(fmByName.get('packages/contracts').ca >= 2, 'contracts must receive cross-package Ca from storage & web');
    assert.ok(fmByName.has('apps/web'), `expected apps/web in folderMetrics: ${JSON.stringify(arch.graph.folderMetrics)}`);
    assert.equal(fmByName.get('apps/web').instability, 1, 'Layer 3 web app must have I=1');
    assert.equal(arch.graph.mixedRoleDirs.length, 0, `barrels & separated subdirs must not trigger mixedRoleDirs: ${JSON.stringify(arch.graph.mixedRoleDirs)}`);

    // Monorepo auto-init profile must discover both packages/ and apps/
    const detected = detectProjectProfile(repo);
    assert.ok(detected.config.roots.includes('packages') && detected.config.roots.includes('apps'), `expected packages & apps in roots, got ${JSON.stringify(detected.config.roots)}`);

    // Boundaries engine must ALSO enforce cross-package workspace rules via @mono/* imports!
    writeConfig(repo, makeBaseConfig({
      roots: ['packages', 'apps'],
      boundaries: {
        mode: 'error',
        rules: [
          { id: 'web-no-storage', from: 'apps/web/**', deny: ['packages/storage/**'] },
          { id: 'web-no-user-subpath', from: 'apps/web/**', deny: ['packages/contracts/src/user.ts'] },
        ],
      },
    }));
    const check = runCheck(repo, { readonly: true });
    assert.equal(check.ok, false, 'boundaries must catch cross-package @mono/storage and @mono/contracts/user imports');
    assert.ok(check.errors.some(e => e.includes('web-no-storage')), `got: ${check.errors.join('\n')}`);
    assert.ok(check.errors.some(e => e.includes('web-no-user-subpath')), `got: ${check.errors.join('\n')}`);
  });
});

test('Arch Contract 7: Kernel Recast readiness escalation, read-only CLI recast dossier, single-source playbook & Codex bundling', () => {
  // 7A. Multi-axis rotten monolith triggers recast-candidate while preserving ARCHITECTURE-FIRST verdict
  withTempDir(repo => {
    const tracked = {
      'package.json': JSON.stringify({ name: 'rotten-mono', main: 'lib/index.ts' }),
      'lib/core/base.ts': 'export const BASE = 1;\n',
      'lib/index.ts': 'import { BASE } from "./core/base";\nexport { loadItems } from "./store/loader";\nexport const B = BASE;\n',
      'lib/store/loader.ts': 'import fs from "node:fs";\nimport { BASE } from "../core/base";\nexport function loadItems() { return fs.readFileSync("data/curated/items.json", "utf8") + BASE; }\n',
      'app/page.tsx': 'import { loadItems } from "../lib/index";\nimport { BASE } from "../lib/core/base";\nexport default function Page() { fetch("/data/generated/cache.json"); return loadItems() + BASE; }\n',
      'scripts/gen.mjs': 'import fs from "node:fs";\nfs.writeFileSync("data/generated/out.json", "{}");\n',
    };
    for (let i = 0; i < 15; i++) tracked[`data/curated/item-${i}.json`] = `{"id":${i}}\n`;
    for (let i = 0; i < 6; i++) tracked[`data/notes/doc-${i}.md`] = `# doc ${i}\n`;
    writeFiles(repo, tracked);
    gitInitAndCommit(repo, ['.']);

    const untracked = {};
    for (let i = 0; i < 20; i++) untracked[`data/generated/out-${i}.json`] = '{"gen":true}\n';
    for (let i = 0; i < 6; i++) untracked[`data/media/img-${i}.png`] = 'PNG';
    untracked['data/runtime.sqlite'] = 'SQLITE';
    writeFiles(repo, untracked);

    const arch = analyzeArchitecture(repo);
    assert.equal(arch.verdict, 'ARCHITECTURE-FIRST');
    assert.equal(arch.recastSignal.level, 'recommended');
    assert.equal(arch.recastSignal.recommended, true);
    assert.ok(arch.recastSignal.axes.includes('data-swamp'));
    assert.ok(arch.recastSignal.axes.includes('cross-layer-data'));

    const triageText = formatArchTriageLines(arch).join('\n');
    assert.match(triageText, /\[recast-candidate\]/);
    assert.match(triageText, /code-ratchet recast/);

    const briefText = formatArchitectureBrief(arch).join('\n');
    assert.match(briefText, /Recast Escalation Signal/);
    assert.match(briefText, /recast-vs-patch/);

    // Read-only `code-ratchet recast` CLI (JSON + text) emits dossier + bundled playbook without touching disk
    const cliJson = JSON.parse(execFileSync(process.execPath, [CLI, 'recast', repo, '--json'], { encoding: 'utf8' }));
    assert.equal(cliJson.verdict, 'ARCHITECTURE-FIRST');
    assert.equal(cliJson.recastSignal.recommended, true);
    assert.ok(cliJson.pathologies.length >= 2);
    assert.ok(cliJson.dataDomains.some(d => d.dir === 'data'));
    assert.ok(cliJson.hardAssetCandidates.some(h => h.folder === 'lib/core'));
    assert.match(cliJson.playbook, /Stage 1/);
    assert.match(cliJson.playbook, /Stage 5/);
    assert.equal(fs.existsSync(path.join(repo, '.ratchet.json')), false, 'recast must remain 100% read-only');

    const cliText = execFileSync(process.execPath, [CLI, 'recast', repo], { encoding: 'utf8' });
    assert.match(cliText, /Kernel Recast Dossier: ARCHITECTURE-FIRST · recast=RECOMMENDED/);
    assert.match(cliText, /Kernel Recast Playbook/);
    assert.match(cliText, /Stage 1 · Pathology Triage & 5-Nail Lock-In/);
    assert.match(cliText, /Frontend Track: Inherit Existing UI vs\. Full Rebuild/);
    const dossier = buildRecastDossier(arch, { includePlaybook: false });
    assert.equal(dossier.playbook, undefined);
    assert.ok(formatRecastReport(dossier).some(l => l.includes('Kernel Recast Dossier')));
  });

  // 7B. Clean, single-axis & flat-test-dir repos must NOT cry wolf with recast recommendations
  withTempDir(repo => {
    const files = {
      'package.json': JSON.stringify({ name: 'single-axis', main: 'src/index.mjs' }),
      'src/index.mjs': 'export const ok = true;\n',
    };
    for (let i = 0; i < 6; i++) files[`tmp/out-${i}.json`] = '{}';
    for (let i = 0; i < 50; i++) files[`test/case-${i}.test.mjs`] = 'export const t = 1;\n';
    writeFiles(repo, files);
    const arch = analyzeArchitecture(repo);
    assert.equal(arch.findings.some(f => f.id === 'flat-dir'), false, 'flat test/ dir must not false-trigger flat-dir');
    assert.equal(arch.recastSignal.level, 'none');
    assert.equal(arch.recastSignal.recommended, false);
    assert.equal(assessRecastReadiness({ findings: [], dataCoupling: [], graph: {} }).level, 'none');
  });

  // 7C. Bundled single-source playbook & templates (zero extra top-level skills + Codex copy/uninstall)
  const loaded = loadRecastPlaybook();
  assert.ok(loaded.path.endsWith(path.join('skills', 'ratchet', 'recast-playbook.md')));
  assert.match(loaded.content, /4 Non-Negotiable Architectural Iron Laws/);
  assert.match(loaded.content, /Track F1 — Inherit Existing Frontend/);
  assert.match(loaded.content, /Track F2 — Full Frontend Rebuild/);
  for (const [label, md] of [
    ['commands/ratchet.md', buildSlashCommandMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs')],
    ['skills/ratchet/SKILL.md', buildCodexSkillMarkdown('/opt/code-ratchet/bin/code-ratchet.mjs')],
  ]) {
    assert.ok(md.includes('/ratchet recast') && md.includes('recast-candidate'), `${label} must wire /ratchet recast choice gate`);
    assert.ok(md.includes('Inherit Existing UI') && md.includes('Full UI Rebuild'), `${label} must wire 2-way frontend track choice`);
  }

  withTempDir(fakeHome => {
    installHarness('codex', { homeDir: fakeHome });
    const codexPlaybook = path.join(fakeHome, '.codex', 'skills', 'ratchet', 'recast-playbook.md');
    assert.ok(fs.existsSync(codexPlaybook), 'Codex install must bundle recast-playbook.md inside skills/ratchet/');
    const topSkills = fs.readdirSync(path.join(fakeHome, '.codex', 'skills'));
    assert.deepEqual(topSkills, ['ratchet'], 'Must not register a second global skill');
    uninstallHarness('codex', { homeDir: fakeHome });
    assert.equal(fs.existsSync(codexPlaybook), false, 'Codex uninstall must remove skills/ratchet/ completely');
  });
});

test('Arch Contract 8: Tarjan SCC X-Ray, adaptive workspace bucketing, Rust mod isolation & recast topology-tangle escalation', () => {
  // 8A. Multi-module Cargo workspace crate with 9-node SCC around state.rs
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/core/Cargo.toml': '[package]\nname = "demo-core"\nversion = "0.1.0"\n',
      'crates/core/src/lib.rs': 'pub mod state;\npub mod a;\npub mod b;\npub mod c;\npub mod d;\n',
      'crates/core/src/state.rs': [
        'use crate::a::a1::A1;',
        'use crate::b::b1::B1;',
        'use crate::c::c1::C1;',
        'use crate::d::d1::D1;',
        'pub struct State(pub A1, pub B1, pub C1, pub D1);',
      ].join('\n'),
      'crates/core/src/a/mod.rs': 'pub mod a1;\npub mod a2;\n',
      'crates/core/src/a/a1.rs': 'use crate::a::a2::A2;\nuse crate::state::State;\npub struct A1(pub A2, pub State);\n',
      'crates/core/src/a/a2.rs': 'use crate::b::b1::B1;\nuse crate::state::State;\npub struct A2(pub B1, pub State);\n',
      'crates/core/src/b/mod.rs': 'pub mod b1;\npub mod b2;\n',
      'crates/core/src/b/b1.rs': 'use crate::b::b2::B2;\nuse crate::state::State;\npub struct B1(pub B2, pub State);\n',
      'crates/core/src/b/b2.rs': 'use crate::c::c1::C1;\nuse crate::state::State;\npub struct B2(pub C1, pub State);\n',
      'crates/core/src/c/mod.rs': 'pub mod c1;\npub mod c2;\n',
      'crates/core/src/c/c1.rs': 'use crate::c::c2::C2;\nuse crate::state::State;\npub struct C1(pub C2, pub State);\n',
      'crates/core/src/c/c2.rs': 'use crate::d::d1::D1;\nuse crate::state::State;\npub struct C2(pub D1, pub State);\n',
      'crates/core/src/d/mod.rs': 'pub mod d1;\npub mod d2;\n',
      'crates/core/src/d/d1.rs': 'use crate::d::d2::D2;\nuse crate::state::State;\npub struct D1(pub D2, pub State);\n',
      'crates/core/src/d/d2.rs': 'use crate::a::a1::A1;\nuse crate::state::State;\npub struct D2(pub A1, pub State);\n',
    });

    const arch = analyzeArchitecture(repo);
    // High-severity cycle-scc elevates verdict to ARCHITECTURE-FIRST
    assert.equal(arch.verdict, 'ARCHITECTURE-FIRST', `expected ARCHITECTURE-FIRST, got ${arch.verdict}`);
    const sccFinding = arch.findings.find(f => f.id === 'cycle-scc');
    assert.ok(sccFinding, `expected cycle-scc finding in ${JSON.stringify(arch.findings)}`);
    assert.equal(sccFinding.severity, 'high');
    assert.equal(sccFinding.target, 'crates/core/src/state.rs');
    assert.equal(arch.stats.cycleSccCount, 1);
    assert.equal(arch.stats.largestSccSize, 9);

    // SCC details & adaptive workspace submodule bucketing (drills down to crates/core/src/<mod>)
    assert.equal(arch.graph.sccs.length, 1);
    assert.equal(arch.graph.sccs[0].size, 9);
    assert.equal(arch.graph.sccs[0].hubs[0].node, 'crates/core/src/state.rs');
    assert.ok(arch.graph.sccs[0].folders.includes('crates/core/src/a'));
    assert.ok(arch.graph.sccs[0].folders.includes('crates/core/src/d'));
    assert.ok(
      arch.graph.folderMetrics.some(fm => fm.folder === 'crates/core/src/a'),
      `expected adaptive drill-down crates/core/src/a in folderMetrics: ${JSON.stringify(arch.graph.folderMetrics)}`
    );
    assert.ok(
      arch.graph.mutualFolders.some(m => m.a === 'crates/core/src' && m.b === 'crates/core/src/a'),
      `expected mutualFolders crates/core/src <-> crates/core/src/a: ${JSON.stringify(arch.graph.mutualFolders)}`
    );

    // Brief & report surface SCCs and put state.rs in focalFiles
    const brief = buildArchitectureBrief(arch);
    assert.equal(brief.sccs.length, 1);
    assert.equal(brief.sccs[0].size, 9);
    const stateFocal = brief.focalFiles.find(f => f.file === 'crates/core/src/state.rs');
    assert.ok(stateFocal, `expected state.rs in focalFiles: ${JSON.stringify(brief.focalFiles)}`);
    assert.ok(
      stateFocal.reasons.some(r => r.startsWith('cycle-scc-hub(9n,')),
      `expected cycle-scc-hub reason on state.rs: ${JSON.stringify(stateFocal.reasons)}`
    );
    const briefText = formatArchitectureBrief(arch).join('\n');
    assert.match(briefText, /## Dependency Cycle Clusters \(SCC\)/);
    assert.match(briefText, /crates\/core\/src\/state\.rs\(in=\d+,out=\d+\)/);

    const reportText = formatArchitectureReport(arch).join('\n');
    assert.match(reportText, /1 cycle SCC\(s\)/);
    assert.match(reportText, /Dependency Cycle Clusters \(SCC\)/);

    // Recast signal & dossier escalate on topology-tangle and collect graph:cycle-scc
    assert.ok(arch.recastSignal.axes.includes('topology-tangle'));
    assert.equal(
      arch.recastSignal.axes.filter(a => a === 'topology-tangle').length,
      1,
      'topology-tangle axis must be pushed at most once'
    );
    assert.ok(arch.recastSignal.triggers.some(t => t.includes('strongly connected cycle cluster')));
    const dossier = buildRecastDossier(arch, { includePlaybook: false });
    assert.ok(
      dossier.pathologies.some(p => p.kind === 'graph:cycle-scc' && p.severity === 'high' && p.target === 'crates/core/src/state.rs'),
      `expected graph:cycle-scc pathology: ${JSON.stringify(dossier.pathologies)}`
    );
  });

  // 8B. Recast topology-tangle scoring for >= 15-node mega SCC (3 pts) and 6-node multi-folder SCC (2 pts)
  const megaSig = assessRecastReadiness({
    findings: [],
    dataCoupling: [],
    graph: {
      sccs: [{
        size: 15,
        internalEdges: 32,
        folders: ['crates/core/src/a', 'crates/core/src/b'],
        hubs: [{ node: 'crates/core/src/state.rs', inDeg: 10, outDeg: 8 }],
        nodes: ['crates/core/src/state.rs'],
      }],
    },
  });
  assert.equal(megaSig.score, 3);
  assert.deepEqual(megaSig.axes, ['topology-tangle']);
  assert.match(megaSig.triggers[0], /mega strongly connected cycle \(15 nodes, 32 edges; hub: crates\/core\/src\/state\.rs\)/);

  const midMultiFolderSig = assessRecastReadiness({
    findings: [],
    dataCoupling: [],
    graph: {
      sccs: [{
        size: 6,
        internalEdges: 9,
        folders: ['crates/core/src/a', 'crates/core/src/b', 'crates/core/src/c'],
        hubs: [{ node: 'crates/core/src/state.rs', inDeg: 4, outDeg: 3 }],
        nodes: ['crates/core/src/state.rs'],
      }],
    },
  });
  assert.equal(midMultiFolderSig.score, 2);
  assert.deepEqual(midMultiFolderSig.axes, ['topology-tangle']);

  // 8C. Rust `mod child;` must NOT inflate fan-out or create false SCCs/mutualFolders, while preventing orphan FP
  withTempDir(repo => {
    writeFiles(repo, {
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/clean/Cargo.toml': '[package]\nname = "clean-core"\nversion = "0.1.0"\n',
      'crates/clean/src/lib.rs': 'pub mod parent;\npub mod alpha;\npub mod beta;\npub mod gamma;\n',
      'crates/clean/src/parent/mod.rs': 'pub mod child;\npub struct ParentType;\n',
      'crates/clean/src/parent/child.rs': 'use super::ParentType;\npub struct Child(pub ParentType);\n',
      'crates/clean/src/alpha/mod.rs': 'pub mod a1;\n',
      'crates/clean/src/alpha/a1.rs': 'use crate::parent::ParentType;\npub struct A1(pub ParentType);\n',
      'crates/clean/src/beta/mod.rs': 'pub mod b1;\n',
      'crates/clean/src/beta/b1.rs': 'use crate::parent::ParentType;\npub struct B1(pub ParentType);\n',
      'crates/clean/src/gamma/mod.rs': 'pub mod g1;\n',
      'crates/clean/src/gamma/g1.rs': 'use crate::parent::ParentType;\npub struct G1(pub ParentType);\n',
      'crates/clean/src/truly_dead.rs': 'pub const DEAD: u32 = 1;\n',
    });

    const arch = analyzeArchitecture(repo);
    assert.deepEqual(arch.graph.sccs, [], `mod declarations must not create false SCCs: ${JSON.stringify(arch.graph.sccs)}`);
    assert.deepEqual(
      arch.graph.mutualFolders,
      [],
      `mod declarations must not create false mutualFolders: ${JSON.stringify(arch.graph.mutualFolders)}`
    );
    const libFanOut = arch.graph.topFanOut.find(item => item.file === 'crates/clean/src/lib.rs')?.fanOut ?? 0;
    assert.equal(libFanOut, 0, `mod declarations must not inflate lib.rs fan-out, got ${libFanOut}`);
    assert.ok(
      !arch.graph.orphans.includes('crates/clean/src/parent/child.rs'),
      `child.rs declared via mod must NOT be flagged as orphan: ${JSON.stringify(arch.graph.orphans)}`
    );
    assert.ok(
      arch.graph.orphans.includes('crates/clean/src/truly_dead.rs'),
      `unreferenced truly_dead.rs must still be flagged as orphan: ${JSON.stringify(arch.graph.orphans)}`
    );
  });

  // 8D. Adaptive Case B (src-tauri/src/<mod>) & TS ignoreTypeImports default on SCC
  withTempDir(repo => {
    writeFiles(repo, {
      'src-tauri/Cargo.toml': '[package]\nname = "desktop"\nversion = "0.1.0"\n',
      'src-tauri/src/lib.rs': 'pub mod cmd;\npub mod db;\npub mod sync;\n',
      'src-tauri/src/cmd/run.rs': 'use crate::db::store::Store;\npub fn run(_: Store) {}\n',
      'src-tauri/src/db/store.rs': 'use crate::sync::worker::Worker;\npub struct Store(pub Worker);\n',
      'src-tauri/src/sync/worker.rs': 'use crate::cmd::run::run;\npub struct Worker;\npub fn go() { let _ = run; }\n',
      'src-tauri/src/cmd/mod.rs': 'pub mod run;\n',
      'src-tauri/src/db/mod.rs': 'pub mod store;\n',
      'src-tauri/src/sync/mod.rs': 'pub mod worker;\n',
    });
    const arch = analyzeArchitecture(repo);
    assert.equal(arch.graph.sccs.length, 1);
    assert.deepEqual(arch.graph.sccs[0].folders, ['src-tauri/src/cmd', 'src-tauri/src/db', 'src-tauri/src/sync']);
    assert.equal(arch.findings.find(f => f.id === 'cycle-scc')?.severity, 'info');
  });

  withTempDir(repo => {
    writeFiles(repo, {
      'package.json': JSON.stringify({ name: 'ts-type-cycle', type: 'module' }),
      'src/a.ts': 'import type { B } from "./b.ts";\nexport interface A { b?: B }\n',
      'src/b.ts': 'import type { A } from "./a.ts";\nexport interface B { a?: A }\n',
    });
    assert.deepEqual(analyzeArchitecture(repo).graph.sccs, [], 'default ignoreTypeImports=true must skip type-only TS cycles');
    writeConfig(repo, makeBaseConfig({
      roots: ['src'],
      boundaries: { mode: 'error', noCycles: { enabled: true, ignoreTypeImports: false }, rules: [] },
    }));
    const strictArch = analyzeArchitecture(repo);
    assert.equal(strictArch.graph.sccs.length, 1);
    assert.equal(strictArch.graph.sccs[0].size, 2);
  });
});

test('Arch Contract 9: Python venv, site-packages/dist-packages, and pyvenv.cfg directories are skipped across all walkers while normal env/ dirs remain scanned', () => {
  withTempDir(repo => {
    writeFiles(repo, {
      // Normal production code (MUST stay scanned)
      'src/main.py': 'from src.env.config import LOAD_KEY\nfrom src.revenue.calc import total\nprint(LOAD_KEY, total())\n',
      'src/env/config.py': 'LOAD_KEY = "ok"\n',
      'src/revenue/calc.py': 'def total():\n    return 42\n',
      'src/unused_api.py': '__all__ = ["orphan_sym"]\ndef orphan_sym():\n    return 1\n',
      // 1. *-venv / *_venv name-matched dirs (even without pyvenv.cfg)
      'runtime/verify-venv/app.py': 'from runtime import orphan_sym\n',
      'runtime/verify-venv/lib/python3.9/site-packages/sympy/a.py': 'import b\nUSE = orphan_sym\n',
      'runtime/verify-venv/lib/python3.9/site-packages/sympy/b.py': 'import a\n',
      'tools/dev_venv/helper.py': 'def h():\n    return 1\n',
      // 2. Direct site-packages / dist-packages dirs
      'vendor_py/site-packages/pkg/a.py': 'import b\n',
      'vendor_py/site-packages/pkg/b.py': 'import a\n',
      'vendor_py/dist-packages/pkg/c.py': 'def c():\n    return 1\n',
      // 3. Arbitrarily named Python virtualenv marked only by pyvenv.cfg
      'runtime/py-env/pyvenv.cfg': 'home = /usr/bin\ninclude-system-site-packages = false\n',
      'runtime/py-env/lib/custom/x.py': 'import y\nUSE = orphan_sym\n',
      'runtime/py-env/lib/custom/y.py': 'import x\n',
      'runtime/py-env/README.md': '# Venv readme\nSee [broken](./does-not-exist.py).\n',
      // 4. Doc-sync target checking venv build paths vs real env/ path
      'README.md': [
        '# Demo',
        '- Venv bin: `runtime/verify-venv/bin/python`',
        '- Site pkg: `vendor_py/site-packages/missing.py`',
        '- Dist pkg: `vendor_py/dist-packages/missing.py`',
        '- Valid env: `src/env/config.py`',
        '- Broken env: `src/env/missing_cfg.py`',
      ].join('\n'),
    });

    // A. walkSourceFiles (full walk + filtered walk)
    const walked = walkSourceFiles(repo, ['.'], ['.py'], []).map(f => relPath(repo, f));
    assert.deepEqual(walked, [
      'src/env/config.py',
      'src/main.py',
      'src/revenue/calc.py',
      'src/unused_api.py',
    ]);
    const filtered = walkSourceFiles(repo, ['.'], ['.py'], [], new Set([
      'runtime/verify-venv/app.py',
      'vendor_py/site-packages/pkg/a.py',
      'vendor_py/dist-packages/pkg/c.py',
      'src/env/config.py',
    ])).map(f => relPath(repo, f));
    assert.deepEqual(filtered, ['src/env/config.py']);

    // B. analyzeArchitecture (topology walkRepoTree + graph-health walkSourceFiles)
    const arch = analyzeArchitecture(repo);
    assert.equal(arch.stats.codeFiles, 4, `expected 4 codeFiles, got ${arch.stats.codeFiles}`);
    assert.equal(arch.graph.scannedModules, 4, `expected 4 scannedModules, got ${arch.graph.scannedModules}`);
    assert.deepEqual(arch.graph.sccs, [], `venv cycles must not produce SCCs: ${JSON.stringify(arch.graph.sccs)}`);
    assert.deepEqual(arch.graph.orphans, ['src/unused_api.py']);

    // C. runCheck: deadExports corpus & docSync skip venv/pyvenv.cfg/site-packages/dist-packages while checking src/env/
    writeConfig(repo, makeBaseConfig({
      roots: ['.'],
      extensions: ['.py'],
      deadExports: { enabled: true, mode: 'strict', testOnlyMode: 'off', baseline: {} },
      docSync: { mode: 'error', docs: ['**/*.md'], checkScripts: false, checkPaths: true, baseline: { paths: {}, scripts: {}, handoff: {} } },
    }));
    const res = runCheck(repo, { skipExtraChecks: true, includeMeasurement: true });
    assert.equal(res.ok, false);
    assert.deepEqual(
      res.measurement.currentDeadExports,
      { 'src/unused_api.py': ['orphan_sym'] },
      `venv references must not mask real dead exports or add venv dead exports: ${JSON.stringify(res.measurement.currentDeadExports)}`
    );
    assert.deepEqual(
      Object.keys(res.measurement.docPathDetails),
      ['README.md'],
      `runtime/py-env/README.md must be skipped by doc-sync walker: ${JSON.stringify(res.measurement.docPathDetails)}`
    );
    assert.deepEqual(
      res.measurement.docPathDetails['README.md'].map(h => h.target),
      ['src/env/missing_cfg.py'],
      `only real missing src/env/ path should be flagged: ${JSON.stringify(res.measurement.docPathDetails['README.md'])}`
    );
  });
});
