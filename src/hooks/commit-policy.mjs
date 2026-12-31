import path from 'node:path';
import { toPosix } from './commit-git.mjs';

const ISOLATED_REF_FILES = new Set(['.ratchet.json', 'AGENTS.md', 'REVIEW.md']);
const ISOLATED_LOCK_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.toml',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
  'Podfile.lock',
  'flake.lock',
  'go.sum',
]);
const SYSTEMD_UNIT_EXTS = new Set([
  '.service', '.timer', '.socket', '.path', '.target', '.mount', '.automount', '.slice',
]);

function normalizeRel(filePath) {
  return toPosix(String(filePath ?? '')).replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Classify a path into a high-risk isolation class that must never mix with ordinary code
 * or with another isolation class.
 * Returns 'referee' | 'lockfile' | 'privileged-ops' | null.
 */
export function classifyIsolatedClass(filePath) {
  const norm = normalizeRel(filePath);
  if (!norm) return null;
  const base = path.posix.basename(norm);

  if (ISOLATED_REF_FILES.has(base) || /(?:^|\/)\.agents\/skills(?:\/|$)/.test(norm)) {
    return 'referee';
  }
  if (ISOLATED_LOCK_FILES.has(base)) {
    return 'lockfile';
  }
  if (/(?:^|\/)ops\/vps(?:\/|$)/.test(norm) || base === 'allowed_signers') {
    return 'privileged-ops';
  }
  if (/(?:^|\/)systemd(?:\/|$)/.test(norm)) {
    return 'privileged-ops';
  }
  const ext = path.posix.extname(base).toLowerCase();
  if (SYSTEMD_UNIT_EXTS.has(ext)) {
    return 'privileged-ops';
  }
  return null;
}

/** Human-readable label for an isolation class. */
function isolatedClassLabel(cls) {
  if (cls === 'referee') return 'referee/governance';
  if (cls === 'lockfile') return 'dependency/lockfile';
  if (cls === 'privileged-ops') return 'privileged-ops/deploy';
  return String(cls);
}

/**
 * Enforce change-kind isolation on staged commit entries.
 * Ordinary vertical-slice commits across multiple directories/modules are allowed freely;
 * referee/governance, dependency/lockfile, and privileged-ops/deploy files must be committed
 * separately from ordinary code and from each other.
 */
export function evaluateCommitIsolation(stagedEntries) {
  const byClass = new Map();
  const nonIsolated = [];
  for (const entry of stagedEntries ?? []) {
    const candidates = [entry.file];
    if (entry.oldFile && String(entry.status ?? '').toUpperCase().startsWith('R')) {
      candidates.push(entry.oldFile);
    }
    let matched = null;
    for (const cand of candidates) {
      const cls = classifyIsolatedClass(cand);
      if (cls) {
        matched = cls;
        if (!byClass.has(cls)) byClass.set(cls, new Set());
        byClass.get(cls).add(normalizeRel(cand));
      }
    }
    if (!matched) nonIsolated.push(normalizeRel(entry.file));
  }
  if (byClass.size === 0) {
    return { ok: true, isolatedOnly: false, isolatedClass: null, errors: [] };
  }
  if (byClass.size === 1 && nonIsolated.length === 0) {
    return { ok: true, isolatedOnly: true, isolatedClass: [...byClass.keys()][0], errors: [] };
  }
  const classSummary = [...byClass.entries()]
    .map(([cls, files]) => `${isolatedClassLabel(cls)} [${[...files].slice(0, 4).join(', ')}]`)
    .join('; ');
  const otherSummary = nonIsolated.length > 0
    ? ` with non-isolated file(s) [${nonIsolated.slice(0, 4).join(', ')}]`
    : '';
  return {
    ok: false,
    isolatedOnly: false,
    isolatedClass: [...byClass.keys()][0],
    errors: [
      `[commit:mixed-modules] Isolated ${classSummary} cannot be mixed${otherSummary}` +
      ' — FIX: commit referee/lockfile/privileged-ops files separately from ordinary code changes',
    ],
  };
}
