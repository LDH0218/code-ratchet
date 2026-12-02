import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const JS_STOPWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return',
  'function', 'const', 'let', 'var', 'class', 'new', 'try', 'catch', 'finally', 'throw',
  'async', 'await', 'import', 'export', 'from', 'default', 'typeof', 'instanceof', 'in',
  'of', 'true', 'false', 'null', 'undefined', 'this', 'super', 'void', 'delete', 'yield',
  'pub', 'fn', 'mod', 'use', ' impl', 'struct', 'enum', 'match', 'mut', 'ref', 'self',
  'func', 'package', 'defer', 'go', 'chan', 'select', 'def', 'elif', 'except', 'None',
  'True', 'False', 'String', 'Number', 'Boolean', 'Object', 'Array', 'Map', 'Set', 'Promise',
  'Error', 'JSON', 'Math', 'Date', 'RegExp', 'Buffer', 'console', 'process', 'fs', 'path',
]);

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|\s)\/\/.*$/gm, '$1 ')
    .replace(/(^|\s)#.*$/gm, '$1 ')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, ' ');
}

function extractCommentText(line) {
  let inSingle = false;
  let inDouble = false;
  let inTick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (!inSingle && !inDouble && !inTick) {
      if ((ch === '/' && (next === '/' || next === '*')) || ch === '#') {
        return line.slice(i);
      }
      if (ch === '-' && next === '-' && /\s/.test(line[i + 2] ?? '')) {
        return line.slice(i);
      }
      if (ch === '<' && line.slice(i, i + 4) === '<!--') {
        return line.slice(i);
      }
    }
    if (!inDouble && !inTick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inTick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inTick = !inTick;
  }
  return '';
}

export function extractDirectives(content) {
  if (!content || !content.includes('ratchet-')) {
    return { ignoreFile: false, maxLines: null, maxFnLines: [], inlineIgnores: 0, total: 0 };
  }
  const lines = content.split('\n');
  let ignoreFile = false;
  let maxLines = null;
  const maxFnLines = [];
  let inlineIgnores = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.includes('ratchet-')) continue;
    const comment = extractCommentText(raw);
    if (!comment || !comment.includes('ratchet-')) continue;
    if (i < 10) {
      if (comment.includes('ratchet-ignore-file')) ignoreFile = true;
      const mFile = comment.match(/ratchet-max-lines:\s*(\d+)/);
      if (mFile) maxLines = Math.max(maxLines ?? 0, Number(mFile[1]));
    }
    const mFn = comment.match(/ratchet-max-fn-lines:\s*(\d+)/);
    if (mFn) maxFnLines.push(Number(mFn[1]));
    if (/ratchet-ignore(?!-file)\b/.test(comment)) {
      inlineIgnores++;
    }
  }

  const total = (ignoreFile ? 1 : 0) + (maxLines !== null ? 1 : 0) + maxFnLines.length + inlineIgnores;
  return { ignoreFile, maxLines, maxFnLines, inlineIgnores, total };
}

export function measureDirectiveBudget(root, files, relPathFn) {
  const budget = {};
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const d = extractDirectives(content);
    if (d.total > 0) {
      budget[relPathFn(root, file)] = {
        ignoreFile: d.ignoreFile || undefined,
        maxLines: d.maxLines ?? undefined,
        maxFnCap: d.maxFnLines.length > 0 ? Math.max(...d.maxFnLines) : undefined,
        fnCount: d.maxFnLines.length || undefined,
        inlineIgnores: d.inlineIgnores || undefined,
      };
    }
  }
  return budget;
}

function readGitHeadFile(root, rel) {
  try {
    return execFileSync('git', ['show', `HEAD:${rel}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
  } catch {
    return null;
  }
}

function hasGitHead(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return false;
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

export function checkAntiGaming(root, allFiles, config, changedRelSet, relPathFn) {
  if (config.antiGaming?.enabled === false) return [];
  const targets = changedRelSet
    ? allFiles.filter(f => changedRelSet.has(relPathFn(root, f)))
    : allFiles;
  if (targets.length === 0) return [];

  const candidates = [];
  for (const file of targets) {
    const content = fs.readFileSync(file, 'utf8');
    if (!content.includes('ratchet-')) continue;
    const cur = extractDirectives(content);
    if (cur.total > 0) candidates.push({ file, cur });
  }
  if (candidates.length === 0 || !hasGitHead(root)) return [];

  const blessedMap = config.directiveBudget ?? {};
  const errors = [];

  for (const { file, cur } of candidates) {
    const rel = relPathFn(root, file);
    const headRaw = readGitHeadFile(root, rel);
    const base = headRaw !== null ? extractDirectives(headRaw) : { ignoreFile: false, maxLines: null, maxFnLines: [], inlineIgnores: 0 };
    const blessed = blessedMap[rel] ?? {};

    const allowedIgnoreFile = Boolean(base.ignoreFile || blessed.ignoreFile);
    if (cur.ignoreFile && !allowedIgnoreFile) {
      const msg = "unauthorized 'ratchet-ignore-file' added";
      errors.push(`[anti-gaming] ${rel}: ${msg} (refactor instead; run 'code-ratchet update' if user-approved)`);
    }

    const allowedMaxLines = Math.max(base.maxLines ?? 0, blessed.maxLines ?? 0);
    if (cur.maxLines !== null && cur.maxLines > allowedMaxLines) {
      const msg = `unauthorized 'ratchet-max-lines: ${cur.maxLines}' added/raised`;
      errors.push(`[anti-gaming] ${rel}: ${msg} (refactor instead; run 'code-ratchet update' if user-approved)`);
    }

    const allowedFnCount = Math.max(base.maxFnLines.length, blessed.fnCount ?? 0);
    const allowedFnCap = Math.max(
      base.maxFnLines.length > 0 ? Math.max(...base.maxFnLines) : 0,
      blessed.maxFnCap ?? 0
    );
    const curFnCap = cur.maxFnLines.length > 0 ? Math.max(...cur.maxFnLines) : 0;
    if (cur.maxFnLines.length > allowedFnCount || curFnCap > allowedFnCap) {
      const msg = `unauthorized 'ratchet-max-fn-lines: ${curFnCap}' added/raised`;
      errors.push(`[anti-gaming] ${rel}: ${msg} (split function instead; run 'code-ratchet update' if user-approved)`);
    }

    const allowedInline = Math.max(base.inlineIgnores, blessed.inlineIgnores ?? 0);
    if (cur.inlineIgnores > allowedInline) {
      const msg = `unauthorized 'ratchet-ignore' comment added (${cur.inlineIgnores} > baseline ${allowedInline})`;
      errors.push(`[anti-gaming] ${rel}: ${msg}; fix root cause or run 'code-ratchet update'`);
    }
  }
  return errors;
}

function suggestModuleName(fnNames, ext) {
  const tokenCounts = new Map();
  const genericVerbs = new Set([
    'get', 'set', 'run', 'build', 'create', 'make', 'parse', 'check', 'scan', 'read',
    'write', 'format', 'handle', 'compute', 'resolve', 'detect', 'is', 'has', 'to', 'from',
  ]);
  for (const name of fnNames) {
    const parts = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .split(/[_\W]+/)
      .filter(t => t.length >= 3 && !genericVerbs.has(t));
    for (const part of new Set(parts)) {
      tokenCounts.set(part, (tokenCounts.get(part) ?? 0) + 1);
    }
  }
  const ranked = [...tokenCounts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const stem = ranked.slice(0, 2).map(([t]) => t).join('-') || 'extracted-helpers';
  const sep = ext === '.py' || ext === '.rs' || ext === '.go' ? stem.replace(/-/g, '_') : stem;
  return `${sep}${ext}`;
}

export function suggestFileSplit(relFile, content, ext, fns, cap) {
  if (!fns || fns.length < 2) return null;
  const allLines = content.split('\n');
  const nodes = fns.map(fn => {
    const endLine = fn.startLine + fn.lines - 1;
    const body = stripCommentsAndStrings(allLines.slice(fn.startLine - 1, endLine).join('\n'));
    return { ...fn, endLine, body, callees: new Set(), callers: new Set() };
  });

  const byName = new Map(nodes.map(n => [n.name, n]));
  for (const node of nodes) {
    for (const m of node.body.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const ident = m[1];
      if (ident !== node.name && !JS_STOPWORDS.has(ident) && byName.has(ident)) {
        node.callees.add(ident);
        byName.get(ident).callers.add(node.name);
      }
    }
  }

  // Exclude ubiquitous low-level micro-utilities (called by >=3 functions and <=15 lines) from gluing unrelated clusters
  const sharedUtils = new Set(
    nodes.filter(n => n.callers.size >= 3 && n.lines <= 15).map(n => n.name)
  );

  const candidates = [];
  for (const seed of nodes) {
    if (sharedUtils.has(seed.name)) continue;
    const cluster = new Set([seed.name]);
    const queue = [seed.name];
    while (queue.length > 0) {
      const cur = byName.get(queue.shift());
      for (const calleeName of cur.callees) {
        if (sharedUtils.has(calleeName) || cluster.has(calleeName)) continue;
        const callee = byName.get(calleeName);
        // Pull in callees whose callers are predominantly inside this cluster (cohesive downward subtree)
        const outsideCallers = [...callee.callers].filter(c => !cluster.has(c));
        if (outsideCallers.length <= 1) {
          cluster.add(calleeName);
          queue.push(calleeName);
        }
      }
    }

    const members = nodes.filter(n => cluster.has(n.name)).sort((a, b) => a.startLine - b.startLine);
    const clusterLines = members.reduce((sum, m) => sum + m.lines, 0);
    if (clusterLines < 20 || clusterLines > allLines.length * 0.75) continue;

    let externalRefs = 0;
    for (const m of members) {
      for (const caller of m.callers) {
        if (!cluster.has(caller)) externalRefs++;
      }
    }
    const excess = Math.max(1, allLines.length - cap);
    const solvesExcess = clusterLines >= excess ? 25 : 0;
    const multiBonus = members.length >= 2 ? 18 : 0;
    const score = solvesExcess + multiBonus + Math.min(40, clusterLines / 4) - externalRefs * 10;
    candidates.push({ members, clusterLines, externalRefs, score });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || b.clusterLines - a.clusterLines);
  const best = candidates[0];
  const names = best.members.map(m => m.name);
  const startL = best.members[0].startLine;
  const endL = best.members[best.members.length - 1].endLine;
  const targetMod = suggestModuleName(names, ext || path.extname(relFile));
  const previewNames = names.length > 4 ? `${names.slice(0, 4).join(', ')} (+${names.length - 4} more)` : names.join(', ');
  const spanInfo = `L${startL}-L${endL}, ~${best.clusterLines} lines, external callers=${best.externalRefs}`;
  return `surgical split hint: extract [${previewNames}] (${spanInfo}) -> ${targetMod}`;
}

export function suggestFunctionSplit(content, fn) {
  if (!fn || fn.lines < 40) return null;
  const lines = content.split('\n');
  const startIdx = fn.startLine;
  const endIdx = Math.min(lines.length, fn.startLine + fn.lines - 1);
  const segments = [];
  let segStart = startIdx + 1;
  let segLabel = 'step_1';

  for (let i = startIdx + 1; i < endIdx; i++) {
    const trimmed = lines[i - 1].trim();
    const commentMatch = trimmed.match(/^(?:\/\/|#)\s*(?:\d+[.)]?\s*)?([A-Za-z][\w\s/-]{3,36})/);
    const branchMatch = trimmed.match(/^if\s*\(\s*([A-Za-z_$][\w$.]{2,28})\s*(?:===|==)/);
    if ((commentMatch || branchMatch) && i - segStart >= 18) {
      segments.push({ start: segStart, end: i - 1, len: i - segStart, label: segLabel });
      segStart = i;
      segLabel = (commentMatch?.[1] ?? branchMatch?.[1] ?? 'block').trim().replace(/\W+/g, '_').toLowerCase();
    }
  }
  if (endIdx - segStart >= 18) {
    segments.push({ start: segStart, end: endIdx, len: endIdx - segStart, label: segLabel });
  }
  if (segments.length === 0) return null;
  segments.sort((a, b) => b.len - a.len);
  const top = segments.slice(0, 2).map(s => `L${s.start}-L${s.end} (~${s.len} lines, ${s.label})`).join('; ');
  return `surgical fn hint: extract largest internal phase block(s) at ${top} into focused helper(s)`;
}

export function computeYellowZoneWarnings(m, config, defaultCapForFileFn, defaultMaxFnLines, changedRelSet) {
  const warnings = [];
  for (const [file, lines] of Object.entries(m.allLineCounts)) {
    const isWatermarked = Boolean(config.fileSize?.maxLines?.[file] || m.customLineCaps?.[file]);
    if (isWatermarked && !changedRelSet?.has(file)) continue;
    const cap = m.customLineCaps?.[file] ?? config.fileSize?.maxLines?.[file] ?? defaultCapForFileFn(file, config.fileSize);
    const threshold = isWatermarked ? Math.max(1, cap - 15) : Math.ceil(cap * 0.9);
    if (lines >= threshold && lines <= cap) {
      const pct = Math.round((lines / cap) * 100);
      warnings.push(`[yellow-zone] ${file}: ${lines}/${cap} lines (${pct}%) — extract new logic before hitting cap`);
    }
  }

  if (config.functionSize && config.functionSize.enabled !== false) {
    const fnDefault = config.functionSize.defaultMaxLines ?? defaultMaxFnLines;
    for (const [fnKey, lines] of Object.entries(m.allFnLengths)) {
      const [file] = fnKey.split('::');
      const isWatermarked = Boolean(config.functionSize.maxLines?.[fnKey] || m.customFnCaps?.[fnKey]);
      if (isWatermarked && !changedRelSet?.has(file)) continue;
      const cap = m.customFnCaps?.[fnKey] ?? config.functionSize.maxLines?.[fnKey] ?? fnDefault;
      const threshold = isWatermarked ? Math.max(1, cap - 10) : Math.ceil(cap * 0.9);
      if (lines >= threshold && lines <= cap) {
        const pct = Math.round((lines / cap) * 100);
        warnings.push(`[yellow-zone] fn ${fnKey}: ${lines}/${cap} lines (${pct}%) — approaching function-size ceiling`);
      }
    }
  }
  return warnings;
}
