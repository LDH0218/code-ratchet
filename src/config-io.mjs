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
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > staleMs) return true;
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed?.pid && !isPidAlive(parsed.pid)) return true;
    return Boolean(parsed?.createdAt && Date.now() - parsed.createdAt > staleMs);
  } catch {
    return true;
  }
}

function tryAcquireLockOnce(lockPath) {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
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

  while (!tryAcquireLockOnce(lockPath)) {
    if (isLockStale(lockPath, staleMs)) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        /* ignore concurrent cleanup */
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw makeContractError('LOCK_TIMEOUT', `Timed out acquiring ${LOCK_NAME} in ${root}`);
    }
    sleepSync(25);
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}

export function writeConfigAtomic(cfgPath, config) {
  const tmpPath = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, cfgPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'EACCES') {
      fs.writeFileSync(cfgPath, payload, 'utf8');
      return;
    }
    throw err;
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
