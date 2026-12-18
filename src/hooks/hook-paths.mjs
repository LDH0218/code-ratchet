import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const RATCHET_CFG_FILE = '.ratchet.json';

export const ALLOW_STDOUT_BY_HARNESS = Object.freeze({
  antigravity: '{}\n',
  claude: '',
  codex: '',
  droid: '',
  opencode: '{}\n',
  cursor: '{}\n',
  cline: '{"cancel":false}\n',
  copilot: '',
  windsurf: '',
  kiro: '',
});

export function collectExplicitPayloadDirs(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const raw = [
    payload.cwd,
    payload.workspaceInfo?.rootPath,
    ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []),
    ...(Array.isArray(payload.workspace_roots) ? payload.workspace_roots : []),
    ...(Array.isArray(payload.workspaceRoots) ? payload.workspaceRoots : []),
  ];
  return [...new Set(raw.filter(d => typeof d === 'string' && d.trim().length > 0).map(d => path.resolve(d)))];
}

export function collectCandidateDirs(payload, fallbackCwd = process.cwd()) {
  const candidates = collectExplicitPayloadDirs(payload);
  if (candidates.length === 0 && typeof fallbackCwd === 'string' && fallbackCwd.trim().length > 0) {
    candidates.push(path.resolve(fallbackCwd));
  }
  return [...new Set(candidates.map(d => path.resolve(d)))];
}

function findRatchetConfigDir(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, RATCHET_CFG_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function stripShellQuotes(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function extractCommandTargetDirs(cmdLine, baseDirs = []) {
  if (typeof cmdLine !== 'string' || !cmdLine.trim()) return [];
  const bases = baseDirs.length > 0 ? baseDirs : [process.cwd()];
  const re = /(?:^|[;&|(\s])(cd|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|()]+)|(?:\s|^)(-C|--work-tree)(?:\s+|=)("[^"]+"|'[^']+'|[^\s;&|()]+)/g;
  const ops = [];
  for (const m of cmdLine.matchAll(re)) {
    const kind = m[1] ? 'cd' : 'git';
    const raw = stripShellQuotes(m[2] ?? m[4] ?? '');
    if (!raw || raw === '-' || raw.startsWith('$') || raw.startsWith('~')) continue;
    ops.push({ kind, raw });
  }
  if (ops.length === 0) return [];
  const resolved = new Set();
  for (const base of bases) {
    let cur = path.resolve(base);
    for (const op of ops) {
      const next = path.isAbsolute(op.raw) ? path.resolve(op.raw) : path.resolve(cur, op.raw);
      resolved.add(next);
      if (op.kind === 'cd') cur = next;
    }
  }
  return [...resolved];
}

export function resolveRatchetTargetDirs(candidateDirs, harness, payload) {
  const probeDirs = [...candidateDirs];
  if (harness === 'windsurf') {
    const cmdLine = payload?.tool_info?.command_line ?? payload?.tool_info?.command ?? payload?.command ?? '';
    for (const dir of extractCommandTargetDirs(cmdLine, candidateDirs)) {
      if (!probeDirs.includes(dir)) probeDirs.push(dir);
    }
  }
  const roots = [];
  const seen = new Set();
  for (const dir of probeDirs) {
    const found = findRatchetConfigDir(dir);
    if (found && !seen.has(found)) {
      seen.add(found);
      roots.push(found);
    }
  }
  return roots;
}
