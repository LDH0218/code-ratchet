#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'edit_file', 'write_file', 'edit', 'write']);
const SHELL_TOOLS = new Set(['run_command', 'Bash', 'shell', 'exec_command']);
const GIT_COMMIT_CMD_RE = /\bgit\b[\s\S]*\bcommit\b/;
const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;

function emitAllow(harness) {
  if (harness === 'antigravity' || harness === 'opencode') {
    process.stdout.write('{"decision":"allow"}\n');
  }
}

function extractShellCommandQuick(payload) {
  const args = payload?.toolCall?.args ?? payload?.tool_input ?? payload?.arguments ?? payload?.args ?? {};
  const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? '';
  if (Array.isArray(raw)) return raw.join(' ');
  return typeof raw === 'string' ? raw : '';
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
const isGitCommitShell = SHELL_TOOLS.has(toolName) && GIT_COMMIT_CMD_RE.test(extractShellCommandQuick(payload));
if (!EDIT_TOOLS.has(toolName) && !isApplyEditsMcp && !isGitCommitShell) {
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
