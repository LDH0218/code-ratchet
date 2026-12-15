import fs from 'node:fs';
import path from 'node:path';
import { extractCCppImports, isKnownCCppStdlib } from './c-cpp.mjs';
import { extractGoImports, isKnownGoStdlib } from './go.mjs';
import { extractJsTsImports, listJsTsWorkspacePackageDirs, normalizeNodeBuiltin } from './js-ts.mjs';
import { extractPythonImports } from './python.mjs';
import { extractRustImports } from './rust.mjs';

const JS_TS_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte',
]);
const C_CPP_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);

function readJsonStringEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return text.length - 1;
}

function stripJsonComments(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = readJsonStringEnd(text, i);
      out += text.slice(i, end + 1);
      i = end;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripTrailingCommas(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const end = readJsonStringEnd(text, i);
      out += text.slice(i, end + 1);
      i = end;
    } else if (ch === ',') {
      let k = i + 1;
      while (k < text.length && /\s/.test(text[k])) k++;
      if (text[k] !== '}' && text[k] !== ']') out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripHashComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) { i++; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function normalizePosix(p) {
  if (typeof p !== 'string' || !p) return '';
  const norm = path.posix.normalize(p.replace(/\\/g, '/'));
  if (norm === '.') return '.';
  return norm.replace(/^\.\//, '').replace(/\/+$/, '');
}

function matchPattern(spec, pattern) {
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) return spec === pattern ? '' : null;
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) return null;
  if (spec.length < prefix.length + suffix.length) return null;
  return spec.slice(prefix.length, spec.length - suffix.length);
}

function normalizeAliases(rawAliases) {
  if (!rawAliases || typeof rawAliases !== 'object') return [];
  const entries = [];
  for (const [k, v] of Object.entries(rawAliases)) {
    if (typeof k !== 'string' || !k.trim() || typeof v !== 'string' || !v.trim()) continue;
    const key = k.trim();
    const target = normalizePosix(v.trim());
    if (!target || target.startsWith('..')) continue;
    entries.push({ key, target });
  }
  return entries.sort((a, b) => {
    const aWild = a.key.includes('*') ? 1 : 0;
    const bWild = b.key.includes('*') ? 1 : 0;
    if (aWild !== bWild) return aWild - bWild;
    return b.key.replace('*', '').length - a.key.replace('*', '').length;
  });
}

function matchAliasEntry(spec, entry) {
  const { key, target } = entry;
  if (key.includes('*')) {
    const star = matchPattern(spec, key);
    if (star === null) return null;
    const replaced = target.includes('*')
      ? target.replace('*', star)
      : (star ? `${target}/${star}` : target);
    return normalizePosix(replaced);
  }
  if (key.endsWith('/')) {
    if (!spec.startsWith(key)) return null;
    const rest = spec.slice(key.length);
    return normalizePosix(rest ? `${target}/${rest}` : target);
  }
  if (spec === key) return target;
  if (spec.startsWith(`${key}/`)) {
    return normalizePosix(`${target}/${spec.slice(key.length + 1)}`);
  }
  return null;
}

function createCachedFs(absRoot) {
  const statCache = new Map();
  const textCache = new Map();

  function statKind(absPath) {
    if (statCache.has(absPath)) return statCache.get(absPath);
    let kind = null;
    try {
      const st = fs.statSync(absPath);
      if (st.isFile()) kind = 'file';
      else if (st.isDirectory()) kind = 'dir';
    } catch {
      /* missing or inaccessible path */
    }
    statCache.set(absPath, kind);
    return kind;
  }

  function isFile(relOrAbs) {
    return statKind(path.isAbsolute(relOrAbs) ? relOrAbs : path.join(absRoot, relOrAbs)) === 'file';
  }

  function isDir(relOrAbs) {
    return statKind(path.isAbsolute(relOrAbs) ? relOrAbs : path.join(absRoot, relOrAbs)) === 'dir';
  }

  function readText(absPath) {
    if (textCache.has(absPath)) return textCache.get(absPath);
    let txt = null;
    try {
      if (statKind(absPath) === 'file') txt = fs.readFileSync(absPath, 'utf8');
    } catch {
      /* unreadable file */
    }
    textCache.set(absPath, txt);
    return txt;
  }

  function readJsonc(absPath) {
    const raw = readText(absPath);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(stripTrailingCommas(stripJsonComments(raw)));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  return { isFile, isDir, readText, readJsonc };
}

export function createProjectResolver(root, options = {}) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new TypeError('createProjectResolver requires a non-empty root directory path');
  }
  const absRoot = path.resolve(root);
  const aliases = normalizeAliases(options?.aliases);
  const fsApi = createCachedFs(absRoot);

  function toPosixRel(absPath) {
    const rel = path.relative(absRoot, absPath).split(path.sep).join('/');
    return !rel || rel === '.' ? '.' : rel;
  }

  function resolveAlias(spec) {
    for (const entry of aliases) {
      const mapped = matchAliasEntry(spec, entry);
      if (mapped && !mapped.startsWith('..')) return mapped;
    }
    return null;
  }

  return {
    root: absRoot,
    aliases,
    ...fsApi,
    stripHashComment,
    toPosixRel,
    normalizePosix,
    matchPattern,
    resolveAlias,
    cache: {
      jsTs: undefined,
      jsTsWorkspace: undefined,
      jsTsWorkspaceDirs: undefined,
      python: undefined,
      go: new Map(),
      rust: new Map(),
      rustWorkspace: undefined,
      cCpp: undefined,
    },
  };
}

export function extractFileImports(content, rel, ext, resolver, precomputedLex = null) {
  if (typeof content !== 'string' || !content.trim()) return [];
  if (!resolver || typeof resolver !== 'object') {
    throw new TypeError('extractFileImports requires a ProjectResolver created by createProjectResolver()');
  }
  const normExt = (ext || path.extname(rel || '')).toLowerCase();
  const normRel = normalizePosix(rel || '');

  if (JS_TS_EXTS.has(normExt)) {
    return extractJsTsImports(content, normRel, normExt, resolver, precomputedLex);
  }
  if (normExt === '.py') {
    return extractPythonImports(content, normRel, normExt, resolver, precomputedLex);
  }
  if (normExt === '.go') {
    return extractGoImports(content, normRel, normExt, resolver, precomputedLex);
  }
  if (normExt === '.rs') {
    return extractRustImports(content, normRel, normExt, resolver, precomputedLex);
  }
  if (C_CPP_EXTS.has(normExt)) {
    return extractCCppImports(content, normRel, normExt, resolver, precomputedLex);
  }
  return [];
}

export { isKnownCCppStdlib, isKnownGoStdlib, listJsTsWorkspacePackageDirs, normalizeNodeBuiltin };
