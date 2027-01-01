import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectCandidateDirs,
  resolveRatchetTargetDirs,
} from './hook-paths.mjs';

export { collectCandidateDirs, resolveRatchetTargetDirs };

const AUTO_PERMISSION_MODES = new Set(['auto', 'dontask', 'bypasspermissions']);

export function isNonInteractiveEnv(env) {
  const src = env && typeof env === 'object' ? env : process.env;
  const raw = String(src?.CODE_RATCHET_NON_INTERACTIVE ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function isNonInteractivePreEdit(payload, env) {
  if (isNonInteractiveEnv(env)) return true;
  const rawMode = payload?.permission_mode ?? payload?.permissionMode ?? '';
  if (typeof rawMode !== 'string') return false;
  return AUTO_PERMISSION_MODES.has(rawMode.trim().toLowerCase());
}

function makeInvalidHarnessError(harness) {
  const err = new Error(`Unsupported harness '${harness}' (expected one of: ${HARNESS_NAMES.join(', ')})`);
  err.code = 'INVALID_ARGUMENT';
  return err;
}

const allowEmpty = () => ({ stdout: '', stderr: '', exitCode: 0 });
const allowEmptyJson = () => ({ stdout: '{}\n', stderr: '', exitCode: 0 });
const blockJsonDecision = decision => reason => ({
  stdout: `${JSON.stringify({ decision, reason })}\n`,
  stderr: '',
  exitCode: 0,
});
const NO_BYPASS = { bypassed: false, kind: null, reason: null };

function bypassStopHookActiveInfo(payload) {
  return payload.stop_hook_active === true
    ? { bypassed: true, kind: 'retry-cap', reason: 'stop_hook_active' }
    : NO_BYPASS;
}

export const HARNESS_PROTOCOLS = Object.freeze({
  antigravity: Object.freeze({
    allow: allowEmptyJson,
    block: blockJsonDecision('continue'),
    bypassInfo: payload => {
      if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
        return { bypassed: true, kind: 'non-target', reason: `terminationReason=${payload.terminationReason}` };
      }
      if (payload.continuationActive && Number(payload.executionNum ?? 0) >= 2) {
        return { bypassed: true, kind: 'retry-cap', reason: 'executionNum >= 2' };
      }
      return NO_BYPASS;
    },
    shouldBypass: payload => HARNESS_PROTOCOLS.antigravity.bypassInfo(payload).bypassed,
    matchPayload: payload =>
      'terminationReason' in payload ||
      'continuationActive' in payload ||
      Array.isArray(payload.workspacePaths),
  }),
  claude: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    bypassInfo: bypassStopHookActiveInfo,
    shouldBypass: payload => bypassStopHookActiveInfo(payload).bypassed,
    matchPayload: payload => payload.hook_event_name === 'Stop' || 'stop_hook_active' in payload,
  }),
  codex: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    bypassInfo: bypassStopHookActiveInfo,
    shouldBypass: payload => bypassStopHookActiveInfo(payload).bypassed,
    matchPayload: () => false,
  }),
  cursor: Object.freeze({
    allow: allowEmptyJson,
    block: reason => ({ stdout: `${JSON.stringify({ followup_message: reason })}\n`, stderr: '', exitCode: 0 }),
    bypassInfo: payload => {
      if (payload.status && payload.status !== 'completed') {
        return { bypassed: true, kind: 'non-target', reason: `status=${payload.status}` };
      }
      if (Number(payload.loop_count ?? 0) >= 2) {
        return { bypassed: true, kind: 'retry-cap', reason: 'loop_count >= 2' };
      }
      return NO_BYPASS;
    },
    shouldBypass: payload => HARNESS_PROTOCOLS.cursor.bypassInfo(payload).bypassed,
    matchPayload: payload =>
      payload.hook_event_name === 'stop' || 'loop_count' in payload || Array.isArray(payload.workspace_roots),
  }),
});

export const HARNESS_NAMES = Object.freeze(Object.keys(HARNESS_PROTOCOLS));

const DETECT_ORDER = ['cursor', 'antigravity', 'claude'];

function normalizeHarnessName(name) {
  if (typeof name !== 'string') throw makeInvalidHarnessError(name);
  const norm = name.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(HARNESS_PROTOCOLS, norm)) {
    throw makeInvalidHarnessError(name);
  }
  return norm;
}

function getHarnessProtocol(harness) {
  return HARNESS_PROTOCOLS[normalizeHarnessName(harness)];
}

export function detectHarness(payload, explicitHarness) {
  if (explicitHarness !== undefined) {
    return normalizeHarnessName(explicitHarness);
  }
  if (!payload || typeof payload !== 'object') return 'antigravity';
  for (const name of DETECT_ORDER) {
    if (HARNESS_PROTOCOLS[name].matchPayload(payload)) return name;
  }
  return 'antigravity';
}

export function getHookBypassReason(harness, payload) {
  const proto = getHarnessProtocol(harness);
  if (!payload || typeof payload !== 'object') return NO_BYPASS;
  return proto.bypassInfo(payload);
}

export function shouldBypassHook(harness, payload) {
  return getHookBypassReason(harness, payload).bypassed;
}

export function formatAllowResult(harness) {
  return getHarnessProtocol(harness).allow();
}

export function formatBlockResult(harness, reason) {
  return getHarnessProtocol(harness).block(reason);
}

const JS_TS_EXT_SET = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TS_IMPORT_EXT_CANDIDATES = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function resolveRelativeImportRel(root, fromDir, spec) {
  const cleanSpec = spec.split(/[?#]/)[0];
  const baseRel = path.posix.normalize(fromDir === '.' ? cleanSpec : path.posix.join(fromDir, cleanSpec));
  if (!baseRel || baseRel.startsWith('..')) return null;
  const ext = path.posix.extname(baseRel);
  const candidates = [baseRel];
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const stem = baseRel.slice(0, -ext.length);
    for (const tsExt of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(`${stem}${tsExt}`);
  } else if (!ext) {
    for (const e of TS_IMPORT_EXT_CANDIDATES) candidates.push(`${baseRel}${e}`);
    for (const e of ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs']) candidates.push(`${baseRel}/index${e}`);
  }
  for (const cand of candidates) {
    try {
      if (fs.statSync(path.join(root, cand)).isFile()) return cand;
    } catch {
      /* ignore missing candidate */
    }
  }
  return null;
}

/**
 * Expand changed JS/TS files with targets of relative imports removed since HEAD so dead-export checks catch broken links.
 */
export function collectUnlinkedImportTargets(root, changedRelSet) {
  if (!changedRelSet || changedRelSet.size === 0) return changedRelSet;
  const jsFiles = [...changedRelSet].filter(f => JS_TS_EXT_SET.has(path.extname(f)));
  if (jsFiles.length === 0 || !fs.existsSync(path.join(root, '.git'))) return changedRelSet;
  let diffOut = '';
  try {
    diffOut = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '-U0', 'HEAD', '--', ...jsFiles], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    });
  } catch {
    return changedRelSet;
  }
  const expanded = new Set(changedRelSet);
  let curDir = '.';
  const relImportRe = /(?:\bfrom\s+|import\s+|require\s*\(\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g;
  for (const line of diffOut.split('\n')) {
    if (line.startsWith('--- a/')) {
      curDir = path.posix.dirname(line.slice(6).trim());
      continue;
    }
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    for (const m of line.slice(1).matchAll(relImportRe)) {
      const target = resolveRelativeImportRel(root, curDir, m[1]);
      if (target) expanded.add(target);
    }
  }
  return expanded;
}
