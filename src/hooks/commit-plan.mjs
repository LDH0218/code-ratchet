import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRelativeImportRel } from './hook-proto.mjs';
import { stripCommentsByLine } from '../lexer.mjs';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';

export const DEFAULT_COMMIT_MAX_FILES = 15;
export const DEFAULT_COMMIT_MAX_LINES = 600;

const LAYER_RULES = [
  ['platform', 'src/platform', 'infra'],
  ['core', 'src/core', 'shared'],
  ['shared', 'src/shared', 'shared'],
  ['shared', 'src/projects/shared', 'shared'],
  ['admin', 'src/admin', 'infra'],
  ['admin-web', 'admin-web', 'ui'],
  ['web', 'web', 'ui'],
  ['frontend', 'frontend', 'ui'],
  ['ui', 'app', 'ui'],
  ['ui', 'components', 'ui'],
  ['ui', 'styles', 'ui'],
  ['lib', 'lib', 'business'],
  ['tauri', 'src-tauri', 'infra'],
  ['ops', 'ops', 'infra'],
  ['scripts', 'scripts', 'infra'],
];

const SUBPROJECT_PARENTS = [
  ['src/projects', 'business'],
  ['packages', 'business'],
  ['apps', 'business'],
  ['crates', 'business'],
  ['services', 'business'],
  ['extensions', 'extension'],
];

const CHORE_FILE_RE = new RegExp(
  '^(?:\\.github/|package(?:-lock)?\\.json$|Cargo\\.(?:toml|lock)$|tsconfig.*\\.json$|' +
  'hooks(?:\\.json|/)|plugin\\.json|\\.(?:claude|codex)-plugin/)'
);

/** Standard auto-generated dependency lockfiles exempt from commit:too-large limits. */
const STANDARD_LOCKFILE_NAMES = new Set([
  'Cargo.lock',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
  'Podfile.lock',
  'flake.lock',
  'go.sum',
]);

/** Return true if the path's basename is a standard auto-generated lockfile. */
function isStandardLockfile(filePath) {
  if (!filePath) return false;
  const norm = toPosix(String(filePath)).replace(/\\/g, '/');
  return STANDARD_LOCKFILE_NAMES.has(path.posix.basename(norm));
}

const TOO_LARGE_EXEMPT_EXTS = new Set([
  '.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.snap',
  '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.avif', '.bmp', '.tiff',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.mov', '.pdf', '.wasm',
]);

function isDefaultTooLargeExemptPath(norm) {
  if (isStandardLockfile(norm)) return true;
  const ext = path.posix.extname(norm).toLowerCase();
  return Boolean(ext && TOO_LARGE_EXEMPT_EXTS.has(ext));
}

const NON_CODE_TEST_BIND_RISKS = new Set(['test', 'docs', 'chore', 'data']);

function isExistingDir(root, rel) {
  try {
    return fs.statSync(path.join(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

export function toPosix(p) {
  return p.split(path.sep).join('/');
}

function listChildDirs(root, relParent) {
  const full = path.join(root, relParent);
  if (!fs.existsSync(full)) return [];
  try {
    return fs.readdirSync(full, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => d.name)
      .sort();
  } catch {
    return [];
  }
}

function addModulePattern(modules, name, pattern, risk) {
  const cleanName = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleanName) return;
  if (!modules[cleanName]) modules[cleanName] = { paths: [], risk };
  if (!modules[cleanName].paths.includes(pattern)) {
    modules[cleanName].paths.push(pattern);
  }
}

export function detectCommitModules(root) {
  const modules = {};
  let hasMultiDomain = false;

  for (const [parent, risk] of SUBPROJECT_PARENTS) {
    const children = listChildDirs(root, parent);
    if (children.length > 0) hasMultiDomain = true;
    for (const child of children) {
      if (child === 'shared') {
        addModulePattern(modules, 'shared', `${parent}/shared/**`, 'shared');
      } else {
        addModulePattern(modules, child, `${parent}/${child}/**`, risk);
      }
    }
  }

  for (const [name, relDir, risk] of LAYER_RULES) {
    if (!fs.existsSync(path.join(root, relDir))) continue;
    if (name !== 'scripts') hasMultiDomain = true;
    addModulePattern(modules, name, `${relDir}/**`, risk);
  }

  if (!hasMultiDomain) {
    if (fs.existsSync(path.join(root, 'src'))) addModulePattern(modules, 'core', 'src/**', 'business');
    if (fs.existsSync(path.join(root, 'bin'))) addModulePattern(modules, 'core', 'bin/**', 'business');
    if (fs.existsSync(path.join(root, 'scripts')) && !modules.scripts) {
      addModulePattern(modules, 'core', 'scripts/**', 'business');
    }
    if (fs.existsSync(path.join(root, 'commands')) || fs.existsSync(path.join(root, 'skills'))) {
      addModulePattern(modules, 'core', 'commands/**', 'business');
      addModulePattern(modules, 'core', 'skills/**', 'business');
    }
  } else if (fs.existsSync(path.join(root, 'src'))) {
    const topEntries = fs.readdirSync(path.join(root, 'src'), { withFileTypes: true })
      .filter(d => d.isFile())
      .map(d => `src/${d.name}`);
    for (const pat of topEntries) addModulePattern(modules, 'app', pat, 'infra');
  }

  if (isExistingDir(root, 'data') && !modules.data) addModulePattern(modules, 'data', 'data/**', 'data');
  if (isExistingDir(root, 'content') && !modules.content) addModulePattern(modules, 'content', 'content/**', 'data');
  if (fs.existsSync(path.join(root, 'docs')) || fs.existsSync(path.join(root, 'README.md'))) {
    addModulePattern(modules, 'docs', 'docs/**', 'docs');
    addModulePattern(modules, 'docs', '*.md', 'docs');
  }
  return modules;
}

export function resolveCommitConfig(rawCommit) {
  const defaults = {
    mode: 'off',
    calibrated: false,
    maxFiles: DEFAULT_COMMIT_MAX_FILES,
    maxLines: DEFAULT_COMMIT_MAX_LINES,
    requireBody: true,
    blockNoVerify: true,
    blockBulkAddCommit: true,
    runExtraChecks: false,
    allowMixedPaths: ['.ratchet.json'],
    tooLargeExclude: [],
    modules: {},
  };
  if (rawCommit === undefined || rawCommit === false) return defaults;
  if (typeof rawCommit === 'string') return { ...defaults, mode: rawCommit };

  const modules = {};
  for (const [name, entry] of Object.entries(rawCommit.modules ?? {})) {
    const paths = Array.isArray(entry) ? entry : (entry?.paths ?? []);
    const risk = Array.isArray(entry) ? 'business' : (entry?.risk ?? 'business');
    const testPaths = Array.isArray(entry?.testPaths) ? [...entry.testPaths] : [];
    const exemptTooLarge = Array.isArray(entry) ? false : (entry?.exemptTooLarge ?? (risk === 'data'));
    modules[name] = { paths: [...paths], risk, testPaths, exemptTooLarge };
  }
  return {
    mode: rawCommit.mode ?? 'strict',
    calibrated: rawCommit.calibrated === true,
    maxFiles: rawCommit.maxFiles ?? DEFAULT_COMMIT_MAX_FILES,
    maxLines: rawCommit.maxLines ?? DEFAULT_COMMIT_MAX_LINES,
    requireBody: rawCommit.requireBody !== false,
    blockNoVerify: rawCommit.blockNoVerify !== false,
    blockBulkAddCommit: rawCommit.blockBulkAddCommit !== false,
    runExtraChecks: rawCommit.runExtraChecks === true,
    allowMixedPaths: Array.isArray(rawCommit.allowMixedPaths) ? rawCommit.allowMixedPaths : ['.ratchet.json'],
    tooLargeExclude: Array.isArray(rawCommit.tooLargeExclude) ? rawCommit.tooLargeExclude : [],
    modules,
  };
}

const moduleGlobCache = new Map();

function matchAnchoredModuleGlob(rel, clean) {
  if (clean.startsWith('**/') || clean.startsWith('*')) return matchesPathPattern(rel, clean);
  if (!clean.includes('*')) {
    const dir = clean.replace(/\/+$/, '');
    return rel === dir || rel.startsWith(`${dir}/`);
  }
  let re = moduleGlobCache.get(clean);
  if (!re) {
    const body = escapeRegex(clean)
      .replace(/\/\\\*\\\*\//g, '(?:/.*)?/')
      .replace(/\/\\\*\\\*$/g, '(?:/.*)?')
      .replace(/^\\\*\\\*\//g, '(?:.*/)?')
      .replace(/\\\*\\\*/g, '.*')
      .replace(/\\\*/g, '[^/]*');
    re = new RegExp(`^${body}$`);
    if (moduleGlobCache.size >= 256) moduleGlobCache.clear();
    moduleGlobCache.set(clean, re);
  }
  return re.test(rel);
}

function matchPatternScore(rel, pat) {
  const clean = toPosix(pat).replace(/^\.\//, '');
  if (matchesPathPattern(rel, clean)) return clean.replace(/\*+$/g, '').length + 1;
  if (!clean.includes('*')) {
    const dir = clean.replace(/\/+$/, '');
    if (rel === dir || rel.startsWith(`${dir}/`)) return dir.length + 1;
  }
  return 0;
}

function matchModulePatternScore(rel, pat) {
  const clean = toPosix(pat).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!clean) return 0;
  return matchAnchoredModuleGlob(rel, clean) ? clean.replace(/\*+$/g, '').length + 1 : 0;
}

function matchExplicitModule(rel, modules) {
  let best = null;
  for (const [name, spec] of Object.entries(modules)) {
    for (const pat of [...spec.paths, ...(spec.testPaths ?? [])]) {
      const score = matchModulePatternScore(rel, pat);
      if (score > 0 && (!best || score > best.score)) {
        best = { name, risk: spec.risk ?? 'business', score };
      }
    }
  }
  return best;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesStemWord(base, term) {
  if (!term || term.length < 3) return false;
  return new RegExp(`(?:^|[-_./])${escapeRegex(term)}(?:[-_./]|$)`).test(base);
}

function bindCompanionTestModule(rel, modules) {
  const base = path.posix.basename(rel).toLowerCase();
  const names = Object.keys(modules).sort((a, b) => b.length - a.length);
  for (const name of names) {
    const risk = modules[name].risk ?? 'business';
    if (NON_CODE_TEST_BIND_RISKS.has(risk)) continue;
    const norm = name.toLowerCase();
    const stem = norm.split('/')[0];
    if (matchesStemWord(base, norm) || matchesStemWord(base, stem)) {
      return { name, risk };
    }
  }
  return null;
}

function readHeadSafe(absPath, maxBytes = 4096) {
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function bindCompanionTestByImports(root, rel, modules) {
  if (!root) return null;
  const rawHead = readHeadSafe(path.join(root, rel));
  if (!rawHead) return null;
  const head = stripCommentsByLine(rawHead, path.extname(rel)).join('\n');

  const dir = path.posix.dirname(rel);
  const relImportRe = /(?:\bfrom\s+|import\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
  const pyFromRe = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/gm;
  const candidates = [];

  for (const m of head.matchAll(relImportRe)) {
    const resolvedFile = resolveRelativeImportRel(root, dir, m[1]);
    if (resolvedFile) {
      candidates.push(resolvedFile);
    } else {
      const clean = m[1].split(/[?#]/)[0];
      const norm = path.posix.normalize(dir === '.' ? clean : path.posix.join(dir, clean));
      if (norm && !norm.startsWith('..')) candidates.push(norm);
    }
  }
  for (const m of head.matchAll(pyFromRe)) {
    candidates.push(m[1].replace(/\./g, '/'));
  }

  const domainHits = new Map();
  const infraHits = new Map();
  for (const cand of candidates) {
    const hit = matchExplicitModule(cand, modules);
    if (!hit || NON_CODE_TEST_BIND_RISKS.has(hit.risk)) continue;
    const bucket = (hit.risk === 'business' || hit.risk === 'ui' || hit.risk === 'extension') ? domainHits : infraHits;
    bucket.set(hit.name, { risk: hit.risk, count: (bucket.get(hit.name)?.count ?? 0) + 1 });
  }

  if (domainHits.size === 1) {
    const [[name, info]] = [...domainHits.entries()];
    return { name, risk: info.risk };
  }
  if (domainHits.size > 1) return { name: 'test', risk: 'test' };
  if (infraHits.size === 1) {
    const [[name, info]] = [...infraHits.entries()];
    return { name, risk: info.risk };
  }
  if (infraHits.size > 1) return { name: 'test', risk: 'test' };
  return null;
}

export function classifyFileModule(rel, commitCfg, root = null) {
  const norm = toPosix(rel).replace(/^\.\//, '');
  const isExempt = commitCfg.allowMixedPaths.some(pat => matchPatternScore(norm, pat) > 0);
  const explicit = matchExplicitModule(norm, commitCfg.modules);
  const moduleSpec = explicit ? commitCfg.modules[explicit.name] : null;
  const isTooLargeExempt =
    isDefaultTooLargeExemptPath(norm) ||
    (commitCfg.tooLargeExclude ?? []).some(pat => matchPatternScore(norm, pat) > 0) ||
    Boolean(moduleSpec?.exemptTooLarge);
  const isTest = isTestFilePath(norm);

  if (explicit) {
    return { file: norm, scope: explicit.name, risk: explicit.risk, isTest, isExempt, isTooLargeExempt };
  }
  if (isTest) {
    const bound = bindCompanionTestByImports(root, norm, commitCfg.modules) ?? bindCompanionTestModule(norm, commitCfg.modules);
    if (bound) return { file: norm, scope: bound.name, risk: bound.risk, isTest: true, isExempt, isTooLargeExempt };
    return { file: norm, scope: 'test', risk: 'test', isTest: true, isExempt, isTooLargeExempt };
  }
  if (/^(?:docs\/|[^/]+\.md$|assets\/)/i.test(norm)) {
    return { file: norm, scope: 'docs', risk: 'docs', isTest: false, isExempt, isTooLargeExempt };
  }
  if (CHORE_FILE_RE.test(norm)) {
    return { file: norm, scope: 'chore', risk: 'chore', isTest: false, isExempt, isTooLargeExempt };
  }
  const top = norm.includes('/') ? norm.split('/')[0] : 'root';
  return { file: norm, scope: top, risk: 'business', isTest: false, isExempt, isTooLargeExempt };
}

/** Infer effective commit status ('A' | 'D' | 'R' | 'C' | 'M') from a porcelain working-tree entry. */
export function inferWorkingTreeStatus(entry) {
  if (entry.isUntracked) return 'A';
  const x = entry.xy?.[0] ?? '';
  const y = entry.xy?.[1] ?? '';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  if (x === 'R') return 'R';
  if (x === 'C') return 'C';
  return 'M';
}

/** Count modified/renamed non-data files and changed lines subject to commit:too-large limits. */
export function summarizeCommitSize(staged, commitCfg, root = null) {
  let fileCount = 0;
  let totalLines = 0;
  for (const s of staged) {
    const info = classifyFileModule(s.file, commitCfg, root);
    if (info.isExempt || info.isTooLargeExempt) continue;
    if (s.status === 'A' || s.status === 'D') continue;
    fileCount++;
    totalLines += s.total ?? 0;
  }
  return { fileCount, totalLines };
}

function runGitLines(root, args) {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
    }).toString('utf8');
    return out.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function parseNumstatMap(root, args) {
  const map = new Map();
  for (const line of runGitLines(root, args)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const file = toPosix(parts[2].trim());
    map.set(file, { add, del, total: add + del });
  }
  return map;
}

export function getStagedFilesInfo(root, outNumstat = null) {
  const lines = runGitLines(root, ['diff', '--cached', '--name-status']);
  const numstat = lines.length > 0 ? parseNumstatMap(root, ['diff', '--cached', '--numstat']) : new Map();
  if (outNumstat) {
    for (const [k, v] of numstat) outNumstat.set(k, v);
  }
  const entries = [];
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const status = parts[0].trim();
    const file = toPosix((parts[2] ?? parts[1]).trim());
    const stat = numstat.get(file) ?? { add: 0, del: 0, total: 0 };
    entries.push({ file, status, ...stat });
  }
  return entries;
}

export function getHeadCommitFiles(root) {
  const lines = runGitLines(root, ['diff-tree', '--no-commit-id', '--name-status', '-r', 'HEAD']);
  const entries = [];
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    entries.push({ file: toPosix((parts[2] ?? parts[1]).trim()), status: parts[0].trim(), add: 0, del: 0, total: 0 });
  }
  return entries;
}

export function getWorkingTreeEntries(root, cachedStagedNumstat = null) {
  const staged = cachedStagedNumstat ?? parseNumstatMap(root, ['diff', '--cached', '--numstat']);
  const unstaged = parseNumstatMap(root, ['diff', '--numstat']);
  const entries = [];
  let rawOut = '';
  try {
    rawOut = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, maxBuffer: 16 * 1024 * 1024,
    }).toString('utf8');
  } catch {
    return [];
  }
  const parts = rawOut.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (!raw || raw.length < 4) continue;
    const xy = raw.slice(0, 2);
    const file = toPosix(raw.slice(3));
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    const s1 = staged.get(file);
    const s2 = unstaged.get(file);
    entries.push({ file, xy, lines: (s1?.total ?? 0) + (s2?.total ?? 0), isUntracked: xy === '??' });
  }
  return entries;
}

function suggestTypeForBatch(scope, risk, entries) {
  if (scope === 'docs' || risk === 'docs') return 'docs';
  if (scope === 'test' || risk === 'test') return 'test';
  if (scope === 'chore' || risk === 'chore' || risk === 'data') return 'chore';
  if (risk === 'infra') return 'harden';
  const allNew = entries.length > 0 && entries.every(e => e.isUntracked || e.xy?.startsWith('A'));
  return allNew ? 'feat' : 'fix';
}

function quoteShellArg(arg) {
  if (!arg) return "''";
  return /[^A-Za-z0-9_./:@=+-]/.test(arg) ? `'${arg.replace(/'/g, `'\\''`)}'` : arg;
}

export function buildCommitPlan(root, commitCfg, options = {}) {
  const entries = options.entries ?? getWorkingTreeEntries(root);
  const groups = new Map();
  const exemptFiles = [];

  for (const entry of entries) {
    const info = classifyFileModule(entry.file, commitCfg, root);
    if (info.isExempt) {
      exemptFiles.push(entry.file);
      continue;
    }
    if (!groups.has(info.scope)) {
      groups.set(info.scope, {
        scope: info.scope, risk: info.risk, files: [], testFiles: [], entries: [], estLines: 0, cappedFiles: 0, cappedLines: 0,
      });
    }
    const g = groups.get(info.scope);
    g.files.push(info.file);
    if (info.isTest) g.testFiles.push(info.file);
    g.entries.push(entry);
    const entryLines = entry.lines ?? 0;
    g.estLines += entryLines;
    const status = inferWorkingTreeStatus(entry);
    if (!info.isTooLargeExempt && status !== 'A' && status !== 'D') {
      g.cappedFiles += 1;
      g.cappedLines += entryLines;
    }
  }

  const batches = [];
  const riskOrder = { infra: 0, shared: 1, business: 2, ui: 3, extension: 4, test: 5, data: 6, docs: 7, chore: 8 };
  const sorted = [...groups.values()].sort((a, b) => (riskOrder[a.risk] ?? 9) - (riskOrder[b.risk] ?? 9));

  let exemptMerged = false;
  for (const g of sorted) {
    const suggestedType = suggestTypeForBatch(g.scope, g.risk, g.entries);
    const allFiles = [...g.files];
    if (allFiles.length === 1 && exemptFiles.length > 0 && sorted.length === 1) {
      allFiles.push(...exemptFiles);
      exemptMerged = true;
    }
    const warnings = [];
    if (g.cappedFiles > commitCfg.maxFiles) {
      warnings.push(`Batch has ${g.cappedFiles} files (> cap ${commitCfg.maxFiles}); split by sub-feature`);
    }
    if (g.cappedLines > commitCfg.maxLines) {
      warnings.push(`Batch has ~${g.cappedLines} lines (> cap ${commitCfg.maxLines}); split refactor vs behavior`);
    }
    batches.push({
      scope: g.scope,
      risk: g.risk,
      files: allFiles,
      testFiles: g.testFiles,
      estLines: g.estLines,
      cappedFiles: g.cappedFiles,
      cappedLines: g.cappedLines,
      suggestedType,
      suggestedHeader: `${suggestedType}(${g.scope}): <describe boundary change in ${g.scope}>`,
      suggestedAddCmd: `git add -- ${allFiles.map(quoteShellArg).join(' ')}`,
      warnings,
    });
  }

  if (batches.length === 0 && exemptFiles.length > 0) {
    batches.push({
      scope: 'ratchet',
      risk: 'chore',
      files: exemptFiles,
      testFiles: [],
      estLines: 0,
      cappedFiles: 0,
      cappedLines: 0,
      suggestedType: 'chore',
      suggestedHeader: 'chore(ratchet): update ratchet config or calibrated module boundaries',
      suggestedAddCmd: `git add -- ${exemptFiles.map(quoteShellArg).join(' ')}`,
      warnings: [],
    });
  } else if (exemptFiles.length > 0 && batches.length > 0 && !exemptMerged) {
    const note = `Also stage exempt config (${exemptFiles.join(', ')}) with an appropriate batch or chore(ratchet)`;
    batches[batches.length - 1].exemptNote = note;
  }

  return { ok: true, root: path.resolve(root), batchCount: batches.length, batches, exemptFiles };
}

export function formatCommitPlanText(plan) {
  if (plan.batches.length === 0) return ['[code-ratchet] Working tree is clean (no uncommitted changes to plan).'];
  const lines = [`[code-ratchet] Atomic commit plan (${plan.batches.length} batch(es)):`];
  plan.batches.forEach((b, idx) => {
    lines.push(`  Batch ${idx + 1} [${b.scope} · ${b.risk}] (${b.files.length} file(s), ~${b.estLines}L):`);
    lines.push(`    Header: ${b.suggestedHeader}`);
    lines.push(`    Stage : ${b.suggestedAddCmd}`);
    if (b.testFiles.length > 0) lines.push(`    Tests : ${b.testFiles.join(', ')}`);
    for (const w of b.warnings) lines.push(`    Warn  : ${w}`);
    if (b.exemptNote) lines.push(`    Note  : ${b.exemptNote}`);
  });
  lines.push('  Commit body template: Why: / Changes: / Verified: (run module checks per batch before committing)');
  return lines;
}
