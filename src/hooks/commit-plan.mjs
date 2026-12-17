import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRelativeImportRel } from './hook-proto.mjs';
import { stripCommentsByLine } from '../lexer.mjs';
import { DEFAULT_COMMIT_MAX_FILES, DEFAULT_COMMIT_MAX_LINES } from '../profiles.mjs';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';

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

export function toPosix(p) {
  return p.split(path.sep).join('/');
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
    const explicitExemptTooLarge = Array.isArray(entry) ? undefined : entry?.exemptTooLarge;
    const exemptTooLarge = explicitExemptTooLarge ?? (risk === 'data' || risk === 'test');
    const allowCutover = Array.isArray(entry) ? false : (entry?.allowCutover ?? (risk === 'shared'));
    modules[name] = { paths: [...paths], risk, testPaths, exemptTooLarge, explicitExemptTooLarge, allowCutover };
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
  const isTest = isTestFilePath(norm);
  const baseTooLargeExempt =
    isDefaultTooLargeExemptPath(norm) ||
    (commitCfg.tooLargeExclude ?? []).some(pat => matchPatternScore(norm, pat) > 0);
  const isTooLargeExempt =
    baseTooLargeExempt ||
    (isTest && moduleSpec?.explicitExemptTooLarge !== false) ||
    Boolean(moduleSpec?.exemptTooLarge);
  const allowCutover = Boolean(moduleSpec?.allowCutover);

  if (explicit) {
    return { file: norm, scope: explicit.name, risk: explicit.risk, isTest, isExempt, isTooLargeExempt, allowCutover };
  }
  if (isTest) {
    const bound = bindCompanionTestByImports(root, norm, commitCfg.modules) ?? bindCompanionTestModule(norm, commitCfg.modules);
    if (bound) {
      const boundSpec = commitCfg.modules[bound.name];
      const boundTooLargeExempt =
        baseTooLargeExempt ||
        boundSpec?.explicitExemptTooLarge !== false ||
        Boolean(boundSpec?.exemptTooLarge);
      return {
        file: norm, scope: bound.name, risk: bound.risk, isTest: true, isExempt,
        isTooLargeExempt: boundTooLargeExempt, allowCutover: false,
      };
    }
    return { file: norm, scope: 'test', risk: 'test', isTest: true, isExempt, isTooLargeExempt, allowCutover: false };
  }
  if (/^(?:docs\/|[^/]+\.md$|assets\/)/i.test(norm)) {
    return { file: norm, scope: 'docs', risk: 'docs', isTest: false, isExempt, isTooLargeExempt, allowCutover: false };
  }
  if (CHORE_FILE_RE.test(norm)) {
    return { file: norm, scope: 'chore', risk: 'chore', isTest: false, isExempt, isTooLargeExempt, allowCutover: false };
  }
  const top = norm.includes('/') ? norm.split('/')[0] : 'root';
  return { file: norm, scope: top, risk: 'business', isTest: false, isExempt, isTooLargeExempt, allowCutover: false };
}

/** Return true for modifications/deletions/renames of existing tracked files (excluding pure adds/copies). */
function isExistingChangeStatus(status) {
  if (!status) return false;
  const head = String(status).trim().charAt(0).toUpperCase();
  return head !== '' && head !== 'A' && head !== 'C' && head !== '?';
}

/**
 * Group non-exempt staged entries by module scope and identify contract cutover anchors:
 * modules with allowCutover (default: risk === 'shared') that modify/delete/rename at least one non-test file.
 */
export function findContractCutoverAnchors(stagedEntries, commitCfg, root = null) {
  const modules = new Map();
  const anchorSet = new Set();
  let exemptOnly = true;
  const addModFile = (scope, file) => {
    if (!modules.has(scope)) modules.set(scope, []);
    if (!modules.get(scope).includes(file)) modules.get(scope).push(file);
  };
  for (const entry of stagedEntries) {
    const info = classifyFileModule(entry.file, commitCfg, root);
    const isRename = String(entry.status ?? '').trim().toUpperCase().startsWith('R');
    const oldInfo = isRename && entry.oldFile ? classifyFileModule(entry.oldFile, commitCfg, root) : null;
    if (!info.isExempt) {
      exemptOnly = false;
      addModFile(info.scope, info.file);
    }
    if (oldInfo && !oldInfo.isExempt && oldInfo.scope !== info.scope) {
      exemptOnly = false;
      addModFile(oldInfo.scope, oldInfo.file);
    }
    if (isRename) {
      if (oldInfo && !oldInfo.isExempt && oldInfo.allowCutover && !oldInfo.isTest) {
        anchorSet.add(oldInfo.scope);
      }
    } else if (!info.isExempt && info.allowCutover && !info.isTest && isExistingChangeStatus(entry.status)) {
      anchorSet.add(info.scope);
    }
  }
  return { modules, exemptOnly, cutoverAnchors: [...anchorSet] };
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

function runGitRaw(root, args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      maxBuffer: 16 * 1024 * 1024,
    }).toString('utf8');
  } catch {
    return '';
  }
}

function parseNumstatMap(root, args) {
  const map = new Map();
  const raw = runGitRaw(root, [...args, '-z']);
  if (!raw) return map;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    let file = parts[2];
    if (file === '') {
      const oldPath = tokens[++i];
      const newPath = tokens[++i];
      if (!newPath && !oldPath) continue;
      file = newPath ?? oldPath;
    }
    map.set(toPosix(file), { add, del, total: add + del });
  }
  return map;
}

function parseNameStatusZ(raw) {
  const out = [];
  if (!raw) return out;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const head = status.charAt(0).toUpperCase();
    if (head === 'R' || head === 'C') {
      const oldFile = tokens[++i];
      const newFile = tokens[++i];
      if (newFile) out.push({ status, file: toPosix(newFile), oldFile: oldFile ? toPosix(oldFile) : undefined });
    } else {
      const file = tokens[++i];
      if (file) out.push({ status, file: toPosix(file) });
    }
  }
  return out;
}

export function getStagedFilesInfo(root, outNumstat = null) {
  const parsed = parseNameStatusZ(runGitRaw(root, ['diff', '--cached', '--name-status', '-z']));
  const numstat = parsed.length > 0 ? parseNumstatMap(root, ['diff', '--cached', '--numstat']) : new Map();
  if (outNumstat) {
    for (const [k, v] of numstat) outNumstat.set(k, v);
  }
  return parsed.map(({ status, file, oldFile }) => {
    const stat = numstat.get(file) ?? { add: 0, del: 0, total: 0 };
    return oldFile ? { file, oldFile, status, ...stat } : { file, status, ...stat };
  });
}

export function getHeadCommitFiles(root) {
  const parsed = parseNameStatusZ(runGitRaw(root, ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', 'HEAD']));
  return parsed.map(({ status, file, oldFile }) => (
    oldFile ? { file, oldFile, status, add: 0, del: 0, total: 0 } : { file, status, add: 0, del: 0, total: 0 }
  ));
}

export function getHeadCommitMessage(root) {
  const out = runGitRaw(root, ['log', '-1', '--format=%B']);
  return out.trim().length > 0 ? out : null;
}

export function getWorkingTreeEntries(root, cachedStagedNumstat = null) {
  const staged = cachedStagedNumstat ?? parseNumstatMap(root, ['diff', '--cached', '--numstat']);
  const unstaged = parseNumstatMap(root, ['diff', '--numstat']);
  const entries = [];
  const rawOut = runGitRaw(root, ['status', '--porcelain=v1', '-z', '-uall']);
  if (!rawOut) return [];
  const parts = rawOut.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (!raw || raw.length < 4) continue;
    const xy = raw.slice(0, 2);
    const file = toPosix(raw.slice(3));
    const oldFile = (xy[0] === 'R' || xy[0] === 'C') ? toPosix(parts[++i] ?? '') : undefined;
    const s1 = staged.get(file);
    const s2 = unstaged.get(file);
    entries.push({
      file, ...(oldFile ? { oldFile } : {}), xy, lines: (s1?.total ?? 0) + (s2?.total ?? 0), isUntracked: xy === '??',
    });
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

  const cutoverAnchors = batches.length > 1
    ? findContractCutoverAnchors(
        entries.map(e => ({ file: e.file, ...(e.oldFile ? { oldFile: e.oldFile } : {}), status: inferWorkingTreeStatus(e) })),
        commitCfg,
        root
      ).cutoverAnchors
    : [];

  return { ok: true, root: path.resolve(root), batchCount: batches.length, batches, exemptFiles, cutoverAnchors };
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
  if (Array.isArray(plan.cutoverAnchors) && plan.cutoverAnchors.length > 0) {
    const anchor = plan.cutoverAnchors[0];
    lines.push(
      `  Tip: Breaking contract hard cutover from '${anchor}' may stage affected modules together ` +
      `using '<type>(${anchor})!: <subject>' + Why/Changes/Verified body`
    );
  }
  lines.push('  Commit body template: Why: / Changes: / Verified: (run module checks per batch before committing)');
  return lines;
}
