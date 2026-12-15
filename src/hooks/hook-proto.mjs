import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { resolveGitDir } from '../telemetry/stats.mjs';

const RATCHET_CFG_FILE = '.ratchet.json';
const CLINE_RETRY_TTL_MS = 15 * 60 * 1000;
const CLINE_RETRY_CAP = 2;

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
const blockExit2 = reason => ({ stdout: '', stderr: `${reason}\n`, exitCode: 2 });
const NO_BYPASS = { bypassed: false, kind: null, reason: null };

function bypassStopHookActiveInfo(payload) {
  return payload.stop_hook_active === true
    ? { bypassed: true, kind: 'retry-cap', reason: 'stop_hook_active' }
    : NO_BYPASS;
}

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

function resolveClineRetryStatePath(dirs) {
  if (!Array.isArray(dirs) || dirs.length === 0) return null;
  for (const dir of dirs) {
    if (!fs.existsSync(path.join(dir, RATCHET_CFG_FILE))) continue;
    const gitDir = resolveGitDir(dir);
    if (gitDir) return path.join(gitDir, 'code-ratchet-sessions', 'cline-retries.json');
    const hash = crypto.createHash('sha1').update(path.resolve(dir)).digest('hex').slice(0, 12);
    return path.join(os.tmpdir(), `code-ratchet-cline-${hash}.json`);
  }
  const gitDir = resolveGitDir(dirs[0]);
  if (gitDir) return path.join(gitDir, 'code-ratchet-sessions', 'cline-retries.json');
  return null;
}

function extractClineRetryKey(payload) {
  const raw = payload?.taskId ?? payload?.task_id ?? payload?.conversationId ?? payload?.sessionId ?? payload?.session_id ?? 'default';
  return String(raw);
}

function readPrunedClineRetries(statePath, now) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const next = {};
    for (const [k, v] of Object.entries(parsed ?? {})) {
      if (v && typeof v.count === 'number' && typeof v.updatedAt === 'number' && now - v.updatedAt <= CLINE_RETRY_TTL_MS) {
        next[k] = v;
      }
    }
    return next;
  } catch {
    return {};
  }
}

function getClineRetryCount(payload, dirs) {
  const targetDirs = Array.isArray(dirs) && dirs.length > 0 ? dirs : collectExplicitPayloadDirs(payload);
  const statePath = resolveClineRetryStatePath(targetDirs);
  if (!statePath) return 0;
  const map = readPrunedClineRetries(statePath, Date.now());
  return map[extractClineRetryKey(payload)]?.count ?? 0;
}

export function recordClineBlockResult(payload, dirs, blocked) {
  const targetDirs = Array.isArray(dirs) && dirs.length > 0 ? dirs : collectExplicitPayloadDirs(payload);
  const statePath = resolveClineRetryStatePath(targetDirs);
  if (!statePath) return;
  const now = Date.now();
  const key = extractClineRetryKey(payload);
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const map = readPrunedClineRetries(statePath, now);
    if (!blocked) {
      delete map[key];
    } else {
      map[key] = { count: (map[key]?.count ?? 0) + 1, updatedAt: now };
    }
    const tmp = `${statePath}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(map)}\n`, 'utf8');
    fs.renameSync(tmp, statePath);
  } catch {
    /* fail-open on read-only state path */
  }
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
  droid: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    bypassInfo: bypassStopHookActiveInfo,
    shouldBypass: payload => bypassStopHookActiveInfo(payload).bypassed,
    matchPayload: () => false,
  }),
  opencode: Object.freeze({
    allow: allowEmptyJson,
    block: blockJsonDecision('continue'),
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
  cline: Object.freeze({
    allow: () => ({ stdout: `${JSON.stringify({ cancel: false })}\n`, stderr: '', exitCode: 0 }),
    block: reason => ({
      stdout: `${JSON.stringify({ cancel: true, errorMessage: reason })}\n`,
      stderr: '',
      exitCode: 0,
    }),
    bypassInfo: (payload, options = {}) => {
      const toolName = payload.toolName ?? payload.preToolUse?.toolName ?? payload.tool_call?.name ?? '';
      if (toolName && toolName !== 'attempt_completion') {
        return { bypassed: true, kind: 'non-target', reason: `toolName=${toolName}` };
      }
      if (getClineRetryCount(payload, options.dirs) >= CLINE_RETRY_CAP) {
        return { bypassed: true, kind: 'retry-cap', reason: `cline attempt_completion retry cap >= ${CLINE_RETRY_CAP}` };
      }
      return NO_BYPASS;
    },
    shouldBypass: payload => HARNESS_PROTOCOLS.cline.bypassInfo(payload).bypassed,
    matchPayload: payload =>
      'clineVersion' in payload || 'preToolUse' in payload || Array.isArray(payload.workspaceRoots),
  }),
  copilot: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    bypassInfo: bypassStopHookActiveInfo,
    shouldBypass: payload => bypassStopHookActiveInfo(payload).bypassed,
    matchPayload: () => false,
  }),
  windsurf: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    bypassInfo: payload => {
      const cmdLine = payload.tool_info?.command_line ?? payload.tool_info?.command ?? payload.command ?? '';
      const normCmd = cmdLine.replace(/["'\\]/g, '').replace(/\$\{IFS\}|\$IFS\b/g, ' ');
      if (cmdLine && !/\bgit(?:\.exe)?\b[\s\S]*\bcommit\b/i.test(normCmd)) {
        return { bypassed: true, kind: 'non-target', reason: 'non-commit command' };
      }
      return NO_BYPASS;
    },
    shouldBypass: payload => HARNESS_PROTOCOLS.windsurf.bypassInfo(payload).bypassed,
    matchPayload: payload =>
      typeof payload.hook_event_name === 'string' &&
      (payload.hook_event_name.includes('cascade') || payload.hook_event_name.startsWith('pre_')),
  }),
  kiro: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    bypassInfo: bypassStopHookActiveInfo,
    shouldBypass: payload => bypassStopHookActiveInfo(payload).bypassed,
    matchPayload: () => false,
  }),
});

export const HARNESS_NAMES = Object.freeze(Object.keys(HARNESS_PROTOCOLS));

const DETECT_ORDER = ['cline', 'windsurf', 'cursor', 'antigravity', 'claude'];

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

export function getHookBypassReason(harness, payload, options = {}) {
  const proto = getHarnessProtocol(harness);
  if (!payload || typeof payload !== 'object') return NO_BYPASS;
  return proto.bypassInfo(payload, options);
}

export function shouldBypassHook(harness, payload) {
  return getHookBypassReason(harness, payload).bypassed;
}

export function collectCandidateDirs(payload, fallbackCwd = process.cwd()) {
  const candidates = collectExplicitPayloadDirs(payload);
  if (candidates.length === 0 && typeof fallbackCwd === 'string' && fallbackCwd.trim().length > 0) {
    candidates.push(path.resolve(fallbackCwd));
  }
  return [...new Set(candidates.map(d => path.resolve(d)))];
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
