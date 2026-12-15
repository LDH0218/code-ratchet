import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContractError } from './contracts.mjs';
import { matchesPathPattern } from './rules.mjs';

const GIT_STATUS_TIMEOUT_MS = 3000;
const GIT_STATUS_MAX_BUFFER = 16 * 1024 * 1024;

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

function isValidGitDir(dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    if (!fs.statSync(path.join(dirPath, 'HEAD')).isFile()) return false;
    try {
      if (fs.statSync(path.join(dirPath, 'objects')).isDirectory()) return true;
    } catch {
      /* fallback to commondir check for worktrees */
    }
    try {
      if (fs.statSync(path.join(dirPath, 'commondir')).isFile()) return true;
    } catch {
      /* neither objects nor commondir exists */
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return isValidGitDir(dotGit) ? dotGit : null;
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const match = text.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        if (isValidGitDir(resolved)) return resolved;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function hasExplicitCodeRatchetHome(homeDir) {
  return Boolean(homeDir || process.env.CODE_RATCHET_HOME);
}

export function resolveCodeRatchetHomeDir(homeDir) {
  const baseHome = homeDir || process.env.CODE_RATCHET_HOME || os.homedir();
  return path.join(baseHome, '.code-ratchet');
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

function resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet) {
  const out = [];
  for (const rel of filterRelSet) {
    if (!isRelInRoots(rel, roots) || isIgnoredRelPath(rel, ignorePaths) || hasPythonEnvDirSegment(rel)) continue;
    if (extSet.size > 0 && !extSet.has(path.extname(rel))) continue;
    if (!resolveContainedPath(root, rel)) continue;
    const abs = path.resolve(root, rel);
    try {
      if (fs.statSync(abs).isFile()) out.push(abs);
    } catch {
      /* deleted or unreadable file */
    }
  }
  return out.sort();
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
