import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const RATCHET_CFG_FILE = '.ratchet.json';
const MAX_HOOK_STDIN_BYTES = 4 * 1024 * 1024;
const STDIN_CHUNK_BYTES = 64 * 1024;

export function readStdinBounded(maxBytes = MAX_HOOK_STDIN_BYTES) {
  const chunks = [];
  let total = 0;
  let retries = 0;
  const buf = Buffer.allocUnsafe(STDIN_CHUNK_BYTES);
  while (true) {
    let n = 0;
    try {
      n = fs.readSync(0, buf, 0, STDIN_CHUNK_BYTES, null);
    } catch (err) {
      if (err?.code === 'EAGAIN' && retries < 20) {
        retries++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      if (err?.code === 'EOF') break;
      return { text: '', oversized: false };
    }
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) return { text: '', oversized: true };
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return { text: Buffer.concat(chunks, total).toString('utf8'), oversized: false };
}

export const ALLOW_STDOUT_BY_HARNESS = Object.freeze({
  antigravity: '{}\n',
  claude: '',
  codex: '',
  cursor: '{}\n',
});

function collectExplicitPayloadDirs(payload) {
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

export function findRatchetConfigDir(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, RATCHET_CFG_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function resolveRatchetTargetDirs(candidateDirs) {
  const roots = [];
  const seen = new Set();
  for (const dir of candidateDirs) {
    const found = findRatchetConfigDir(dir);
    if (found && !seen.has(found)) {
      seen.add(found);
      roots.push(found);
    }
  }
  return roots;
}
