import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';

const LOGIC_SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
  '.vue', '.svelte',
]);
const NON_LOGIC_SUFFIX_RE = /\.(?:d\.[cm]?ts|gen\.[^.]+|pb\.[^.]+)$/i;
const TEST_ROOT_DIRS = ['test', 'tests', 'Tests', '__tests__', 'spec', 'e2e'];
const MIN_CHANGED_LINES = 10;
const DIFF_TIMEOUT_MS = 1200;

function toPosix(p) {
  return String(p ?? '').split(path.sep).join('/');
}

function isIgnored(rel, ignorePaths) {
  const norm = toPosix(rel).replace(/^\.\//, '');
  return ignorePaths.some(prefix => {
    if (typeof prefix !== 'string' || !prefix) return false;
    if (prefix.includes('*')) return matchesPathPattern(norm, prefix);
    const clean = toPosix(prefix).replace(/^\.\//, '').replace(/\/$/, '');
    return clean !== '' && (norm === clean || norm.startsWith(`${clean}/`));
  });
}

function isLogicSourceFile(rel, ignorePaths) {
  if (!rel || isTestFilePath(rel) || NON_LOGIC_SUFFIX_RE.test(rel)) return false;
  if (ignorePaths.length > 0 && isIgnored(rel, ignorePaths)) return false;
  return LOGIC_SOURCE_EXTS.has(path.posix.extname(rel).toLowerCase());
}

function rustDiffTouchesInlineTests(root, rustEntries) {
  if (!root || rustEntries.length === 0) return false;
  const cached = rustEntries.filter(e => !e.fromWorkingTree).map(e => e.file);
  const wt = rustEntries.filter(e => e.fromWorkingTree).map(e => e.file);
  for (const [mode, files] of [['--cached', cached], ['HEAD', wt]]) {
    if (files.length === 0) continue;
    try {
      const diff = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', mode, '-U3', '--no-color', '--', ...files.slice(0, 8)], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: DIFF_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
      });
      if (/^\+.*#\[(?:cfg\(test\)|test)\]/m.test(diff)) return true;
    } catch {
      /* fail-open */
    }
  }
  return false;
}

function listFilesShallow(absDir, maxDepth = 2, prefix = '', out = []) {
  if (maxDepth < 0 || out.length >= 200) return out;
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'target') continue;
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isFile()) {
      out.push(rel);
      if (out.length >= 200) break;
    } else if (ent.isDirectory() && maxDepth > 0) {
      listFilesShallow(path.join(absDir, ent.name), maxDepth - 1, rel, out);
    }
  }
  return out;
}

function stripExt(name) {
  const ext = path.posix.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

function normalizeTestStem(fileName) {
  let stem = stripExt(fileName).toLowerCase();
  stem = stem.replace(/(?:\.(?:test|spec)|_(?:test|tests|spec))$/i, '');
  stem = stem.replace(/^test_/i, '');
  return stem;
}

function discoverRepoTestsAndCompanions(root, sourceFiles) {
  const candidateTests = [];
  const seenDirs = new Set();

  for (const dir of TEST_ROOT_DIRS) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    seenDirs.add(dir);
    for (const rel of listFilesShallow(abs, 2, dir)) {
      if (isTestFilePath(rel)) candidateTests.push(rel);
    }
  }

  for (const src of sourceFiles) {
    const dir = path.posix.dirname(src);
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const absDir = dir === '.' ? root : path.join(root, dir);
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const rel = dir === '.' ? ent.name : `${dir}/${ent.name}`;
      if (isTestFilePath(rel)) candidateTests.push(rel);
    }
  }

  const hasTests = candidateTests.length > 0;
  if (!hasTests) return { hasTests: false, companions: [] };

  const sourceStems = new Set(
    sourceFiles
      .map(f => stripExt(path.posix.basename(f)).toLowerCase())
      .filter(s => s.length >= 3 && s !== 'index' && s !== 'main' && s !== 'mod' && s !== 'init')
  );
  const companions = [];
  const seen = new Set();
  for (const testRel of candidateTests) {
    if (seen.has(testRel)) continue;
    const tStem = normalizeTestStem(path.posix.basename(testRel));
    if (sourceStems.has(tStem)) {
      seen.add(testRel);
      companions.push(testRel);
    }
  }
  return { hasTests: true, companions: companions.sort().slice(0, 3) };
}

/**
 * Advisory commit-time reminder for behavior-changing commits (`feat:` / `fix:`)
 * that modify non-trivial logic source files with zero test file edits in a repo that has tests.
 */
export function collectTestSyncReminder(stagedEntries, config, root, options = {}) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  if (config?.commit?.testSyncReminder === false) return null;

  const commitType = String(options.commitType ?? '').toLowerCase();
  if (commitType !== 'feat' && commitType !== 'fix') return null;

  const ignorePaths = Array.isArray(config?.ignore) ? config.ignore : [];
  const logicSources = [];
  const rustSources = [];
  let totalChangedLines = 0;
  let hasAddedSource = false;

  for (const entry of stagedEntries) {
    if (!entry || typeof entry.file !== 'string') continue;
    const file = toPosix(entry.file);
    if (isTestFilePath(file)) return null;
    if (!isLogicSourceFile(file, ignorePaths)) continue;

    const status = String(entry.status ?? 'M').toUpperCase();
    if (status.startsWith('D')) continue;
    if (status.startsWith('A')) hasAddedSource = true;

    const add = Number(entry.add ?? 0);
    const del = Number(entry.del ?? 0);
    const total = Number(entry.total ?? (add + del));
    totalChangedLines += total;
    logicSources.push({ file, add, del, total, status, fromWorkingTree: Boolean(entry.fromWorkingTree) });
    if (file.endsWith('.rs')) rustSources.push(logicSources[logicSources.length - 1]);
  }

  if (logicSources.length === 0) return null;
  if (!hasAddedSource && totalChangedLines < MIN_CHANGED_LINES) return null;
  if (rustDiffTouchesInlineTests(root, rustSources)) return null;

  const sourceFiles = logicSources.map(s => s.file).sort();
  const { hasTests, companions } = discoverRepoTestsAndCompanions(root, sourceFiles);
  if (!hasTests) return null;

  const preview = sourceFiles.slice(0, 3).join(', ');
  const extra = sourceFiles.length > 3 ? ` +${sourceFiles.length - 3}` : '';
  const totalAdd = logicSources.reduce((n, s) => n + s.add, 0);
  const totalDel = logicSources.reduce((n, s) => n + s.del, 0);
  const deltaStr = totalAdd > 0 || totalDel > 0 ? ` (+${totalAdd}/-${totalDel})` : '';
  const hint = companions.length > 0
    ? `check companion test(s): ${companions.join(', ')} (or add regression/boundary coverage)`
    : `verify whether regression or boundary test coverage should accompany this ${commitType}`;

  return {
    kind: 'test-sync',
    commitType,
    files: sourceFiles,
    companions,
    message: `[code-ratchet] [test-sync] ${commitType} commit changed ${preview}${extra}${deltaStr} with 0 test edits — ${hint}.`,
  };
}
