import fs from 'node:fs';
import path from 'node:path';
import { resolveRelativeImportRel } from './hook-proto.mjs';
import { stripCommentsByLine } from '../lexer.mjs';
import { DEFAULT_COMMIT_MAX_FILES, DEFAULT_COMMIT_MAX_LINES } from '../profiles.mjs';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';
import { getWorkingTreeEntries, toPosix } from './commit-git.mjs';
import { classifyIsolatedClass } from './commit-policy.mjs';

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
  '.css', '.scss', '.sass', '.less',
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
const PURE_RENAME_STATUS_RE = /^R100$/i;
const BULK_RENAME_MIN_FILES = 3;
const BULK_RENAME_MAX_EXTRA_FILES = 5;
const BULK_RENAME_MAX_EXTRA_LINES = 80;

const STRUCTURAL_COMMIT_TYPES = new Set(['refactor', 'chore', 'docs', 'test']);

/** Return true for 100% pure renames with zero content line edits. */
function isPureRenameEntry(entry) {
  if (!entry) return false;
  const status = String(entry.status ?? entry.stagedStatus ?? '').trim();
  if (status) {
    return PURE_RENAME_STATUS_RE.test(status) && (entry.total ?? entry.lines ?? 0) === 0;
  }
  return entry.xy === 'R ' && (entry.lines ?? 0) === 0;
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
    requireOpsOnBreaking: false,
    allowMixedPaths: [],
    tooLargeExclude: [],
    opsPaths: [],
    modules: {},
  };
  if (rawCommit === undefined || rawCommit === false) return defaults;
  if (typeof rawCommit === 'string') return { ...defaults, mode: rawCommit };

  const baseMaxLines = rawCommit.maxLines ?? DEFAULT_COMMIT_MAX_LINES;
  const modules = {};
  for (const [name, entry] of Object.entries(rawCommit.modules ?? {})) {
    const paths = Array.isArray(entry) ? entry : (entry?.paths ?? []);
    const risk = Array.isArray(entry) ? 'business' : (entry?.risk ?? 'business');
    const testPaths = Array.isArray(entry?.testPaths) ? [...entry.testPaths] : [];
    const explicitExemptTooLarge = Array.isArray(entry) ? undefined : entry?.exemptTooLarge;
    const exemptTooLarge = explicitExemptTooLarge ?? (risk === 'data' || risk === 'test');
    const allowCutover = Array.isArray(entry) ? false : (entry?.allowCutover ?? (risk === 'shared'));
    const explicitMaxLines = Array.isArray(entry) ? undefined : entry?.maxLines;
    const maxLines = Number.isInteger(explicitMaxLines)
      ? explicitMaxLines
      : (risk === 'ui' ? Math.round(baseMaxLines * 2) : baseMaxLines);
    modules[name] = {
      paths: [...paths], risk, testPaths, exemptTooLarge, explicitExemptTooLarge, allowCutover,
      maxLines, explicitMaxLines,
    };
  }
  return {
    mode: rawCommit.mode ?? 'strict',
    calibrated: rawCommit.calibrated === true,
    maxFiles: rawCommit.maxFiles ?? DEFAULT_COMMIT_MAX_FILES,
    maxLines: baseMaxLines,
    requireBody: rawCommit.requireBody !== false,
    blockNoVerify: rawCommit.blockNoVerify !== false,
    blockBulkAddCommit: rawCommit.blockBulkAddCommit !== false,
    runExtraChecks: rawCommit.runExtraChecks === true,
    requireOpsOnBreaking: rawCommit.requireOpsOnBreaking === true,
    allowMixedPaths: Array.isArray(rawCommit.allowMixedPaths) ? rawCommit.allowMixedPaths : [],
    tooLargeExclude: Array.isArray(rawCommit.tooLargeExclude) ? rawCommit.tooLargeExclude : [],
    opsPaths: Array.isArray(rawCommit.opsPaths) ? rawCommit.opsPaths : [],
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
  const isTest = isTestFilePath(norm);
  const baseTooLargeExempt =
    isDefaultTooLargeExemptPath(norm) ||
    (commitCfg.tooLargeExclude ?? []).some(pat => matchPatternScore(norm, pat) > 0);
  const isTooLargeExempt =
    baseTooLargeExempt ||
    (isTest && moduleSpec?.explicitExemptTooLarge !== false) ||
    Boolean(moduleSpec?.exemptTooLarge);
  const allowCutover = Boolean(moduleSpec?.allowCutover);
  const defaultMaxLines = commitCfg.maxLines ?? DEFAULT_COMMIT_MAX_LINES;

  if (explicit) {
    const maxLines = Number.isInteger(moduleSpec?.maxLines) ? moduleSpec.maxLines : defaultMaxLines;
    return {
      file: norm, scope: explicit.name, risk: explicit.risk, isTest, isExempt, isTooLargeExempt, allowCutover, maxLines,
    };
  }
  if (isTest) {
    const bound = bindCompanionTestByImports(root, norm, commitCfg.modules) ?? bindCompanionTestModule(norm, commitCfg.modules);
    if (bound) {
      const boundSpec = commitCfg.modules[bound.name];
      const boundTooLargeExempt =
        baseTooLargeExempt ||
        boundSpec?.explicitExemptTooLarge !== false ||
        Boolean(boundSpec?.exemptTooLarge);
      const boundMaxLines = Number.isInteger(boundSpec?.maxLines) ? boundSpec.maxLines : defaultMaxLines;
      return {
        file: norm, scope: bound.name, risk: bound.risk, isTest: true, isExempt,
        isTooLargeExempt: boundTooLargeExempt, allowCutover: false, maxLines: boundMaxLines,
      };
    }
    return {
      file: norm, scope: 'test', risk: 'test', isTest: true, isExempt, isTooLargeExempt, allowCutover: false,
      maxLines: defaultMaxLines,
    };
  }
  if (/^(?:docs\/|[^/]+\.md$|assets\/)/i.test(norm)) {
    return {
      file: norm, scope: 'docs', risk: 'docs', isTest: false, isExempt, isTooLargeExempt, allowCutover: false,
      maxLines: defaultMaxLines,
    };
  }
  if (CHORE_FILE_RE.test(norm)) {
    return {
      file: norm, scope: 'chore', risk: 'chore', isTest: false, isExempt, isTooLargeExempt, allowCutover: false,
      maxLines: defaultMaxLines,
    };
  }
  const top = norm.includes('/') ? norm.split('/')[0] : 'root';
  return {
    file: norm, scope: top, risk: 'business', isTest: false, isExempt, isTooLargeExempt, allowCutover: false,
    maxLines: defaultMaxLines,
  };
}

/** Infer effective commit status ('A' | 'D' | 'R' | 'C' | 'M') from a porcelain working-tree entry. */
export function inferWorkingTreeStatus(entry) {
  if (entry.isUntracked) return 'A';
  if (entry.stagedStatus && entry.xy?.[1] === ' ') return entry.stagedStatus;
  const x = entry.xy?.[0] ?? '';
  const y = entry.xy?.[1] ?? '';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  if (x === 'R') return 'R';
  if (x === 'C') return 'C';
  return 'M';
}

/** Count modified/edited-rename non-data files and track pure R100 renames, added code, and cross-file move offsets. */
export function summarizeCommitSize(staged, commitCfg, root = null, options = {}) {
  let fileCount = 0;
  let totalLines = 0;
  let netAddedLines = 0;
  let netDeletedLines = 0;
  let pureRenameCount = 0;
  let addedCodeFiles = 0;
  let addedCodeLines = 0;
  const countedEntries = [];
  for (const s of staged) {
    const info = classifyFileModule(s.file, commitCfg, root);
    if (info.isExempt) continue;
    if (isPureRenameEntry(s)) {
      pureRenameCount++;
      continue;
    }
    if (info.isTooLargeExempt) continue;
    if (s.status === 'A') {
      addedCodeFiles++;
      addedCodeLines += s.total ?? 0;
      continue;
    }
    if (s.status === 'D') {
      if (typeof s.del === 'number') netDeletedLines += Math.max(0, s.del);
      continue;
    }
    const lines = s.total ?? 0;
    const hasAddDel = typeof s.add === 'number' && typeof s.del === 'number';
    if (hasAddDel) {
      const add = Math.max(0, s.add);
      const del = Math.max(0, s.del);
      // Only cross-file net transfer qualifies; in-place rewrites (add === del) contribute 0
      netAddedLines += Math.max(0, add - del);
      netDeletedLines += Math.max(0, del - add);
    }
    fileCount++;
    totalLines += lines;
    countedEntries.push({ file: info.file, scope: info.scope, total: lines });
  }
  const movedLines = Math.min(netAddedLines, netDeletedLines);
  const refactorOffsetLines = options.headerMeta?.type === 'refactor' ? movedLines : 0;
  const effectiveTotalLines = totalLines - refactorOffsetLines;
  countedEntries.sort((a, b) => b.total - a.total || a.file.localeCompare(b.file));
  return {
    fileCount,
    totalLines,
    effectiveTotalLines,
    movedLines,
    refactorOffsetLines,
    pureRenameCount,
    addedCodeFiles,
    addedCodeLines,
    countedEntries,
  };
}

/** Resolve strictest effective commit.maxLines across all counted modified files (UI modules default to 2x). */
export function resolveEffectiveCommitMaxLines(entries, commitCfg, root = null) {
  let minCap = Infinity;
  for (const s of entries ?? []) {
    const info = classifyFileModule(s.file, commitCfg, root);
    if (info.isExempt || isPureRenameEntry(s) || info.isTooLargeExempt) continue;
    const status = s.status ?? inferWorkingTreeStatus(s);
    if (status === 'A' || status === 'D') continue;
    const cap = Number.isInteger(info.maxLines) ? info.maxLines : commitCfg.maxLines;
    if (cap < minCap) minCap = cap;
  }
  return minCap === Infinity ? commitCfg.maxLines : minCap;
}

/** Format a contextual [commit:too-large] error including scope and top culprit files, or return null if within caps. */
export function formatCommitTooLargeError(sizeSummary, commitCfg, effectiveMaxLines = commitCfg.maxLines) {
  const entries = Array.isArray(sizeSummary?.countedEntries) ? sizeSummary.countedEntries : [];
  const leadFile = entries[0]?.file ? `${entries[0].file}: ` : '';
  const scopes = [...new Set(entries.map(e => e.scope).filter(Boolean))].slice(0, 3);
  const scopePart = scopes.length > 0 ? ` [${scopes.join(', ')}]` : '';
  const topFiles = entries.slice(0, 2).map(e => `${e.file} (${e.total}L)`).join(', ');
  const topPart = topFiles ? ` — top: ${topFiles}` : '';

  if (sizeSummary.fileCount > commitCfg.maxFiles) {
    return (
      `[commit:too-large] Staged ${sizeSummary.fileCount} files > cap ${commitCfg.maxFiles}` +
      `${scopePart}${topPart} — FIX: split into smaller commits`
    );
  }
  const countedLines = sizeSummary.effectiveTotalLines ?? sizeSummary.totalLines;
  if (countedLines > effectiveMaxLines) {
    const multiTopPart = entries.length > 1 ? topPart : '';
    const offsetPart = sizeSummary.refactorOffsetLines > 0
      ? ` (raw ${sizeSummary.totalLines}L, -${sizeSummary.refactorOffsetLines}L cross-file move)`
      : '';
    return (
      `[commit:too-large] ${leadFile}Staged ${countedLines} changed lines across ${sizeSummary.fileCount} file(s)` +
      `${offsetPart}${scopePart}${multiTopPart} > cap ${effectiveMaxLines}` +
      " — FIX: separate pure refactors from behavior changes (new files or 'refactor:' cross-file moves offset double-counting)"
    );
  }
  return null;
}

/** Enforce separation between bulk pure R100 renames and substantive behavior changes. */
export function evaluateBulkRenameIsolation(sizeSummary, commitCfg, headerMeta = null) {
  const { pureRenameCount, fileCount, totalLines, addedCodeFiles, addedCodeLines } = sizeSummary;
  const isBulkRename =
    pureRenameCount >= BULK_RENAME_MIN_FILES ||
    (pureRenameCount > 0 && pureRenameCount + fileCount > commitCfg.maxFiles);
  if (!isBulkRename) return [];

  const errors = [];
  const extraFiles = fileCount + addedCodeFiles;
  const extraLines = totalLines + addedCodeLines;
  if (extraFiles > BULK_RENAME_MAX_EXTRA_FILES || extraLines > BULK_RENAME_MAX_EXTRA_LINES) {
    errors.push(
      `[commit:mixed-refactor] Bulk rename (${pureRenameCount} pure R100 file(s)) cannot mix with ` +
      `${extraFiles} substantive code change(s) (${extraLines}L)` +
      " — FIX: commit pure renames separately as 'refactor(<scope>): ...' before or after feature/fix changes"
    );
  }
  if (headerMeta && !STRUCTURAL_COMMIT_TYPES.has(headerMeta.type)) {
    errors.push(
      `[commit:mixed-refactor] Bulk rename (${pureRenameCount} pure R100 file(s)) must use a structural ` +
      `commit type (${[...STRUCTURAL_COMMIT_TYPES].join('/')}), not '${headerMeta.type}'` +
      ' — FIX: separate pure renames from feature/fix commits'
    );
  }
  return errors;
}

/** Return staged paths matching configured commit.opsPaths globs. */
export function findOpsTriggeredPaths(stagedEntries, commitCfg) {
  const patterns = Array.isArray(commitCfg?.opsPaths) ? commitCfg.opsPaths : [];
  if (patterns.length === 0 || !Array.isArray(stagedEntries) || stagedEntries.length === 0) return [];
  const hits = new Set();
  for (const entry of stagedEntries) {
    for (const candidate of [entry.file, entry.oldFile]) {
      if (!candidate) continue;
      const norm = toPosix(candidate).replace(/^\.\//, '');
      if (patterns.some(pat => matchPatternScore(norm, pat) > 0)) hits.add(norm);
    }
  }
  return [...hits];
}

function suggestTypeForBatch(scope, risk, entries) {
  if (scope === 'docs' || risk === 'docs') return 'docs';
  if (scope === 'test' || risk === 'test') return 'test';
  if (scope === 'chore' || risk === 'chore' || risk === 'data') return 'chore';
  if (entries.length > 0 && entries.every(isPureRenameEntry)) return 'refactor';
  if (risk === 'infra') return 'harden';
  const allNew = entries.length > 0 && entries.every(e => e.isUntracked || e.xy?.startsWith('A'));
  return allNew ? 'feat' : 'fix';
}

function quoteShellArg(arg) {
  if (!arg) return "''";
  return /[^A-Za-z0-9_./:@=+-]/.test(arg) ? `'${arg.replace(/'/g, `'\\''`)}'` : arg;
}

function buildGroupStats(scope, risk, entries, commitCfg, root) {
  const files = [];
  const testFiles = [];
  let estLines = 0;
  let cappedFiles = 0;
  let cappedLines = 0;
  let pureRenameCount = 0;
  for (const entry of entries) {
    const info = classifyFileModule(entry.file, commitCfg, root);
    files.push(info.file);
    if (info.isTest) testFiles.push(info.file);
    const entryLines = entry.lines ?? 0;
    estLines += entryLines;
    if (isPureRenameEntry(entry)) {
      pureRenameCount += 1;
      continue;
    }
    const status = inferWorkingTreeStatus(entry);
    if (!info.isTooLargeExempt && status !== 'A' && status !== 'D') {
      cappedFiles += 1;
      cappedLines += entryLines;
    }
  }
  return { scope, risk, files, testFiles, entries, estLines, cappedFiles, cappedLines, pureRenameCount };
}

function splitMixedRenameGroup(g, commitCfg, root) {
  if (g.pureRenameCount < BULK_RENAME_MIN_FILES) return [g];
  const renameEntries = g.entries.filter(isPureRenameEntry);
  const otherEntries = g.entries.filter(e => !isPureRenameEntry(e));
  if (otherEntries.length === 0) return [g];
  const otherSummary = summarizeCommitSize(
    otherEntries.map(e => ({ file: e.file, oldFile: e.oldFile, status: inferWorkingTreeStatus(e), total: e.lines ?? 0 })),
    commitCfg,
    root
  );
  const extraFiles = otherSummary.fileCount + otherSummary.addedCodeFiles;
  const extraLines = otherSummary.totalLines + otherSummary.addedCodeLines;
  if (extraFiles <= BULK_RENAME_MAX_EXTRA_FILES && extraLines <= BULK_RENAME_MAX_EXTRA_LINES) return [g];
  return [
    { ...buildGroupStats(g.scope, g.risk, renameEntries, commitCfg, root), isRenameBatch: true },
    buildGroupStats(g.scope, g.risk, otherEntries, commitCfg, root),
  ];
}

const ISOLATED_BATCH_META = {
  lockfile: {
    scope: 'deps',
    risk: 'chore',
    order: 0,
    suggestedType: 'chore',
    suggestedHeader: 'chore(deps): update dependency manifests or lockfiles',
  },
  'privileged-ops': {
    scope: 'ops',
    risk: 'infra',
    order: 1,
    suggestedType: 'chore',
    suggestedHeader: 'chore(ops): update deployment or privileged ops config',
  },
  referee: {
    scope: 'ratchet',
    risk: 'chore',
    order: 4,
    suggestedType: 'chore',
    suggestedHeader: 'chore(ratchet): update governance or ratchet config',
  },
};

function inferVerticalSliceMeta(entries, commitCfg, root) {
  const infos = entries.map(e => classifyFileModule(e.file, commitCfg, root));
  if (infos.every(i => i.risk === 'docs' || i.scope === 'docs')) {
    return { scope: 'docs', risk: 'docs' };
  }
  if (infos.every(i => i.isTest || i.risk === 'test' || i.scope === 'test')) {
    return { scope: 'test', risk: 'test' };
  }
  if (infos.every(i => i.risk === 'data' || i.scope === 'data')) {
    return { scope: 'data', risk: 'data' };
  }
  const primaryInfos = infos.filter(i => !i.isTest && i.risk !== 'docs' && i.scope !== 'docs');
  const basis = primaryInfos.length > 0 ? primaryInfos : infos;
  const distinctScopes = [...new Set(basis.map(i => i.scope).filter(Boolean))];
  if (distinctScopes.length === 1) {
    return { scope: distinctScopes[0], risk: basis[0].risk ?? 'business' };
  }
  return { scope: 'change', risk: 'business' };
}

export function buildCommitPlan(root, commitCfg, options = {}) {
  const entries = options.entries ?? getWorkingTreeEntries(root);
  const isolatedBuckets = new Map();
  const sliceEntries = [];

  for (const entry of entries) {
    const status = String(entry.status ?? inferWorkingTreeStatus(entry)).toUpperCase();
    const cls = classifyIsolatedClass(entry.file)
      ?? (entry.oldFile && status.startsWith('R')
        ? classifyIsolatedClass(entry.oldFile)
        : null);
    if (cls) {
      if (!isolatedBuckets.has(cls)) isolatedBuckets.set(cls, []);
      isolatedBuckets.get(cls).push(entry);
    } else {
      sliceEntries.push(entry);
    }
  }

  const rawGroups = [];
  for (const [cls, clsEntries] of isolatedBuckets.entries()) {
    const meta = ISOLATED_BATCH_META[cls];
    rawGroups.push({
      ...buildGroupStats(meta.scope, meta.risk, clsEntries, commitCfg, root),
      order: meta.order,
      isolatedClass: cls,
      forcedType: meta.suggestedType,
      forcedHeader: meta.suggestedHeader,
    });
  }
  if (sliceEntries.length > 0) {
    const sliceMeta = inferVerticalSliceMeta(sliceEntries, commitCfg, root);
    const sliceStats = buildGroupStats(sliceMeta.scope, sliceMeta.risk, sliceEntries, commitCfg, root);
    for (const part of splitMixedRenameGroup(sliceStats, commitCfg, root)) {
      rawGroups.push({
        ...part,
        order: part.isRenameBatch ? 2 : 3,
      });
    }
  }

  const sorted = rawGroups.sort((a, b) => a.order - b.order);
  const batches = [];
  for (const g of sorted) {
    const suggestedType = g.forcedType ?? (g.isRenameBatch ? 'refactor' : suggestTypeForBatch(g.scope, g.risk, g.entries));
    const allFiles = [...g.files];
    const warnings = [];
    const batchMaxLines = resolveEffectiveCommitMaxLines(g.entries, commitCfg, root);
    if (g.cappedFiles > commitCfg.maxFiles) {
      warnings.push(`Batch has ${g.cappedFiles} files (> cap ${commitCfg.maxFiles}); split into smaller vertical slices`);
    }
    if (g.cappedLines > batchMaxLines) {
      warnings.push(`Batch has ~${g.cappedLines} lines (> cap ${batchMaxLines}); split refactor vs behavior or smaller slices`);
    }
    const opsHits = findOpsTriggeredPaths(g.entries, commitCfg);
    const scopePart = g.scope && g.scope !== 'change' ? `(${g.scope})` : '';
    const headerDesc = g.isRenameBatch
      ? 'rename/move files'
      : g.scope && g.scope !== 'change'
        ? `<describe change in ${g.scope}>`
        : '<describe vertical slice change>';
    const suggestedHeader = g.forcedHeader ?? `${suggestedType}${scopePart}: ${headerDesc}`;
    batches.push({
      scope: g.scope,
      risk: g.risk,
      ...(g.isolatedClass ? { isolatedClass: g.isolatedClass } : {}),
      files: allFiles,
      testFiles: g.testFiles,
      estLines: g.estLines,
      cappedFiles: g.cappedFiles,
      cappedLines: g.cappedLines,
      pureRenameCount: g.pureRenameCount,
      opsHits,
      suggestedType,
      suggestedHeader,
      suggestedAddCmd: `git add -- ${allFiles.map(quoteShellArg).join(' ')}`,
      warnings,
    });
  }

  return { ok: true, root: path.resolve(root), batchCount: batches.length, batches };
}

export function formatCommitPlanText(plan) {
  if (plan.batches.length === 0) return ['[code-ratchet] Working tree is clean (no uncommitted changes to plan).'];
  const lines = [`[code-ratchet] Atomic commit plan (${plan.batches.length} batch(es)):`];
  plan.batches.forEach((b, idx) => {
    lines.push(`  Batch ${idx + 1} [${b.scope} · ${b.risk}] (${b.files.length} file(s), ~${b.estLines}L):`);
    lines.push(`    Header: ${b.suggestedHeader}`);
    lines.push(`    Stage : ${b.suggestedAddCmd}`);
    if (b.testFiles.length > 0) lines.push(`    Tests : ${b.testFiles.join(', ')}`);
    if (Array.isArray(b.opsHits) && b.opsHits.length > 0) {
      lines.push(`    Ops   : include 'OPS: <pre-deploy action|none>' in commit body (${b.opsHits.slice(0, 3).join(', ')})`);
    }
    for (const w of b.warnings) lines.push(`    Warn  : ${w}`);
  });
  lines.push('  Commit body template: Why: / Changes: / Verified: (add OPS: <action|none> when deploy steps apply)');
  return lines;
}
