import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const EDIT_TOOLS = new Set([
  'Edit', 'Write', 'MultiEdit', 'apply_patch',
  'edit_file', 'write_file', 'call_mcp_tool', 'edit', 'write',
]);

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

export function resolveRealPathWithFallback(targetPath) {
  const resolved = path.resolve(targetPath);
  const realFn = fs.realpathSync.native ?? fs.realpathSync;
  try {
    return realFn(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      try {
        return path.join(realFn(parent), ...tail);
      } catch {
        cur = parent;
      }
    }
  }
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

function findHunkMatchIdx(lines, oldSeq, startAt) {
  const matchesAt = (idx, fuzzy) => {
    for (let k = 0; k < oldSeq.length; k++) {
      const a = lines[idx + k];
      const b = oldSeq[k];
      if (fuzzy ? a.trimEnd() !== b.trimEnd() : a !== b) return false;
    }
    return true;
  };
  const limit = lines.length - oldSeq.length;
  for (const fuzzy of [false, true]) {
    for (let i = startAt; i <= limit; i++) {
      if (matchesAt(i, fuzzy)) return i;
    }
    for (let i = 0; i < Math.min(startAt, limit + 1); i++) {
      if (matchesAt(i, fuzzy)) return i;
    }
  }
  return -1;
}

function applyCodexPatchToText(oldContent, hunks) {
  if (typeof oldContent !== 'string' || !Array.isArray(hunks) || hunks.length === 0) return null;
  const hadTrailingNewline = oldContent.endsWith('\n');
  const lines = oldContent.length === 0 ? [] : oldContent.split('\n');
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let cursor = 0;
  for (const hunk of hunks) {
    const oldSeq = hunk.filter(l => l.op !== '+').map(l => l.text);
    const newSeq = hunk.filter(l => l.op !== '-').map(l => l.text);
    if (oldSeq.length === 0) {
      lines.push(...newSeq);
      cursor = lines.length;
      continue;
    }
    const matchIdx = findHunkMatchIdx(lines, oldSeq, cursor);
    if (matchIdx === -1) return null;
    lines.splice(matchIdx, oldSeq.length, ...newSeq);
    cursor = matchIdx + newSeq.length;
  }
  return hadTrailingNewline ? `${lines.join('\n')}\n` : lines.join('\n');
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
  const isMove = Boolean(cur.moveToAbsPath && cur.moveToAbsPath !== cur.absPath);
  if (isMove) {
    ops.push({
      absPath: cur.absPath, oldContent: null, projectedContent: null, currentLines: 0,
      netDelta: 0, newLineCount: 0, isFullWrite: false, isDeleteOnly: true, addedLines: [],
    });
  }
  const targetAbs = cur.moveToAbsPath ?? cur.absPath;
  const srcContent = readExistingSafe(cur.absPath);
  const oldContent = isMove ? readExistingSafe(targetAbs) : srcContent;
  const currentLines = countLines(oldContent);
  const projectedContent = isMove && cur.hunks.length === 0
    ? srcContent
    : applyCodexPatchToText(srcContent, cur.hunks);
  const newLineCount = projectedContent !== null
    ? countLines(projectedContent)
    : (isMove ? countLines(srcContent) + (cur.added - cur.removed) : currentLines + (cur.added - cur.removed));
  const netDelta = projectedContent !== null
    ? newLineCount - currentLines
    : (isMove ? newLineCount - currentLines : (cur.added - cur.removed));
  const addedLines = isMove && projectedContent !== null
    ? diffAddedLines(oldContent ?? '', projectedContent)
    : cur.addedLines;
  ops.push({
    absPath: targetAbs, oldContent, projectedContent, currentLines, netDelta,
    newLineCount, isFullWrite: isMove, addedLines,
  });
}

function handleCodexHeader(line, cur, ops, cwd) {
  if (line.startsWith('*** Add File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(14).trim(), cwd);
    return { matched: true, cur: absPath ? { mode: 'add', absPath, added: 0, removed: 0, addedLines: [], hunks: [] } : null };
  }
  if (line.startsWith('*** Update File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(17).trim(), cwd);
    const entry = absPath
      ? { mode: 'update', absPath, moveToAbsPath: null, added: 0, removed: 0, addedLines: [], hunks: [], curHunk: null }
      : null;
    return { matched: true, cur: entry };
  }
  if (line.startsWith('*** Move to: ')) {
    if (cur?.mode === 'update') {
      cur.moveToAbsPath = resolveFilePath(line.slice(13).trim(), cwd);
    }
    return { matched: true, cur };
  }
  if (line.startsWith('*** Delete File: ')) {
    flushCodexPatchEntry(cur, ops);
    const absPath = resolveFilePath(line.slice(17).trim(), cwd);
    if (absPath) {
      ops.push({
        absPath, oldContent: null, projectedContent: null, currentLines: 0,
        netDelta: 0, newLineCount: 0, isFullWrite: false, isDeleteOnly: true, addedLines: [],
      });
    }
    return { matched: true, cur: null };
  }
  if (line.startsWith('*** End Patch')) {
    flushCodexPatchEntry(cur, ops);
    return { matched: true, cur: null };
  }
  if (line.startsWith('*** End of File')) return { matched: true, cur };
  return { matched: false, cur };
}

function appendCodexHunkLine(cur, line) {
  if (!cur.curHunk) {
    cur.curHunk = [];
    cur.hunks.push(cur.curHunk);
  }
  if (line.startsWith('+') && !line.startsWith('+++')) {
    cur.added++;
    const text = line.slice(1);
    cur.addedLines.push(text);
    cur.curHunk.push({ op: '+', text });
  } else if (line.startsWith('-') && !line.startsWith('---')) {
    cur.removed++;
    cur.curHunk.push({ op: '-', text: line.slice(1) });
  } else if (line.startsWith(' ')) {
    cur.curHunk.push({ op: ' ', text: line.slice(1) });
  } else if (line === '') {
    cur.curHunk.push({ op: ' ', text: '' });
  }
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
    if (cur.mode === 'update' && line.startsWith('@@')) {
      cur.curHunk = [];
      cur.hunks.push(cur.curHunk);
      continue;
    }
    if (cur.mode === 'update') {
      appendCodexHunkLine(cur, line);
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      cur.added++;
      cur.addedLines.push(line.slice(1));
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

export function extractPreEditOperations(payload, fallbackCwd = process.cwd()) {
  if (!payload || typeof payload !== 'object') return [];
  const rawCwd = [payload.cwd, payload.workspacePaths?.[0], payload.workspace_roots?.[0], fallbackCwd]
    .find(v => typeof v === 'string' && v.trim());
  const cwd = rawCwd ?? process.cwd();
  if (payload.toolCall && typeof payload.toolCall === 'object') {
    return extractAntigravityOps(payload.toolCall, cwd);
  }
  const toolName = payload.tool_name ?? payload.tool ?? '';
  if (!EDIT_TOOLS.has(toolName)) return [];
  return extractClaudeOrCodexOps(toolName, payload.tool_input ?? payload.arguments ?? payload.args, cwd);
}
