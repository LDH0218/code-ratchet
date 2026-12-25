import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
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
  analyzeChurnHotspots,
  analyzeImpact,
  assessRecastReadiness,
  buildArchitectureBrief,
  buildRecastDossier,
  formatArchitectureBrief,
  formatArchitectureReport,
  formatArchTriageLines,
  formatImpactReport,
  formatMineReport,
  formatRecastReport,
  loadRecastPlaybook,
  lookupPreEditImpactBrief,
  mineBugHistory,
} from '../src/arch/index.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { collectParityReminder } from '../src/guards/parity.mjs';
import { findMatchingParityGroups, resolveParityConfig } from '../src/parity-groups.mjs';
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

test('Arch Contract 7: Kernel Recast readiness escalation, read-only CLI audit --recast dossier, single-source playbook & Codex bundling', () => {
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
    assert.match(triageText, /code-ratchet audit --recast/);

    const briefText = formatArchitectureBrief(arch).join('\n');
    assert.match(briefText, /Recast Escalation Signal/);
    assert.match(briefText, /recast-vs-patch/);
    assert.match(briefText, /code-ratchet audit --recast/);

    // Read-only `code-ratchet audit --recast` CLI (JSON + text) emits dossier + bundled playbook without touching disk
    const cliJson = JSON.parse(execFileSync(process.execPath, [CLI, 'audit', repo, '--recast', '--json'], { encoding: 'utf8' }));
    assert.equal(cliJson.verdict, 'ARCHITECTURE-FIRST');
    assert.equal(cliJson.recastSignal.recommended, true);
    assert.ok(cliJson.pathologies.length >= 2);
    assert.ok(cliJson.dataDomains.some(d => d.dir === 'data'));
    assert.ok(cliJson.hardAssetCandidates.some(h => h.folder === 'lib/core'));
    assert.match(cliJson.playbook, /Stage 1/);
    assert.match(cliJson.playbook, /Stage 5/);
    assert.equal(fs.existsSync(path.join(repo, '.ratchet.json')), false, 'audit --recast must remain 100% read-only');

    const cliText = execFileSync(process.execPath, [CLI, 'audit', repo, '--recast'], { encoding: 'utf8' });
    assert.match(cliText, /Kernel Recast Dossier: ARCHITECTURE-FIRST · recast=RECOMMENDED/);
    assert.match(cliText, /Kernel Recast Playbook/);
    assert.match(cliText, /Stage 1 · Pathology Triage & 5-Nail Lock-In/);
    assert.match(cliText, /Frontend Track: Inherit Existing UI vs\. Full Rebuild/);
    const dossier = buildRecastDossier(arch, { includePlaybook: false });
    assert.equal(dossier.playbook, undefined);
    assert.ok(formatRecastReport(dossier).some(l => l.includes('Kernel Recast Dossier')));

    // Hard Cutover: removed top-level `code-ratchet recast` must fail loudly with exit 2 / INVALID_ARGUMENT
    let legacyRecastFailed = false;
    try {
      execFileSync(process.execPath, [CLI, 'recast', repo, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      legacyRecastFailed = true;
      assert.equal(err.status, 2);
      const payload = JSON.parse(String(err.stdout || '{}'));
      assert.equal(payload.ok, false);
      assert.equal(payload.error?.code, 'INVALID_ARGUMENT');
      assert.match(payload.error?.message ?? '', /Unknown command: recast/);
    }
    assert.ok(legacyRecastFailed, 'removed top-level recast command must fail with INVALID_ARGUMENT');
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
    assert.ok(md.includes('audit . --recast') && md.includes('recast-candidate'), `${label} must wire audit . --recast choice gate`);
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

function gitCommit(repo, files, message) {
  writeFiles(repo, files);
  execFileSync('git', ['add', ...Object.keys(files)], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=tester@example.com', 'commit', '-q', '-m', message], { cwd: repo });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}

function expectedSplit(hash) {
  const digest = crypto.createHash('sha256').update(hash).digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) % 4 === 0 ? 'holdout' : 'dev';
}

test('Arch Contract 10: mineBugHistory classifies logic-fix vs structural-fix, recurrenceClusters, suspectIntro, and negativeControls', () => {
  withTempDir(repo => {
    execSync('git init -q', { cwd: repo });
    // Base commit introducing initial prod files & runtime script
    const introHash = gitCommit(repo, {
      'src/auth/oauth.ts': 'export function handleCallback(err: string) {\n  if (err) return err;\n  const legacyFlag = true;\n  return validateState(legacyFlag);\n}\n',
      'src/core/lock.ts': 'export function dropLock() {\n  const legacyA = 1;\n  const legacyB = 2;\n  return legacyA + legacyB;\n}\n',
      'src/core/mixed.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n',
      'src/perp-arb/tape.mjs': 'export function writeTape() { return 0o644; }\n',
      'src/perp-arb/ws-pool.mjs': 'export function sendWs(ws: any) { return ws.send(); }\n',
      'ops/setup.sh': '#!/usr/bin/env bash\nchmod 0755 /data/arb\n',
      'README.md': '# Demo\n',
    }, 'feat(core): bootstrap runtime modules');

    // Second author commit modifying only lines 3-4 of mixed.ts (to test split-ownership suspectIntro -> null)
    gitCommit(repo, {
      'src/core/mixed.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 30;\nexport const d = 40;\n',
    }, 'feat(core): tune mixed constants c and d');

    // Clean negative controls (files NOT subsequently touched by any logic-fix)
    const cleanFeatHash = gitCommit(repo, {
      'src/perp-arb/metrics.mjs': 'export const metrics = () => ({ ok: true });\n',
    }, 'feat(perp-arb): add clean metrics exporter');
    const cleanRefactorHash = gitCommit(repo, {
      'src/core/clean-helper.ts': 'export const helper = (v: number) => v * 2;\n',
    }, 'refactor(core): tidy clean helper formatting');

    // Dirty feat (file WILL be touched by a later logic-fix -> MUST be excluded from negativeControls)
    const dirtyFeatHash = gitCommit(repo, {
      'src/perp-arb/ws-pool.mjs': 'export function sendWs(ws: any) { return ws.send("v2"); }\n',
    }, 'feat(perp-arb): send v2 payloads over ws');

    // Structural-fix commits (non-prod only + keylo-style cycle/boundary/facade/host-trait refactors)
    const structuralFixtures = [
      [{ 'README.md': '# Demo v2\n', 'test/sample.test.mjs': 'export const t = 1;\n' }, 'fix(docs): clarify README and sample test'],
      [{ 'src/core/host.ts': 'export interface OrchestratorHost {}\n' }, 'fix(core): expose OrchestratorHost trait and zero boundaries cycle baseline'],
      [{ 'src/core/cycle.ts': 'export const acyclic = true;\n' }, 'fix(engines): break login_profiles <-> state dependency cycle'],
      [{ 'src/core/facade.ts': 'export const thin = true;\n' }, 'fix(browser): thin mcp/computer facade to eliminate mod <-> submodule cycles'],
      [{ 'src/core/layer.ts': 'export const layer = 1;\n' }, 'fix(engines): sever keylo_core cross-layer imports and lock boundary'],
      [{ 'src/core/ctx.ts': 'export const ctx = {};\n' }, 'fix(core): extract orchestrator ctx, actor_state, and acyclic leaf helpers'],
      [{ 'src/core/team.ts': 'export const team = 1;\n' }, 'fix(core): decouple mcp/team from state and orchestrator via TeamHost'],
    ];
    const structuralHashes = structuralFixtures.map(([files, msg]) => gitCommit(repo, files, msg));

    // Logic-fix commits: concentrated blame, pure addition, split blame, safety overrides, permissions & WS themes
    const concentratedFixHash = gitCommit(repo, {
      'src/auth/oauth.ts': 'export function handleCallback(err: string) {\n  validateState();\n  if (err) return err;\n  return "ok";\n}\n',
    }, 'fix(engines): validate OAuth callback state before checking error query param');

    const pureAddFixHash = gitCommit(repo, {
      'src/core/lock.ts': 'export function dropLock() {\n  const legacyA = 1;\n  const legacyB = 2;\n  return legacyA + legacyB;\n}\nexport function unlockOnDrop() { return true; }\n',
    }, 'fix(core): explicitly unlock HostLock in Drop to avoid fork() flock race');

    const splitBlameFixHash = gitCommit(repo, {
      'src/core/mixed.ts': 'export const a = 100;\nexport const b = 200;\nexport const c = 300;\nexport const d = 400;\n',
    }, 'fix(core): harden TOCTOU file writes across mixed state');

    const safetyOverride1 = gitCommit(repo, {
      'src/core/deadline.ts': 'export const waitCancelled = true;\n',
    }, 'fix(daemon): use wait_cancelled and checked_deadline_after in keylod and lock ratchet rules');

    const safetyOverride2 = gitCommit(repo, {
      'src/auth/argv.ts': 'export const redactArgv = true;\n',
    }, 'fix(engines): migrate engines to shared safety primitives and block secret tokens in argv');

    const permFix1 = gitCommit(repo, {
      'src/perp-arb/tape.mjs': 'export function writeTape() { return 0o660; }\n',
    }, 'fix(perp-arb): write tape gzip files with 0660 group-writable permissions');

    const permFix2 = gitCommit(repo, {
      'ops/setup.sh': '#!/usr/bin/env bash\nchmod 2775 /data/arb\n',
    }, 'fix(ops): align perp-arb data dir to arb-ops 2775');

    const wsFix1 = gitCommit(repo, {
      'src/perp-arb/ws-pool.mjs': 'export function sendWs(ws: any) { if (ws.readyState !== 1) return false; return ws.send("v2"); }\n',
    }, 'fix(perp-arb): WS readyState guards and reconnect re-seed');

    const wsFix2 = gitCommit(repo, {
      'src/perp-arb/ws-pool.mjs': 'export function sendWs(ws: any) { if (ws.readyState !== 1) return false; return ws.send("dedup"); }\n',
    }, 'fix(perp-arb): enforce unconditional per-venue dedup in HlMarketWsPool');

    const nonWsFix = gitCommit(repo, {
      'src/news-trading/poller.mjs': 'export const poll = () => true;\n',
    }, 'fix(news-trading): prune closed ledger rows and persist poll offset');

    const logicHashes = [
      concentratedFixHash, pureAddFixHash, splitBlameFixHash, safetyOverride1, safetyOverride2,
      permFix1, permFix2, wsFix1, wsFix2, nonWsFix,
    ];

    const report = mineBugHistory(repo, { split: 'all', limit: 60, sinceDays: 90 });

    // 1. Classification precision
    const logicSet = new Set(report.logicFixes.map(c => c.hash));
    const structSet = new Set(report.structuralFixes.map(c => c.hash));
    for (const h of structuralHashes) {
      assert.ok(structSet.has(h), `expected structural-fix for ${h}`);
      assert.ok(!logicSet.has(h), `structural commit ${h} must not be in logicFixes`);
    }
    for (const h of logicHashes) {
      assert.ok(logicSet.has(h), `expected logic-fix for ${h}`);
      assert.ok(!structSet.has(h), `logic commit ${h} must not be in structuralFixes`);
    }

    // 2. suspectIntro: pure addition -> null, split blame (50%) -> null, concentrated single-commit -> low confidence introHash
    const pureAddItem = report.logicFixes.find(c => c.hash === pureAddFixHash);
    assert.equal(pureAddItem.suspectIntro, null, 'pure addition fix must never call blame or invent suspectIntro');

    const splitItem = report.logicFixes.find(c => c.hash === splitBlameFixHash);
    assert.equal(splitItem.suspectIntro, null, '50/50 multi-commit deleted lines must return suspectIntro=null');

    const concItem = report.logicFixes.find(c => c.hash === concentratedFixHash);
    assert.ok(concItem.suspectIntro, 'concentrated deletion from single non-merge commit must attach suspectIntro');
    assert.equal(concItem.suspectIntro.hash, introHash);
    assert.equal(concItem.suspectIntro.confidence, 'low');
    assert.equal(concItem.suspectIntro.matchedLines, concItem.suspectIntro.totalDeletedLines);
    assert.ok(concItem.suspectIntro.totalDeletedLines >= 2);

    // 3. recurrenceClusters: file hotspot, meaningful subdir hotspot, and themes (permissions, ws, concurrency-lock)
    const fileCluster = report.recurrenceClusters.find(c => c.kind === 'file' && c.key === 'src/perp-arb/ws-pool.mjs');
    assert.ok(fileCluster && fileCluster.count === 2, `expected ws-pool.mjs file cluster x2: ${JSON.stringify(report.recurrenceClusters)}`);
    const dirCluster = report.recurrenceClusters.find(c => c.kind === 'dir' && c.key === 'src/perp-arb');
    assert.ok(dirCluster && dirCluster.count >= 3, `expected src/perp-arb dir cluster: ${JSON.stringify(report.recurrenceClusters)}`);
    assert.ok(
      !report.recurrenceClusters.some(c => c.kind === 'dir' && (c.key === '.' || c.key === 'src')),
      'generic dirs "." and "src" must be excluded from dir clusters'
    );
    assert.ok(
      report.recurrenceClusters.some(c => c.kind === 'theme' && c.theme === 'permissions' && c.count >= 2),
      `expected permissions theme cluster: ${JSON.stringify(report.recurrenceClusters)}`
    );
    const wsCluster = report.recurrenceClusters.find(c => c.kind === 'theme' && c.theme === 'ws' && c.count >= 2);
    assert.ok(wsCluster, `expected ws theme cluster: ${JSON.stringify(report.recurrenceClusters)}`);
    assert.ok(!wsCluster.commits.includes(nonWsFix.slice(0, 7)), 'news-trading scope must not false-match ws theme');
    assert.ok(
      report.recurrenceClusters.some(c => c.kind === 'theme' && c.theme === 'concurrency-lock' && c.count >= 2),
      `expected concurrency-lock theme cluster: ${JSON.stringify(report.recurrenceClusters)}`
    );

    // 4. negativeControls: clean feat/refactor kept; later-fixed feat excluded
    const negSet = new Set(report.negativeControls.map(c => c.hash));
    assert.ok(negSet.has(cleanFeatHash), 'clean feat in overlapping prod dir must appear in negativeControls');
    assert.ok(negSet.has(cleanRefactorHash), 'clean refactor in overlapping prod dir must appear in negativeControls');
    assert.ok(!negSet.has(dirtyFeatHash), 'feat touching file later fixed by logic-fix must be excluded from negativeControls');

    // 5. Read-only, unconfigured ratchetCoverage & canonical audit --mine holdout command
    assert.equal(report.ratchetCoverage.configured, false);
    assert.match(report.holdout.command, /^code-ratchet audit .+ --mine --split holdout$/);
    assert.equal(fs.existsSync(path.join(repo, '.ratchet.json')), false, 'mineBugHistory must never write .ratchet.json');
  });
});

test('Arch Contract 11: mineBugHistory deterministic dev/holdout zero-leakage, <4KB formatter, coverage, CLI & Crash Early', () => {
  withTempDir(repo => {
    execSync('git init -q', { cwd: repo });
    writeConfig(repo, makeBaseConfig({
      roots: ['src'],
      patterns: [{ id: 'no-raw-mode', pattern: '0o644', budget: {} }],
      boundaries: { mode: 'error', noCycles: { enabled: true, mode: 'error' }, rules: [{ id: 'r1', from: 'src/a/**', deny: ['src/b/**'] }] },
      layout: { mode: 'error', rules: [{ id: 'l1', dir: 'src', maxEntries: 50 }] },
      extraChecks: [{ name: 'unit-smoke', command: 'echo ok' }],
    }));
    gitCommit(repo, {
      '.ratchet.json': fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'),
      'src/mod/base.mjs': 'export const base = 1;\n',
    }, 'chore(repo): init config and base module');

    // Create logic-fixes & clean negativeControls until both dev and holdout splits are guaranteed populated (zero flake)
    const uniqueFileByHash = new Map();
    let logicDevCnt = 0;
    let logicHoldoutCnt = 0;
    for (let i = 0; i < 40 && (i < 16 || logicDevCnt < 2 || logicHoldoutCnt < 2); i++) {
      const rel = `src/mod/bug-unique-${i}.mjs`;
      const h = gitCommit(
        repo,
        { [rel]: `export const bug${i} = ${i};\n` },
        `fix(mod): resolve runtime ws reconnect race failure case #${i} with extended diagnostic context for budget check`
      );
      uniqueFileByHash.set(h, rel);
      if (expectedSplit(h) === 'holdout') logicHoldoutCnt++;
      else logicDevCnt++;
    }
    let negDevCnt = 0;
    let negHoldoutCnt = 0;
    for (let i = 0; i < 40 && (i < 8 || negDevCnt < 2 || negHoldoutCnt < 2); i++) {
      const rel = `src/mod/clean-unique-${i}.mjs`;
      const h = gitCommit(
        repo,
        { [rel]: `export const clean${i} = ${i};\n` },
        `feat(mod): implement deterministic pure feature #${i}`
      );
      uniqueFileByHash.set(h, rel);
      if (expectedSplit(h) === 'holdout') negHoldoutCnt++;
      else negDevCnt++;
    }

    const dev = mineBugHistory(repo, { split: 'dev', limit: 60, sinceDays: 90 });
    const holdout = mineBugHistory(repo, { split: 'holdout', limit: 60, sinceDays: 90 });
    const all = mineBugHistory(repo, { split: 'all', limit: 60, sinceDays: 90 });

    // Deterministic partition invariants
    assert.ok(dev.logicFixes.length > 0 && holdout.logicFixes.length > 0, 'both dev and holdout logicFixes must be non-empty');
    assert.ok(dev.negativeControls.length > 0 && holdout.negativeControls.length > 0, 'both dev and holdout negativeControls must be non-empty');
    assert.equal(dev.logicFixes.length + holdout.logicFixes.length, all.logicFixes.length);
    assert.equal(dev.negativeControls.length + holdout.negativeControls.length, all.negativeControls.length);
    assert.equal(dev.holdout.withheld, true);
    assert.equal(dev.holdout.logicFixes, holdout.logicFixes.length);
    assert.equal(dev.holdout.negativeControls, holdout.negativeControls.length);
    assert.match(dev.holdout.command, /^code-ratchet audit .+ --mine --split holdout$/);
    assert.equal(holdout.holdout.withheld, false);

    for (const item of all.logicFixes) {
      assert.equal(item.split, expectedSplit(item.hash), `split formula mismatch for ${item.hash}`);
    }
    for (const item of all.negativeControls) {
      assert.equal(item.split, expectedSplit(item.hash), `neg-control split mismatch for ${item.hash}`);
    }

    // STRICT ZERO-LEAKAGE: zero holdout hashes, shortHashes, subjects, or unique files in dev JSON or text
    const devJsonStr = JSON.stringify(dev);
    const devLines = formatMineReport(dev);
    const devText = devLines.join('\n');
    const holdoutLines = formatMineReport(holdout);
    const holdoutText = holdoutLines.join('\n');

    for (const hItem of [...holdout.logicFixes, ...holdout.negativeControls]) {
      const uniqueFile = uniqueFileByHash.get(hItem.hash);
      assert.ok(!devJsonStr.includes(hItem.hash), `dev JSON leaked holdout hash ${hItem.hash}`);
      assert.ok(!devJsonStr.includes(hItem.shortHash), `dev JSON leaked holdout shortHash ${hItem.shortHash}`);
      assert.ok(!devJsonStr.includes(hItem.subject), `dev JSON leaked holdout subject ${hItem.subject}`);
      assert.ok(!devJsonStr.includes(uniqueFile), `dev JSON leaked holdout file ${uniqueFile}`);
      assert.ok(!devText.includes(hItem.shortHash), `dev text leaked holdout shortHash ${hItem.shortHash}`);
      assert.ok(!devText.includes(hItem.subject), `dev text leaked holdout subject ${hItem.subject}`);
      assert.ok(!devText.includes(uniqueFile), `dev text leaked holdout file ${uniqueFile}`);
    }

    // < 4KB UTF-8 formatter budget for both dev and holdout
    assert.ok(Buffer.byteLength(devText, 'utf8') <= 4096, `dev text exceeded 4KB: ${Buffer.byteLength(devText, 'utf8')}`);
    assert.ok(Buffer.byteLength(holdoutText, 'utf8') <= 4096, `holdout text exceeded 4KB: ${Buffer.byteLength(holdoutText, 'utf8')}`);
    assert.match(devText, /Holdout\s*:\s*WITHHELD/);
    assert.match(devText, /code-ratchet audit .+ --mine --split holdout/);
    assert.match(devText, /REVIEW\.md/);
    assert.match(holdoutText, /BLIND EVAL SPLIT|holdout/i);

    // Configured .ratchet.json coverage summary
    assert.equal(dev.ratchetCoverage.configured, true);
    assert.equal(dev.ratchetCoverage.boundaries.enabled, true);
    assert.equal(dev.ratchetCoverage.boundaries.ruleCount, 1);
    assert.equal(dev.ratchetCoverage.boundaries.noCycles, true);
    assert.equal(dev.ratchetCoverage.layout.enabled, true);
    assert.equal(dev.ratchetCoverage.layout.ruleCount, 1);
    assert.deepEqual(dev.ratchetCoverage.patterns.ids, ['no-raw-mode']);
    assert.deepEqual(dev.ratchetCoverage.extraChecks, ['unit-smoke']);
    assert.ok(dev.ratchetCoverage.ruleCount >= 4);

    // CLI audit --mine end-to-end (--json, --out, text)
    const outFile = path.join(repo, '.tmp-mine-out.json');
    try {
      const cliJson = JSON.parse(execFileSync(
        process.execPath,
        [CLI, 'audit', repo, '--mine', '--split', 'dev', '--limit', '40', '--since', '30', '--json'],
        { encoding: 'utf8' }
      ));
      assert.equal(cliJson.split, 'dev');
      assert.equal(cliJson.holdout.withheld, true);
      assert.match(cliJson.holdout.command, /^code-ratchet audit .+ --mine --split holdout$/);
      assert.equal(cliJson.logicFixes.length, dev.logicFixes.length);

      const cliOutSummary = JSON.parse(execFileSync(
        process.execPath,
        [CLI, 'audit', repo, '--mine', '--split', 'holdout', '--json', '--out', outFile],
        { encoding: 'utf8' }
      ));
      assert.equal(cliOutSummary.ok, true);
      assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).logicFixes.length, holdout.logicFixes.length);

      const cliText = execFileSync(process.execPath, [CLI, 'audit', repo, '--mine', '--split', 'dev'], { encoding: 'utf8' });
      assert.ok(Buffer.byteLength(cliText, 'utf8') <= 4100);
      assert.match(cliText, /Bug-History Exam/);
      assert.match(cliText, /code-ratchet audit .+ --mine --split holdout/);
    } finally {
      fs.rmSync(outFile, { force: true });
    }
  });

  // Crash Early API & CLI validation (table-driven)
  withTempDir(nonGitDir => {
    const apiBadCases = [
      () => mineBugHistory('', {}),
      () => mineBugHistory(path.join(nonGitDir, 'does-not-exist'), {}),
      () => mineBugHistory(nonGitDir, {}),
      () => mineBugHistory(ROOT, { split: 'train' }),
      () => mineBugHistory(ROOT, { limit: 0 }),
      () => mineBugHistory(ROOT, { limit: 501 }),
      () => mineBugHistory(ROOT, { limit: 1.5 }),
      () => mineBugHistory(ROOT, { sinceDays: 0 }),
      () => mineBugHistory(ROOT, { sinceDays: 3651 }),
      () => mineBugHistory(ROOT, { sinceDays: Number.NaN }),
    ];
    for (const fn of apiBadCases) {
      assert.throws(fn, err => err?.code === 'INVALID_ARGUMENT', `expected INVALID_ARGUMENT for ${fn.toString()}`);
    }
  });

  const cliBadCases = [
    { argv: ['audit', ROOT, '--mine', '--split', 'bogus'], match: /Unsupported --split/ },
    { argv: ['audit', ROOT, '--mine', '--limit', '0'], match: /Invalid --limit/ },
    { argv: ['audit', ROOT, '--mine', '--limit', '501'], match: /Invalid --limit/ },
    { argv: ['audit', ROOT, '--mine', '--since', '0'], match: /Invalid --since/ },
    { argv: ['audit', ROOT, '--mine', '--since', '4000'], match: /Invalid --since/ },
    { argv: ['audit', ROOT, '--mine', '--unknown-flag'], match: /Unknown or unsupported flag/ },
    { argv: ['audit', ROOT, '--brief', '--mine'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--recast', '--mine'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--brief', '--recast'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--brief', '--recast', '--mine'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--brief', '--impact', 'src/contracts.mjs'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--recast', '--impact', 'src/contracts.mjs'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--mine', '--impact', 'src/contracts.mjs'], match: /Cannot combine --brief, --recast, --mine, and --impact/ },
    { argv: ['audit', ROOT, '--impact', 'src/contracts.mjs', '--limit', '10'], match: /Flags --limit, --since, and --split require --mine/ },
    { argv: ['audit', ROOT, '--split', 'dev'], match: /Flags --limit, --since, and --split require --mine/ },
    { argv: ['audit', ROOT, '--limit', '10'], match: /Flags --limit, --since, and --split require --mine/ },
    { argv: ['audit', ROOT, '--since', '30'], match: /Flags --limit, --since, and --split require --mine/ },
    { argv: ['audit', ROOT, '--brief', '--split', 'dev'], match: /Flags --limit, --since, and --split require --mine/ },
    { argv: ['mine', ROOT], match: /Unknown command: mine/ },
    { argv: ['recast', ROOT], match: /Unknown command: recast/ },
  ];
  for (const { argv, match } of cliBadCases) {
    let failed = false;
    try {
      execFileSync(process.execPath, [CLI, ...argv, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      failed = true;
      assert.equal(err.status, 2, `expected exit 2 for ${argv.join(' ')}`);
      const payload = JSON.parse(String(err.stdout || '{}'));
      assert.equal(payload.ok, false);
      assert.equal(payload.error?.code, 'INVALID_ARGUMENT');
      assert.match(payload.error?.message ?? '', match, `unexpected error message for ${argv.join(' ')}`);
    }
    assert.ok(failed, `CLI should reject invalid args: ${argv.join(' ')}`);
  }
});

test('Arch Contract 12: Parity guard, Crash-Early schema validation & config-diff anti-gaming (paired positive + anti-false-positive)', () => {
  // 10A. resolveParityConfig defaults & explicit modes
  assert.deepEqual(resolveParityConfig(undefined), { mode: 'off', groups: [] });
  assert.deepEqual(resolveParityConfig({}), { mode: 'off', groups: [] });
  const inferredWarn = resolveParityConfig({
    groups: [{ id: 'readme-i18n', files: ['README.md', 'README.zh-CN.md'], reason: 'Keep docs synced' }],
  });
  assert.equal(inferredWarn.mode, 'warn');
  assert.equal(inferredWarn.groups.length, 1);

  // 10B. findMatchingParityGroups exact vs glob & anti-false-positive suffix collision
  const parityCfg = {
    mode: 'warn',
    groups: [
      { id: 'manifests', files: ['package.json', 'plugin.json', '.claude-plugin/plugin.json'], reason: 'Keep versions synced' },
      { id: 'hooks-glob', files: ['src/hooks/*.mjs', 'docs/hooks.md'], reason: 'Sync hook docs' },
    ],
  };
  const partialManifest = findMatchingParityGroups(['.claude-plugin\\plugin.json'], parityCfg);
  assert.equal(partialManifest.length, 1);
  assert.equal(partialManifest[0].id, 'manifests');
  assert.deepEqual(partialManifest[0].touched, ['.claude-plugin/plugin.json']);
  assert.deepEqual(
    partialManifest[0].untouched,
    ['package.json', 'plugin.json'],
    'nested .claude-plugin/plugin.json must NOT falsely match root plugin.json'
  );

  const globMatch = findMatchingParityGroups(['./src/hooks/pre-edit.mjs'], parityCfg);
  assert.equal(globMatch.length, 1);
  assert.deepEqual(globMatch[0].touched, ['src/hooks/pre-edit.mjs']);
  assert.deepEqual(globMatch[0].untouched, ['docs/hooks.md']);

  assert.deepEqual(findMatchingParityGroups(['src/unrelated.mjs'], parityCfg), []);
  assert.deepEqual(findMatchingParityGroups(['plugin.json'], { ...parityCfg, mode: 'off' }), []);

  // 10C. collectParityReminder: partial fires concise reminder; full group / unrelated / off return null
  const rem = collectParityReminder(new Set(['plugin.json']), { parity: parityCfg });
  assert.ok(rem);
  assert.equal(rem.kind, 'parity');
  assert.equal(rem.groups.length, 1);
  assert.match(rem.message, /\[code-ratchet\] \[parity:manifests\] Staged plugin\.json; verify untouched sibling\(s\): package\.json, \.claude-plugin\/plugin\.json \(Keep versions synced\)/);

  assert.equal(
    collectParityReminder(new Set(['package.json', 'plugin.json', '.claude-plugin/plugin.json']), { parity: parityCfg }),
    null,
    'full parity group staged must not fire reminder'
  );
  assert.equal(collectParityReminder(new Set(['src/unrelated.mjs']), { parity: parityCfg }), null);
  assert.equal(collectParityReminder(new Set(['plugin.json']), { parity: { ...parityCfg, mode: 'off' } }), null);

  // 10D. parseRatchetConfig parity schema validation (table-driven)
  const validParityConfigs = [
    { version: 1, parity: { mode: 'off', groups: [] } },
    { version: 1, parity: { groups: [{ id: 'g1', files: ['a.js', 'b.js'] }] } },
    { version: 1, parity: { mode: 'error', groups: [{ id: 'g1', files: ['a.js', 'b.js'], reason: 'keep parity' }] } },
  ];
  for (const cfg of validParityConfigs) {
    assert.doesNotThrow(() => parseRatchetConfig(cfg), `should accept valid parity config ${JSON.stringify(cfg)}`);
  }

  const invalidParityConfigs = [
    { version: 1, parity: 'warn' },
    { version: 1, parity: { mode: 'warn', unknownKey: true } },
    { version: 1, parity: { mode: 'strict', groups: [] } },
    { version: 1, parity: { mode: 'warn', groups: {} } },
    { version: 1, parity: { mode: 'warn', groups: ['not-an-object'] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'g', files: ['a', 'b'], extra: 1 }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: '   ', files: ['a', 'b'] }] } },
    {
      version: 1,
      parity: {
        mode: 'warn',
        groups: [
          { id: 'dup', files: ['a', 'b'] },
          { id: 'dup', files: ['c', 'd'] },
        ],
      },
    },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'too-short', files: ['only-one'] }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'dup-norm', files: ['README.md', './README.md'], reason: 'dup' }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'win-dup', files: ['src/a.mjs', 'src\\a.mjs'] }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'slash-only', files: ['./', '/'] }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'empty-file', files: ['a', '  '] }] } },
    { version: 1, parity: { mode: 'warn', groups: [{ id: 'bad-reason', files: ['a', 'b'], reason: 42 }] } },
  ];
  for (const bad of invalidParityConfigs) {
    assert.throws(
      () => parseRatchetConfig(bad),
      err => err?.code === 'VALIDATION_ERROR',
      `should reject invalid parity config ${JSON.stringify(bad)}`
    );
  }

  // 10E. config-diff anti-gaming: relaxations blocked, tightening / additions allowed
  const baseWithParity = {
    version: 1,
    parity: {
      mode: 'error',
      groups: [{ id: 'sync-a', files: ['a.mjs', 'b.mjs'], reason: 'keep in sync' }],
    },
  };
  const diffEdit = (oldObj, newObj) => classifyRatchetConfigEdit(JSON.stringify(oldObj), JSON.stringify(newObj));

  // Allowed edits
  assert.equal(diffEdit({ version: 1 }, baseWithParity).allow, true, 'adding parity section must be allowed');
  assert.equal(
    diffEdit(
      { version: 1, parity: { mode: 'warn', groups: [{ id: 'sync-a', files: ['a.mjs', 'b.mjs'] }] } },
      {
        version: 1,
        parity: {
          mode: 'error',
          groups: [
            { id: 'sync-a', files: ['a.mjs', 'b.mjs', 'c.mjs'], reason: 'expanded' },
            { id: 'sync-b', files: ['x.mjs', 'y.mjs'], reason: 'new group' },
          ],
        },
      }
    ).allow,
    true,
    'tightening mode and adding parity groups/files must be allowed'
  );

  // Relaxations (must require approval)
  const relaxationCases = [
    ['removing parity section', { version: 1 }],
    ['weakening error -> warn', { ...baseWithParity, parity: { ...baseWithParity.parity, mode: 'warn' } }],
    ['weakening error -> off', { ...baseWithParity, parity: { ...baseWithParity.parity, mode: 'off' } }],
    ['omitting error mode (drops to warn)', { ...baseWithParity, parity: { groups: baseWithParity.parity.groups } }],
    ['removing parity group', { ...baseWithParity, parity: { mode: 'error', groups: [] } }],
    [
      'removing file from parity group',
      { ...baseWithParity, parity: { mode: 'error', groups: [{ id: 'sync-a', files: ['a.mjs', 'c.mjs'] }] } },
    ],
  ];
  for (const [label, mutated] of relaxationCases) {
    const res = diffEdit(baseWithParity, mutated);
    assert.equal(res.allow, false, `${label} must be flagged as relaxation`);
    assert.ok(res.relaxations.length > 0, `${label} must report relaxation details`);
  }
});

test('Arch Contract 13: Design-time impact analysis, O(1) pre-edit cache brief & audit --impact CLI', () => {
  withTempDir(repo => {
    const files = {
      'src/shared/core.mjs': 'export function calc(x) { return x + 1; }\n',
      'src/shared/mirror.mjs': 'export function calcMirror(x) { return x + 1; }\n',
      'src/shared/cochanged.mjs': 'export const VERSION = 1;\n',
      'src/shared/bulk-noise.mjs': 'export const NOISE = 0;\n',
      'src/leaf/helper.mjs': 'export const leafOnly = () => 1;\n',
      'src/other/unrelated.mjs': 'export const unrelated = true;\n',
      'src/entry/cli.mjs': 'import { runApp0 } from "../app/app0.mjs";\nexport const main = () => runApp0();\n',
      'test/core-api.test.mjs': 'import { calc } from "../src/shared/core.mjs";\nconsole.log(calc(1));\n',
      'test/core.test.mjs': 'console.log("stem test");\n',
      'REVIEW.md': [
        '# Review Hazards',
        '',
        '## Shared Core',
        '- `src/shared/core.mjs` has 9+ callers: never change return shape without checking callers.',
        '- Parity group `core-mirror` requires updating mirror.mjs alongside core.mjs.',
        '- All exports under `src/shared/` must remain synchronous.',
        '',
        '## Unrelated Area',
        '- `src/other/unrelated.mjs` needs special timeout handling only.',
        '',
      ].join('\n'),
    };
    for (let i = 0; i < 5; i++) {
      files[`src/app/app${i}.mjs`] = `import { calc } from '../shared/core.mjs';\nexport const runApp${i} = () => calc(${i});\n`;
    }
    for (let i = 0; i < 4; i++) {
      files[`src/worker/work${i}.mjs`] = `import { calc } from '../shared/core.mjs';\nexport const runWork${i} = () => calc(${i});\n`;
    }
    for (let i = 0; i < 14; i++) {
      files[`src/bulk/b${i}.mjs`] = `export const B${i} = ${i};\n`;
    }
    const cfg = makeBaseConfig({
      roots: ['src'],
      commit: {
        mode: 'strict',
        calibrated: true,
        modules: {
          shared: { paths: ['src/shared/**'], risk: 'shared' },
          app: { paths: ['src/app/**'], risk: 'business' },
          worker: { paths: ['src/worker/**'], risk: 'infra' },
          leaf: { paths: ['src/leaf/**'], risk: 'business' },
        },
      },
      parity: {
        mode: 'warn',
        groups: [
          { id: 'core-mirror', files: ['src/shared/core.mjs', 'src/shared/mirror.mjs'], reason: 'Mirror contract' },
        ],
      },
    });
    writeFiles(repo, files);
    writeConfig(repo, cfg);
    gitInitAndCommit(repo, ['.']);

    // 3 focused co-change commits between core.mjs and cochanged.mjs
    for (let k = 1; k <= 3; k++) {
      fs.appendFileSync(path.join(repo, 'src/shared/core.mjs'), `// rev ${k}\n`);
      fs.appendFileSync(path.join(repo, 'src/shared/cochanged.mjs'), `// rev ${k}\n`);
      execFileSync('git', ['add', 'src/shared/core.mjs', 'src/shared/cochanged.mjs'], { cwd: repo });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', `feat(shared): rev ${k}`], { cwd: repo });
    }
    // Bulk commit touching 16 files (>12) must be skipped by co-change detector
    fs.appendFileSync(path.join(repo, 'src/shared/core.mjs'), '// bulk\n');
    fs.appendFileSync(path.join(repo, 'src/shared/bulk-noise.mjs'), '// bulk\n');
    for (let i = 0; i < 14; i++) {
      fs.appendFileSync(path.join(repo, `src/bulk/b${i}.mjs`), '// bulk\n');
    }
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'chore: bulk touch'], { cwd: repo });

    const beforeCfgRaw = fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8');
    const report = analyzeImpact(repo, ['src/shared/core.mjs']);
    assert.equal(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'), beforeCfgRaw, 'analyzeImpact must be 100% read-only');

    assert.equal(report.riskLevel, 'high');
    assert.equal(report.blastRadius.maxFanIn, 9);
    assert.equal(report.blastRadius.totalDirectDependents, 9);
    assert.ok(report.blastRadius.twoHopDependents.includes('src/entry/cli.mjs'));
    const spreadMods = report.blastRadius.crossModuleSpread.map(s => s.module);
    assert.ok(spreadMods.includes('app') && spreadMods.includes('worker'), `expected app & worker spread, got ${spreadMods}`);

    assert.equal(report.parity.length, 1);
    assert.deepEqual(report.parity[0].untouched, ['src/shared/mirror.mjs']);

    assert.ok(
      report.coChange.some(c => c.file === 'src/shared/cochanged.mjs' && c.coCount >= 3 && c.ratio >= 0.45),
      `expected cochanged.mjs in ${JSON.stringify(report.coChange)}`
    );
    assert.ok(
      !report.coChange.some(c => c.file === 'src/shared/bulk-noise.mjs'),
      'bulk commit (>12 files) must be skipped by co-change detector'
    );
    assert.ok(fs.existsSync(path.join(repo, '.git', 'code-ratchet.impact.cache.json')), 'co-change cache should be written under .git');
    // Cached second run returns identical co-change results
    const cachedReport = analyzeImpact(repo, ['src/shared/core.mjs']);
    assert.deepEqual(cachedReport.coChange, report.coChange);

    assert.ok(report.reviewHazards.length >= 2 && report.reviewHazards.length <= 5);
    assert.ok(
      report.reviewHazards.every(h => !h.text.includes('unrelated.mjs')),
      'unrelated REVIEW.md bullet must not leak into scoped hazards'
    );

    assert.equal(report.contractAnchors.length, 1);
    assert.equal(report.contractAnchors[0].module, 'shared');
    assert.equal(report.contractAnchors[0].allowCutover, true);

    assert.ok(report.companionTests.includes('test/core-api.test.mjs'), 'importing test must be listed');
    assert.ok(report.companionTests.includes('test/core.test.mjs'), 'stem-matched test must be listed');

    const text = formatImpactReport(report).join('\n');
    assert.ok(Buffer.byteLength(text, 'utf8') <= 4096, 'formatted impact report must fit < 4KB');
    assert.match(text, /Design-Time Impact Brief/);
    assert.match(text, /core-mirror/);
    assert.match(text, /cochanged\.mjs/);
    assert.match(text, /REVIEW\.md/);

    // 11B. lookupPreEditImpactBrief: cache-only O(1), triggers for hub/shared/parity/review, returns null for leaf
    const cacheFiles = {};
    for (let i = 0; i < 5; i++) {
      cacheFiles[`src/app/app${i}.mjs`] = { mtimeMs: 1, size: 1, ignoreFile: false, int: [['src/shared/core.mjs', 0, 1]], ext: [] };
    }
    for (let i = 0; i < 4; i++) {
      cacheFiles[`src/worker/work${i}.mjs`] = { mtimeMs: 1, size: 1, ignoreFile: false, int: [['src/shared/core.mjs', 0, 1]], ext: [] };
    }
    fs.writeFileSync(
      path.join(repo, '.git', 'code-ratchet.imports.cache.json'),
      JSON.stringify({ v: 5, fp: 'test', files: cacheFiles })
    );

    const hubBrief = lookupPreEditImpactBrief(repo, 'src/shared/core.mjs', cfg);
    assert.ok(hubBrief);
    assert.equal(hubBrief.fanIn, 9);
    assert.deepEqual(hubBrief.parityUntouched, ['src/shared/mirror.mjs']);
    assert.ok(hubBrief.reviewHits.length > 0);
    assert.ok(hubBrief.briefText.split('\n').length <= 8, 'briefText must stay <= 8 lines');
    assert.ok(hubBrief.briefText.length <= 600, 'briefText must stay <= 600 chars');
    assert.match(hubBrief.briefText, /Hard Cutover:/, 'hub pre-edit brief must include Hard Cutover reminder');

    const leafBrief = lookupPreEditImpactBrief(repo, 'src/leaf/helper.mjs', cfg);
    assert.equal(leafBrief, null, 'ordinary leaf file must return null immediately');

    // Stale/unknown cache version must be ignored by lookupPreEditImpactBrief instead of trusting stale schema
    fs.writeFileSync(
      path.join(repo, '.git', 'code-ratchet.imports.cache.json'),
      JSON.stringify({ v: 999, fp: 'test', files: cacheFiles })
    );
    const staleBrief = lookupPreEditImpactBrief(repo, 'src/shared/core.mjs', cfg);
    assert.equal(staleBrief?.fanIn ?? 0, 0, 'mismatched imports cache version must yield fanIn=0');
    // Restore valid v=5 cache for subsequent assertions
    fs.writeFileSync(
      path.join(repo, '.git', 'code-ratchet.imports.cache.json'),
      JSON.stringify({ v: 5, fp: 'test', files: cacheFiles })
    );

    // 11C. CLI audit --impact modes: explicit dir, cwd without dir, auto git changed files, clean tree error
    const cliJson = JSON.parse(
      execFileSync(process.execPath, [CLI, 'audit', repo, '--impact', 'src/shared/core.mjs', '--json'], { encoding: 'utf8' })
    );
    assert.equal(cliJson.riskLevel, 'high');
    assert.equal(cliJson.blastRadius.maxFanIn, 9);

    const cliCwdJson = JSON.parse(
      execFileSync(process.execPath, [CLI, 'audit', '--impact', 'src/shared/core.mjs', '--json'], { cwd: repo, encoding: 'utf8' })
    );
    assert.deepEqual(cliCwdJson.targets, ['src/shared/core.mjs']);

    // Clean tree with no files -> exit 2 INVALID_ARGUMENT
    let cleanFailed = false;
    try {
      execFileSync(process.execPath, [CLI, 'audit', repo, '--impact', '--json'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      cleanFailed = true;
      assert.equal(err.status, 2);
      assert.equal(JSON.parse(err.stdout).error?.code, 'INVALID_ARGUMENT');
    }
    assert.ok(cleanFailed, 'audit --impact with clean tree and no files must fail with INVALID_ARGUMENT');

    // Dirty tree with no files -> auto-picks changed files
    fs.appendFileSync(path.join(repo, 'src/shared/core.mjs'), '// dirty\n');
    const autoChangedJson = JSON.parse(
      execFileSync(process.execPath, [CLI, 'audit', repo, '--impact', '--json'], { encoding: 'utf8' })
    );
    assert.deepEqual(autoChangedJson.targets, ['src/shared/core.mjs']);

    // 11D. Security: reject .. escape, outside symlink, and dangling outside symlinks (while allowing internal symlinks)
    assert.throws(
      () => analyzeImpact(repo, ['../escape.mjs']),
      err => err?.code === 'INVALID_ARGUMENT'
    );
    withTempDir(outsideDir => {
      const outsideFile = path.join(outsideDir, 'secret.mjs');
      fs.writeFileSync(outsideFile, 'export const s = 1;\n');
      fs.symlinkSync(outsideFile, path.join(repo, 'src', 'escape-link.mjs'));
      fs.symlinkSync(path.join(outsideDir, 'nonexistent-secret.mjs'), path.join(repo, 'src', 'dangling-outside.mjs'));
      fs.symlinkSync('../../../nonexistent-outside.mjs', path.join(repo, 'src', 'dangling-rel.mjs'));
      fs.symlinkSync(path.join(outsideDir, 'missing-dir'), path.join(repo, 'src', 'dangling-dir'));
      fs.symlinkSync('./shared/core.mjs', path.join(repo, 'src', 'internal-link.mjs'));
      for (const badTarget of [
        'src/escape-link.mjs',
        'src/dangling-outside.mjs',
        'src/dangling-rel.mjs',
        'src/dangling-dir/sub.mjs',
      ]) {
        assert.throws(
          () => analyzeImpact(repo, [badTarget]),
          err => err?.code === 'INVALID_ARGUMENT',
          `expected INVALID_ARGUMENT for escaping symlink ${badTarget}`
        );
      }
      assert.doesNotThrow(
        () => analyzeImpact(repo, ['src/internal-link.mjs']),
        'internal symlink inside repo must remain allowed'
      );
    });

    // 11D2. Strict <= 4096-byte UTF-8 budget in formatImpactReport (boundary zone + giant single line)
    const denseReport = {
      ...report,
      parity: Array.from({ length: 5 }, (_, i) => ({
        id: `parity-group-${i}`,
        untouched: Array.from({ length: 6 }, (_, j) => `packages/service-${i}/src/very-long-sibling-module-${j}.mjs`),
        reason: 'Keep synchronized across all deployment targets and generated contract schemas',
      })),
      coChange: Array.from({ length: 6 }, (_, i) => ({
        file: `packages/service-${i}/src/frequently-cochanged-companion-file-name-${i}.mjs`,
        coCount: 5,
        targetCommits: 6,
        ratio: 0.83,
      })),
      reviewHazards: Array.from({ length: 5 }, (_, i) => ({
        heading: `Critical Hazard Section ${i}`,
        text: 'X'.repeat(420) + ` #${i}`,
      })),
    };
    const denseBytes = Buffer.byteLength(formatImpactReport(denseReport).join('\n'), 'utf8');
    assert.ok(denseBytes <= 4096, `dense formatted report overflowed 4KB budget: ${denseBytes} bytes`);

    const giantLineReport = {
      ...report,
      targets: [`src/${'long-segment/'.repeat(350)}target.mjs`],
    };
    const giantBytes = Buffer.byteLength(formatImpactReport(giantLineReport).join('\n'), 'utf8');
    assert.ok(giantBytes <= 4096, `giant-line formatted report overflowed 4KB budget: ${giantBytes} bytes`);
  });

  // 11E. Non-git repo without .ratchet.json or REVIEW.md fails open cleanly
  withTempDir(nonGitRepo => {
    writeFiles(nonGitRepo, {
      'src/a.mjs': 'export const a = 1;\n',
      'src/b.mjs': 'import { a } from "./a.mjs";\nexport const b = a + 1;\n',
      'test/a.test.mjs': 'import { a } from "../src/a.mjs";\nconsole.log(a);\n',
    });
    const res = analyzeImpact(nonGitRepo, ['src/a.mjs']);
    assert.deepEqual(res.blastRadius.directDependents, ['src/b.mjs']);
    assert.deepEqual(res.coChange, []);
    assert.deepEqual(res.parity, []);
    assert.deepEqual(res.reviewHazards, []);
    assert.deepEqual(res.companionTests, ['test/a.test.mjs']);
    assert.equal(lookupPreEditImpactBrief(nonGitRepo, 'src/a.mjs', null), null);
  });
});

test('Arch Contract 14: REVIEW.md skips blockquotes/HTML comments/self-match & CLI check warms imports cache without boundaries', () => {
  // 1. REVIEW.md noise filtering + real rule preservation (positive + negative)
  withTempDir(repo => {
    execSync('git init -q', { cwd: repo });
    writeFiles(repo, {
      'ops/setup-tokyo-arb.sh': '#!/bin/sh\necho ok\n',
      'ops/real-guarded.sh': '#!/bin/sh\necho guarded\n',
      'AGENTS.md': '# Agents\n',
      'REVIEW.md': [
        '# Semantic Review Rules',
        '<!-- code-ratchet mine blind-test ops/setup-tokyo-arb.sh -->',
        '<!-- multi-line',
        'comment mentioning ops/setup-tokyo-arb.sh and AGENTS.md',
        '-->',
        '> 仅收录静态工具管不到的红线（`ops/*.sh` 已由 `.ratchet.json` 硬封，见 `AGENTS.md`）。',
        '> 第二行引用也应被忽略 `ops/setup-tokyo-arb.sh`。',
        '',
        '1. **R1 · Real Rule**',
        '   - 凡改 `ops/real-guarded.sh` 必须检查幂等性与权限。',
        '   > 紧跟列表的引用说明 `ops/setup-tokyo-arb.sh` 不能混进上一条 bullet。',
        '',
        '普通段落提及 `ops/inline-note.sh` 仍应正常保留 <!-- inline ops/setup-tokyo-arb.sh -->。',
      ].join('\n'),
    });

    // Positive: blockquote, single/multi-line HTML comments, and inline comment do NOT trigger false positives
    assert.equal(lookupPreEditImpactBrief(repo, 'ops/setup-tokyo-arb.sh', null), null);
    assert.equal(lookupPreEditImpactBrief(repo, 'AGENTS.md', null), null);
    // Positive: editing REVIEW.md itself never echoes REVIEW.md rules back
    assert.equal(lookupPreEditImpactBrief(repo, 'REVIEW.md', null), null);

    // Negative (anti-false-positive): real bullet rule & normal paragraph outside quotes/comments STILL match
    const realHit = lookupPreEditImpactBrief(repo, 'ops/real-guarded.sh', null);
    assert.ok(realHit, 'real REVIEW.md rule must still trigger');
    assert.ok(realHit.reviewHits.some(h => h.text.includes('幂等性与权限')));
    assert.ok(realHit.reviewHits.every(h => !h.text.includes('setup-tokyo-arb.sh')));

    const inlineHit = lookupPreEditImpactBrief(repo, 'ops/inline-note.sh', null);
    assert.ok(inlineHit, 'plain paragraph outside HTML comment must still trigger');
    assert.ok(inlineHit.reviewHits.some(h => h.text.includes('ops/inline-note.sh')));
    assert.ok(inlineHit.reviewHits.every(h => !h.text.includes('setup-tokyo-arb.sh')));
  });

  // 2. CLI check warms code-ratchet.imports.cache.json even when boundaries is unconfigured (hooks/readonly stay clean)
  withTempDir(repo => {
    execSync('git init -q', { cwd: repo });
    const files = {
      'src/hub.mjs': 'export const hub = 1;\n',
      'src/leaf.mjs': 'export const leaf = 1;\n',
    };
    for (let i = 0; i < 8; i++) {
      files[`src/caller-${i}.mjs`] = `import { hub } from './hub.mjs';\nexport const c${i} = hub + ${i};\n`;
    }
    writeFiles(repo, files);
    const cfg = {
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      fileSize: { defaultMaxLines: 1000, maxLines: {} },
      functionSize: { enabled: true, defaultMaxLines: 150, maxLines: {} },
    };
    fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);
    const cachePath = path.join(repo, '.git', 'code-ratchet.imports.cache.json');

    // Negative: readOnly and hook runs must NOT write imports cache
    runCheck(repo, { readOnly: true });
    assert.equal(fs.existsSync(cachePath), false, 'readOnly check must not write imports cache');
    runCheck(repo, { isHook: true, changedOnly: true, changedRelSet: new Set(['src/hub.mjs']) });
    assert.equal(fs.existsSync(cachePath), false, 'hook check must not write imports cache');

    // Positive: normal non-readonly CLI check warms v=5 imports cache and enables O(1) fanIn brief
    const res = runCheck(repo);
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(cachePath), true, 'full CLI check must warm imports cache even without boundaries');
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(cached.v, 5);

    const hubBrief = lookupPreEditImpactBrief(repo, 'src/hub.mjs', cfg);
    assert.ok(hubBrief, 'high fan-in hub must now produce design-impact brief');
    assert.equal(hubBrief.fanIn, 8);
    assert.equal(lookupPreEditImpactBrief(repo, 'src/leaf.mjs', cfg), null, 'leaf file must stay silent');
  });
});

test('Arch Contract 15: git churn hotspots flag near-cap fix loops without altering verdict or flagging tests/small feats/stale history', () => {
  withTempDir(repo => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const padLines = n => Array.from({ length: n }, (_, i) => `const v_${i} = ${i};`).join('\n') + '\n';
    const commitAt = (files, msg, ageDays = 1) => {
      for (const [rel, body] of Object.entries(files)) {
        const full = path.join(repo, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
      }
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      const dateStr = new Date((nowSec - ageDays * 86400) * 1000).toISOString();
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', msg], {
        cwd: repo,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_DATE: dateStr, GIT_COMMITTER_DATE: dateStr },
      });
    };

    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    // Seed commit (excluded as oldest initial commit)
    commitAt({
      'src/engine.ts': padLines(860),
      'src/small.ts': padLines(20),
      'src/stale.ts': padLines(860),
      'test/engine.test.ts': 'export const t = 0;\n',
    }, 'chore: initial seed', 20);

    // Stale near-cap fixes older than 30d window -> must NOT appear
    for (let i = 1; i <= 4; i++) {
      commitAt({ 'src/stale.ts': padLines(860) + `// stale ${i}\n` }, `fix(stale): patch ${i}`, 45 - i);
    }

    // Recent churn on near-cap src/engine.ts (5 touches, 3 fixes, ~86% of 1000L cap) -> MUST flag
    for (let i = 1; i <= 5; i++) {
      const prefix = i <= 3 ? 'fix(engine)' : 'perf(engine)';
      commitAt({
        'src/engine.ts': padLines(860) + `// patch ${i}\n`,
        'test/engine.test.ts': `export const t = ${i};\n`,
      }, `${prefix}: round ${i}`, 6 - i);
      commitAt({
        'src/small.ts': padLines(20) + `// feat ${i}\n`,
      }, `feat(small): tweak ${i}`, 6 - i);
    }

    const res = analyzeChurnHotspots(repo, { nowSec });
    assert.equal(res.skippedReason, null);
    assert.ok(res.hotspots.some(h => h.file === 'src/engine.ts' && h.touchCount === 5 && h.fixCount === 3 && h.linePct >= 85));
    assert.equal(res.hotspots.some(h => h.file === 'src/small.ts'), false, 'small feat-only file must not flag churn hotspot');
    assert.equal(res.hotspots.some(h => h.file === 'test/engine.test.ts'), false, 'test files must not flag churn hotspot');
    assert.equal(res.hotspots.some(h => h.file === 'src/stale.ts'), false, 'commits outside windowDays must not flag');

    // Invalid timeoutMs values fall back to default finite timeout instead of disabling timeout
    for (const badTimeout of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      const fb = analyzeChurnHotspots(repo, { nowSec, timeoutMs: badTimeout });
      assert.equal(fb.skippedReason, null, `invalid timeoutMs=${badTimeout} must fall back cleanly`);
      assert.ok(fb.hotspots.some(h => h.file === 'src/engine.ts'));
    }

    // Valid tight timeoutMs enforces git log cutoff cleanly
    const mockBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-slowgit-'));
    const prevPath = process.env.PATH ?? '';
    try {
      const fakeGit = path.join(mockBinDir, 'git');
      fs.writeFileSync(
        fakeGit,
        [
          '#!/usr/bin/env node',
          'const { spawnSync } = require("node:child_process");',
          'const args = process.argv.slice(2);',
          'if (args[0] === "log") { setTimeout(() => process.exit(0), 600); }',
          'else {',
          `  const env = { ...process.env, PATH: ${JSON.stringify(prevPath)} };`,
          '  const r = spawnSync("git", args, { stdio: "inherit", env });',
          '  process.exit(r.status ?? 1);',
          '}',
        ].join('\n')
      );
      fs.chmodSync(fakeGit, 0o755);
      process.env.PATH = `${mockBinDir}${path.delimiter}${prevPath}`;
      const timedOut = analyzeChurnHotspots(repo, { nowSec, timeoutMs: 50 });
      assert.equal(timedOut.skippedReason, 'timeout');
      assert.deepEqual(timedOut.hotspots, []);
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(mockBinDir, { recursive: true, force: true });
    }

    // Wired into analyzeArchitecture / report / brief without breaking CLEAN-SKELETON verdict
    const arch = analyzeArchitecture(repo, { churnOptions: { nowSec } });
    assert.equal(arch.verdict, 'CLEAN-SKELETON', 'churn hotspots must stay diagnostic and not escalate verdict');
    assert.ok(arch.churn.hotspots.some(h => h.file === 'src/engine.ts'));
    const reportText = formatArchitectureReport(arch).join('\n');
    assert.match(reportText, /Patch Hotspots \/ Churn/);
    assert.match(reportText, /src\/engine\.ts/);
    const brief = buildArchitectureBrief(arch);
    assert.ok(brief.churnHotspots.some(h => h.file === 'src/engine.ts'));
    assert.ok(brief.focalFiles.some(f => f.file === 'src/engine.ts' && f.reasons.some(r => r.startsWith('churn-hotspot('))));
    assert.match(formatArchitectureBrief(arch).join('\n'), /Patch Hotspots \/ Churn/);
  });

  // Distinguish non-git vs empty-history skipped reasons
  withTempDir(nonGit => {
    const res = analyzeChurnHotspots(nonGit);
    assert.equal(res.skippedReason, 'not-git');
    assert.deepEqual(res.hotspots, []);
  });
  withTempDir(emptyRepo => {
    execFileSync('git', ['init'], { cwd: emptyRepo, stdio: 'ignore' });
    const res = analyzeChurnHotspots(emptyRepo);
    assert.equal(res.skippedReason, 'empty-history');
    assert.deepEqual(res.hotspots, []);
  });
});

test('Workstream #1: audit --impact --base <ref> & CLI flag validation matrix', () => {
  const repoRoot = path.resolve(path.dirname(CLI), '..');
  const runCli = (args, cwd = repoRoot) => {
    try {
      const stdout = execFileSync(process.execPath, [CLI, ...args], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
    }
  };

  withTempDir(repo => {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'main'], { cwd: repo, stdio: 'ignore' });

    fs.mkdirSync(path.join(repo, 'src', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'shared', 'core.mjs'), 'export const val = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'consumer.mjs'),
      "import { val } from './shared/core.mjs';\nexport const out = val + 1;\n"
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repo, stdio: 'ignore' });

    // Clean diff against main -> exit 2 INVALID_ARGUMENT
    const emptyDiff = runCli(['audit', repo, '--impact', '--base', 'main', '--json']);
    assert.equal(emptyDiff.status, 2);
    assert.equal(JSON.parse(emptyDiff.stdout).error?.code, 'INVALID_ARGUMENT');

    // PR branch with committed change (clean working tree) -> reports PR blast radius
    execFileSync('git', ['checkout', '-b', 'feat/impact'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'shared', 'core.mjs'), 'export const val = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update core'], { cwd: repo, stdio: 'ignore' });

    const impactJsonRes = runCli(['audit', repo, '--impact', '--base', 'main', '--json']);
    assert.equal(impactJsonRes.status, 0, impactJsonRes.stderr || impactJsonRes.stdout);
    const impactJson = JSON.parse(impactJsonRes.stdout);
    assert.deepEqual(impactJson.targets, ['src/shared/core.mjs']);
    assert.ok(impactJson.blastRadius.totalDirectDependents >= 1);

    const impactBrief = runCli(['audit', repo, '--impact', '--base', 'main']);
    assert.equal(impactBrief.status, 0, impactBrief.stderr || impactBrief.stdout);
    assert.ok(Buffer.byteLength(impactBrief.stdout, 'utf8') <= 4096);
    assert.match(impactBrief.stdout, /src\/shared\/core\.mjs/);

    // Invalid flag combinations -> exit 2 INVALID_ARGUMENT
    const badCombos = [
      ['check', repo, '--changed', '--base', 'main'],
      ['audit', repo, '--base', 'main'],
      ['audit', repo, '--brief', '--base', 'main'],
      ['audit', repo, '--recast', '--base', 'main'],
      ['audit', repo, '--mine', '--base', 'main'],
      ['audit', repo, '--impact', 'src/shared/core.mjs', '--base', 'main'],
      ['check', repo, '--base', 'nonexistent-ref-xyz'],
    ];
    for (const args of badCombos) {
      const res = runCli(args);
      assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}, got ${res.status}: ${res.stdout}`);
    }
  });
});
