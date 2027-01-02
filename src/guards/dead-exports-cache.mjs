import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { hasExplicitCodeRatchetHome, isEphemeralTmpRepo, resolveCodeRatchetHomeDir } from '../env-paths.mjs';

const CACHE_VERSION = 3;
const CACHE_DIR_SEGMENTS = ['cache', 'dead-exports'];
const MAX_CACHE_ENTRIES = 5000;
const MAX_CACHE_FILES = 128;
const MAX_MANIFEST_BASENAMES = 64;
const MAX_BASENAME_SCAN_BYTES = 512 * 1024;
const MAX_CONFIG_HASH_BYTES = 256 * 1024;
const MAX_EXTENDS_DEPTH = 6;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESOLVER_CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json', 'package.json', 'pnpm-workspace.yaml'];
const EXTENDS_RE = /"extends"\s*:\s*(?:"([^"]+)"|\[([\s\S]*?)\])/g;
const MANIFEST_BASENAME_RE = /(?<![A-Za-z0-9._$+@[\]-])[A-Za-z0-9._$+@[\]-]{1,120}\.(?:[cm]?[jt]sx?|vue|svelte)\b/g;

export function extractManifestBasenames(raw) {
  if (!raw || typeof raw !== 'string') return [];
  if (raw.length > MAX_BASENAME_SCAN_BYTES) return null;
  const hits = raw.match(MANIFEST_BASENAME_RE);
  if (!hits) return [];
  const unique = [...new Set(hits)];
  return unique.length > MAX_MANIFEST_BASENAMES ? null : unique;
}

function realpathSafe(target) {
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(target);
  } catch {
    return path.resolve(target);
  }
}

function sha1Short(value, len = 16) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, len);
}

export function fileStatStamp(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return null;
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size) || st.size < 0) return null;
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }
}

function isSafeCacheDirChain(dir) {
  const chain = [path.dirname(path.dirname(dir)), path.dirname(dir), dir];
  for (const segment of chain) {
    try {
      const st = fs.lstatSync(segment);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      return false;
    }
  }
  return true;
}

function isSafeCacheFilePath(filePath, { requireExists = false } = {}) {
  if (!filePath || !isSafeCacheDirChain(path.dirname(filePath))) return false;
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch (err) {
    if (err && err.code === 'ENOENT') return !requireExists;
    return false;
  }
}

function resolveDeadExportsCachePath(root, homeDir = undefined) {
  if (!root) return null;
  if (!hasExplicitCodeRatchetHome(homeDir) && isEphemeralTmpRepo(root)) return null;
  const cacheDir = path.join(resolveCodeRatchetHomeDir(homeDir), ...CACHE_DIR_SEGMENTS);
  return path.join(cacheDir, `${sha1Short(realpathSafe(root), 16)}.json`);
}

function hashConfigFile(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || !Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size) || st.size < 0) return null;
    if (st.size <= MAX_CONFIG_HASH_BYTES) {
      const buf = fs.readFileSync(absPath);
      return { stamp: `h:${sha1Short(buf, 16)}`, raw: buf.toString('utf8') };
    }
    return { stamp: `s:${Math.trunc(st.mtimeMs)}:${st.size}`, raw: null };
  } catch {
    return null;
  }
}

function extractTsExtendsSpecs(raw) {
  if (!raw || !raw.includes('extends')) return [];
  const specs = [];
  EXTENDS_RE.lastIndex = 0;
  for (const m of raw.matchAll(EXTENDS_RE)) {
    if (m[1]) {
      specs.push(m[1]);
    } else if (m[2]) {
      for (const sm of m[2].matchAll(/"([^"]+)"/g)) specs.push(sm[1]);
    }
  }
  return specs;
}

function resolveContainedConfigTarget(rootResolved, baseDir, spec) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return null;
  const rawAbs = path.resolve(baseDir, spec);
  const candidates = rawAbs.endsWith('.json') ? [rawAbs] : [rawAbs, `${rawAbs}.json`, path.join(rawAbs, 'tsconfig.json')];
  for (const cand of candidates) {
    const rel = path.relative(rootResolved, cand);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
      /* continue */
    }
  }
  return null;
}

function collectAncestorDirs(corpusRels) {
  const dirs = new Set(['.']);
  if (!Array.isArray(corpusRels)) return dirs;
  for (const rel of corpusRels) {
    let cur = path.posix.dirname(rel);
    while (cur && cur !== '.' && !dirs.has(cur)) {
      dirs.add(cur);
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return dirs;
}

function computeResolverConfigStamp(root, corpusRels) {
  if (!root) return '';
  const rootResolved = path.resolve(root);
  const seen = new Set();
  const stamps = [];
  const queue = [];

  for (const dirRel of collectAncestorDirs(corpusRels)) {
    const dirAbs = dirRel === '.' ? rootResolved : path.join(rootResolved, dirRel);
    for (const name of RESOLVER_CONFIG_NAMES) {
      queue.push({ abs: path.join(dirAbs, name), depth: 0, isTs: name === 'tsconfig.json' || name === 'jsconfig.json' });
    }
  }

  while (queue.length > 0) {
    const item = queue.shift();
    if (seen.has(item.abs)) continue;
    seen.add(item.abs);
    const info = hashConfigFile(item.abs);
    if (!info) continue;
    const rel = path.relative(rootResolved, item.abs).split(path.sep).join('/');
    stamps.push(`${rel}=${info.stamp}`);
    if (item.isTs && info.raw && item.depth < MAX_EXTENDS_DEPTH) {
      for (const spec of extractTsExtendsSpecs(info.raw)) {
        const target = resolveContainedConfigTarget(rootResolved, path.dirname(item.abs), spec);
        if (target && !seen.has(target)) queue.push({ abs: target, depth: item.depth + 1, isTs: true });
      }
    }
  }

  stamps.sort();
  return stamps.join('|');
}

export function computeDeadExportsCacheSig(aliases, graphPrecision = true, options = {}) {
  const { root = null, corpusRels = null } = options ?? {};
  const configStamp = root ? computeResolverConfigStamp(root, corpusRels) : '';
  const corpusHash = Array.isArray(corpusRels) ? sha1Short([...corpusRels].sort().join('\n'), 16) : '';
  return sha1Short(JSON.stringify({ v: CACHE_VERSION, graphPrecision, aliases: aliases ?? {}, configStamp, corpusHash }), 16);
}

function serializeBindings(b) {
  if (!b) return null;
  return {
    importedTargets: [...(b.importedTargets ?? [])],
    direct: b.direct ?? [],
    wildcards: b.wildcards ?? [],
    namedReexports: b.namedReexports ?? [],
    starReexports: b.starReexports ?? [],
    nsReexports: b.nsReexports ?? [],
    hasDynamic: Boolean(b.hasDynamic),
  };
}

function deserializeBindings(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    importedTargets: new Set(Array.isArray(raw.importedTargets) ? raw.importedTargets : []),
    direct: Array.isArray(raw.direct) ? raw.direct : [],
    wildcards: Array.isArray(raw.wildcards) ? raw.wildcards : [],
    namedReexports: Array.isArray(raw.namedReexports) ? raw.namedReexports : [],
    starReexports: Array.isArray(raw.starReexports) ? raw.starReexports : [],
    nsReexports: Array.isArray(raw.nsReexports) ? raw.nsReexports : [],
    hasDynamic: Boolean(raw.hasDynamic),
  };
}

/**
 * Load persistent incremental dead-exports graph cache from code-ratchet's own cache directory.
 * Never writes inside target repositories; fails open to an empty in-memory cache on any error.
 */
export function loadDeadExportsGraphCache(root, sig, options = {}) {
  const filePath = resolveDeadExportsCachePath(root, options.homeDir);
  const empty = { filePath, sig, entries: new Map(), dirty: false, readOnly: Boolean(options.readOnly) };
  if (!filePath) return empty;
  if (!isSafeCacheFilePath(filePath, { requireExists: true })) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.v !== CACHE_VERSION || parsed.sig !== sig || !parsed.entries) return empty;
    const entries = new Map();
    for (const [rel, val] of Object.entries(parsed.entries)) {
      if (!val || typeof val.stamp !== 'string') continue;
      const rawBasenames = Array.isArray(val.basenames) ? val.basenames.filter(s => typeof s === 'string') : null;
      entries.set(rel, {
        stamp: val.stamp,
        isTest: typeof val.isTest === 'boolean' ? val.isTest : null,
        hasParse: Boolean(val.hasParse),
        bindings: val.bindings ? deserializeBindings(val.bindings) : null,
        basenames: rawBasenames && rawBasenames.length <= MAX_MANIFEST_BASENAMES ? rawBasenames : null,
      });
    }
    return { filePath, sig, entries, dirty: false, readOnly: Boolean(options.readOnly) };
  } catch {
    return empty;
  }
}

export function getCachedGraphEntry(store, rel, stamp) {
  if (!store || !stamp) return null;
  const hit = store.entries.get(rel);
  if (!hit || hit.stamp !== stamp) return null;
  return hit;
}

export function setCachedGraphTestFlag(store, rel, stamp, isTest) {
  if (!store || !stamp) return;
  const prev = store.entries.get(rel);
  if (prev && prev.stamp === stamp && prev.isTest === isTest) return;
  if (prev && prev.stamp === stamp) {
    prev.isTest = isTest;
  } else {
    store.entries.set(rel, { stamp, isTest, hasParse: false, bindings: null, basenames: null });
  }
  store.dirty = true;
}

export function setCachedGraphBindings(store, rel, stamp, isTest, bindings, basenames = null) {
  if (!store || !stamp) return;
  const prev = store.entries.get(rel);
  store.entries.set(rel, {
    stamp,
    isTest: typeof isTest === 'boolean' ? isTest : (prev?.isTest ?? null),
    hasParse: true,
    bindings: bindings ?? null,
    basenames: Array.isArray(basenames) ? basenames : (prev?.stamp === stamp ? prev.basenames : null),
  });
  store.dirty = true;
}

export function setCachedManifestBasenames(store, rel, stamp, basenames) {
  if (!store || !stamp || !Array.isArray(basenames)) return;
  const prev = store.entries.get(rel);
  if (prev && prev.stamp === stamp) {
    prev.basenames = basenames;
  } else {
    store.entries.set(rel, { stamp, isTest: null, hasParse: false, bindings: null, basenames });
  }
  store.dirty = true;
}

function pruneExpiredCacheFiles(dir, keepFilePath) {
  const keepName = path.basename(keepFilePath);
  const now = Date.now();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const survivors = [];
  for (const name of names) {
    if (name === keepName || (!name.endsWith('.json') && !name.endsWith('.tmp'))) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!Number.isFinite(st.mtimeMs) || now - st.mtimeMs > CACHE_TTL_MS) {
        fs.rmSync(full, { force: true });
      } else {
        survivors.push({ full, mtimeMs: st.mtimeMs });
      }
    } catch {
      /* fail-open per file */
    }
  }
  const maxSiblings = Math.max(0, MAX_CACHE_FILES - 1);
  if (survivors.length <= maxSiblings) return;
  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (let i = 0; i < survivors.length - maxSiblings; i++) {
    try {
      fs.rmSync(survivors[i].full, { force: true });
    } catch {
      /* fail-open per file */
    }
  }
}

export function saveDeadExportsGraphCache(store, activeRels = null) {
  if (!store || store.readOnly || !store.dirty || !store.filePath) return;
  const dir = path.dirname(store.filePath);
  if (!isSafeCacheFilePath(store.filePath)) return;
  if (activeRels instanceof Set) {
    for (const rel of [...store.entries.keys()]) {
      if (!activeRels.has(rel)) store.entries.delete(rel);
    }
  }
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(dir, `.${path.basename(store.filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  let wroteTmp = false;
  try {
    const outEntries = Object.create(null);
    let count = 0;
    for (const [rel, val] of store.entries) {
      if (count++ >= MAX_CACHE_ENTRIES) break;
      outEntries[rel] = {
        stamp: val.stamp,
        ...(typeof val.isTest === 'boolean' ? { isTest: val.isTest } : {}),
        hasParse: Boolean(val.hasParse),
        ...(val.bindings ? { bindings: serializeBindings(val.bindings) } : {}),
        ...(Array.isArray(val.basenames) && val.basenames.length <= MAX_MANIFEST_BASENAMES ? { basenames: val.basenames } : {}),
      };
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafeCacheFilePath(store.filePath)) return;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    wroteTmp = true;
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ v: CACHE_VERSION, sig: store.sig, entries: outEntries })}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (!isSafeCacheFilePath(store.filePath)) return;
    fs.renameSync(tmp, store.filePath);
    wroteTmp = false;
    store.dirty = false;
    pruneExpiredCacheFiles(dir, store.filePath);
  } catch {
    /* fail-open on read-only cache dir */
  } finally {
    if (wroteTmp) fs.rmSync(tmp, { force: true });
  }
}
