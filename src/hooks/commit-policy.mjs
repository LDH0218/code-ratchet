import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { classifyRatchetConfigEdit } from '../config-diff.mjs';
import { CONFIG_NAME } from '../config-io.mjs';
import { hasExplicitCodeRatchetHome, isEphemeralTmpRepo, resolveCodeRatchetHomeDir } from '../env-paths.mjs';
import { toPosix } from './commit-git.mjs';

const POLICY_ASK_DIR_SEGMENTS = ['cache', 'policy-commit-asks'];
const POLICY_ASK_VERSION = 1;
const POLICY_ASK_TTL_MS = 120 * 1000;
const POLICY_ASK_CLOCK_SKEW_MS = 5 * 1000;
const MAX_RATCHET_POLICY_BYTES = 512 * 1024;
const RATCHET_POLICY_ERR_RE = /^\[commit:quality\]\s+\[anti-gaming\]\s+\.ratchet\.json:\s+/;
const DISALLOWED_POLICY_ASK_RE = /\bdisabling\s+antiGaming\b|\bdeleted\s+relative\s+to\b|\btampered\b/i;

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

function realpathSafe(target) {
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(target);
  } catch {
    return path.resolve(target);
  }
}

function sha256Hex(bufOrText) {
  return crypto.createHash('sha256').update(bufOrText).digest('hex');
}

function readHeadShaSafe(root) {
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function readStagedRatchetBytes(root) {
  try {
    const buf = execFileSync('git', ['show', `:${CONFIG_NAME}`], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: MAX_RATCHET_POLICY_BYTES + 1024,
    });
    return Buffer.isBuffer(buf) && buf.length <= MAX_RATCHET_POLICY_BYTES ? buf : null;
  } catch {
    return null;
  }
}

function readDiskRatchetBytes(root) {
  const cfgPath = path.join(root, CONFIG_NAME);
  try {
    const lst = fs.lstatSync(cfgPath);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size > MAX_RATCHET_POLICY_BYTES) return null;
    return fs.readFileSync(cfgPath);
  } catch {
    return null;
  }
}

function readHeadRatchetText(root) {
  try {
    const buf = execFileSync('git', ['show', `HEAD:${CONFIG_NAME}`], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: MAX_RATCHET_POLICY_BYTES + 1024,
    });
    return Buffer.isBuffer(buf) && buf.length <= MAX_RATCHET_POLICY_BYTES ? buf.toString('utf8') : null;
  } catch {
    return null;
  }
}

/**
 * Fail-closed check against untruncated HEAD:.ratchet.json relaxations so edits with
 * 4+ changes cannot push antiGaming disables past the 3-item summary into `(+N more)`.
 */
export function hasDisallowedRatchetPolicyRelaxation(root, candidateBytes) {
  if (!root || !Buffer.isBuffer(candidateBytes) || candidateBytes.length === 0) return true;
  const headRaw = readHeadRatchetText(root);
  if (headRaw === null) return true;
  const diff = classifyRatchetConfigEdit(headRaw, candidateBytes.toString('utf8'));
  return diff.relaxations.some(r => DISALLOWED_POLICY_ASK_RE.test(r));
}

/**
 * True only when a commit stages solely .ratchet.json (non-delete/rename/copy) and every
 * violation is a non-catastrophic .ratchet.json anti-gaming policy relaxation.
 */
export function isRatchetOnlyPolicyAskReasons(stagedEntries, reasons) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length !== 1) return false;
  const entry = stagedEntries[0];
  if (normalizeRel(entry?.file) !== CONFIG_NAME) return false;
  if (entry?.oldFile || /^(?:D|R|C)/i.test(String(entry?.status ?? ''))) return false;
  if (!Array.isArray(reasons) || reasons.length === 0) return false;
  return reasons.every(r => {
    const text = String(r ?? '');
    return RATCHET_POLICY_ERR_RE.test(text) && !DISALLOWED_POLICY_ASK_RE.test(text);
  });
}

/**
 * Verify that the exact .ratchet.json bytes about to be committed match the on-disk file
 * checked by anti-gaming (preventing staged-vs-worktree mismatch), returning its sha256.
 */
export function readVerifiedRatchetPolicySha(root, entry) {
  const disk = readDiskRatchetBytes(root);
  if (!disk) return null;
  if (!entry?.fromWorkingTree) {
    const staged = readStagedRatchetBytes(root);
    if (!staged || Buffer.compare(staged, disk) !== 0) return null;
  }
  if (hasDisallowedRatchetPolicyRelaxation(root, disk)) return null;
  return sha256Hex(disk);
}

function resolvePolicyAskTicketPath(root, homeDir = undefined) {
  if (!root) return null;
  if (!hasExplicitCodeRatchetHome(homeDir) && isEphemeralTmpRepo(root)) return null;
  const realRoot = realpathSafe(root);
  const dir = path.join(resolveCodeRatchetHomeDir(homeDir), ...POLICY_ASK_DIR_SEGMENTS);
  const key = crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 16);
  return { dir, realRoot, filePath: path.join(dir, `${key}.json`) };
}

function isSafeTicketPath(filePath) {
  const dir = path.dirname(filePath);
  const chain = [path.dirname(path.dirname(dir)), path.dirname(dir), dir];
  for (const seg of chain) {
    try {
      const st = fs.lstatSync(seg);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      return false;
    }
  }
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function pruneExpiredPolicyTickets(dir, now) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs > POLICY_ASK_TTL_MS) {
        fs.rmSync(full, { force: true });
      }
    } catch {
      /* fail-open per file */
    }
  }
}

/**
 * Record a short-lived, exact-content, consume-once ticket when an interactive PreToolUse
 * hook prompts the human (`ask`) to approve an isolated .ratchet.json policy commit.
 */
export function recordPolicyCommitAskTicket(root, ratchetSha, options = {}) {
  if (!root || !ratchetSha) return false;
  const target = resolvePolicyAskTicketPath(root, options.homeDir);
  if (!target || !isSafeTicketPath(target.filePath)) return false;
  const headSha = readHeadShaSafe(root);
  const now = options.now ?? Date.now();
  if (!headSha || !Number.isFinite(now)) return false;
  const nonce = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(target.dir, `.${path.basename(target.filePath)}.${process.pid}.${Date.now()}.${nonce}.tmp`);
  let wroteTmp = false;
  try {
    fs.mkdirSync(target.dir, { recursive: true, mode: 0o700 });
    pruneExpiredPolicyTickets(target.dir, now);
    if (!isSafeTicketPath(target.filePath)) return false;
    const payload = { v: POLICY_ASK_VERSION, repo: target.realRoot, headSha, ratchetSha, createdAt: now };
    const fd = fs.openSync(tmp, 'wx', 0o600);
    wroteTmp = true;
    try {
      fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target.filePath);
    wroteTmp = false;
    return true;
  } catch {
    return false;
  } finally {
    if (wroteTmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* fail-open cleanup */
      }
    }
  }
}

/**
 * Verify and consume a short-lived interactive policy-commit ticket during git pre-commit.
 * Fails closed unless repo, HEAD, staged .ratchet.json sha256, and TTL all match exactly.
 */
export function consumePolicyCommitAskTicket(root, stagedRatchetBytes, options = {}) {
  if (!root || !Buffer.isBuffer(stagedRatchetBytes) || stagedRatchetBytes.length === 0) return false;
  const target = resolvePolicyAskTicketPath(root, options.homeDir);
  if (!target || !isSafeTicketPath(target.filePath)) return false;
  let parsed;
  try {
    const lst = fs.lstatSync(target.filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 4096) return false;
    parsed = JSON.parse(fs.readFileSync(target.filePath, 'utf8'));
  } catch {
    return false;
  }
  const now = options.now ?? Date.now();
  const expired = !Number.isFinite(now) || !Number.isFinite(parsed?.createdAt) ||
    parsed.createdAt > now + POLICY_ASK_CLOCK_SKEW_MS || now - parsed.createdAt > POLICY_ASK_TTL_MS;
  if (expired) {
    try {
      fs.rmSync(target.filePath, { force: true });
    } catch {
      /* fail-open cleanup */
    }
    return false;
  }
  const headSha = readHeadShaSafe(root);
  const stagedSha = sha256Hex(stagedRatchetBytes);
  const matches =
    parsed?.v === POLICY_ASK_VERSION &&
    parsed.repo === target.realRoot &&
    Boolean(headSha) &&
    parsed.headSha === headSha &&
    parsed.ratchetSha === stagedSha;
  if (matches) {
    try {
      fs.unlinkSync(target.filePath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
