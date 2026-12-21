import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PURE_RENAME_STATUS_RE = /^R100$/i;

export function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isDirSafe(absPath) {
  try { return fs.statSync(absPath).isDirectory(); } catch { return false; }
}

function buildChainedMoveEntry(srcRel, targetRel, existingByFile) {
  const prev = existingByFile?.get(srcRel);
  const prevLines = prev ? (prev.total ?? prev.lines ?? 0) : 0;
  const prevDirty = Boolean(
    prev && (prevLines > 0 || (prev.status && !PURE_RENAME_STATUS_RE.test(prev.status)) || (prev.xy && prev.xy !== '  ' && prev.xy !== 'R '))
  );
  return prevDirty
    ? { file: targetRel, oldFile: srcRel, status: 'R', total: prevLines }
    : { file: targetRel, oldFile: srcRel, status: 'R100', total: 0 };
}

function expandMoveSource(root, srcAbs, srcRel, targetRel, expanded, existingByFile) {
  if (!isDirSafe(srcAbs)) {
    expanded.push(buildChainedMoveEntry(srcRel, targetRel, existingByFile));
    return;
  }
  const tracked = runGitRaw(root, ['ls-files', '-z', '--', srcRel]).split('\0').filter(Boolean);
  for (const item of tracked) {
    const normItem = toPosix(item);
    const suffix = normItem.startsWith(`${srcRel}/`) ? normItem.slice(srcRel.length + 1) : path.posix.basename(normItem);
    expanded.push(buildChainedMoveEntry(normItem, path.posix.join(targetRel, suffix), existingByFile));
  }
}

/** Expand chained `git mv <sources...> <dest>` commands into virtual staged entries for PreToolUse preview. */
export function expandChainedMoves(root, chainedMoves, existingByFile = null) {
  if (!Array.isArray(chainedMoves) || chainedMoves.length === 0) return [];
  const expanded = [];
  for (const mv of chainedMoves) {
    const destAbs = path.resolve(mv.dir, mv.dest);
    const destRel = toPosix(path.relative(root, destAbs)).replace(/\/+$/, '');
    const destIsDir =
      mv.sources.length > 1 || mv.dest.endsWith('/') || mv.dest.endsWith(path.sep) || isDirSafe(destAbs);
    for (const src of mv.sources) {
      const srcAbs = path.resolve(mv.dir, src);
      const srcRel = toPosix(path.relative(root, srcAbs)).replace(/\/+$/, '');
      if (!srcRel || srcRel.startsWith('..')) continue;
      const base = path.posix.basename(srcRel);
      const targetRel = destIsDir ? (destRel && destRel !== '.' ? path.posix.join(destRel, base) : base) : destRel;
      if (!targetRel || targetRel.startsWith('..')) continue;
      expandMoveSource(root, srcAbs, srcRel, targetRel, expanded, existingByFile);
    }
  }
  return expanded;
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

export function getStagedFilesInfo(root, outNumstat = null, outStatus = null) {
  const parsed = parseNameStatusZ(runGitRaw(root, ['diff', '--cached', '--name-status', '-z']));
  const numstat = parsed.length > 0 ? parseNumstatMap(root, ['diff', '--cached', '--numstat']) : new Map();
  if (outNumstat) {
    for (const [k, v] of numstat) outNumstat.set(k, v);
  }
  if (outStatus) {
    for (const item of parsed) outStatus.set(item.file, item.status);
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

export function getWorkingTreeEntries(root, cachedStagedNumstat = null, cachedStagedStatus = null) {
  const staged = cachedStagedNumstat ?? parseNumstatMap(root, ['diff', '--cached', '--numstat']);
  const unstaged = parseNumstatMap(root, ['diff', '--numstat']);
  let statusMap = cachedStagedStatus;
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
    if (xy[0] === 'R' && !statusMap) {
      statusMap = new Map(
        parseNameStatusZ(runGitRaw(root, ['diff', '--cached', '--name-status', '-z'])).map(p => [p.file, p.status])
      );
    }
    const exactStatus = xy === 'R ' ? statusMap?.get(file) : undefined;
    const s1 = staged.get(file);
    const s2 = unstaged.get(file);
    entries.push({
      file,
      ...(oldFile ? { oldFile } : {}),
      ...(exactStatus ? { stagedStatus: exactStatus } : {}),
      xy,
      add: (s1?.add ?? 0) + (s2?.add ?? 0),
      del: (s1?.del ?? 0) + (s2?.del ?? 0),
      lines: (s1?.total ?? 0) + (s2?.total ?? 0),
      isUntracked: xy === '??',
    });
  }
  return entries;
}
