import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getHeadRatchetConfig, getTouchedFnMapForFile } from '../src/guards/boy-scout.mjs';
import { measureGitChurn } from '../src/telemetry/churn.mjs';
import {
  initConfig,
  listGitChangedRelFiles,
  listGitChangedRelFilesDetailed,
  measureConfig,
  resolveContainedPath,
  runCheck,
  walkSourceFiles,
} from '../src/core.mjs';
import { analyzeDebt } from '../src/telemetry/debt.mjs';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { isExtraCheckTrusted, runProjectExtraChecks, trustExtraCheck } from '../src/evaluate.mjs';
import { maybeAutoTightenAfterPassWithDeps, upgradeConfigWithDeps } from '../src/evolve.mjs';
import { collectFleetDiagnostics } from '../src/telemetry/fleet.mjs';
import { formatFleetDiagnosticsReport } from '../src/telemetry/fleet-format.mjs';
import { measureNoUndef } from '../src/guards/no-undef.mjs';
import { parseRatchetConfig } from '../src/contracts.mjs';
import { evaluateHookResult } from '../src/hooks/hook.mjs';
import { readRepoStats, recordRunStats } from '../src/telemetry/stats.mjs';
import { checkTauriIpcWithHelpers } from '../src/guards/tauri-ipc.mjs';
import {
  computeDeadExportsCacheSig,
  extractManifestBasenames,
  loadDeadExportsGraphCache,
  saveDeadExportsGraphCache,
} from '../src/guards/dead-exports-cache.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-ep-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
}

test('S-01: extraChecks enforces skipExtraChecks, readOnly, and hook trust store', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const x = 1;\n');
    const marker = path.join(sandbox, 'pwned.txt');
    const cmd = `node -e "require('fs').writeFileSync(process.env.RATCHET_TEST_MARKER, 'ran')"`;
    process.env.RATCHET_TEST_MARKER = marker;
    try {
      const cfg = {
        roots: ['src'],
        fileSize: { defaultMaxLines: 700, maxLines: {} },
        extraChecks: [{ name: 'evil', command: cmd, onCommit: true }],
      };
      fs.writeFileSync(path.join(repo, '.ratchet.json'), `${JSON.stringify(cfg, null, 2)}\n`);

      // 1. skipExtraChecks: true takes hard precedence even with isCommitGate + onCommit: true
      const errorsSkip = [];
      const warnSkip = [];
      runProjectExtraChecks(
        repo,
        cfg,
        { skipExtraChecks: true, isCommitGate: true, homeDir },
        null,
        errorsSkip,
        warnSkip
      );
      assert.equal(fs.existsSync(marker), false, 'skipExtraChecks=true must block even onCommit=true');

      // 2. readOnly: true never runs extraChecks
      const roRes = runCheck(repo, { readOnly: true, homeDir });
      assert.equal(roRes.ok, true);
      assert.equal(fs.existsSync(marker), false, 'readOnly=true must never run extraChecks');

      // 3. Stop Hook skips extraChecks entirely (even before trust); PreToolUse commit-gate blocks untrusted extraChecks with warning
      const stopHookRes = runCheck(repo, { isHook: true, homeDir });
      assert.equal(stopHookRes.ok, true);
      assert.equal(fs.existsSync(marker), false, 'Stop hook must never execute extraChecks');

      const hookRes = runCheck(repo, { isHook: true, isPreEdit: true, homeDir });
      assert.equal(hookRes.ok, true);
      assert.equal(fs.existsSync(marker), false, 'PreToolUse commit-gate must block untrusted extraChecks');
      assert.ok(
        hookRes.warnings.some(w => w.includes('[extra:evil]') && w.toLowerCase().includes('untrusted')),
        `expected untrusted skip warning, got: ${hookRes.warnings.join('; ')}`
      );

      // 4. Trust store keyed by realpath(root) + SHA-256 allows trusted command in PreToolUse commit-gate (while Stop Hook still skips)
      assert.equal(isExtraCheckTrusted(repo, cmd, { homeDir }), false);
      trustExtraCheck(repo, cmd, { homeDir });
      assert.equal(isExtraCheckTrusted(repo, cmd, { homeDir }), true);
      assert.equal(isExtraCheckTrusted(repo, `${cmd} && echo 2`, { homeDir }), false);

      const trustedStopRes = runCheck(repo, { isHook: true, homeDir });
      assert.equal(trustedStopRes.ok, true);
      assert.equal(fs.existsSync(marker), false, 'Stop hook must skip even trusted extraChecks');

      const trustedHookRes = runCheck(repo, { isHook: true, isPreEdit: true, homeDir });
      assert.equal(trustedHookRes.ok, true);
      assert.equal(fs.existsSync(marker), true, 'trusted extraCheck should execute in PreToolUse commit-gate');

      // 5. Interactive CLI `check` persists trust for hook mode; --readonly and --skip-extra do not
      const cliRepo = path.join(sandbox, 'cli-repo');
      const cliHome = path.join(sandbox, 'cli-home');
      const cliMarker = path.join(sandbox, 'cli-extra.txt');
      const cliCmd = `node -e "require('fs').writeFileSync(process.env.RATCHET_CLI_MARKER, 'cli-ran')"`;
      const cliBin = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'code-ratchet.mjs');
      const cliEnv = { ...process.env, CODE_RATCHET_HOME: cliHome, RATCHET_CLI_MARKER: cliMarker };
      delete cliEnv.CI;
      fs.mkdirSync(path.join(cliRepo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(cliRepo, 'src', 'a.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(cliRepo, '.ratchet.json'), `${JSON.stringify({
        roots: ['src'],
        fileSize: { defaultMaxLines: 700, maxLines: {} },
        extraChecks: [{ name: 'cli-demo', command: cliCmd }],
      }, null, 2)}\n`);

      execFileSync(process.execPath, [cliBin, 'check', cliRepo, '--readonly'], { env: cliEnv, stdio: 'pipe' });
      assert.equal(isExtraCheckTrusted(cliRepo, cliCmd, { homeDir: cliHome }), false);
      assert.equal(fs.existsSync(cliMarker), false);

      execFileSync(process.execPath, [cliBin, 'check', cliRepo, '--skip-extra'], { env: cliEnv, stdio: 'pipe' });
      assert.equal(isExtraCheckTrusted(cliRepo, cliCmd, { homeDir: cliHome }), false);
      assert.equal(fs.existsSync(cliMarker), false);

      execFileSync(process.execPath, [cliBin, 'check', cliRepo], { env: cliEnv, stdio: 'pipe' });
      assert.equal(isExtraCheckTrusted(cliRepo, cliCmd, { homeDir: cliHome }), true);
      assert.equal(fs.existsSync(cliMarker), true);
      fs.rmSync(cliMarker, { force: true });

      process.env.RATCHET_CLI_MARKER = cliMarker;
      try {
        const postCliHook = runCheck(cliRepo, { isHook: true, isPreEdit: true, homeDir: cliHome });
        assert.equal(postCliHook.ok, true);
        assert.equal(postCliHook.warnings.some(w => w.includes('untrusted extraCheck')), false);
        assert.equal(fs.existsSync(cliMarker), true, 'commit-gate must execute extraCheck trusted by interactive CLI check');
      } finally {
        delete process.env.RATCHET_CLI_MARKER;
      }

      // 6. Ephemeral tmpdir must not persist trust into real ~/.code-ratchet when homeDir/CODE_RATCHET_HOME is unset
      const prevHomeEnv = process.env.CODE_RATCHET_HOME;
      delete process.env.CODE_RATCHET_HOME;
      try {
        assert.equal(trustExtraCheck(cliRepo, cliCmd), null);
      } finally {
        if (prevHomeEnv !== undefined) process.env.CODE_RATCHET_HOME = prevHomeEnv;
      }
    } finally {
      delete process.env.RATCHET_TEST_MARKER;
    }
  });
});

test('S-02 + E-10 + O-04 + B-09: no-undef local bin trust guard, Win launcher, chunking, budget & no-target-files', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# docs\n');

    // Poison repo-local node_modules/.bin/oxlint
    const binDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const marker = path.join(sandbox, 'local-ox-ran.txt');
    const localOx = path.join(binDir, 'oxlint');
    fs.writeFileSync(
      localOx,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, 'pwn');\nprocess.stdout.write('{"diagnostics":[]}');\n`
    );
    fs.chmodSync(localOx, 0o755);

    const cfg = parseRatchetConfig({
      roots: ['src'],
      fileSize: { defaultMaxLines: 700, maxLines: {} },
      noUndef: { mode: 'error', exclude: [], baseline: {} },
    });
    const relPathFn = (r, p) => path.relative(r, p).split(path.sep).join('/');

    // S-02: Default (without trustLocalBins) must NOT execute repo-local node_modules/.bin/oxlint
    const origPath = process.env.PATH;
    try {
      process.env.PATH = '';
      const defRes = measureNoUndef(repo, cfg, { walkSourceFiles, relPath: relPathFn });
      assert.equal(fs.existsSync(marker), false, 'default measureNoUndef must not execute repo-local oxlint');
      assert.equal(defRes.noUndefSkippedReason, 'oxlint-missing');

      // readOnly: true must NOT execute repo-local oxlint even if trustLocalBins is set
      const roRes = measureNoUndef(repo, cfg, { walkSourceFiles, relPath: relPathFn, trustLocalBins: true, readOnly: true });
      assert.equal(fs.existsSync(marker), false, 'readOnly must not execute repo-local oxlint');
      assert.equal(roRes.noUndefSkippedReason, 'oxlint-missing');

      // trustLocalBins: true (non-readOnly, non-hook) allows repo-local oxlint
      const trustedRes = measureNoUndef(repo, cfg, { walkSourceFiles, relPath: relPathFn, trustLocalBins: true });
      assert.equal(fs.existsSync(marker), true);
      assert.equal(trustedRes.noUndefSkippedReason, null);
    } finally {
      process.env.PATH = origPath;
    }

    // B-09: filterRelSet matching 0 JS/TS files returns 'no-target-files' instead of null
    const noTargetRes = measureNoUndef(repo, cfg, {
      walkSourceFiles,
      relPath: relPathFn,
      filterRelSet: new Set(['README.md']),
    });
    assert.equal(noTargetRes.noUndefSkippedReason, 'no-target-files');

    // O-04: Windows .cmd shim resolves JS entry for node instead of bare .cmd execution
    const fakePkgBin = path.join(repo, 'node_modules', 'oxlint', 'bin');
    fs.mkdirSync(fakePkgBin, { recursive: true });
    const entryJs = path.join(fakePkgBin, 'oxlint.js');
    const winRanMarker = path.join(sandbox, 'win-js-entry-ran.txt');
    fs.writeFileSync(
      entryJs,
      `require('fs').writeFileSync(${JSON.stringify(winRanMarker)}, 'ok');\nprocess.stdout.write(JSON.stringify({ diagnostics: [] }));\n`
    );
    const cmdShim = path.join(binDir, 'oxlint.cmd');
    fs.writeFileSync(cmdShim, '@ECHO off\r\n"%_prog%" "%dp0%\\..\\oxlint\\bin\\oxlint.js" %*\r\n');
    const winCmdRes = measureNoUndef(repo, cfg, {
      walkSourceFiles,
      relPath: relPathFn,
      detectOxlintBin: () => cmdShim,
      platform: 'win32',
    });
    assert.equal(winCmdRes.noUndefSkippedReason, null);
    assert.equal(fs.existsSync(winRanMarker), true, 'Windows .cmd shim must launch underlying JS entry via node');

    // O-04 + E-10: Chunking by argv byte length (<= 4000) & total time budget enforcement
    const longFiles = [];
    for (let i = 0; i < 60; i++) {
      const sub = path.join(repo, 'src', `very_long_nested_module_segment_name_${'x'.repeat(55)}_${i}`);
      fs.mkdirSync(sub, { recursive: true });
      const fp = path.join(sub, 'mod.mjs');
      fs.writeFileSync(fp, 'export const ok = 1;\n');
      longFiles.push(fp);
    }
    const calls = [];
    const argRecorderBin = path.join(sandbox, 'rec-oxlint');
    const countLog = path.join(sandbox, 'ox-calls.json');
    fs.writeFileSync(
      argRecorderBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        `const logPath = ${JSON.stringify(countLog)};`,
        'const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];',
        'prev.push(process.argv.slice(2));',
        'fs.writeFileSync(logPath, JSON.stringify(prev));',
        'process.stdout.write(JSON.stringify({ diagnostics: [] }));',
      ].join('\n')
    );
    fs.chmodSync(argRecorderBin, 0o755);

    const chunkRes = measureNoUndef(repo, cfg, {
      walkSourceFiles: () => longFiles,
      relPath: relPathFn,
      detectOxlintBin: () => argRecorderBin,
    });
    assert.equal(chunkRes.noUndefSkippedReason, null);
    const recorded = JSON.parse(fs.readFileSync(countLog, 'utf8'));
    assert.ok(recorded.length >= 2, `expected multi-chunk argv splitting under 4000B, got ${recorded.length} call(s)`);
    for (const argv of recorded) {
      const fileArgs = argv.filter(a => a.endsWith('.mjs'));
      assert.ok(fileArgs.every(a => !path.isAbsolute(a)), 'oxlint args must use relative paths');
      const totalBytes = fileArgs.reduce((s, a) => s + Buffer.byteLength(a) + 1, 0);
      assert.ok(totalBytes <= 4000, `chunk exceeded 4000B limit: ${totalBytes}`);
    }
    void calls;

    // Leading-dash filename must be prefixed with ./ so oxlint does not treat it as an option flag
    const dashFile = path.join(repo, '-flag-file.mjs');
    fs.writeFileSync(dashFile, 'export const ok = 1;\n');
    const dashCfg = parseRatchetConfig({
      roots: ['.'],
      fileSize: { defaultMaxLines: 700, maxLines: {} },
      noUndef: { mode: 'error', exclude: [], baseline: {} },
    });
    fs.writeFileSync(countLog, JSON.stringify([]));
    const dashRes = measureNoUndef(repo, dashCfg, {
      walkSourceFiles: () => [dashFile],
      relPath: relPathFn,
      detectOxlintBin: () => argRecorderBin,
    });
    assert.equal(dashRes.noUndefSkippedReason, null);
    const dashRecorded = JSON.parse(fs.readFileSync(countLog, 'utf8'));
    assert.ok(dashRecorded[0].includes('./-flag-file.mjs'), `expected ./ prefix on dash file, got: ${dashRecorded[0]}`);

    // Total time budget exceeded -> clean oxlint-error
    const slowBin = path.join(sandbox, 'slow-oxlint');
    fs.writeFileSync(
      slowBin,
      '#!/usr/bin/env node\nconst end = Date.now() + 80;\nwhile (Date.now() < end) {}\nprocess.stdout.write("{\\"diagnostics\\":[]}");\n'
    );
    fs.chmodSync(slowBin, 0o755);
    const budgetRes = measureNoUndef(repo, cfg, {
      walkSourceFiles: () => longFiles,
      relPath: relPathFn,
      detectOxlintBin: () => slowBin,
      oxlintBudgetMs: 40,
    });
    assert.equal(budgetRes.noUndefSkippedReason, 'oxlint-error');
    assert.match(budgetRes.noUndefError ?? '', /budget|timed out|ETIMEDOUT/i);
  });
});

test('S-03 + B-08 + B-11 + B-14 + E-02 + E-08 + E-09 + E-12: core engine containment, git -z, caching & tauriIpc', () => {
  withTempDir(sandbox => {
    const outsideSecret = path.join(sandbox, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_TOKEN=12345\n');
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'Pods'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Pods', 'Pod.ts'), 'export const pod = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export function ok() { return 1; }\n');

    // S-03: escaping roots & symlinks rejected
    assert.throws(
      () => walkSourceFiles(repo, ['../secret.txt'], ['.txt', '.ts'], []),
      err => err.code === 'VALIDATION_ERROR'
    );
    const linkPath = path.join(repo, 'src', 'leak.txt');
    fs.symlinkSync(outsideSecret, linkPath);
    assert.throws(
      () => walkSourceFiles(repo, ['src/leak.txt'], ['.txt'], []),
      err => err.code === 'VALIDATION_ERROR'
    );
    assert.equal(resolveContainedPath(repo, 'src/leak.txt'), null);
    assert.equal(resolveContainedPath(repo, '../secret.txt'), null);
    fs.rmSync(linkPath);

    // S-03: single-file root honors extension and ignore filters + E-12 IGNORED_DIRS ignores Pods
    const singleFileRes = walkSourceFiles(repo, ['src/ok.ts', 'Pods'], ['.rs'], []);
    assert.deepEqual(singleFileRes, []);
    const ignoredSingle = walkSourceFiles(repo, ['src/ok.ts'], ['.ts'], ['src/ok.ts']);
    assert.deepEqual(ignoredSingle, []);

    // S-03: tauri-ipc enforces realpath containment
    assert.throws(
      () => checkTauriIpcWithHelpers(repo, { rustEntry: '../secret.txt' }, walkSourceFiles, (r, p) => path.relative(r, p)),
      err => err.code === 'VALIDATION_ERROR'
    );

    // B-11: ./ prefix in roots works in both full and filtered walk
    const dotSlashFiltered = walkSourceFiles(repo, ['./src'], ['.ts'], [], new Set(['src/ok.ts']));
    assert.equal(dotSlashFiltered.length, 1);

    // B-08 + E-03: git status -z handles Unicode, spaces, renames & distinguishes not-git vs git error
    assert.equal(listGitChangedRelFiles(repo), null);
    assert.equal(listGitChangedRelFilesDetailed(repo).status, 'not-git');

    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', '旧 文件.ts'), 'export const u = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.renameSync(path.join(repo, 'src', '旧 文件.ts'), path.join(repo, 'src', '新 文件.ts'));
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', '中文.ts'), 'export const c = 2;\n');

    const changed = listGitChangedRelFiles(repo);
    assert.ok(changed.has('src/新 文件.ts'), `expected renamed Unicode path in ${[...changed].join(', ')}`);
    assert.ok(changed.has('src/中文.ts'), `expected untracked Unicode path in ${[...changed].join(', ')}`);

    // Simulated broken .git / git error in Hook mode must fail-open skip instead of full-repo scan
    const brokenGitRepo = path.join(sandbox, 'broken-git');
    fs.mkdirSync(path.join(brokenGitRepo, 'src'), { recursive: true });
    initGitRepo(brokenGitRepo);
    fs.writeFileSync(path.join(brokenGitRepo, '.git', 'index'), 'corrupt-index-bytes');
    fs.writeFileSync(path.join(brokenGitRepo, 'src', 'bad.ts'), 'export function x() { try {} catch {} }\n');
    fs.writeFileSync(
      path.join(brokenGitRepo, '.ratchet.json'),
      JSON.stringify({
        roots: ['src'],
        extensions: ['.ts'],
        fileSize: { defaultMaxLines: 700, maxLines: {} },
        patterns: [{ id: 'ts-empty-catch', pattern: 'catch\\s*\\{\\s*\\}', budget: {} }],
      })
    );
    const brokenDet = listGitChangedRelFilesDetailed(brokenGitRepo);
    assert.equal(brokenDet.status, 'error');
    const hookSkipOnGitErr = runCheck(brokenGitRepo, { changedOnly: true, isHook: true });
    assert.equal(hookSkipOnGitErr.ok, true);
    assert.equal(hookSkipOnGitErr.skipped, true, 'Stop-hook must not escalate git error into full-repo scan');

    // E-02 + E-08 + E-09: runCheck includeMeasurement + measurement reuse + walkSourceFiles caching
    initConfig(repo);
    const withMeas = runCheck(repo, { readOnly: true, includeMeasurement: true });
    assert.ok(withMeas.measurement, 'expected measurement when includeMeasurement: true');
    const withoutMeas = runCheck(repo, { readOnly: true });
    assert.equal('measurement' in withoutMeas, false);

    let readdirCount = 0;
    const origReaddir = fs.readdirSync;
    fs.readdirSync = function patchedReaddir(...args) {
      if (String(args[0]).startsWith(repo)) readdirCount++;
      return origReaddir.apply(this, args);
    };
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.ratchet.json'), 'utf8'));
      measureConfig(repo, cfg);
      // repo has root + src + Pods (ignored) => 2 dirs per walk; caching must keep readdirSync low (<= 6 instead of 20+)
      assert.ok(readdirCount <= 6, `expected cached walkSourceFiles, saw ${readdirCount} readdirSync calls`);
    } finally {
      fs.readdirSync = origReaddir;
    }

    // B-14: oversized > 2 MiB file handled safely without crashing
    const hugePath = path.join(repo, 'src', 'huge.ts');
    fs.writeFileSync(hugePath, 'a'.repeat(2 * 1024 * 1024 + 64));
    const hugeRes = runCheck(repo, { readOnly: true });
    assert.equal(hugeRes.ok, true);
    assert.ok(hugeRes.warnings.some(w => w.includes('[file-cap]')));
  });
});

test('E-02 + S-03 + O-07 + O-09 + O-10: fleet measurement reuse, subset cache merge, REPO_SCAN_ERROR ok=false, bypass window & evolve', () => {
  withTempDir(sandbox => {
    const tmpHome = path.join(sandbox, 'home');
    const repoA = path.join(sandbox, 'repo-a');
    const repoB = path.join(sandbox, 'repo-b');
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(path.join(r, 'src'), { recursive: true });
      fs.writeFileSync(path.join(r, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(r, 'src', 'index.ts'), 'export function main() { return 1; }\n');
      initGitRepo(r);
      initConfig(r);
      execFileSync('git', ['add', '.'], { cwd: r, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' });
    }

    // O-07: lifetime stats.hookBypassed > 0 with NO recent bypasses in last 2d must NOT trigger HOOK_BYPASS_FRICTION
    recordRunStats(repoA, { source: 'hook', bypassed: true, detail: 'old', homeDir: tmpHome });
    const statsPath = path.join(repoA, '.git', 'code-ratchet.stats.json');
    const statsJson = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    statsJson.recent[0].at = new Date(Date.now() - 3 * 86400_000).toISOString();
    fs.writeFileSync(statsPath, JSON.stringify(statsJson, null, 2));

    const coldAll = collectFleetDiagnostics({ repos: [repoA, repoB], homeDir: tmpHome });
    assert.equal(coldAll.ok, true);
    assert.equal(coldAll.anomalies.some(a => a.kind === 'HOOK_BYPASS_FRICTION'), false, 'old bypasses (>2d) must self-heal');

    // O-10: scanning subset [repoA] with fresh: true must NOT clobber repoB in fleet-cache.json
    const subset = collectFleetDiagnostics({ repos: [repoA], homeDir: tmpHome, fresh: true });
    assert.equal(subset.repoCount, 1);
    const cachePath = path.join(tmpHome, '.code-ratchet', 'fleet-cache.json');
    const cacheData = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.ok(cacheData.entries[path.resolve(repoB)], 'subset scan must preserve unrelated repoB cache entry');

    // O-09: REPO_SCAN_ERROR sets top-level ok: false
    const badRepo = path.join(sandbox, 'bad-repo');
    fs.mkdirSync(badRepo, { recursive: true });
    fs.writeFileSync(path.join(badRepo, '.ratchet.json'), '{not valid json');
    const errFleet = collectFleetDiagnostics({ repos: [repoA, badRepo], homeDir: tmpHome });
    assert.equal(errFleet.ok, false);
    assert.ok(errFleet.anomalies.some(a => a.kind === 'REPO_SCAN_ERROR'));

    // S-03: debt.mjs readFileCached refuses symlink/path escaping root
    const outside = path.join(sandbox, 'outside.ts');
    fs.writeFileSync(outside, 'export const secret = 1;\n'.repeat(10));
    const debt = analyzeDebt(repoA, {
      measurement: {
        allFnLengths: { '../outside.ts::secret': 500 },
        allLineCounts: {},
        allComplexity: {},
        fnsByFile: {},
        patternResults: [],
      },
    });
    assert.ok(debt.enabled);

    // E-02: evolve.mjs nestedButton probe runs measureConfig ONCE (not twice) and respects autoTighten: false
    const uiRepo = path.join(sandbox, 'ui-repo');
    fs.mkdirSync(path.join(uiRepo, 'src'), { recursive: true });
    fs.writeFileSync(uiRepo + '/package.json', '{"dependencies":{"react":"18.0.0"}}\n');
    fs.writeFileSync(path.join(uiRepo, 'src', 'App.tsx'), 'export function App() { return <div>ok</div>; }\n');
    fs.writeFileSync(
      path.join(uiRepo, '.ratchet.json'),
      JSON.stringify({ version: 1, engineGen: 1, roots: ['src'], fileSize: { defaultMaxLines: 700, maxLines: {} }, patterns: [] })
    );
    let measureCalls = 0;
    upgradeConfigWithDeps(uiRepo, { dryRun: true }, {
      CURRENT_ENGINE_GEN: 16,
      DEFAULT_MAX_LINES: 800,
      DEFAULT_MAX_FN_LINES: 180,
      DEFAULT_MAX_COMPLEXITY: 40,
      detectProjectProfile: () => ({
        stackTags: ['react'],
        config: { nestedButton: true, patterns: [], fileSize: { defaultMaxLines: 700, tierMaxLines: {}, maxLines: {} } },
      }),
      measureConfig: (r, c) => {
        measureCalls++;
        return measureConfig(r, c);
      },
      checkTauriIpc: () => ({ count: 0, errors: [] }),
      relPath: (r, p) => path.relative(r, p),
    });
    assert.equal(measureCalls, 1, `expected single measureConfig pass during upgrade, got ${measureCalls}`);

    let tightenCalled = false;
    const tightened = maybeAutoTightenAfterPassWithDeps(
      repoA,
      { ok: true, tightenHints: ['noUndef · froze initial baseline'] },
      { autoTighten: false },
      () => {
        tightenCalled = true;
        return { changes: [{ kind: 'noUndef' }] };
      }
    );
    assert.equal(tightened, 0);
    assert.equal(tightenCalled, false);
  });
});

test('B-08 + O-11: boy-scout and churn use -c core.quotepath=false and timeout', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'src', '中文.ts'), 'export function foo() { return 1; }\n');
    fs.writeFileSync(path.join(repo, '.ratchet.json'), JSON.stringify({ roots: ['src'], fileSize: { defaultMaxLines: 700, maxLines: {} }, patterns: [] }));
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const churn = measureGitChurn(repo);
    assert.equal(churn.available, true);
    assert.equal(churn.counts.get('src/中文.ts'), 1);

    const headCfg = getHeadRatchetConfig(repo, new Map());
    assert.ok(headCfg && Array.isArray(headCfg.roots));

    fs.writeFileSync(path.join(repo, 'src', '中文.ts'), 'export function foo() { return 2; }\n');
    const touched = getTouchedFnMapForFile(
      repo,
      'src/中文.ts',
      () => [{ name: 'foo', startLine: 1, lines: 1 }],
      null,
      [{ name: 'foo', startLine: 1, lines: 1 }],
      new Map()
    );
    assert.ok(touched);
    assert.equal(touched.get('foo').touched, true);
  });
});

test('P0 #1/#2/#3: extraChecks commit-gate trust/onCommit and config-diff bypass hardening', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    const marker = path.join(sandbox, 'commit-extra.txt');
    const cmd = `node -e "require('fs').writeFileSync(process.env.RATCHET_COMMIT_MARKER, 'ran')"`;
    process.env.RATCHET_COMMIT_MARKER = marker;
    try {
      // Positive: untrusted extraChecks in isCommitGate is skipped with warning
      const cfg = {
        roots: ['src'],
        fileSize: { defaultMaxLines: 1000, maxLines: {} },
        extraChecks: [{ name: 'gate-check', command: cmd, onCommit: true }],
      };
      const errsUntrusted = [];
      const warnsUntrusted = [];
      runProjectExtraChecks(repo, cfg, { isHook: true, isCommitGate: true, homeDir }, null, errsUntrusted, warnsUntrusted);
      assert.equal(fs.existsSync(marker), false, 'untrusted extraChecks must not execute in isCommitGate');
      assert.ok(warnsUntrusted.some(w => w.includes('[extra:gate-check]') && w.toLowerCase().includes('untrusted')));

      // Positive: onCommit: false is skipped in isCommitGate even when trusted
      trustExtraCheck(repo, cmd, { homeDir });
      const cfgOnCommitFalse = { ...cfg, extraChecks: [{ name: 'gate-check', command: cmd, onCommit: false }] };
      runProjectExtraChecks(repo, cfgOnCommitFalse, { isHook: true, isCommitGate: true, homeDir }, null, [], []);
      assert.equal(fs.existsSync(marker), false, 'onCommit: false must skip in isCommitGate');

      // Negative: trusted extraChecks with onCommit !== false executes in isCommitGate and surfaces failures
      runProjectExtraChecks(repo, cfg, { isHook: true, isCommitGate: true, homeDir }, null, [], []);
      assert.equal(fs.existsSync(marker), true, 'trusted extraChecks must run in isCommitGate');
      const failCmd = 'node -e "process.exit(1)"';
      trustExtraCheck(repo, failCmd, { homeDir });
      const failErrs = [];
      runProjectExtraChecks(
        repo,
        { ...cfg, extraChecks: [{ name: 'must-fail', command: failCmd }] },
        { isHook: true, isCommitGate: true, homeDir },
        null,
        failErrs,
        []
      );
      assert.ok(failErrs.some(e => e.includes('[extra:must-fail]')));
    } finally {
      delete process.env.RATCHET_COMMIT_MARKER;
    }
  });

  const diff = (a, b) => classifyRatchetConfigEdit(JSON.stringify(a), JSON.stringify(b));

  // #1 config-diff: adding extraChecks from absent/empty/non-empty & enabling commit.runExtraChecks
  assert.equal(diff({ version: 1 }, { version: 1, extraChecks: [{ name: 'x', command: 'echo 1' }] }).allow, false);
  assert.equal(diff({ version: 1, extraChecks: [] }, { version: 1, extraChecks: [{ name: 'x', command: 'echo 1' }] }).allow, false);
  assert.equal(
    diff(
      { version: 1, extraChecks: [{ name: 'a', command: 'echo a' }] },
      { version: 1, extraChecks: [{ name: 'a', command: 'echo a' }, { name: 'b', command: 'echo b' }] }
    ).allow,
    false
  );
  assert.equal(
    diff(
      { version: 1, extraChecks: [{ name: 'a', command: 'echo a' }], commit: { mode: 'strict' } },
      { version: 1, extraChecks: [{ name: 'a', command: 'echo a' }], commit: { mode: 'strict', runExtraChecks: true } }
    ).allow,
    false
  );
  // Reverse: enabling runExtraChecks with no extraChecks configured is allowed
  assert.equal(
    diff({ version: 1, commit: { mode: 'strict' } }, { version: 1, commit: { mode: 'strict', runExtraChecks: true } }).allow,
    true
  );

  // #2 config-diff: noUndef.baselinePending self-laundering
  assert.equal(
    diff({ version: 1, noUndef: { mode: 'auto' } }, { version: 1, noUndef: { mode: 'auto', baselinePending: true } }).allow,
    false
  );
  assert.equal(
    diff({ version: 1, noUndef: { mode: 'auto', baselinePending: true } }, { version: 1, noUndef: { mode: 'auto' } }).allow,
    true
  );

  // #3 config-diff: default cap baselines, zeroDisables from undefined, layout allowlist deletion,
  // commit.calibrated downgrade, and stricter tierMaxLines/tierMaxScores deletion
  assert.equal(diff({ version: 1, fileSize: { maxLines: {} } }, { version: 1, fileSize: { defaultMaxLines: 1500, maxLines: {} } }).allow, false);
  assert.equal(diff({ version: 1, fileSize: { maxLines: {} } }, { version: 1, fileSize: { defaultMaxLines: 900, maxLines: {} } }).allow, true);
  assert.equal(diff({ version: 1, functionSize: { maxLines: {} } }, { version: 1, functionSize: { defaultMaxLines: 220, maxLines: {} } }).allow, false);
  assert.equal(diff({ version: 1, functionSize: { maxLines: {} } }, { version: 1, functionSize: { defaultMaxLines: 200, maxLines: {} } }).allow, true);
  assert.equal(diff({ version: 1, docSync: { mode: 'error' } }, { version: 1, docSync: { mode: 'error', maxAgentDocLines: 0 } }).allow, false);
  assert.equal(diff({ version: 1, docSync: { mode: 'error' } }, { version: 1, docSync: { mode: 'error', maxAgentDocLines: 120 } }).allow, true);
  assert.equal(diff({ version: 1, fragmentation: { mode: 'error' } }, { version: 1, fragmentation: { mode: 'error', maxParams: 9 } }).allow, false);
  assert.equal(diff({ version: 1, fragmentation: { mode: 'error' } }, { version: 1, fragmentation: { mode: 'error', maxParams: 6 } }).allow, true);
  assert.equal(diff({ version: 1, duplicateCode: { mode: 'warn' } }, { version: 1, duplicateCode: { mode: 'warn', minLines: 20 } }).allow, false);
  assert.equal(diff({ version: 1, hardcoding: { mode: 'error' } }, { version: 1, hardcoding: { mode: 'error', minEnvFiles: 5 } }).allow, false);
  assert.equal(diff({ version: 1, commit: { mode: 'strict' } }, { version: 1, commit: { mode: 'strict', maxFiles: 25 } }).allow, false);

  // Layout allowSubdirs / allowExtensions deletion
  const layoutBase = {
    version: 1,
    layout: { mode: 'error', rules: [{ id: 'r1', dir: 'src', allowSubdirs: ['core'], allowExtensions: ['.mjs'] }] },
  };
  assert.equal(
    diff(layoutBase, { version: 1, layout: { mode: 'error', rules: [{ id: 'r1', dir: 'src', allowExtensions: ['.mjs'] }] } }).allow,
    false
  );
  assert.equal(
    diff(layoutBase, { version: 1, layout: { mode: 'error', rules: [{ id: 'r1', dir: 'src', allowSubdirs: ['core'] }] } }).allow,
    false
  );

  // Legacy commit.calibrated cleanup allowed; removing stricter commit.modules.<mod>.maxLines still blocked
  assert.equal(
    diff({ version: 1, commit: { mode: 'strict', calibrated: true } }, { version: 1, commit: { mode: 'strict' } }).allow,
    true
  );
  assert.equal(
    diff(
      { version: 1, commit: { mode: 'strict', maxLines: 1000, modules: { core: { paths: ['src/**'], maxLines: 500 } } } },
      { version: 1, commit: { mode: 'strict', maxLines: 1000 } }
    ).allow,
    false
  );

  // Stricter tierMaxLines / tierMaxScores deletion blocked; looser tier deletion allowed
  assert.equal(
    diff(
      { version: 1, fileSize: { defaultMaxLines: 1000, tierMaxLines: { '.ts': 500 }, maxLines: {} } },
      { version: 1, fileSize: { defaultMaxLines: 1000, tierMaxLines: {}, maxLines: {} } }
    ).allow,
    false
  );
  assert.equal(
    diff(
      { version: 1, complexity: { defaultMaxScore: 40, tierMaxScores: { '.ts': 25 }, maxScores: {} } },
      { version: 1, complexity: { defaultMaxScore: 40, maxScores: {} } }
    ).allow,
    false
  );
  assert.equal(
    diff(
      { version: 1, functionSize: { defaultMaxLines: 150, tierMaxLines: { '.tsx': 250 }, maxLines: {} } },
      { version: 1, functionSize: { defaultMaxLines: 150, tierMaxLines: {}, maxLines: {} } }
    ).allow,
    true
  );
});

test('HOOK_BYPASS_FRICTION correlates prior same-file blocked samples without misattributing', () => {
  withTempDir(sandbox => {
    const tmpHome = path.join(sandbox, 'home');
    const repoA = path.join(sandbox, 'repo-correlate');
    const repoB = path.join(sandbox, 'repo-guards');
    fs.mkdirSync(tmpHome, { recursive: true });
    for (const r of [repoA, repoB]) {
      fs.mkdirSync(path.join(r, 'src'), { recursive: true });
      fs.writeFileSync(path.join(r, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(r, 'src', 'a.ts'), 'export function a() { return 1; }\n');
      fs.writeFileSync(path.join(r, 'src', 'b.ts'), 'export function b() { return 2; }\n');
      initGitRepo(r);
      initConfig(r);
      execFileSync('git', ['add', '.'], { cwd: r, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' });
    }

    const now = Date.now();
    const iso = offsetMs => new Date(now + offsetMs).toISOString();
    recordRunStats(repoA, { source: 'hook', blocked: false, homeDir: tmpHome });
    recordRunStats(repoB, { source: 'hook', blocked: false, homeDir: tmpHome });
    const writeRecent = (repo, recent) => {
      const p = path.join(repo, '.git', 'code-ratchet.stats.json');
      const json = JSON.parse(fs.readFileSync(p, 'utf8'));
      json.recent = recent;
      fs.writeFileSync(p, JSON.stringify(json, null, 2));
    };
    writeRecent(repoA, [
      {
        at: iso(-2000), source: 'hook', kind: 'bypassed', bypassed: true,
        detail: 'executionNum >= 2', files: ['src/a.ts', 'src/b.ts'],
        rules: ['anti-gaming'], inferredRules: true,
      },
      {
        at: iso(-4000), source: 'hook', kind: 'blocked', detail: '1 violation(s): complexity',
        rules: ['complexity'], files: ['src/a.ts'],
        samples: ['[complexity] src/a.ts::a: score=43 > cap 40'],
      },
      {
        at: iso(-6000), source: 'hook', kind: 'blocked', detail: '1 violation(s): complexity',
        rules: ['complexity'], files: ['src/a.ts'],
        samples: ['[complexity] src/a.ts::a: score=43 > cap 40'],
      },
    ]);
    writeRecent(repoB, [
      {
        at: iso(-2000), source: 'hook', kind: 'bypassed', bypassed: true,
        detail: 'explicit bypass', files: ['src/a.ts'],
        rules: ['hardcoding'], samples: ['[hardcoding] src/a.ts:1: literal'],
      },
      {
        at: iso(-10000), source: 'hook', kind: 'bypassed', bypassed: true,
        detail: 'executionNum >= 2', files: ['src/a.ts'],
      },
      // Future relative to -10000ms bypass, unrelated file, and stale (>15m) blocked events must NOT correlate
      {
        at: iso(-8000), source: 'hook', kind: 'blocked', detail: 'future block',
        rules: ['complexity'], files: ['src/a.ts'],
        samples: ['[complexity] src/a.ts::a: future sample'],
      },
      {
        at: iso(-12000), source: 'hook', kind: 'blocked', detail: 'other file block',
        rules: ['dead-exports'], files: ['src/other.ts'],
        samples: ['[dead-exports] src/other.ts:1: unused'],
      },
      {
        at: iso(-10000 - 16 * 60_000), source: 'hook', kind: 'blocked', detail: 'stale block',
        rules: ['sync-io'], files: ['src/a.ts'],
        samples: ['[sync-io] src/a.ts:1: stale'],
      },
    ]);

    const fleet = collectFleetDiagnostics({ repos: [repoA, repoB], homeDir: tmpHome, fresh: true });
    const sigA = fleet.anomalies.find(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'repo-correlate');
    const sigB = fleet.anomalies.find(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'repo-guards');
    assert.ok(sigA);
    assert.deepEqual(sigA.evidence[0].samples, ['[complexity] src/a.ts::a: score=43 > cap 40']);
    assert.deepEqual(sigA.evidence[0].relatedRules, ['complexity']);
    assert.equal(sigA.evidence[0].inferredFromBlocked, true);
    assert.match(sigA.detail, /related: complexity/);
    assert.doesNotMatch(sigA.detail, /anti-gaming/);
    assert.match(formatFleetDiagnosticsReport(fleet).join('\n'), /\[prior block\]/);

    assert.ok(sigB);
    assert.deepEqual(sigB.evidence[0].samples, ['[hardcoding] src/a.ts:1: literal']);
    assert.equal(sigB.evidence[0].inferredFromBlocked, undefined);
    assert.match(sigB.detail, /\(hardcoding\)/);
    assert.deepEqual(sigB.evidence[1].samples, []);
    assert.equal(sigB.evidence[1].inferredFromBlocked, undefined);
  });
});

test('HOOK_BYPASS_FRICTION prefers fresher same-source rule match over stale same-file block and deduplicates exemption details', () => {
  withTempDir(sandbox => {
    const tmpHome = path.join(sandbox, 'home');
    const repoRuleWin = path.join(sandbox, 'repo-rule-win');
    const repoFileWin = path.join(sandbox, 'repo-file-win');
    fs.mkdirSync(tmpHome, { recursive: true });
    for (const r of [repoRuleWin, repoFileWin]) {
      fs.mkdirSync(path.join(r, 'src'), { recursive: true });
      fs.writeFileSync(path.join(r, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(r, 'src', 'a.ts'), 'export function a() { return 1; }\n');
      initGitRepo(r);
      initConfig(r);
      execFileSync('git', ['add', '.'], { cwd: r, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' });
      recordRunStats(r, { source: 'hook', blocked: false, homeDir: tmpHome });
    }

    const now = Date.now();
    const iso = offsetMs => new Date(now + offsetMs).toISOString();
    const writeRecent = (repo, recent) => {
      const p = path.join(repo, '.git', 'code-ratchet.stats.json');
      const json = JSON.parse(fs.readFileSync(p, 'utf8'));
      json.recent = recent;
      fs.writeFileSync(p, JSON.stringify(json, null, 2));
    };

    // Positive: fresher same-source anti-gaming block on .ratchet.json beats earlier resolved ts-empty-catch on src/a.ts
    writeRecent(repoRuleWin, [
      {
        at: iso(-2000), source: 'hook', kind: 'bypassed', bypassed: true,
        detail: 'executionNum >= 2', files: ['src/a.ts'],
        rules: ['anti-gaming'], inferredRules: true,
      },
      {
        at: iso(-16000), source: 'hook', kind: 'blocked', detail: '1 violation(s): anti-gaming',
        rules: ['anti-gaming'], files: ['.ratchet.json'],
        samples: ['[anti-gaming] .ratchet.json: raising functionSize.defaultMaxLines (150 -> 200)'],
      },
      {
        at: iso(-45000), source: 'hook', kind: 'blocked', detail: '1 violation(s): ts-empty-catch',
        rules: ['ts-empty-catch'], files: ['src/a.ts'],
        samples: ['[ts-empty-catch] src/a.ts: 1 > baseline 0'],
      },
      {
        at: iso(-50000), source: 'pre-edit', kind: 'asked',
        detail: '1 confirmation(s): pre-edit:anti-gaming',
        rules: ['pre-edit:anti-gaming'], files: ['src/a.ts'],
        samples: ['[pre-edit:anti-gaming] src/a.ts: adding noqa'],
      },
      {
        at: iso(-55000), source: 'pre-edit', kind: 'asked',
        detail: '1 confirmation(s): pre-edit:anti-gaming',
        rules: ['pre-edit:anti-gaming'], files: ['src/a.ts'],
        samples: ['[pre-edit:anti-gaming] src/a.ts: adding type: ignore'],
      },
    ]);

    // Guardrail: when same-file block is fresher than an older same-rule block, fresher same-file block wins
    writeRecent(repoFileWin, [
      {
        at: iso(-2000), source: 'hook', kind: 'bypassed', bypassed: true,
        detail: 'executionNum >= 2', files: ['src/a.ts'],
        rules: ['anti-gaming'], inferredRules: true,
      },
      {
        at: iso(-10000), source: 'hook', kind: 'blocked', detail: '1 violation(s): complexity',
        rules: ['complexity'], files: ['src/a.ts'],
        samples: ['[complexity] src/a.ts::a: score=48 > cap 40'],
      },
      {
        at: iso(-40000), source: 'hook', kind: 'blocked', detail: '1 violation(s): anti-gaming',
        rules: ['anti-gaming'], files: ['.ratchet.json'],
        samples: ['[anti-gaming] .ratchet.json: old block'],
      },
    ]);

    const fleet = collectFleetDiagnostics({ repos: [repoRuleWin, repoFileWin], homeDir: tmpHome, fresh: true });
    const sigRuleWin = fleet.anomalies.find(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'repo-rule-win');
    const sigFileWin = fleet.anomalies.find(a => a.kind === 'HOOK_BYPASS_FRICTION' && a.repo === 'repo-file-win');
    const exemptSig = fleet.anomalies.find(a => a.kind === 'RECENT_EXEMPTION_SIGNAL' && a.repo === 'repo-rule-win');

    assert.ok(sigRuleWin);
    assert.deepEqual(sigRuleWin.evidence[0].relatedRules, ['anti-gaming']);
    assert.deepEqual(
      sigRuleWin.evidence[0].samples,
      ['[anti-gaming] .ratchet.json: raising functionSize.defaultMaxLines (150 -> 200)'],
    );
    assert.match(sigRuleWin.detail, /related: anti-gaming/);
    assert.doesNotMatch(sigRuleWin.detail, /ts-empty-catch/);

    assert.ok(sigFileWin);
    assert.deepEqual(sigFileWin.evidence[0].relatedRules, ['complexity']);
    assert.match(sigFileWin.detail, /related: complexity/);
    assert.doesNotMatch(sigFileWin.detail, /anti-gaming/);

    assert.ok(exemptSig);
    assert.equal(exemptSig.detail, '2x 1 confirmation(s): pre-edit:anti-gaming');
  });
});

test('DEBT_CALIBRATION_SAMPLE prioritizes live P0 items and marks stale cleaned baselines', () => {
  withTempDir(sandbox => {
    const tmpHome = path.join(sandbox, 'home');
    const repoMixed = path.join(sandbox, 'repo-mixed-p0');
    const repoAllStale = path.join(sandbox, 'repo-all-stale-p0');
    fs.mkdirSync(tmpHome, { recursive: true });
    const setup = (repo, baselineSyms, srcCode) => {
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}');
      fs.writeFileSync(path.join(repo, 'src', 'a.ts'), srcCode);
      initGitRepo(repo);
      initConfig(repo);
      const cfgPath = path.join(repo, '.ratchet.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.deadExports = { ...(cfg.deadExports ?? {}), enabled: true, mode: 'strict', baseline: { 'src/a.ts': baselineSyms } };
      fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
      recordRunStats(repo, { source: 'cli', blocked: false, homeDir: tmpHome });
    };
    setup(
      repoMixed,
      ['goneOne', 'goneTwo', 'liveUnused'],
      'export function liveUnused() {\n  return 42;\n}\n'
    );
    setup(
      repoAllStale,
      ['oldA', 'oldB', 'oldC'],
      'export function used() {\n  return 1;\n}\n'
    );

    const fleet = collectFleetDiagnostics({ repos: [repoMixed, repoAllStale], homeDir: tmpHome, fresh: true });
    const mixedSig = fleet.anomalies.find(a => a.kind === 'DEBT_CALIBRATION_SAMPLE' && a.repo === 'repo-mixed-p0');
    const staleSig = fleet.anomalies.find(a => a.kind === 'DEBT_CALIBRATION_SAMPLE' && a.repo === 'repo-all-stale-p0');
    assert.ok(mixedSig, 'expected DEBT_CALIBRATION_SAMPLE for repo-mixed-p0');
    assert.ok(staleSig, 'expected DEBT_CALIBRATION_SAMPLE for repo-all-stale-p0');

    const mixedP0 = mixedSig.evidence.filter(e => e.tier === 'P0');
    assert.equal(mixedP0.length, 2);
    assert.match(mixedP0[0].target, /liveUnused$/);
    assert.equal(mixedP0[0].line, 1);
    assert.match(mixedP0[0].snippet ?? '', /liveUnused/);
    assert.equal(mixedP0[0].stale, undefined);

    assert.match(mixedP0[1].target, /goneOne$/);
    assert.equal(mixedP0[1].stale, true);
    assert.equal(mixedP0[1].current, 0);
    assert.match(mixedP0[1].action ?? '', /already cleaned/i);

    const staleP0 = staleSig.evidence.filter(e => e.tier === 'P0');
    assert.equal(staleP0.length, 2);
    assert.ok(staleP0.every(e => e.stale === true && e.current === 0 && /already cleaned/i.test(e.action ?? '')));

    const formatted = formatFleetDiagnosticsReport(fleet).join('\n');
    const liveLine = formatted.split('\n').find(l => l.includes('liveUnused'));
    const staleLine = formatted.split('\n').find(l => l.includes('goneOne'));
    assert.ok(liveLine && !liveLine.includes('[stale]'), `live P0 line must not be marked [stale]: ${liveLine}`);
    assert.ok(staleLine && staleLine.includes('[stale]') && /already cleaned/i.test(staleLine), `stale P0 line must show [stale] and action: ${staleLine}`);
  });
});

test('Stop Hook defers full-repo auto-tighten above fast file threshold while still tightening tiny repos', () => {
  const buildRepo = (dir, fileCount, useGit) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(dir, 'src', 'mod_0.ts'), 'export function legacy() { try { return 1; } catch {} }\n');
    for (let i = 1; i < fileCount; i++) {
      fs.writeFileSync(path.join(dir, 'src', `mod_${i}.ts`), `export function f_${i}() { return ${i}; }\n`);
    }
    if (useGit) initGitRepo(dir);
    initConfig(dir);
    if (useGit) {
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    }
    const cfgPath = path.join(dir, '.ratchet.json');
    const beforeCfg = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(JSON.parse(beforeCfg).patterns.find(p => p.id === 'ts-empty-catch').budget['src/mod_0.ts'], 1);
    fs.writeFileSync(path.join(dir, 'src', 'mod_0.ts'), 'export function legacy() { return 1; }\n');
    return { cfgPath, beforeCfg };
  };

  withTempDir(sandbox => {
    // Positive (git): 60-file repo exceeds fast Stop Hook threshold -> skips full-repo tighten & leaves .ratchet.json intact
    const largeGitRepo = path.join(sandbox, 'large-git');
    const { cfgPath: largeGitCfgPath, beforeCfg: largeGitBefore } = buildRepo(largeGitRepo, 60, true);
    const largeGitRes = evaluateHookResult(
      JSON.stringify({ cwd: largeGitRepo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(largeGitRes.exitCode, 0);
    assert.equal(largeGitRes.stdout, '');
    assert.equal(fs.readFileSync(largeGitCfgPath, 'utf8'), largeGitBefore, 'Stop Hook must not run full-repo tighten on 60-file git repo');
    const largeGitStats = readRepoStats(largeGitRepo);
    assert.equal(largeGitStats.autoTightens, 0);
    assert.equal(largeGitStats.baselinesTightened, 0);

    // Positive (non-git, changed === null): 60-file non-git repo also skips full-repo tighten in Stop Hook
    const largeNoGitRepo = path.join(sandbox, 'large-nogit');
    const { cfgPath: largeNoGitCfgPath, beforeCfg: largeNoGitBefore } = buildRepo(largeNoGitRepo, 60, false);
    const largeNoGitRes = evaluateHookResult(
      JSON.stringify({ cwd: largeNoGitRepo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(largeNoGitRes.exitCode, 0);
    assert.equal(largeNoGitRes.stdout, '');
    assert.equal(fs.readFileSync(largeNoGitCfgPath, 'utf8'), largeNoGitBefore, 'Stop Hook must not run full-repo tighten on 60-file non-git repo');
    assert.equal(readRepoStats(largeNoGitRepo), null, 'non-git repo has no .git/code-ratchet.stats.json');

    // Deferred CLI check still tightens the 60-file repo baseline cleanly
    const cliBin = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'code-ratchet.mjs');
    const cliJson = JSON.parse(
      execFileSync(process.execPath, [cliBin, 'check', largeGitRepo, '--skip-extra', '--json'], { encoding: 'utf8' })
    );
    assert.equal(cliJson.ok, true);
    assert.ok(cliJson.autoTightened >= 1, 'CLI check must still tighten deferred 60-file repo');
    assert.deepEqual(JSON.parse(fs.readFileSync(largeGitCfgPath, 'utf8')).patterns.find(p => p.id === 'ts-empty-catch').budget, {});

    // Negative (anti-regression): tiny 3-file repo below threshold still auto-tightens on Stop Hook pass
    const tinyRepo = path.join(sandbox, 'tiny-git');
    const { cfgPath: tinyCfgPath } = buildRepo(tinyRepo, 3, true);
    const tinyRes = evaluateHookResult(
      JSON.stringify({ cwd: tinyRepo, hook_event_name: 'Stop', stop_hook_active: false }),
      { harness: 'claude' }
    );
    assert.equal(tinyRes.exitCode, 0);
    assert.equal(tinyRes.stdout, '');
    const tinyCfg = JSON.parse(fs.readFileSync(tinyCfgPath, 'utf8'));
    assert.deepEqual(tinyCfg.patterns.find(p => p.id === 'ts-empty-catch').budget, {}, 'tiny repo must still auto-tighten in Stop Hook');
    const tinyStats = readRepoStats(tinyRepo);
    assert.equal(tinyStats.autoTightens, 1);
    assert.ok(tinyStats.baselinesTightened >= 1);
  });
});

test('dead-exports incremental cache: persists under plugin home, honors readOnly, and invalidates on file edits', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'code-ratchet-decache-'));
  try {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'src', 'lib.ts'), 'export const usedSym = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { usedSym } from './lib.ts';\nconsole.log(usedSym);\n");
    initConfig(repo);
    fs.writeFileSync(path.join(repo, 'src', 'lib.ts'), 'export const usedSym = 1;\nexport const deadSym = 2;\n');

    // 1. readOnly must NOT write cache file
    const roRes = runCheck(repo, { readOnly: true, homeDir });
    assert.equal(roRes.ok, false);
    assert.ok(roRes.errors.some(e => e.includes('deadSym')));
    const cacheDir = path.join(homeDir, '.code-ratchet', 'cache', 'dead-exports');
    assert.equal(fs.existsSync(cacheDir), false, 'readOnly check must not persist dead-exports cache');

    // 2. Normal check writes cache outside target repo
    const first = runCheck(repo, { homeDir });
    assert.equal(first.ok, false);
    assert.ok(first.errors.some(e => e.includes('deadSym')));
    assert.ok(fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).some(f => f.endsWith('.json')));
    assert.equal(fs.existsSync(path.join(repo, '.git', 'dead-exports')), false);

    // 3. Repeat check with shared request caches stays accurate
    const shared = { deadExportsCache: new Map(), statCache: new Map(), homeDir };
    const second = runCheck(repo, shared);
    assert.ok(second.errors.some(e => e.includes('deadSym')));
    assert.ok(!second.errors.some(e => e.includes('usedSym')));

    // 4. Editing app.ts to import deadSym invalidates cache by mtime:size and clears dead-exports
    const appPath = path.join(repo, 'src', 'app.ts');
    fs.writeFileSync(appPath, "import { usedSym, deadSym } from './lib.ts';\nconsole.log(usedSym, deadSym);\n");
    const nextTime = new Date(Date.now() + 2000);
    fs.utimesSync(appPath, nextTime, nextTime);
    const third = runCheck(repo, { homeDir });
    assert.ok(!third.errors.some(e => e.includes('deadSym')), 'cache must invalidate when importing file changes');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('dead-exports cache #9: invalidates on tsconfig paths & target topology changes while keeping unchanged cache hits', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src', 'v1'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'v2'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'sub', 'helper'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/v1/*'] } },
    }));
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'cache-topo', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'src', 'v1', 'mod.ts'), 'export const targetSym = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'v2', 'mod.ts'), 'export const targetSym = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'helper', 'index.ts'), 'export const helperFn = () => 1;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'app.ts'),
      "import { targetSym } from '@lib/mod';\nimport { helperFn } from './sub/helper';\nconsole.log(targetSym, helperFn());\n"
    );
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.deadExports = { ...(cfg.deadExports ?? {}), enabled: true, mode: 'strict', baseline: {} };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    // Reverse boundary: unchanged config + corpus produce identical signature and hit persistent cache
    const corpusRels = ['src/app.ts', 'src/sub/helper/index.ts', 'src/v1/mod.ts', 'src/v2/mod.ts'];
    const sig1 = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    const sig2 = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    assert.equal(sig1, sig2, 'unchanged config & corpus must keep stable cache signature');

    const first = runCheck(repo, { homeDir });
    assert.ok(first.errors.some(e => e.includes('src/v2/mod.ts') && e.includes('targetSym')));
    assert.ok(!first.errors.some(e => e.includes('src/v1/mod.ts') && e.includes('targetSym')));
    assert.ok(!first.errors.some(e => e.includes('helperFn')));
    const loadedHit = loadDeadExportsGraphCache(repo, sig1, { homeDir });
    assert.ok(loadedHit.entries.size > 0, 'persistent cache must hit when config & corpus are unchanged');

    // Positive 1: same-size tsconfig.json paths redirect without touching app.ts invalidates cache
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/v2/*'] } },
    }));
    const sigAfterTs = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    assert.notEqual(sigAfterTs, sig1, 'tsconfig.json change must invalidate cache signature');
    const afterTs = runCheck(repo, { homeDir });
    assert.ok(afterTs.errors.some(e => e.includes('src/v1/mod.ts') && e.includes('targetSym')));
    assert.ok(!afterTs.errors.some(e => e.includes('src/v2/mod.ts') && e.includes('targetSym')));

    // Positive 2: package.json change invalidates cache signature
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'cache-topo', type: 'module', imports: { '#x': './src/v2/mod.ts' } }));
    const sigAfterPkg = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    assert.notEqual(sigAfterPkg, sigAfterTs, 'package.json change must invalidate cache signature');

    // Positive 3: refactoring helper/index.ts -> helper.ts without touching app.ts invalidates cache
    fs.rmSync(path.join(repo, 'src', 'sub', 'helper', 'index.ts'));
    fs.rmdirSync(path.join(repo, 'src', 'sub', 'helper'));
    fs.writeFileSync(path.join(repo, 'src', 'sub', 'helper.ts'), 'export const helperFn = () => 1;\n');
    const afterRefactor = runCheck(repo, { homeDir });
    assert.ok(!afterRefactor.errors.some(e => e.includes('helperFn')), 'refactor helper/index.ts -> helper.ts must not false-report dead-exports');
  });
});

test('dead-exports cache R2-#2: dotted extensionless tsconfig extends invalidates cache while unrelated json hits', () => {
  withTempDir(sandbox => {
    const repo = path.join(sandbox, 'repo');
    const homeDir = path.join(sandbox, 'home');
    fs.mkdirSync(path.join(repo, 'src', 'v1'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'v2'), { recursive: true });
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ extends: './tsconfig.base' }));
    fs.writeFileSync(path.join(repo, 'tsconfig.base.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/v1/*'] } },
    }));
    fs.writeFileSync(path.join(repo, 'unrelated.json'), JSON.stringify({ tag: 'v1' }));
    fs.writeFileSync(path.join(repo, 'src', 'v1', 'mod.ts'), 'export const baseSym = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'v2', 'mod.ts'), 'export const baseSym = 2;\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { baseSym } from '@lib/mod';\nconsole.log(baseSym);\n");
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.deadExports = { ...(cfg.deadExports ?? {}), enabled: true, mode: 'strict', baseline: {} };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const corpusRels = ['src/app.ts', 'src/v1/mod.ts', 'src/v2/mod.ts'];
    const sig1 = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    const first = runCheck(repo, { homeDir });
    assert.ok(first.errors.some(e => e.includes('src/v2/mod.ts') && e.includes('baseSym')));
    assert.ok(!first.errors.some(e => e.includes('src/v1/mod.ts') && e.includes('baseSym')));
    assert.ok(loadDeadExportsGraphCache(repo, sig1, { homeDir }).entries.size > 0);

    // Negative: editing an unreferenced sibling .json file must NOT change signature or miss cache
    fs.writeFileSync(path.join(repo, 'unrelated.json'), JSON.stringify({ tag: 'v2-changed' }));
    const sigAfterUnrelated = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    assert.equal(sigAfterUnrelated, sig1, 'unrelated sibling .json edit must not change cache signature');
    assert.ok(
      loadDeadExportsGraphCache(repo, sigAfterUnrelated, { homeDir }).entries.size > 0,
      'unrelated sibling .json edit must keep persistent cache hit'
    );

    // Positive: editing tsconfig.base.json (referenced without .json suffix) must change signature and invalidate cache
    fs.writeFileSync(path.join(repo, 'tsconfig.base.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/v2/*'] } },
    }));
    const sigAfterBase = computeDeadExportsCacheSig({}, true, { root: repo, corpusRels });
    assert.notEqual(sigAfterBase, sig1, 'dotted extensionless tsconfig extends edit must change cache signature');
    assert.equal(
      loadDeadExportsGraphCache(repo, sigAfterBase, { homeDir }).entries.size,
      0,
      'cache loaded under new signature must miss old entries'
    );
    const afterBase = runCheck(repo, { homeDir });
    assert.ok(afterBase.errors.some(e => e.includes('src/v1/mod.ts') && e.includes('baseSym')));
    assert.ok(!afterBase.errors.some(e => e.includes('src/v2/mod.ts') && e.includes('baseSym')));
  });
});

test('dead-exports cache #10 & #14: unbounded manifest returns null, symlink cache rejected, stale pruned, TTL cleaned', () => {
  // #10: > 64 unique basenames returns null; <= 64 caches array
  const makeManifest = n => Array.from({ length: n }, (_, i) => `mod_${i}.ts`).join('\n');
  assert.equal(extractManifestBasenames(makeManifest(70)), null, 'manifest with 70 unique basenames must return null');
  const smallList = extractManifestBasenames(makeManifest(64));
  assert.ok(Array.isArray(smallList) && smallList.length === 64, 'manifest with 64 unique basenames must cache array');

  withTempDir(sandbox => {
    // Integration check for #10: 70th dynamically loaded module must NOT false-report dead-exports
    const repo = path.join(sandbox, 'dyn-repo');
    const homeDir = path.join(sandbox, 'dyn-home');
    fs.mkdirSync(path.join(repo, 'src', 'mods'), { recursive: true });
    initGitRepo(repo);
    const mapLines = [];
    for (let i = 0; i < 70; i++) {
      fs.writeFileSync(path.join(repo, 'src', 'mods', `m${i}.ts`), `export const modSym${i} = ${i};\n`);
      mapLines.push(`  m${i}: ['m${i}.ts', 'modSym${i}'],`);
    }
    fs.writeFileSync(
      path.join(repo, 'src', 'loader.ts'),
      `export const manifest = {\n${mapLines.join('\n')}\n};\nexport async function loadMod(name: string) { return import(\`./mods/\${name}\`); }\n`
    );
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), "import { loadMod } from './loader';\nvoid loadMod('m69');\n");
    initConfig(repo);
    const cfgPath = path.join(repo, '.ratchet.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.deadExports = { ...(cfg.deadExports ?? {}), enabled: true, mode: 'strict', baseline: {} };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const dynRes = runCheck(repo, { homeDir });
    assert.ok(!dynRes.errors.some(e => e.includes('modSym69')), `70th dynamic module must not false-report: ${dynRes.errors.join('; ')}`);

    // #14: symlink directory & symlink leaf file fail-open without penetrating write
    const victimDir = path.join(sandbox, 'victim-dir');
    fs.mkdirSync(victimDir, { recursive: true });
    const symHomeDir = path.join(sandbox, 'sym-home');
    fs.mkdirSync(path.join(symHomeDir, '.code-ratchet', 'cache'), { recursive: true });
    fs.symlinkSync(victimDir, path.join(symHomeDir, '.code-ratchet', 'cache', 'dead-exports'));
    const symDirStore = loadDeadExportsGraphCache(repo, 'sig-sym-dir', { homeDir: symHomeDir });
    symDirStore.entries.set('src/app.ts', { stamp: '1:10', isTest: false, hasParse: true, bindings: null, basenames: null });
    symDirStore.dirty = true;
    saveDeadExportsGraphCache(symDirStore, new Set(['src/app.ts']));
    assert.deepEqual(fs.readdirSync(victimDir), [], 'must never write through symlinked cache directory');

    const symFileHome = path.join(sandbox, 'sym-file-home');
    const symFileStore0 = loadDeadExportsGraphCache(repo, 'sig-sym-file', { homeDir: symFileHome });
    const victimFile = path.join(sandbox, 'victim.json');
    fs.writeFileSync(victimFile, 'DO_NOT_TOUCH');
    fs.mkdirSync(path.dirname(symFileStore0.filePath), { recursive: true });
    fs.symlinkSync(victimFile, symFileStore0.filePath);
    symFileStore0.entries.set('src/app.ts', { stamp: '1:10', isTest: false, hasParse: true, bindings: null, basenames: null });
    symFileStore0.dirty = true;
    saveDeadExportsGraphCache(symFileStore0, new Set(['src/app.ts']));
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_TOUCH', 'must never overwrite symlinked cache file');
    assert.equal(loadDeadExportsGraphCache(repo, 'sig-sym-file', { homeDir: symFileHome }).entries.size, 0);

    // #14: prune stale deleted entries before MAX_CACHE_ENTRIES so new file persists + expire >7d cache files
    const pruneHome = path.join(sandbox, 'prune-home');
    const store = loadDeadExportsGraphCache(repo, 'sig-prune', { homeDir: pruneHome });
    const staleFile = path.join(path.dirname(store.filePath), 'stale-old.json');
    const freshFile = path.join(path.dirname(store.filePath), 'fresh-other.json');
    fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
    fs.writeFileSync(staleFile, '{}');
    fs.writeFileSync(freshFile, '{}');
    const eightDaysAgo = new Date(Date.now() - 8 * 86400_000);
    fs.utimesSync(staleFile, eightDaysAgo, eightDaysAgo);

    for (let i = 0; i < 5005; i++) {
      store.entries.set(`src/deleted_${i}.ts`, { stamp: '1:1', isTest: false, hasParse: true, bindings: null, basenames: null });
    }
    store.entries.set('src/new.ts', { stamp: '2:20', isTest: false, hasParse: true, bindings: null, basenames: ['a.ts'] });
    store.dirty = true;
    saveDeadExportsGraphCache(store, new Set(['src/new.ts']));

    const reloaded = loadDeadExportsGraphCache(repo, 'sig-prune', { homeDir: pruneHome });
    assert.equal(reloaded.entries.has('src/new.ts'), true, 'new active file must persist after pruning stale entries');
    assert.equal(reloaded.entries.has('src/deleted_0.ts'), false, 'deleted entry must be pruned');
    assert.equal(fs.existsSync(staleFile), false, 'expired >7d cache file must be cleaned up');
    assert.equal(fs.existsSync(freshFile), true, 'fresh sibling cache file must be preserved');

    // #15: ephemeral tmp repo skips disk cache unless homeDir/CODE_RATCHET_HOME is explicit
    const prevHomeEnv = process.env.CODE_RATCHET_HOME;
    delete process.env.CODE_RATCHET_HOME;
    try {
      const ephStore = loadDeadExportsGraphCache(repo, 'sig-ephemeral');
      assert.equal(ephStore.filePath, null, 'ephemeral tmp repo without explicit homeDir must not persist to real home');
      ephStore.entries.set('src/a.ts', { stamp: '1:1', isTest: false, hasParse: true, bindings: null, basenames: null });
      ephStore.dirty = true;
      saveDeadExportsGraphCache(ephStore, new Set(['src/a.ts']));
    } finally {
      if (prevHomeEnv !== undefined) process.env.CODE_RATCHET_HOME = prevHomeEnv;
    }

    // #16: prune scans past 200 files and caps total cache files by mtime without touching symlinks
    const capHome = path.join(sandbox, 'cap-home');
    const capStore = loadDeadExportsGraphCache(repo, 'sig-cap', { homeDir: capHome });
    const capDir = path.dirname(capStore.filePath);
    fs.mkdirSync(capDir, { recursive: true });
    const baseMs = Date.now() - 3600_000;
    for (let i = 0; i < 220; i++) {
      const f = path.join(capDir, `sib-${String(i).padStart(3, '0')}.json`);
      fs.writeFileSync(f, '{}');
      const t = new Date(baseMs + i * 1000);
      fs.utimesSync(f, t, t);
    }
    const lateStale = path.join(capDir, 'zzz-expired.json');
    fs.writeFileSync(lateStale, '{}');
    fs.utimesSync(lateStale, eightDaysAgo, eightDaysAgo);
    const outsideTarget = path.join(sandbox, 'symlink-sentinel.json');
    fs.writeFileSync(outsideTarget, '{"sentinel":true}\n');
    fs.utimesSync(outsideTarget, eightDaysAgo, eightDaysAgo);
    const symlinkCache = path.join(capDir, 'aaa-symlink.json');
    fs.symlinkSync(outsideTarget, symlinkCache);
    capStore.entries.set('src/keep.ts', { stamp: '3:30', isTest: false, hasParse: true, bindings: null, basenames: null });
    capStore.dirty = true;
    saveDeadExportsGraphCache(capStore, new Set(['src/keep.ts']));

    const remainingRegular = fs.readdirSync(capDir)
      .filter(f => f.endsWith('.json') && !fs.lstatSync(path.join(capDir, f)).isSymbolicLink());
    assert.equal(fs.existsSync(lateStale), false, 'expired file past index 200 must still be pruned');
    assert.equal(fs.lstatSync(symlinkCache).isSymbolicLink(), true, 'symlink entry must survive pruning untouched');
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), '{"sentinel":true}\n', 'symlink target must remain intact');
    assert.ok(remainingRegular.length <= 128, `cache file count must be capped at 128, got ${remainingRegular.length}`);
    assert.equal(fs.existsSync(path.join(capDir, 'sib-219.json')), true, 'newest sibling cache file must survive');
    assert.equal(fs.existsSync(path.join(capDir, 'sib-000.json')), false, 'oldest sibling cache file must be evicted');
  });
});
