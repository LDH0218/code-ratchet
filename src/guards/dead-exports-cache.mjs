import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { resolveCodeRatchetHomeDir } from '../env-paths.mjs';

const CACHE_VERSION = 2;
const CACHE_DIR_SEGMENTS = ['cache', 'dead-exports'];
const MAX_CACHE_ENTRIES = 5000;
const MAX_BASENAME_SCAN_BYTES = 512 * 1024;
const MANIFEST_BASENAME_RE = /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{1,120}\.(?:[cm]?[jt]sx?|vue|svelte)\b/g;

export function extractManifestBasenames(raw) {
  if (!raw || typeof raw !== 'string') return [];
  if (raw.length > MAX_BASENAME_SCAN_BYTES) return null;
  const hits = raw.match(MANIFEST_BASENAME_RE);
  if (!hits) return [];
  return [...new Set(hits)].slice(0, 64);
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
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }
}

function resolveDeadExportsCachePath(root, homeDir = undefined) {
  if (!root) return null;
  const cacheDir = path.join(resolveCodeRatchetHomeDir(homeDir), ...CACHE_DIR_SEGMENTS);
  return path.join(cacheDir, `${sha1Short(realpathSafe(root), 16)}.json`);
}

export function computeDeadExportsCacheSig(aliases, graphPrecision = true) {
  return sha1Short(JSON.stringify({ v: CACHE_VERSION, graphPrecision, aliases: aliases ?? {} }), 16);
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
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return empty;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || parsed.v !== CACHE_VERSION || parsed.sig !== sig || !parsed.entries) return empty;
    const entries = new Map();
    for (const [rel, val] of Object.entries(parsed.entries)) {
      if (!val || typeof val.stamp !== 'string') continue;
      entries.set(rel, {
        stamp: val.stamp,
        isTest: typeof val.isTest === 'boolean' ? val.isTest : null,
        hasParse: Boolean(val.hasParse),
        bindings: val.bindings ? deserializeBindings(val.bindings) : null,
        basenames: Array.isArray(val.basenames) ? val.basenames.filter(s => typeof s === 'string') : null,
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

export function saveDeadExportsGraphCache(store) {
  if (!store || store.readOnly || !store.dirty || !store.filePath) return;
  const dir = path.dirname(store.filePath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = path.join(dir, `.${path.basename(store.filePath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  try {
    const outEntries = {};
    let count = 0;
    for (const [rel, val] of store.entries) {
      if (count++ >= MAX_CACHE_ENTRIES) break;
      outEntries[rel] = {
        stamp: val.stamp,
        ...(typeof val.isTest === 'boolean' ? { isTest: val.isTest } : {}),
        hasParse: Boolean(val.hasParse),
        ...(val.bindings ? { bindings: serializeBindings(val.bindings) } : {}),
        ...(Array.isArray(val.basenames) ? { basenames: val.basenames } : {}),
      };
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ v: CACHE_VERSION, sig: store.sig, entries: outEntries })}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, store.filePath);
    store.dirty = false;
  } catch {
    /* fail-open on read-only cache dir */
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
