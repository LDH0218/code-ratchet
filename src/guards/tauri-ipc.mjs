import fs from 'node:fs';
import path from 'node:path';
import { makeContractError } from '../contracts.mjs';
import { scanFileLex, stripCodeByLine } from '../lexer.mjs';

function isWithinBase(baseDir, target) {
  const rel = path.relative(baseDir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertContainedPath(root, targetRel, label) {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, targetRel);
  if (!isWithinBase(absRoot, abs)) {
    throw makeContractError('VALIDATION_ERROR', `[tauri-ipc] ${label} '${targetRel}' escapes repository root`);
  }
  if (!fs.existsSync(abs)) return abs;
  let realRoot = absRoot;
  let realTarget = abs;
  try {
    const rp = fs.realpathSync.native ?? fs.realpathSync;
    realRoot = rp(absRoot);
    realTarget = rp(abs);
  } catch {
    throw makeContractError('VALIDATION_ERROR', `[tauri-ipc] ${label} '${targetRel}' cannot be resolved`);
  }
  if (!isWithinBase(realRoot, realTarget)) {
    throw makeContractError('VALIDATION_ERROR', `[tauri-ipc] ${label} '${targetRel}' resolves outside repository root`);
  }
  return abs;
}

function parseRustHandlers(libRs) {
  const stripped = stripCodeByLine(libRs, '.rs').join('\n');
  const blockMatch = stripped.match(/tauri::generate_handler!\s*\[([\s\S]*?)\]/);
  if (!blockMatch) return null;
  const names = new Set();
  for (const rawLine of blockMatch[1].split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const part of line.split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const ident = cleaned.split('::').pop()?.trim();
      if (ident && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) names.add(ident);
    }
  }
  return names;
}

const COMMAND_MAP_RE = /export\s+(?:interface\s+CommandMap|type\s+CommandMap\s*=)\s*\{/;

function parseContractCommands(contractsTs) {
  const stripped = stripCodeByLine(contractsTs, '.ts').join('\n');
  const hdr = stripped.match(COMMAND_MAP_RE);
  if (!hdr) return new Set();
  const bodyStart = hdr.index + hdr[0].length;
  let braceDepth = 1;
  let bodyEnd = -1;
  for (let i = bodyStart; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    if (braceDepth === 0) {
      bodyEnd = i;
      break;
    }
  }
  if (bodyEnd === -1) return new Set();
  const body = stripped.slice(bodyStart, bodyEnd);
  const names = new Set();
  let depth = 0;
  for (const line of body.split('\n')) {
    if (depth === 0) {
      const m = line.match(/^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:/);
      if (m) names.add(m[1]);
    }
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  return names;
}

export function checkTauriIpcWithHelpers(root, cfg, walkSourceFilesFn, relPathFn) {
  const entryLabel = cfg.rustEntry ?? 'src-tauri/src/lib.rs';
  const rustEntry = assertContainedPath(root, entryLabel, 'rustEntry');
  if (!fs.existsSync(rustEntry)) {
    return { errors: [`[tauri-ipc] configured rustEntry not found: ${entryLabel}`], count: 0 };
  }
  const rustCommands = parseRustHandlers(fs.readFileSync(rustEntry, 'utf8'));
  if (!rustCommands) {
    return { errors: [`[tauri-ipc] no tauri::generate_handler![...] block found in ${entryLabel}`], count: 0 };
  }

  const contractsRel = cfg.contractsFile ?? 'src/lib/contracts.ts';
  const contractsFile = assertContainedPath(root, contractsRel, 'contractsFile');
  if (cfg.contractsFile && !fs.existsSync(contractsFile)) {
    return { errors: [`[tauri-ipc] configured contractsFile not found: ${contractsRel}`], count: rustCommands.size };
  }
  const contractCommands = fs.existsSync(contractsFile)
    ? parseContractCommands(fs.readFileSync(contractsFile, 'utf8'))
    : new Set();

  const srcRoot = cfg.srcRoot ?? 'src';
  assertContainedPath(root, srcRoot, 'srcRoot');
  const srcFiles = walkSourceFilesFn(root, [srcRoot], ['.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte']);
  const directInvokes = new Map();
  const re = /\binvoke\s*(?:<[^>]*>)?\s*\(\s*['"]([a-zA-Z0-9_]+)['"]/g;
  for (const file of srcFiles) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = scanFileLex(raw, path.extname(file)).codeWithStringsLines;
    for (let i = 0; i < lines.length; i++) {
      for (const m of lines[i].matchAll(re)) {
        const cmd = m[1];
        if (!directInvokes.has(cmd)) directInvokes.set(cmd, []);
        directInvokes.get(cmd).push(`${relPathFn(root, file)}:${i + 1}`);
      }
    }
  }

  const allFrontend = new Set([...contractCommands, ...directInvokes.keys()]);
  const errors = [];
  for (const cmd of allFrontend) {
    if (!rustCommands.has(cmd)) {
      const sites = directInvokes.get(cmd)?.join(', ') ?? (cfg.contractsFile ?? 'src/lib/contracts.ts');
      const entryLabel = cfg.rustEntry ?? 'src-tauri/src/lib.rs';
      errors.push(`[tauri-ipc] Frontend invokes/declares '${cmd}' (${sites}), missing in ${entryLabel}`);
    }
  }
  for (const cmd of rustCommands) {
    if (!allFrontend.has(cmd)) {
      const entryLabel = cfg.rustEntry ?? 'src-tauri/src/lib.rs';
      errors.push(`[tauri-ipc] Rust registers '${cmd}' in ${entryLabel}, unused/undeclared in frontend`);
    }
  }
  return { errors, count: rustCommands.size };
}
