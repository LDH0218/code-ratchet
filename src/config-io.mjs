import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { makeContractError, parseRatchetConfig } from './contracts.mjs';

export const CONFIG_NAME = '.ratchet.json';
export const LOCK_NAME = '.ratchet.json.lock';

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isLockStale(lockPath, staleMs) {
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > staleMs) return true;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return ageMs > 5000;
    const parsed = JSON.parse(raw);
    if (parsed?.pid && !isPidAlive(parsed.pid)) return true;
    return Boolean(parsed?.createdAt && Date.now() - parsed.createdAt > staleMs);
  } catch {
    return ageMs > 5000;
  }
}

function tryReclaimStaleLock(lockPath, staleMs) {
  const reclaimLock = `${lockPath}.reclaim`;
  let reclaimFd = null;
  try {
    reclaimFd = fs.openSync(reclaimLock, 'wx', 0o600);
    fs.writeFileSync(reclaimFd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
  } catch (err) {
    if (err?.code === 'EEXIST' && isLockStale(reclaimLock, staleMs)) {
      try {
        fs.unlinkSync(reclaimLock);
      } catch {
        /* ignore concurrent cleanup */
      }
    }
    return false;
  } finally {
    if (reclaimFd !== null) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        /* ignore close error */
      }
    }
  }
  try {
    if (!isLockStale(lockPath, staleMs)) return false;
    const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const tombstone = `${lockPath}.stale.${suffix}`;
    fs.renameSync(lockPath, tombstone);
    try {
      fs.rmSync(tombstone, { force: true });
    } catch {
      /* ignore concurrent cleanup */
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(reclaimLock);
    } catch {
      /* ignore concurrent cleanup */
    }
  }
}

function tryAcquireLockOnce(lockPath, token) {
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    return false;
  }
}

export function withConfigLock(root, fn, options = {}) {
  const lockPath = path.join(root, LOCK_NAME);
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 30000;
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomUUID();

  while (!tryAcquireLockOnce(lockPath, token)) {
    if (Date.now() >= deadline) {
      throw makeContractError('LOCK_TIMEOUT', `Timed out acquiring ${LOCK_NAME} in ${root}`);
    }
    if (isLockStale(lockPath, staleMs) && tryReclaimStaleLock(lockPath, staleMs)) {
      continue;
    }
    sleepSync(25);
  }

  try {
    return fn();
  } finally {
    try {
      const st = fs.lstatSync(lockPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (current?.token === token) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      /* lock already removed or superseded */
    }
  }
}

export function writeConfigAtomic(cfgPath, config) {
  const dir = path.dirname(cfgPath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(cfgPath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o644);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, cfgPath);
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EACCES') && attempt < 3) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

export function readValidatedConfig(cfgPath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    throw makeContractError('VALIDATION_ERROR', `Invalid JSON in ${CONFIG_NAME}: ${err.message}`);
  }
  return parseRatchetConfig(raw, CONFIG_NAME);
}
