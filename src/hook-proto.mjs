import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const RATCHET_CFG_FILE = '.ratchet.json';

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
const bypassStopHookActive = payload => payload.stop_hook_active === true;

export const HARNESS_PROTOCOLS = Object.freeze({
  antigravity: Object.freeze({
    allow: allowEmptyJson,
    block: blockJsonDecision('continue'),
    shouldBypass: payload =>
      Boolean(
        (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') ||
          (payload.continuationActive && Number(payload.executionNum ?? 0) >= 2)
      ),
    matchPayload: payload =>
      'terminationReason' in payload ||
      'continuationActive' in payload ||
      Array.isArray(payload.workspacePaths),
  }),
  claude: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    shouldBypass: bypassStopHookActive,
    matchPayload: payload => payload.hook_event_name === 'Stop' || 'stop_hook_active' in payload,
  }),
  codex: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    shouldBypass: bypassStopHookActive,
    matchPayload: () => false,
  }),
  droid: Object.freeze({
    allow: allowEmpty,
    block: blockJsonDecision('block'),
    shouldBypass: bypassStopHookActive,
    matchPayload: () => false,
  }),
  opencode: Object.freeze({
    allow: allowEmptyJson,
    block: blockJsonDecision('continue'),
    shouldBypass: bypassStopHookActive,
    matchPayload: () => false,
  }),
  cursor: Object.freeze({
    allow: allowEmptyJson,
    block: reason => ({ stdout: `${JSON.stringify({ followup_message: reason })}\n`, stderr: '', exitCode: 0 }),
    shouldBypass: payload =>
      Boolean((payload.status && payload.status !== 'completed') || Number(payload.loop_count ?? 0) >= 2),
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
    shouldBypass: payload => {
      const toolName = payload.toolName ?? payload.preToolUse?.toolName ?? payload.tool_call?.name ?? '';
      return Boolean(toolName && toolName !== 'attempt_completion');
    },
    matchPayload: payload =>
      'clineVersion' in payload || 'preToolUse' in payload || Array.isArray(payload.workspaceRoots),
  }),
  copilot: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    shouldBypass: bypassStopHookActive,
    matchPayload: () => false,
  }),
  windsurf: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    shouldBypass: payload => {
      const cmdLine = payload.tool_info?.command_line ?? payload.tool_info?.command ?? payload.command ?? '';
      return Boolean(cmdLine && !/\bgit\b[\s\S]*\bcommit\b/.test(cmdLine));
    },
    matchPayload: payload =>
      typeof payload.hook_event_name === 'string' &&
      (payload.hook_event_name.includes('cascade') || payload.hook_event_name.startsWith('pre_')),
  }),
  kiro: Object.freeze({
    allow: allowEmpty,
    block: blockExit2,
    shouldBypass: bypassStopHookActive,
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

export function shouldBypassHook(harness, payload) {
  const proto = getHarnessProtocol(harness);
  if (!payload || typeof payload !== 'object') return false;
  return proto.shouldBypass(payload);
}

export function collectCandidateDirs(payload, fallbackCwd = process.cwd()) {
  const raw = [
    payload?.cwd,
    payload?.workspaceInfo?.rootPath,
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    ...(Array.isArray(payload?.workspace_roots) ? payload.workspace_roots : []),
    ...(Array.isArray(payload?.workspaceRoots) ? payload.workspaceRoots : []),
  ];
  const candidates = raw.filter(d => typeof d === 'string' && d.trim().length > 0);
  if (candidates.length === 0 && typeof fallbackCwd === 'string' && fallbackCwd.trim().length > 0) {
    candidates.push(fallbackCwd);
  }
  return [...new Set(candidates.map(d => path.resolve(d)))];
}

export function formatAllowResult(harness) {
  return getHarnessProtocol(harness).allow();
}

export function formatBlockResult(harness, reason) {
  return getHarnessProtocol(harness).block(reason);
}

function resolveSafeFallbackHarness(explicitHarness) {
  if (typeof explicitHarness === 'string') {
    const norm = explicitHarness.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HARNESS_PROTOCOLS, norm)) return norm;
  }
  return 'antigravity';
}

function prepareHookFastPath(explicitHarness) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  const trimmed = (raw ?? '').trim();
  const payload = trimmed ? JSON.parse(trimmed) : {};
  const harness = detectHarness(payload, explicitHarness);
  if (shouldBypassHook(harness, payload)) {
    const allow = formatAllowResult(harness);
    if (allow.stdout) process.stdout.write(allow.stdout);
    return null;
  }
  const candidateDirs = collectCandidateDirs(payload);
  if (!candidateDirs.some(d => fs.existsSync(path.join(d, RATCHET_CFG_FILE)))) {
    const allow = formatAllowResult(harness);
    if (allow.stdout) process.stdout.write(allow.stdout);
    return null;
  }
  return { raw };
}

export async function runHookCliFast(explicitHarness) {
  try {
    const prepared = prepareHookFastPath(explicitHarness);
    if (!prepared) return;
    const { evaluateHookResult } = await import('./hook.mjs');
    const res = evaluateHookResult(prepared.raw, { harness: explicitHarness });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.exitCode !== 0) process.exit(res.exitCode);
  } catch (err) {
    const fallback = resolveSafeFallbackHarness(explicitHarness);
    const allow = formatAllowResult(fallback);
    if (allow.stdout) process.stdout.write(allow.stdout);
    if (err?.code === 'INVALID_ARGUMENT') {
      process.stderr.write(`[code-ratchet] skipped: ${err.message}\n`);
    }
  }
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
    diffOut = execFileSync('git', ['diff', '-U0', 'HEAD', '--', ...jsFiles], {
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
