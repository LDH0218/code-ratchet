#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'edit_file', 'write_file', 'edit', 'write']);
const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;

function emitAllow(harness) {
  if (harness === 'antigravity' || harness === 'opencode') {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  raw = '';
}

const trimmed = raw.trim();
if (!trimmed) {
  emitAllow(explicit);
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(trimmed);
} catch {
  emitAllow(explicit);
  process.exit(0);
}

const toolName = payload?.toolCall?.name ?? payload?.tool_name ?? payload?.tool ?? '';
const isApplyEditsMcp = toolName === 'call_mcp_tool' && payload?.toolCall?.args?.ToolName === 'apply_edits';
if (!EDIT_TOOLS.has(toolName) && !isApplyEditsMcp) {
  const h = explicit ?? (payload?.toolCall ? 'antigravity' : 'claude');
  emitAllow(h);
  process.exit(0);
}

try {
  const { evaluatePreEditResult } = await import('../src/pre-edit.mjs');
  const res = evaluatePreEditResult(raw, { harness: explicit });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
} catch {
  emitAllow(explicit ?? (payload?.toolCall ? 'antigravity' : 'claude'));
}
