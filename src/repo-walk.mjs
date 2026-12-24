import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeContractError } from './contracts.mjs';
import { matchesPathPattern } from './rules.mjs';

const GIT_STATUS_TIMEOUT_MS = 3000;
const GIT_DIFF_TIMEOUT_MS = 5000;
const GIT_STATUS_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

const PYTHON_VENDOR_DIRS = new Set(['site-packages', 'dist-packages']);
const PYTHON_VENV_DIR_RE = /(?:^|[-_.])venv$/i;

const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'venv', '.venv', ...PYTHON_VENDOR_DIRS,
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor',
  '.build', '.gradle', '.mvn', '.dart_tool', 'cmake-build-debug', 'cmake-build-release', 'Pods',
]);

export function isPythonEnvDirName(name) {
  return PYTHON_VENDOR_DIRS.has(name) || PYTHON_VENV_DIR_RE.test(name);
}

export function hasPyvenvMarker(entries) {
  return entries.some(e => e.isFile() && e.name === 'pyvenv.cfg');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function relPath(root, full) {
  return toPosix(path.relative(root, full));
}

function realpathSafe(target) {
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(target);
  } catch {
    return null;
  }
}

function isWithinPath(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveContainedPath(root, candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  const absRoot = path.resolve(root);
  const absTarget = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : path.resolve(absRoot, candidatePath);
  if (!isWithinPath(absRoot, absTarget)) return null;
  const realRoot = realpathSafe(absRoot) ?? absRoot;
  const realTarget = realpathSafe(absTarget);
  return realTarget && isWithinPath(realRoot, realTarget) ? realTarget : null;
}

export function listGitChangedRelFilesDetailed(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return { status: 'not-git', files: null, error: null };
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_STATUS_MAX_BUFFER, timeout: GIT_STATUS_TIMEOUT_MS,
    }).toString('utf8');
    const changed = new Set();
    const entries = out.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const raw = entries[i];
      if (raw.length < 4) continue;
      const xy = raw.slice(0, 2);
      const filePart = raw.slice(3);
      if (filePart) changed.add(toPosix(filePart));
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
    }
    return { status: 'ok', files: changed, error: null };
  } catch (err) {
    if (/not a git repository/i.test(String(err?.stderr ?? ''))) return { status: 'not-git', files: null, error: null };
    return { status: 'error', files: null, error: err?.message ?? 'git status failed' };
  }
}

export function listGitChangedRelFiles(root) {
  const res = listGitChangedRelFilesDetailed(root);
  if (res.status === 'ok') return res.files;
  if (res.status === 'not-git') return null;
  const fallback = new Set();
  fallback.gitError = res.error;
  return fallback;
}

function assertValidGitRef(baseRef) {
  if (typeof baseRef !== 'string' || baseRef.trim().length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'Flag --base requires a non-empty git ref');
  }
  const ref = baseRef.trim();
  if (ref.startsWith('-') || ref.includes('\0')) {
    throw makeContractError('INVALID_ARGUMENT', `Invalid git ref for --base: '${baseRef}'`);
  }
  return ref;
}

function formatGitBaseHint(ref, detail) {
  const suffix = detail ? `: ${detail}` : '';
  return (
    `Cannot resolve git merge-base for '${ref}' vs HEAD${suffix}. ` +
    `Ensure this is a git repository with '${ref}' fetched and full history (e.g. fetch-depth: 0 in CI).`
  );
}

export function resolveGitMergeBase(root, baseRef) {
  const ref = assertValidGitRef(baseRef);
  let out;
  try {
    out = execFileSync('git', ['-c', 'core.quotepath=false', 'merge-base', ref, 'HEAD'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_STATUS_MAX_BUFFER, timeout: GIT_DIFF_TIMEOUT_MS,
    }).toString('utf8').trim();
  } catch (err) {
    const stderr = String(err?.stderr ?? '').trim().split('\n')[0];
    const detail = stderr || err?.message || 'git merge-base failed';
    throw makeContractError('VALIDATION_ERROR', formatGitBaseHint(ref, detail));
  }
  if (!GIT_SHA_RE.test(out)) {
    throw makeContractError('VALIDATION_ERROR', formatGitBaseHint(ref, `unexpected output '${out}'`));
  }
  return out;
}

export function listGitChangedFilesSinceRef(root, baseRef) {
  const ref = assertValidGitRef(baseRef);
  const mergeBase = resolveGitMergeBase(root, ref);
  const files = new Set();
  try {
    const diffOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', '-z', mergeBase],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_STATUS_MAX_BUFFER, timeout: GIT_DIFF_TIMEOUT_MS }
    ).toString('utf8');
    for (const raw of diffOut.split('\0')) {
      if (raw) files.add(toPosix(raw));
    }
    const untrackedOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_STATUS_MAX_BUFFER, timeout: GIT_DIFF_TIMEOUT_MS }
    ).toString('utf8');
    for (const raw of untrackedOut.split('\0')) {
      if (raw) files.add(toPosix(raw));
    }
  } catch (err) {
    const stderr = String(err?.stderr ?? '').trim().split('\n')[0];
    const detail = stderr || err?.message || 'git diff failed';
    throw makeContractError(
      'VALIDATION_ERROR',
      `Failed to list changed files since merge-base ${mergeBase.slice(0, 7)} ('${ref}'): ${detail}`
    );
  }
  return { mergeBase, files };
}

export function isIgnoredRelPath(rel, ignorePaths) {
  const normRel = toPosix(rel).replace(/^\.\//, '');
  return ignorePaths.some(prefix => {
    if (prefix.includes('*')) return matchesPathPattern(normRel, prefix);
    const clean = toPosix(prefix).replace(/^\.\//, '').replace(/\/$/, '');
    return clean !== '' && (normRel === clean || normRel.startsWith(`${clean}/`));
  });
}

function isRelInRoots(rel, roots) {
  const normRel = toPosix(rel).replace(/^\.\//, '');
  return roots.some(r => {
    const clean = toPosix(r).replace(/^\.\//, '').replace(/\/$/, '');
    return clean === '' || clean === '.' || normRel === clean || normRel.startsWith(`${clean}/`);
  });
}

function hasPythonEnvDirSegment(rel) {
  const parts = toPosix(rel).split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (isPythonEnvDirName(parts[i])) return true;
  }
  return false;
}

function hasIgnoredDirSegment(normRel, roots) {
  const parts = normRel.split('/');
  if (parts.length <= 1) return false;
  const cleanRoots = roots
    .map(r => toPosix(r).replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(r => r && r !== '.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (!IGNORED_DIRS.has(parts[i])) continue;
    const prefix = parts.slice(0, i + 1).join('/');
    const explicitlyRooted = cleanRoots.some(r => r === prefix || r.startsWith(`${prefix}/`));
    if (!explicitlyRooted) return true;
  }
  return false;
}

function resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet) {
  const absRoot = path.resolve(root);
  const realRoot = realpathSafe(absRoot) ?? absRoot;
  const out = [];
  for (const rel of filterRelSet) {
    const abs = path.resolve(absRoot, rel);
    if (!isWithinPath(absRoot, abs)) continue;
    const contained = resolveContainedPath(absRoot, rel);
    if (!contained) continue;
    const normRel = relPath(absRoot, abs);
    const realRel = relPath(realRoot, contained);
    const checkList = realRel !== normRel ? [normRel, realRel] : [normRel];
    if (
      !isRelInRoots(normRel, roots) ||
      checkList.some(r => isIgnoredRelPath(r, ignorePaths) || hasPythonEnvDirSegment(r) || hasIgnoredDirSegment(r, roots))
    ) {
      continue;
    }
    if (extSet.size > 0 && !extSet.has(path.extname(normRel))) continue;
    try {
      if (fs.statSync(abs).isFile()) out.push(abs);
    } catch {
      /* deleted or unreadable file */
    }
  }
  return [...new Set(out)].sort();
}

export function walkSourceFiles(root, roots, exts, ignorePaths = [], filterRelSet = null) {
  const extSet = new Set(exts);
  if (filterRelSet) return resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet);
  const out = [];
  const absRoot = path.resolve(root);
  const realRoot = realpathSafe(absRoot) ?? absRoot;

  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (hasPyvenvMarker(entries)) return;
    for (const entry of entries) {
      const isDir = entry.isDirectory();
      if (IGNORED_DIRS.has(entry.name) || (isDir && isPythonEnvDirName(entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (isIgnoredRelPath(relPath(root, full), ignorePaths)) continue;
      if (isDir) visit(full);
      else if (entry.isFile() && (extSet.size === 0 || extSet.has(path.extname(entry.name)))) out.push(full);
    }
  }

  const seenRoots = new Set();
  for (const r of roots) {
    const abs = path.resolve(absRoot, r);
    if (!isWithinPath(absRoot, abs)) {
      throw makeContractError('VALIDATION_ERROR', `configured root '${r}' escapes repository root`);
    }
    if (!fs.existsSync(abs)) continue;
    const real = realpathSafe(abs);
    if (!real || !isWithinPath(realRoot, real)) {
      throw makeContractError('VALIDATION_ERROR', `configured root '${r}' resolves outside repository root`);
    }
    if (seenRoots.has(real)) continue;
    seenRoots.add(real);
    try {
      if (fs.statSync(abs).isFile()) {
        const rel = relPath(root, abs);
        if (!isIgnoredRelPath(rel, ignorePaths) && (extSet.size === 0 || extSet.has(path.extname(abs)))) {
          out.push(abs);
        }
      } else {
        visit(abs);
      }
    } catch {
      /* ignore concurrently deleted root */
    }
  }
  return [...new Set(out)].sort();
}
