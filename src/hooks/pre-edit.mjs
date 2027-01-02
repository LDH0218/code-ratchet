import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { lookupPreEditImpactBrief } from '../arch/impact.mjs';
import { classifyRatchetConfigEdit } from '../config-diff.mjs';
import { classifyToolchainConfigEdit, isToolchainConfigFile } from '../guards/toolchain-config.mjs';
import { CONFIG_NAME, readValidatedConfig } from '../config-io.mjs';
import { evaluatePreCommitCommand } from './commit-guard.mjs';
import { recordPolicyCommitAskTicket } from './commit-policy.mjs';
import { parseFileDirectives } from '../contracts.mjs';
import { getDefaultSourceExts } from '../languages/registry.mjs';
import { scanFunctions } from '../scanner.mjs';
import { checkAddedTextHygiene, checkProjectedFileGuardrails } from './pre-edit-checks.mjs';
import { readStdinBounded } from './hook-paths.mjs';
import { isNonInteractivePreEdit } from './hook-proto.mjs';
import { resolveGitDir } from '../env-paths.mjs';
import { enqueuePreInvocationBrief, MAX_IMPACT_CONTEXT_CHARS } from './pre-invocation.mjs';
import { extractPreEditOperations, resolveRealPathWithFallback } from './pre-edit-ops.mjs';
import {
  defaultCapForFile, DEFAULT_SIZE_EXCLUDES, isInRoots, isSizeExemptPath, matchesPathPattern,
} from '../rules.mjs';
import {
  extractSessionId,
  hasSessionReminderKey,
  recordSessionReminderKey,
  recordSessionTouch,
} from './sessions.mjs';
import { recordStopSessionTouch } from './stop-baseline.mjs';
import { recordInternalError, recordRunStats } from '../telemetry/stats.mjs';
import { buildAskMetaItem } from '../telemetry/stats-causal.mjs';
import { suggestFileSplit } from '../surgery.mjs';

const DEFAULT_SOURCE_EXTS = getDefaultSourceExts();
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const APPROVED_MARKER_NAME = 'code-ratchet-approved.json';
const GIT_DIR_SEGMENT_RE = /(?:^|\/)\.git(?:\/|$)/i;
const SHELL_TOOLS = new Set(['run_command', 'Bash', 'shell', 'exec_command']);
const MAX_IMPACT_BRIEF_FILES = 2;

const relPath = (root, full) => path.relative(root, full).split(path.sep).join('/');

function findRatchetRootFromDir(startDir) {
  let dir = startDir;
  while (true) {
    if (fs.existsSync(path.join(dir, CONFIG_NAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findRatchetRootForFile(absFilePath) {
  const lexicalRoot = findRatchetRootFromDir(path.dirname(absFilePath));
  if (lexicalRoot) return lexicalRoot;
  const realPath = resolveRealPathWithFallback(absFilePath);
  if (realPath !== absFilePath) {
    return findRatchetRootFromDir(path.dirname(realPath));
  }
  return null;
}

function isIgnoredByConfig(rel, ignorePaths = []) {
  return ignorePaths.some(p => (p.includes('*') ? matchesPathPattern(rel, p) : rel === p.replace(/\/$/, '') || rel.startsWith(`${p.replace(/\/$/, '')}/`)));
}

function isSameName(a, b) {
  return IS_CASE_INSENSITIVE_FS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isApprovedMarkerCandidate(filePath) {
  return typeof filePath === 'string' && filePath.length > 0 && isSameName(path.basename(filePath), APPROVED_MARKER_NAME);
}

function isApprovedMarkerPath(filePath, rootHints = []) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const realPath = resolveRealPathWithFallback(filePath);
  const absMatch = isApprovedMarkerCandidate(filePath);
  const realMatch = realPath !== filePath && isApprovedMarkerCandidate(realPath);
  if (!absMatch && !realMatch) return false;
  const normAbs = filePath.split(path.sep).join('/');
  const normReal = realPath.split(path.sep).join('/');
  if (GIT_DIR_SEGMENT_RE.test(normAbs) || GIT_DIR_SEGMENT_RE.test(normReal)) return true;
  const parentReal = path.dirname(realPath);
  const seen = new Set();
  for (const hint of rootHints) {
    if (!hint || seen.has(hint)) continue;
    seen.add(hint);
    const gitDir = resolveGitDir(hint);
    if (!gitDir) continue;
    if (isSameName(parentReal, resolveRealPathWithFallback(gitDir))) return true;
  }
  return false;
}

function formatApprovedMarkerDeny(targetLabel) {
  return (
    `[pre-edit:anti-gaming] ${targetLabel}: direct edits to ${APPROVED_MARKER_NAME} inside gitdir are forbidden — ` +
    "only 'code-ratchet approve' may record approved baselines"
  );
}

function resolveWithDanglingSymlink(filePath) {
  let cur = path.resolve(filePath);
  for (let i = 0; i < 8; i++) {
    try {
      if (!fs.lstatSync(cur).isSymbolicLink()) return cur;
      const linkTarget = fs.readlinkSync(cur);
      cur = path.resolve(path.dirname(cur), linkTarget);
    } catch {
      return cur;
    }
  }
  return cur;
}

function blockDirectApprovedMarkerOp(op, payloadCwd, fallbackCwd, denyErrors, denyByRoot) {
  const followed = resolveWithDanglingSymlink(op.absPath);
  const candidate = isApprovedMarkerCandidate(op.absPath)
    ? op.absPath
    : (isApprovedMarkerCandidate(followed) ? followed : null);
  if (!candidate) return false;
  const hintRoot = findRatchetRootFromDir(payloadCwd);
  if (!isApprovedMarkerPath(candidate, [payloadCwd, hintRoot, fallbackCwd])) return false;
  const markerRoot = findRatchetRootForFile(candidate) ?? findRatchetRootForFile(op.absPath) ?? hintRoot;
  const msg = formatApprovedMarkerDeny(op.absPath);
  denyErrors.push(msg);
  if (markerRoot) appendRootItems(denyByRoot, markerRoot, [msg]);
  return true;
}

function isConfigPathRel(rel) {
  return isSameName(rel, CONFIG_NAME);
}

function matchesProtectedPath(rel, patterns) {
  if (!Array.isArray(patterns)) return false;
  return patterns.some(p => (
    matchesPathPattern(rel, p) || (IS_CASE_INSENSITIVE_FS && matchesPathPattern(rel.toLowerCase(), p.toLowerCase()))
  ));
}

function checkRatchetConfigEdit(root, op, config, highRiskAskReasons) {
  if (config.antiGaming?.enabled === false) return;
  let oldRaw = null;
  try {
    oldRaw = fs.readFileSync(path.join(root, CONFIG_NAME), 'utf8');
  } catch {
    oldRaw = null;
  }
  const diff = classifyRatchetConfigEdit(oldRaw, op.isDeleteOnly ? null : op.projectedContent);
  if (diff.allow) return;
  const shown = diff.relaxations.slice(0, 3).join('; ');
  const extra = diff.relaxations.length > 3 ? ` (+${diff.relaxations.length - 3} more)` : '';
  highRiskAskReasons.push(
    `[pre-edit:anti-gaming] ${CONFIG_NAME}: ${shown}${extra} — ` +
      "confirm human approval (use 'code-ratchet check' or 'code-ratchet approve' instead of hand-editing baselines)"
  );
}

function checkToolchainConfigEdit(realTarget, toolchainRel, op, config, highRiskAskReasons) {
  if (config.antiGaming?.enabled === false || config.antiGaming?.toolchainConfig === false) return;
  if (!op.isDeleteOnly && op.projectedContent === null) return;
  let oldRaw = op.oldContent ?? null;
  if (oldRaw === null) {
    try {
      oldRaw = fs.readFileSync(realTarget, 'utf8');
    } catch {
      oldRaw = null;
    }
  }
  const diff = classifyToolchainConfigEdit(toolchainRel, oldRaw, op.isDeleteOnly ? null : op.projectedContent);
  if (diff.allow) return;
  const shown = diff.relaxations.slice(0, 3).join('; ');
  const extra = diff.relaxations.length > 3 ? ` (+${diff.relaxations.length - 3} more)` : '';
  highRiskAskReasons.push(
    `[pre-edit:anti-gaming] ${toolchainRel}: ${shown}${extra} — ` +
      'confirm human approval before weakening static checker strictness'
  );
}

function resolveOperationTarget(op, root, denyErrors) {
  const lexicalRel = relPath(root, op.absPath);
  const lexicalInside = !lexicalRel.startsWith('..') && !path.isAbsolute(lexicalRel);
  const realRoot = resolveRealPathWithFallback(root);
  const realTarget = resolveRealPathWithFallback(op.absPath);
  const realRel = relPath(realRoot, realTarget);
  const realInside = !realRel.startsWith('..') && !path.isAbsolute(realRel);
  if (!lexicalInside && !realInside) return null;
  if (lexicalInside && !realInside) {
    denyErrors.push(
      `[pre-edit:protected-path] ${lexicalRel}: symlink target resolves outside repository root`
    );
    return null;
  }
  return { effectiveLexicalRel: lexicalInside ? lexicalRel : realRel, realTarget, realRel };
}

function checkSingleOperation(op, root, config, state) {
  const { denyErrors, highRiskAskReasons, askReasons } = state;
  const resolved = resolveOperationTarget(op, root, denyErrors);
  if (!resolved) return;
  const { effectiveLexicalRel, realTarget, realRel } = resolved;

  if (isApprovedMarkerCandidate(realTarget) && isApprovedMarkerPath(realTarget, [root])) {
    denyErrors.push(formatApprovedMarkerDeny(effectiveLexicalRel));
    return;
  }
  if (isConfigPathRel(effectiveLexicalRel) || isConfigPathRel(realRel)) {
    checkRatchetConfigEdit(root, op, config, highRiskAskReasons);
    return;
  }

  if (isToolchainConfigFile(effectiveLexicalRel) || isToolchainConfigFile(realRel)) {
    const isRootToolchain = !effectiveLexicalRel.includes('/') || !realRel.includes('/');
    const ignoredFixture =
      !isRootToolchain && (isIgnoredByConfig(effectiveLexicalRel, config.ignore) || isIgnoredByConfig(realRel, config.ignore));
    if (!ignoredFixture) {
      const toolchainRel = isToolchainConfigFile(realRel) ? realRel : effectiveLexicalRel;
      checkToolchainConfigEdit(realTarget, toolchainRel, op, config, highRiskAskReasons);
    }
  }

  if (matchesProtectedPath(effectiveLexicalRel, config.protectedPaths) || matchesProtectedPath(realRel, config.protectedPaths)) {
    denyErrors.push(
      `[pre-edit:protected-path] ${realRel}: matches .ratchet.json protectedPaths — do not edit protected or generated files directly`
    );
    return;
  }
  if (op.isDeleteOnly) return;

  const rel = realRel;
  if (isIgnoredByConfig(rel, config.ignore)) return;

  const ext = path.extname(rel);
  const oldDirectives = op.oldContent ? parseFileDirectives(op.oldContent, ext) : { ignoreFile: false, maxLines: null };
  if (oldDirectives.ignoreFile) return;

  const sizeRoots = config.fileSize?.roots ?? config.roots ?? ['.'];
  const sizeExts = config.fileSize?.extensions ?? config.extensions ?? DEFAULT_SOURCE_EXTS;
  const sizeExclude = config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES;
  const inSizeScope =
    isInRoots(rel, sizeRoots) && (sizeExts.length === 0 || sizeExts.includes(ext)) && !isSizeExemptPath(rel, sizeExclude);

  if (inSizeScope && op.netDelta > 0) {
    const cap = oldDirectives.maxLines ?? config.fileSize?.maxLines?.[rel] ?? defaultCapForFile(rel, config.fileSize);
    if (op.newLineCount > cap) {
      const hintSource = op.projectedContent ?? op.oldContent;
      const parsedHintDirs = op.projectedContent ? parseFileDirectives(op.projectedContent, ext) : oldDirectives;
      const hintDirs = parsedHintDirs.ignoreFile ? { ...parsedHintDirs, ignoreFile: false } : parsedHintDirs;
      const hint = hintSource
        ? suggestFileSplit(rel, hintSource, ext, scanFunctions(hintSource, ext, hintDirs), cap)
        : null;
      denyErrors.push(
        `[pre-edit:file-size] ${rel}: projected ${op.newLineCount} lines > cap ${cap} (+${op.netDelta} lines) — ` +
          `delete or extract cohesive code first before adding more${hint ? `\n    ${hint}` : ''}`
      );
    }
  }

  const inConfigRoots = isInRoots(rel, config.roots ?? ['.']);
  const hasProjected = typeof op.projectedContent === 'string';
  const projectedDirectives = hasProjected ? parseFileDirectives(op.projectedContent, ext) : null;
  const projectedIgnoreFile = projectedDirectives?.ignoreFile ?? false;
  if (hasProjected) {
    checkProjectedFileGuardrails({
      root, rel, ext, oldContent: op.oldContent, projectedContent: op.projectedContent, oldDirectives,
      projectedDirectives, config, inConfigRoots, inSizeScope, sizeExclude, denyErrors, askReasons,
    });
  }
  checkAddedTextHygiene(
    { rel, ext, sizeExclude, checkPlaceholders: !hasProjected, inConfigRoots },
    op.addedLines,
    config,
    {
      denyErrors, askReasons, highRiskAskReasons, oldDirectives, projectedDirectives, projectedIgnoreFile,
      oldContent: op.oldContent, projectedContent: op.projectedContent,
    }
  );
}

function detectPreEditHarness(payload, explicitHarness) {
  if (payload?.tool_name === 'apply_patch' || payload?.tool_name === 'shell' || payload?.tool_name === 'exec_command') {
    return 'codex';
  }
  if (explicitHarness) return String(explicitHarness).trim().toLowerCase();
  if (payload?.toolCall || payload?.hookEventName === 'PreToolUse') return 'antigravity';
  if (payload?.tool_name || payload?.hook_event_name === 'PreToolUse') return 'claude';
  return 'antigravity';
}

function formatPreEditResponse(harness, kind, reason = '', additionalContext = '') {
  if (harness === 'antigravity') {
    if (kind === 'allow') return { stdout: '{"decision":"allow"}\n', stderr: '', exitCode: 0 };
    return { stdout: `${JSON.stringify({ decision: kind, reason })}\n`, stderr: '', exitCode: 0 };
  }
  if (harness === 'claude' || harness === 'codex') {
    if (kind === 'allow') {
      if (harness === 'claude' && additionalContext) {
        return {
          stdout: `${JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              additionalContext,
            },
          })}\n`,
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    const decision = kind === 'ask' && harness === 'codex' ? 'allow' : kind;
    if (decision === 'allow') return { stdout: '', stderr: '', exitCode: 0 };
    return {
      stdout: `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: reason,
        },
      })}\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  if (kind === 'deny') return { stdout: `${JSON.stringify({ decision: 'deny', reason })}\n`, stderr: '', exitCode: 0 };
  return { stdout: '{"decision":"allow"}\n', stderr: '', exitCode: 0 };
}

function collectImpactContext(impactCandidates, sessionId) {
  if (!impactCandidates || impactCandidates.length === 0) return { text: '', roots: [], entries: [] };
  const dedupScope = sessionId || 'pre-edit-impact-default';
  const seen = new Set();
  const briefs = [];
  const roots = [];
  const entries = [];
  for (const { root, rel, config } of impactCandidates) {
    if (briefs.length >= MAX_IMPACT_BRIEF_FILES) break;
    const pairKey = `${root}\0${rel}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    let brief = null;
    try {
      brief = lookupPreEditImpactBrief(root, rel, config);
    } catch {
      continue;
    }
    if (!brief?.briefText || !brief.key) continue;
    if (hasSessionReminderKey(root, dedupScope, brief.key)) continue;
    briefs.push(brief.briefText);
    entries.push({ root, key: brief.key });
    if (!roots.includes(root)) roots.push(root);
  }
  if (briefs.length === 0) return { text: '', roots: [], entries: [] };
  const combined = briefs.join('\n\n');
  const text = combined.length <= MAX_IMPACT_CONTEXT_CHARS
    ? combined
    : `${combined.slice(0, MAX_IMPACT_CONTEXT_CHARS - 3)}...`;
  return { text, roots, entries };
}

function recordPreEditStatsByRoot(eventsByRoot, kind, durationMs, askMetaByRoot = null) {
  for (const [root, errors] of eventsByRoot) {
    if (errors.length === 0) continue;
    const askMeta = kind === 'ask' && askMetaByRoot ? (askMetaByRoot.get(root) ?? []) : undefined;
    recordRunStats(root, {
      source: 'pre-edit', blocked: kind === 'deny', asked: kind === 'ask', errors, durationMs,
      ...(askMeta && askMeta.length > 0 ? { askMeta } : {}),
    });
  }
}

function appendAskMetaForOp(askMetaByRoot, root, op, newAsks) {
  if (newAsks.length === 0) return;
  appendRootItems(askMetaByRoot, root, [buildAskMetaItem({
    root, absPath: op.absPath, oldContent: op.oldContent,
    projectedContent: op.projectedContent, addedLines: op.addedLines, reasons: newAsks,
  })]);
}

function recordAllowedPreEditStats(touchedByRoot, durationMs) {
  for (const [root, absPaths] of touchedByRoot) {
    const touchedFiles = [...new Set(absPaths.map(p => relPath(root, p)).filter(r => r && !r.startsWith('..')))];
    recordRunStats(root, { source: 'pre-edit', blocked: false, touchedFiles, durationMs });
  }
}

function loadCachedConfig(root, cfgCache) {
  if (cfgCache.has(root)) return cfgCache.get(root);
  let entry;
  try {
    entry = { config: readValidatedConfig(path.join(root, CONFIG_NAME)), error: null };
  } catch (err) {
    entry = { config: null, error: err?.message ?? 'invalid config' };
  }
  cfgCache.set(root, entry);
  return entry;
}

function isRatchetConfigOp(op, root) {
  if (isConfigPathRel(relPath(root, op.absPath))) return true;
  const realRel = relPath(resolveRealPathWithFallback(root), resolveRealPathWithFallback(op.absPath));
  return isConfigPathRel(realRel);
}

function noteInvalidConfigForOp(op, root, error, invalidConfigRoots) {
  if (isRatchetConfigOp(op, root) || invalidConfigRoots.has(root)) return;
  invalidConfigRoots.set(root, error);
}

function flushInvalidConfigWarnings(invalidConfigRoots, elapsedMs) {
  const warnings = [];
  for (const [root, errMsg] of invalidConfigRoots) {
    recordRunStats(root, { source: 'pre-edit', skipped: true, skipReason: 'invalid-config', durationMs: elapsedMs() });
    warnings.push(
      `[code-ratchet] warning: invalid ${CONFIG_NAME} in ${path.basename(root)} (${errMsg}) — ` +
        'pre-edit guardrails skipped until config is fixed'
    );
  }
  return warnings;
}

function appendRootItems(map, root, slice) {
  if (slice.length === 0) return;
  map.set(root, [...(map.get(root) ?? []), ...slice]);
}

function recordPreEditTouches(touchedByRoot, sessionId, homeDir) {
  if (!sessionId) return;
  for (const [root, absPaths] of touchedByRoot) {
    recordSessionTouch(root, sessionId, absPaths);
    recordStopSessionTouch(root, sessionId, absPaths, { homeDir });
  }
}

function resolvePayloadCwd(payload, fallbackCwd = process.cwd()) {
  const candidates = [payload?.cwd, payload?.workspacePaths?.[0], payload?.workspace_roots?.[0], fallbackCwd];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  return process.cwd();
}

function extractShellCommitCall(payload, fallbackCwd = process.cwd()) {
  if (!payload || typeof payload !== 'object') return null;
  const cwd = resolvePayloadCwd(payload, fallbackCwd);
  const toolName = payload.toolCall?.name ?? payload.tool_name ?? payload.tool ?? '';
  if (!SHELL_TOOLS.has(toolName)) return null;
  const args = payload.toolCall?.args ?? payload.tool_input ?? payload.arguments ?? payload.args ?? {};
  const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? '';
  const command = Array.isArray(raw) ? raw.join(' ') : (typeof raw === 'string' ? raw : '');
  if (!command) return null;
  return { command, cwd };
}

function handlePolicyCommitAskDecision(commitGate, harness, payload, options, elapsedMs) {
  const nonInteractive = isNonInteractivePreEdit(payload, options.env);
  const canAsk = (harness === 'claude' || harness === 'antigravity') && !nonInteractive;
  let ticketOk = true;
  if (canAsk && commitGate.policyCommitAsk?.hasPreCommitHook) {
    ticketOk = Boolean(
      commitGate.root &&
      recordPolicyCommitAskTicket(commitGate.root, commitGate.policyCommitAsk.ratchetSha, {
        homeDir: options.homeDir,
      })
    );
  }
  if (canAsk && ticketOk) {
    if (commitGate.root) {
      recordRunStats(commitGate.root, {
        source: 'pre-edit', durationKind: 'shell-commit', asked: true, errors: commitGate.reasons, durationMs: elapsedMs(),
      });
    }
    const reason =
      `[code-ratchet] Human confirmation required to commit ${CONFIG_NAME} policy change(s):\n` +
      commitGate.reasons.map(e => `- ${e}`).join('\n');
    return formatPreEditResponse(harness, 'ask', reason);
  }
  if (commitGate.root) {
    recordRunStats(commitGate.root, {
      source: 'pre-edit', durationKind: 'shell-commit', blocked: true, errors: commitGate.reasons, durationMs: elapsedMs(),
    });
  }
  const modeNote = nonInteractive
    ? ' (auto/non-interactive mode fail-closed)'
    : canAsk && !ticketOk
      ? ' (pre-commit ticket handoff unavailable)'
      : '';
  const reason =
    `[code-ratchet] Commit gate blocked ${commitGate.reasons.length} issue(s)${modeNote}:\n` +
    commitGate.reasons.map(e => `- ${e}`).join('\n');
  return formatPreEditResponse(harness, 'deny', reason);
}

function handleShellCommitGate(shellCall, harness, payload, options, elapsedMs) {
  const commitGate = evaluatePreCommitCommand(shellCall.command, shellCall.cwd, {
    runCheckFn: options.runCheckFn,
    sessionId: extractSessionId(payload),
    env: options.env,
    homeDir: options.homeDir,
  });
  if (commitGate.invalidConfig && commitGate.root) {
    recordRunStats(commitGate.root, {
      source: 'pre-edit', durationKind: 'shell-commit', skipped: true, skipReason: 'invalid-config', durationMs: elapsedMs(),
    });
    const allow = formatPreEditResponse(harness, 'allow');
    const msg =
      `[code-ratchet] warning: invalid ${CONFIG_NAME} in ${path.basename(commitGate.root)} ` +
      `(${commitGate.invalidConfig}) — commit gate skipped until config is fixed`;
    return { ...allow, stderr: `${allow.stderr ?? ''}${msg}\n` };
  }
  if (commitGate.decision === 'ask' && commitGate.reasons.length > 0) {
    return handlePolicyCommitAskDecision(commitGate, harness, payload, options, elapsedMs);
  }
  if (commitGate.decision === 'deny' && commitGate.reasons.length > 0) {
    if (commitGate.root) {
      recordRunStats(commitGate.root, {
        source: 'pre-edit', durationKind: 'shell-commit', blocked: true, errors: commitGate.reasons, durationMs: elapsedMs(),
      });
    }
    const reason = `[code-ratchet] Commit gate blocked ${commitGate.reasons.length} issue(s):\n${commitGate.reasons.map(e => `- ${e}`).join('\n')}`;
    return formatPreEditResponse(harness, 'deny', reason);
  }
  if (commitGate.decision === 'deny' && commitGate.hardCutoverReminder) {
    if (commitGate.root) {
      recordRunStats(commitGate.root, {
        source: 'pre-edit',
        durationKind: 'shell-commit',
        blocked: false,
        touchedFiles: commitGate.stagedFiles ?? [],
        durationMs: elapsedMs(),
      });
    }
    const denyParts = [];
    const warnParts = [];
    for (const rem of [
      commitGate.hardCutoverReminder,
      commitGate.verifySkillReminder,
      commitGate.testSyncReminder,
    ]) {
      if (!rem) continue;
      if (rem.downgraded) warnParts.push(rem.message);
      else denyParts.push(rem.message);
    }
    const denied = formatPreEditResponse(harness, 'deny', denyParts.join('\n'));
    return warnParts.length > 0 ? { ...denied, stderr: `${denied.stderr ?? ''}${warnParts.join('\n')}\n` } : denied;
  }
  if (commitGate.root) {
    recordRunStats(commitGate.root, {
      source: 'pre-edit',
      durationKind: 'shell-commit',
      blocked: false,
      touchedFiles: commitGate.stagedFiles ?? [],
      durationMs: elapsedMs(),
    });
  }
  const allow = formatPreEditResponse(harness, 'allow');
  const warnParts = [];
  if (commitGate.reasons.length > 0) {
    warnParts.push(`[code-ratchet] Commit gate warning(s):\n${commitGate.reasons.map(e => `- ${e}`).join('\n')}`);
  }
  if (commitGate.hardCutoverReminder) warnParts.push(commitGate.hardCutoverReminder.message);
  if (commitGate.verifySkillReminder) warnParts.push(commitGate.verifySkillReminder.message);
  if (commitGate.testSyncReminder) warnParts.push(commitGate.testSyncReminder.message);
  return warnParts.length > 0 ? { ...allow, stderr: `${allow.stderr ?? ''}${warnParts.join('\n')}\n` } : allow;
}

function recordAllowedOpTouch(op, root, config, harness, touchedByRoot, impactCandidates) {
  const realRel = relPath(resolveRealPathWithFallback(root), resolveRealPathWithFallback(op.absPath));
  const realInside = Boolean(realRel && !realRel.startsWith('..') && !path.isAbsolute(realRel));
  const touchPath = realInside ? path.join(root, realRel) : op.absPath;
  appendRootItems(touchedByRoot, root, [touchPath]);
  const wantsImpact = harness === 'claude' || harness === 'antigravity';
  if (wantsImpact && !op.isDeleteOnly && !isRatchetConfigOp(op, root) && realInside && !isIgnoredByConfig(realRel, config.ignore)) {
    impactCandidates.push({ root, rel: realRel, config });
  }
}

function classifyOperationEscalations(opState, harness, nonInteractive) {
  const { denyErrors, askReasons, highRiskAskReasons, prevAsk, prevHigh } = opState;
  let upgraded = false;
  const newHigh = highRiskAskReasons.slice(prevHigh);
  if (newHigh.length > 0) {
    if (harness === 'codex' || nonInteractive) {
      denyErrors.push(...newHigh);
      if (nonInteractive) upgraded = true;
    } else {
      askReasons.push(...newHigh);
    }
  }
  if (nonInteractive && askReasons.length > prevAsk) {
    denyErrors.push(...askReasons.splice(prevAsk));
    upgraded = true;
  }
  return upgraded;
}

function formatPreEditDenyReason(denyErrors, upgradedAskToDeny) {
  const header = upgradedAskToDeny
    ? `[code-ratchet] Pre-edit gate blocked ${denyErrors.length} issue(s) (auto/non-interactive mode fail-closed):`
    : `[code-ratchet] Pre-edit gate blocked ${denyErrors.length} issue(s):`;
  const footer = upgradedAskToDeny
    ? '\nBypassing guardrails, relaxing configs, or skipping tests is blocked in auto/non-interactive mode. ' +
      "Fix the root cause instead, or have a human review and run 'code-ratchet approve'."
    : '';
  return `${header}\n${denyErrors.map(e => `- ${e}`).join('\n')}${footer}`;
}

export function evaluatePreEditResult(rawStdin, options = {}) {
  const startMs = typeof options.startMs === 'number' ? options.startMs : performance.now();
  const elapsedMs = () => Math.max(0, Math.round(performance.now() - startMs));
  let payload = {};
  const trimmed = (rawStdin ?? '').trim();
  if (trimmed) {
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return formatPreEditResponse(detectPreEditHarness({}, options.harness), 'allow');
    }
  }
  const harness = detectPreEditHarness(payload, options.harness);
  const fallbackCwd = options.cwd ?? process.cwd();
  const payloadCwd = resolvePayloadCwd(payload, fallbackCwd);
  const shellCall = extractShellCommitCall(payload, fallbackCwd);
  if (shellCall) return handleShellCommitGate(shellCall, harness, payload, options, elapsedMs);
  const ops = extractPreEditOperations(payload, fallbackCwd);
  if (ops.length === 0) return formatPreEditResponse(harness, 'allow');

  const nonInteractive = isNonInteractivePreEdit(payload, options.env);
  let upgradedAskToDeny = false;
  const cfgCache = new Map();
  const denyErrors = [];
  const askReasons = [];
  const highRiskAskReasons = [];
  const denyByRoot = new Map();
  const askByRoot = new Map();
  const askMetaByRoot = new Map();
  const touchedByRoot = new Map();
  const invalidConfigRoots = new Map();
  const impactCandidates = [];
  const askFallsThroughToAllow = harness !== 'antigravity' && harness !== 'claude';
  for (const op of ops) {
    if (blockDirectApprovedMarkerOp(op, payloadCwd, fallbackCwd, denyErrors, denyByRoot)) continue;
    const root = findRatchetRootForFile(op.absPath);
    if (!root) continue;
    const { config, error: cfgErr } = loadCachedConfig(root, cfgCache);
    if (!config) {
      noteInvalidConfigForOp(op, root, cfgErr, invalidConfigRoots);
      continue;
    }
    const prevDeny = denyErrors.length;
    const prevAsk = askReasons.length;
    const prevHigh = highRiskAskReasons.length;
    checkSingleOperation(op, root, config, { denyErrors, askReasons, highRiskAskReasons });
    if (classifyOperationEscalations({ denyErrors, askReasons, highRiskAskReasons, prevAsk, prevHigh }, harness, nonInteractive)) {
      upgradedAskToDeny = true;
    }
    appendRootItems(denyByRoot, root, denyErrors.slice(prevDeny));
    const newAsks = askReasons.slice(prevAsk);
    appendRootItems(askByRoot, root, newAsks);
    appendAskMetaForOp(askMetaByRoot, root, op, newAsks);
    if (denyErrors.length === prevDeny && (askReasons.length === prevAsk || askFallsThroughToAllow)) {
      recordAllowedOpTouch(op, root, config, harness, touchedByRoot, impactCandidates);
    }
  }

  if (denyErrors.length > 0) {
    recordPreEditStatsByRoot(denyByRoot, 'deny', elapsedMs());
    return formatPreEditResponse(harness, 'deny', formatPreEditDenyReason(denyErrors, upgradedAskToDeny));
  }
  if (askReasons.length > 0) {
    if (harness === 'antigravity' || harness === 'claude') {
      recordPreEditStatsByRoot(askByRoot, 'ask', elapsedMs(), askMetaByRoot);
      const reason = `[code-ratchet] Human confirmation required:\n${askReasons.map(r => `- ${r}`).join('\n')}`;
      return formatPreEditResponse(harness, 'ask', reason);
    }
  }
  const sessionId = extractSessionId(payload);
  recordPreEditTouches(touchedByRoot, sessionId, options.homeDir);
  recordAllowedPreEditStats(touchedByRoot, elapsedMs());
  const impact = (harness === 'claude' || harness === 'antigravity')
    ? collectImpactContext(impactCandidates, sessionId)
    : { text: '', roots: [], entries: [] };
  if (impact.text) {
    const delivered = harness === 'claude'
      ? true
      : enqueuePreInvocationBrief(payload, impact.roots, impact.text);
    if (delivered) {
      const dedupScope = sessionId || 'pre-edit-impact-default';
      for (const { root, key } of impact.entries) {
        recordSessionReminderKey(root, dedupScope, key);
      }
    }
  }
  const additionalContext = harness === 'claude' ? impact.text : '';
  const invalidWarnings = flushInvalidConfigWarnings(invalidConfigRoots, elapsedMs);
  const allow = formatPreEditResponse(harness, 'allow', '', additionalContext);
  return invalidWarnings.length > 0 ? { ...allow, stderr: `${allow.stderr ?? ''}${invalidWarnings.join('\n')}\n` } : allow;
}

export async function runPreEditCliFast(explicitHarness, options = {}) {
  const startMs = typeof options.startMs === 'number' ? options.startMs : performance.now();
  const stdinRes = readStdinBounded();
  if (stdinRes.oversized) {
    const fallback = formatPreEditResponse(detectPreEditHarness({}, explicitHarness), 'allow');
    if (fallback.stdout) process.stdout.write(fallback.stdout);
    return;
  }
  const raw = stdinRes.text;
  let parsed = null;
  try {
    let runCheckFn;
    const trimmed = raw.trim();
    if (trimmed) {
      parsed = JSON.parse(trimmed);
      if (extractShellCommitCall(parsed)) {
        ({ runCheck: runCheckFn } = await import('../core.mjs'));
      }
    }
    const res = evaluatePreEditResult(raw, { harness: explicitHarness, runCheckFn, startMs });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  } catch (err) {
    const harness = detectPreEditHarness(parsed ?? {}, explicitHarness);
    const fallback = formatPreEditResponse(harness, 'allow');
    if (fallback.stdout) process.stdout.write(fallback.stdout);
    const cwd = parsed?.cwd ?? parsed?.workspacePaths?.[0] ?? parsed?.workspace_roots?.[0] ?? null;
    const errRoot = typeof cwd === 'string' && cwd ? findRatchetRootForFile(path.join(path.resolve(cwd), '_')) : null;
    recordInternalError(errRoot, { source: 'pre-edit', harness, error: err });
  }
}
