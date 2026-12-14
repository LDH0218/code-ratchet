import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CONFIG_NAME, readValidatedConfig } from './config-io.mjs';
import { evaluatePreCommitCommand } from './commit-guard.mjs';
import { parseFileDirectives } from './contracts.mjs';
import { DEFAULT_SOURCE_EXTS, relPath, runCheck } from './core.mjs';
import { scanFunctions } from './scanner.mjs';
import { checkProjectedFileGuardrails } from './pre-edit-checks.mjs';
import {
  defaultCapForFile, DEFAULT_SIZE_EXCLUDES, isInRoots, isSizeExemptPath, isTestFilePath, matchesPathPattern,
  placeholderSizeExcludes, resolvePlaceholderRoots,
} from './rules.mjs';
import { evaluateAddedTextHardcoding } from './hardcoding.mjs';
import { scanPlaceholdersInFile } from './slop.mjs';
import { extractSessionId, recordSessionTouch } from './sessions.mjs';
import { recordRunStats } from './stats.mjs';
import { suggestFileSplit } from './surgery.mjs';
import {
  evaluateTestIntegrityDelta, isTestIntegrityTarget, resolveTestIntegrityConfig, scanTestIntegrityInFile,
} from './test-integrity.mjs';

const PRE_EDIT_DELTA_BUFFER = 5;

const EDIT_TOOLS = new Set([
  'Edit', 'Write', 'MultiEdit', 'apply_patch',
  'edit_file', 'write_file', 'call_mcp_tool', 'edit', 'write',
]);
const SHELL_TOOLS = new Set(['run_command', 'Bash', 'shell', 'exec_command']);

function countLines(text) {
  if (!text) return 0;
  return text.split('\n').length;
}

function diffAddedLines(oldStr, newStr) {
  if (!newStr) return [];
  const freq = new Map();
  if (oldStr) {
    for (const line of oldStr.split('\n')) {
      freq.set(line, (freq.get(line) ?? 0) + 1);
    }
  }
  const added = [];
  for (const line of newStr.split('\n')) {
    const count = freq.get(line) ?? 0;
    if (count > 0) freq.set(line, count - 1);
    else added.push(line);
  }
  return added;
}

function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 1;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return Math.max(1, count);
}

function readExistingSafe(absPath) {
  try {
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

function resolveFilePath(rawPath, cwd) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
}

function applyHunkStrings(oldContent, hunks, defaultReplaceAll) {
  let text = oldContent;
  for (const h of hunks) {
    const oldStr = String(h.oldStr ?? '');
    const newStr = String(h.newStr ?? '');
    if (text === null) return null;
    if (!oldStr) {
      text = newStr;
      continue;
    }
    const replaceAll = Boolean(h.replaceAll ?? defaultReplaceAll);
    if (!text.includes(oldStr)) return null;
    if (replaceAll) {
      text = text.split(oldStr).join(newStr);
    } else {
      const idx = text.indexOf(oldStr);
      text = text.slice(0, idx) + newStr + text.slice(idx + oldStr.length);
    }
  }
  return text;
}

function buildHunkOp(absPath, hunks, defaultReplaceAll) {
  const oldContent = readExistingSafe(absPath);
  const currentLines = countLines(oldContent);
  let netDelta = 0;
  const addedLines = [];
  for (const h of hunks) {
    const oldStr = String(h.oldStr ?? '');
    const newStr = String(h.newStr ?? '');
    const mult = (h.replaceAll ?? defaultReplaceAll) && oldContent && oldStr ? countOccurrences(oldContent, oldStr) : 1;
    netDelta += mult * (countLines(newStr) - countLines(oldStr));
    addedLines.push(...diffAddedLines(oldStr, newStr));
  }
  const projectedContent = applyHunkStrings(oldContent, hunks, defaultReplaceAll);
  const newLineCount = projectedContent !== null ? countLines(projectedContent) : currentLines + netDelta;
  const exactDelta = projectedContent !== null ? newLineCount - currentLines : netDelta;
  return {
    absPath, oldContent, projectedContent, currentLines, netDelta: exactDelta,
    newLineCount, isFullWrite: false, addedLines,
  };
}

function buildWriteOp(absPath, content, append = false) {
  const oldContent = readExistingSafe(absPath);
  const currentLines = countLines(oldContent);
  const newStr = String(content ?? '');
  if (append) {
    const delta = countLines(newStr);
    const projectedContent = oldContent !== null
      ? (oldContent.endsWith('\n') || !oldContent ? `${oldContent}${newStr}` : `${oldContent}\n${newStr}`)
      : newStr;
    return {
      absPath, oldContent, projectedContent, currentLines, netDelta: delta,
      newLineCount: currentLines + delta, isFullWrite: false, addedLines: newStr ? newStr.split('\n') : [],
    };
  }
  const newLineCount = countLines(newStr);
  return {
    absPath, oldContent, projectedContent: newStr, currentLines, netDelta: newLineCount - currentLines,
    newLineCount, isFullWrite: true, addedLines: diffAddedLines(oldContent ?? '', newStr),
  };
}

function flushCodexPatchEntry(cur, ops) {
  if (!cur) return;
  if (cur.mode === 'add') {
    const n = cur.addedLines.length;
    ops.push({
      absPath: cur.absPath, oldContent: null, projectedContent: cur.addedLines.join('\n'), currentLines: 0,
      netDelta: n, newLineCount: n, isFullWrite: true, addedLines: cur.addedLines,
    });
    return;
  }
  if (cur.mode !== 'update') return;
  const oldContent = readExistingSafe(cur.absPath);
  const currentLines = countLines(oldContent);
  const netDelta = cur.added - cur.removed;
  ops.push({
    absPath: cur.absPath, oldContent, projectedContent: null, currentLines, netDelta,
    newLineCount: currentLines + netDelta, isFullWrite: false, addedLines: cur.addedLines,
  });
}

function handleCodexHeader(line, cur, ops, cwd) {
  if (line.startsWith('*** Add File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(14).trim(), cwd);
    return { matched: true, cur: absPath ? { mode: 'add', absPath, added: 0, removed: 0, addedLines: [] } : null };
  }
  if (line.startsWith('*** Update File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(17).trim(), cwd);
    return { matched: true, cur: absPath ? { mode: 'update', absPath, added: 0, removed: 0, addedLines: [] } : null };
  }
  if (line.startsWith('*** Delete File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(17).trim(), cwd);
    if (absPath) ops.push({ absPath, oldContent: null, currentLines: 0, netDelta: 0, newLineCount: 0, isFullWrite: false, addedLines: [] });
    return { matched: true, cur: null };
  }
  if (line.startsWith('*** End Patch')) {
    flushCodexPatchEntry(cur, ops);
    return { matched: true, cur: null };
  }
  return { matched: false, cur };
}

function parseCodexPatch(patchText, cwd) {
  if (typeof patchText !== 'string' || !patchText.includes('*** ')) return [];
  const ops = [];
  let cur = null;
  for (const line of patchText.split('\n')) {
    if (line.startsWith('*** ')) {
      const hdr = handleCodexHeader(line, cur, ops, cwd);
      if (hdr.matched) {
        cur = hdr.cur;
        continue;
      }
    }
    if (!cur) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cur.added++;
      cur.addedLines.push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      cur.removed++;
    }
  }
  flushCodexPatchEntry(cur, ops);
  return ops;
}

function extractApplyEditsMcpOps(mcpArgs, fallbackCwd) {
  const baseCwd = typeof mcpArgs?.cwd === 'string' && mcpArgs.cwd ? mcpArgs.cwd : fallbackCwd;
  const ops = [];
  for (const item of Array.isArray(mcpArgs?.edits) ? mcpArgs.edits : []) {
    const abs = resolveFilePath(item?.path, baseCwd);
    if (!abs) continue;
    if (typeof item.create === 'string') {
      ops.push(buildWriteOp(abs, item.create, false));
      continue;
    }
    if (!Array.isArray(item.hunks) || item.hunks.length === 0) continue;
    const hunks = item.hunks.map(h => ({ oldStr: h.target, newStr: h.replacement, replaceAll: Boolean(h.replaceAll) }));
    ops.push(buildHunkOp(abs, hunks, false));
  }
  return ops;
}

function extractAntigravityOps(toolCall, cwd) {
  const name = toolCall?.name;
  const args = toolCall?.args ?? {};
  if (name === 'write_file') {
    const abs = resolveFilePath(args.Path, cwd);
    return abs ? [buildWriteOp(abs, args.Content, Boolean(args.Append))] : [];
  }
  if (name === 'edit_file') {
    const abs = resolveFilePath(args.Path, cwd);
    if (!abs) return [];
    const rawEdits = Array.isArray(args.Edits) && args.Edits.length > 0
      ? args.Edits.map(e => ({ oldStr: e.Target, newStr: e.Replacement }))
      : [{ oldStr: args.Target, newStr: args.Replacement }];
    return [buildHunkOp(abs, rawEdits, true)];
  }
  if (name === 'call_mcp_tool' && args.ToolName === 'apply_edits') {
    return extractApplyEditsMcpOps(args.Arguments, cwd);
  }
  return [];
}

function extractClaudeOrCodexOps(toolName, toolInput, cwd) {
  const inp = toolInput ?? {};
  if (toolName === 'apply_patch') {
    return parseCodexPatch(inp.command ?? inp.patch ?? inp.input ?? '', cwd);
  }
  const abs = resolveFilePath(inp.file_path ?? inp.filePath ?? inp.path, cwd);
  if (!abs) return [];
  if (toolName === 'Write' || toolName === 'write') {
    return [buildWriteOp(abs, inp.content, false)];
  }
  if (toolName === 'Edit' || toolName === 'edit') {
    const hunk = {
      oldStr: inp.old_string ?? inp.oldString,
      newStr: inp.new_string ?? inp.newString,
      replaceAll: Boolean(inp.replace_all ?? inp.replaceAll),
    };
    return [buildHunkOp(abs, [hunk], false)];
  }
  if (toolName === 'MultiEdit' && Array.isArray(inp.edits)) {
    const hunks = inp.edits.map(e => ({ oldStr: e.old_string, newStr: e.new_string, replaceAll: Boolean(e.replace_all) }));
    return [buildHunkOp(abs, hunks, false)];
  }
  return [];
}

function extractPreEditOperations(payload, fallbackCwd = process.cwd()) {
  if (!payload || typeof payload !== 'object') return [];
  const cwd = payload.cwd ?? payload.workspacePaths?.[0] ?? payload.workspace_roots?.[0] ?? fallbackCwd;
  if (payload.toolCall && typeof payload.toolCall === 'object') {
    return extractAntigravityOps(payload.toolCall, cwd);
  }
  const toolName = payload.tool_name ?? payload.tool ?? '';
  if (!EDIT_TOOLS.has(toolName)) return [];
  return extractClaudeOrCodexOps(toolName, payload.tool_input ?? payload.arguments ?? payload.args, cwd);
}

function findRatchetRootForFile(absFilePath) {
  let dir = path.dirname(absFilePath);
  while (true) {
    if (fs.existsSync(path.join(dir, CONFIG_NAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isIgnoredByConfig(rel, ignorePaths = []) {
  return ignorePaths.some(p => (p.includes('*') ? matchesPathPattern(rel, p) : rel === p.replace(/\/$/, '') || rel.startsWith(`${p.replace(/\/$/, '')}/`)));
}

function checkAddedTextHygiene(target, addedLines, config, denyErrors, askReasons) {
  if (addedLines.length === 0) return;
  const { rel, ext, sizeExclude, checkPlaceholders } = target;
  const addedText = addedLines.join('\n');
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const inPlaceholderScope =
    checkPlaceholders &&
    config.placeholder?.enabled !== false &&
    isInRoots(rel, resolvePlaceholderRoots(config)) &&
    (configExts.length === 0 || configExts.includes(ext)) &&
    !isSizeExemptPath(rel, placeholderSizeExcludes(sizeExclude)) &&
    !(config.placeholder?.exclude ?? []).some(ex => matchesPathPattern(rel, ex));

  if (inPlaceholderScope) {
    const hits = scanPlaceholdersInFile(addedText, ext, scanFunctions(addedText, ext));
    if (hits.length > 0) {
      const preview = hits.slice(0, 3).map(h => `[${h.kind}] ${h.detail}`).join('; ');
      denyErrors.push(
        `[pre-edit:placeholder] ${rel}: ${hits.length} placeholder/stub in new code (${preview}) — ` +
          'write real implementation instead of lazy omissions or TODO stubs'
      );
    }
  }

  if (checkPlaceholders) {
    const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
    if (isTestIntegrityTarget(rel, ext, config, tiCfg)) {
      const { hits } = scanTestIntegrityInFile(addedText, ext, null, null, {
        config: { ...tiCfg, emptyTest: 'off', noAssertWarn: false },
        isTestFile: isTestFilePath(rel) || ext === '.rs',
      });
      if (hits.length > 0) {
        evaluateTestIntegrityDelta({
          hits, oldHits: [], baselineCount: 0, tiCfg, rel, denyErrors, askReasons,
        });
      }
    }
    evaluateAddedTextHardcoding({ rel, ext, addedText, config, denyErrors });
  }

  if (config.antiGaming?.enabled !== false && addedText.includes('ratchet-')) {
    const addedDirs = parseFileDirectives(addedText);
    if (addedDirs.total > 0) {
      askReasons.push(
        `[pre-edit:anti-gaming] ${rel}: adding ${addedDirs.total} 'ratchet-*' exemption directive(s) — ` +
          "confirm human approval (and run 'code-ratchet approve' after)"
      );
    }
  }
}

function checkSingleOperation(op, root, config, denyErrors, askReasons) {
  const rel = relPath(root, op.absPath);
  if (rel.startsWith('..')) return;
  if (rel === CONFIG_NAME) {
    if (config.antiGaming?.enabled !== false) {
      askReasons.push(
        `[pre-edit:anti-gaming] ${CONFIG_NAME}: direct edit to ratchet config — ` +
          "confirm human approval (use 'code-ratchet check' or 'code-ratchet approve' instead of hand-editing baselines)"
      );
    }
    return;
  }

  if (Array.isArray(config.protectedPaths) && config.protectedPaths.some(p => matchesPathPattern(rel, p))) {
    denyErrors.push(
      `[pre-edit:protected-path] ${rel}: matches .ratchet.json protectedPaths — do not edit protected or generated files directly`
    );
    return;
  }

  if (isIgnoredByConfig(rel, config.ignore)) return;

  const oldDirectives = op.oldContent ? parseFileDirectives(op.oldContent) : { ignoreFile: false, maxLines: null };
  if (oldDirectives.ignoreFile) return;

  const ext = path.extname(rel);
  const sizeRoots = config.fileSize?.roots ?? config.roots ?? ['.'];
  const sizeExts = config.fileSize?.extensions ?? config.extensions ?? DEFAULT_SOURCE_EXTS;
  const sizeExclude = config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES;
  const inSizeScope =
    isInRoots(rel, sizeRoots) && (sizeExts.length === 0 || sizeExts.includes(ext)) && !isSizeExemptPath(rel, sizeExclude);

  if (inSizeScope && op.netDelta > PRE_EDIT_DELTA_BUFFER) {
    const cap = oldDirectives.maxLines ?? config.fileSize?.maxLines?.[rel] ?? defaultCapForFile(rel, config.fileSize);
    if (op.newLineCount > cap) {
      const hintSource = op.projectedContent ?? op.oldContent;
      const hintDirectives = op.projectedContent ? parseFileDirectives(op.projectedContent) : oldDirectives;
      const hint = hintSource
        ? suggestFileSplit(rel, hintSource, ext, scanFunctions(hintSource, ext, hintDirectives), cap)
        : null;
      denyErrors.push(
        `[pre-edit:file-size] ${rel}: projected ${op.newLineCount} lines > cap ${cap} (+${op.netDelta} lines) — ` +
          `delete or extract cohesive code first before adding more${hint ? `\n    ${hint}` : ''}`
      );
    }
  }

  const hasProjected = typeof op.projectedContent === 'string';
  if (hasProjected) {
    checkProjectedFileGuardrails({
      rel, ext, oldContent: op.oldContent, projectedContent: op.projectedContent, oldDirectives,
      config, inConfigRoots: isInRoots(rel, config.roots ?? ['.']), sizeExclude, denyErrors, askReasons,
    });
  }
  checkAddedTextHygiene({ rel, ext, sizeExclude, checkPlaceholders: !hasProjected }, op.addedLines, config, denyErrors, askReasons);
}

function detectPreEditHarness(payload, explicitHarness) {
  if (payload?.tool_name === 'apply_patch') return 'codex';
  if (explicitHarness) return String(explicitHarness).trim().toLowerCase();
  if (payload?.toolCall || payload?.hookEventName === 'PreToolUse') return 'antigravity';
  if (payload?.tool_name || payload?.hook_event_name === 'PreToolUse') return 'claude';
  return 'antigravity';
}

function formatPreEditResponse(harness, kind, reason = '') {
  if (harness === 'antigravity') {
    if (kind === 'allow') return { stdout: '{"decision":"allow"}\n', stderr: '', exitCode: 0 };
    return { stdout: `${JSON.stringify({ decision: kind, reason })}\n`, stderr: '', exitCode: 0 };
  }
  if (harness === 'claude' || harness === 'codex') {
    if (kind === 'allow') return { stdout: '', stderr: '', exitCode: 0 };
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

function recordPreEditStatsByRoot(eventsByRoot, kind) {
  for (const [root, errors] of eventsByRoot) {
    if (errors.length === 0) continue;
    recordRunStats(root, {
      source: 'pre-edit',
      blocked: kind === 'deny',
      asked: kind === 'ask',
      errors,
    });
  }
}

function loadCachedConfig(root, cfgCache) {
  if (cfgCache.has(root)) return cfgCache.get(root);
  let config = null;
  try {
    config = readValidatedConfig(path.join(root, CONFIG_NAME));
  } catch {
    config = null;
  }
  cfgCache.set(root, config);
  return config;
}

function appendRootItems(map, root, slice) {
  if (slice.length === 0) return;
  map.set(root, [...(map.get(root) ?? []), ...slice]);
}

function recordPreEditTouches(touchedByRoot, sessionId) {
  if (!sessionId) return;
  for (const [root, absPaths] of touchedByRoot) {
    recordSessionTouch(root, sessionId, absPaths);
  }
}

function extractShellCommitCall(payload, fallbackCwd = process.cwd()) {
  if (!payload || typeof payload !== 'object') return null;
  const cwd = payload.cwd ?? payload.workspacePaths?.[0] ?? payload.workspace_roots?.[0] ?? fallbackCwd;
  const toolName = payload.toolCall?.name ?? payload.tool_name ?? payload.tool ?? '';
  if (!SHELL_TOOLS.has(toolName)) return null;
  const args = payload.toolCall?.args ?? payload.tool_input ?? payload.arguments ?? payload.args ?? {};
  const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? '';
  const command = Array.isArray(raw) ? raw.join(' ') : (typeof raw === 'string' ? raw : '');
  if (!command) return null;
  return { command, cwd };
}

export function evaluatePreEditResult(rawStdin, options = {}) {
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
  const shellCall = extractShellCommitCall(payload, options.cwd ?? process.cwd());
  if (shellCall) {
    const commitGate = evaluatePreCommitCommand(shellCall.command, shellCall.cwd, { runCheckFn: runCheck });
    if (commitGate.decision === 'deny' && commitGate.reasons.length > 0) {
      if (commitGate.root) {
        recordRunStats(commitGate.root, { source: 'pre-edit', blocked: true, errors: commitGate.reasons });
      }
      const reason = `[code-ratchet] Commit gate blocked ${commitGate.reasons.length} issue(s):\n${commitGate.reasons.map(e => `- ${e}`).join('\n')}`;
      return formatPreEditResponse(harness, 'deny', reason);
    }
    if (commitGate.root) recordRunStats(commitGate.root, { source: 'pre-edit', blocked: false });
    const allow = formatPreEditResponse(harness, 'allow');
    if (commitGate.reasons.length > 0) {
      const warnText = `[code-ratchet] Commit gate warning(s):\n${commitGate.reasons.map(e => `- ${e}`).join('\n')}\n`;
      return { ...allow, stderr: `${allow.stderr ?? ''}${warnText}` };
    }
    return allow;
  }
  const ops = extractPreEditOperations(payload, options.cwd ?? process.cwd());
  if (ops.length === 0) return formatPreEditResponse(harness, 'allow');

  const cfgCache = new Map();
  const denyErrors = [];
  const askReasons = [];
  const denyByRoot = new Map();
  const askByRoot = new Map();
  const touchedByRoot = new Map();
  for (const op of ops) {
    const root = findRatchetRootForFile(op.absPath);
    if (!root) continue;
    const config = loadCachedConfig(root, cfgCache);
    if (!config) continue;
    const prevDeny = denyErrors.length;
    const prevAsk = askReasons.length;
    checkSingleOperation(op, root, config, denyErrors, askReasons);
    appendRootItems(denyByRoot, root, denyErrors.slice(prevDeny));
    appendRootItems(askByRoot, root, askReasons.slice(prevAsk));
    if (denyErrors.length === prevDeny) appendRootItems(touchedByRoot, root, [op.absPath]);
  }

  if (denyErrors.length > 0) {
    recordPreEditStatsByRoot(denyByRoot, 'deny');
    const reason = `[code-ratchet] Pre-edit gate blocked ${denyErrors.length} issue(s):\n${denyErrors.map(e => `- ${e}`).join('\n')}`;
    return formatPreEditResponse(harness, 'deny', reason);
  }
  recordPreEditTouches(touchedByRoot, extractSessionId(payload));
  if (askReasons.length > 0) {
    if (harness === 'antigravity' || harness === 'claude') recordPreEditStatsByRoot(askByRoot, 'ask');
    const reason = `[code-ratchet] Human confirmation required:\n${askReasons.map(r => `- ${r}`).join('\n')}`;
    return formatPreEditResponse(harness, 'ask', reason);
  }
  for (const root of touchedByRoot.keys()) {
    recordRunStats(root, { source: 'pre-edit', blocked: false });
  }
  return formatPreEditResponse(harness, 'allow');
}

export function runPreEditCliFast(explicitHarness) {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  try {
    const res = evaluatePreEditResult(raw, { harness: explicitHarness });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  } catch {
    const fallback = formatPreEditResponse(detectPreEditHarness({}, explicitHarness), 'allow');
    if (fallback.stdout) process.stdout.write(fallback.stdout);
  }
}
