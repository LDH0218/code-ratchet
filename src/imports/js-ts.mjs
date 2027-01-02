import fs from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import path from 'node:path';
import { findRegexLiteralEnd, scanFileLex } from '../lexer.mjs';

const JS_TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.json'];
const JS_TS_INDEX_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_EXT_REMAP = {
  '.js': ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs'],
  '.mjs': ['.mts', '.ts', '.mjs'],
  '.cjs': ['.cts', '.ts', '.cjs'],
  '.jsx': ['.tsx', '.ts', '.jsx'],
};
const MAX_EXTENDS_DEPTH = 3;
const STOP_SCAN_IDS = new Set([
  'import', 'export', 'function', 'class', 'const', 'let', 'var', 'return', 'if', 'for', 'while',
]);
const NODE_BUILTIN_SET = new Set(builtinModules);

export function normalizeNodeBuiltin(spec) {
  if (typeof spec !== 'string' || !spec) return null;
  if (typeof isBuiltin === 'function') {
    if (!isBuiltin(spec)) return null;
    return spec.startsWith('node:') ? spec : `node:${spec}`;
  }
  if (spec.startsWith('node:')) {
    const bare = spec.slice(5);
    return NODE_BUILTIN_SET.has(bare) || NODE_BUILTIN_SET.has(bare.split('/')[0]) ? spec : null;
  }
  return NODE_BUILTIN_SET.has(spec) ? `node:${spec}` : null;
}

function resolveExtendsAbs(resolver, fromDirAbs, extSpec) {
  if (typeof extSpec !== 'string' || !extSpec) return null;
  const base = extSpec.startsWith('.') || path.isAbsolute(extSpec)
    ? path.resolve(fromDirAbs, extSpec)
    : path.join(resolver.root, 'node_modules', extSpec);
  return [base, `${base}.json`, path.join(base, 'tsconfig.json')].find(c => resolver.isFile(c)) ?? null;
}

function sortPatternEntries(entries) {
  return entries.sort((a, b) => {
    const exactDiff = (b.key.includes('*') ? 0 : 1) - (a.key.includes('*') ? 0 : 1);
    return exactDiff !== 0 ? exactDiff : b.key.replace('*', '').length - a.key.replace('*', '').length;
  });
}

function resolveTargets(resolver, baseAbs, rawTargets) {
  return rawTargets
    .filter(t => typeof t === 'string' && t.trim())
    .map(t => resolver.toPosixRel(path.resolve(baseAbs, t.trim())))
    .filter(rel => !rel.startsWith('..'));
}

function loadTsConfigChain(resolver, absPath, depth, visited) {
  if (depth > MAX_EXTENDS_DEPTH || visited.has(absPath)) return { baseUrlRel: null, paths: [] };
  visited.add(absPath);
  const json = resolver.readJsonc(absPath);
  if (!json) return { baseUrlRel: null, paths: [] };

  const dirAbs = path.dirname(absPath);
  let mergedBaseUrl = null;
  const mergedPaths = new Map();
  const extList = Array.isArray(json.extends) ? json.extends : (json.extends ? [json.extends] : []);
  for (const extSpec of extList) {
    const parentAbs = resolveExtendsAbs(resolver, dirAbs, extSpec);
    if (!parentAbs) continue;
    const parent = loadTsConfigChain(resolver, parentAbs, depth + 1, visited);
    if (parent.baseUrlRel !== null) mergedBaseUrl = parent.baseUrlRel;
    for (const entry of parent.paths) mergedPaths.set(entry.key, entry);
  }

  const co = json.compilerOptions && typeof json.compilerOptions === 'object' ? json.compilerOptions : {};
  if (typeof co.baseUrl === 'string' && co.baseUrl.trim()) {
    mergedBaseUrl = resolver.toPosixRel(path.resolve(dirAbs, co.baseUrl.trim()));
  }
  if (co.paths && typeof co.paths === 'object') {
    const baseAbs = mergedBaseUrl !== null ? path.resolve(resolver.root, mergedBaseUrl) : dirAbs;
    for (const [key, val] of Object.entries(co.paths)) {
      const targets = Array.isArray(val) ? resolveTargets(resolver, baseAbs, val) : [];
      if (targets.length > 0) mergedPaths.set(key, { key, targets });
    }
  }
  return { baseUrlRel: mergedBaseUrl, paths: sortPatternEntries([...mergedPaths.values()]) };
}

function collectConditionTargets(val, out) {
  if (typeof val === 'string') out.push(val);
  else if (Array.isArray(val)) val.forEach(v => collectConditionTargets(v, out));
  else if (val && typeof val === 'object') {
    const preferred = ['source', 'import', 'default', 'node', 'require', 'types'];
    for (const k of preferred) if (k in val) collectConditionTargets(val[k], out);
    for (const [k, v] of Object.entries(val)) if (!preferred.includes(k)) collectConditionTargets(v, out);
  }
}

function readPnpmWorkspacePatterns(resolver) {
  const txt = resolver.readText(path.join(resolver.root, 'pnpm-workspace.yaml'));
  if (!txt) return [];
  const patterns = [];
  let inPackages = false;
  for (const rawLine of txt.split('\n')) {
    const clean = resolver.stripHashComment(rawLine).trimEnd();
    if (!clean.trim()) continue;
    if (/^packages\s*:/.test(clean)) { inPackages = true; continue; }
    if (inPackages && /^[^\s-]/.test(clean)) break;
    if (!inPackages) continue;
    const m = /^\s*-\s*(['"]?)([^'"]+)\1\s*$/.exec(clean);
    if (m?.[2]?.trim()) patterns.push(m[2].trim());
  }
  return patterns;
}

function readWorkspacePatterns(resolver) {
  const patterns = [];
  const rootPkg = resolver.readJsonc(path.join(resolver.root, 'package.json'));
  const rawWs = Array.isArray(rootPkg?.workspaces) ? rootPkg.workspaces : rootPkg?.workspaces?.packages;
  if (Array.isArray(rawWs)) {
    for (const item of rawWs) if (typeof item === 'string' && item.trim()) patterns.push(item.trim());
  }
  patterns.push(...readPnpmWorkspacePatterns(resolver));
  return [...new Set(patterns.filter(p => !p.startsWith('!')))];
}

function expandJsWorkspaceDirs(resolver, pattern) {
  const norm = resolver.normalizePosix(pattern);
  if (!norm || norm.startsWith('..')) return [];
  if (!norm.includes('*')) {
    const pkgPath = norm === '.' ? path.join(resolver.root, 'package.json') : path.join(resolver.root, norm, 'package.json');
    return resolver.isFile(pkgPath) ? [norm] : [];
  }
  const starIdx = norm.indexOf('*');
  const parentRel = norm.slice(0, starIdx).replace(/\/$/, '') || '.';
  const suffix = norm.slice(starIdx + 1).replace(/^\*+/, '').replace(/^\//, '');
  const parentAbs = parentRel === '.' ? resolver.root : path.join(resolver.root, parentRel);
  if (!resolver.isDir(parentAbs)) return [];
  const dirs = [];
  try {
    for (const ent of fs.readdirSync(parentAbs, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const baseRel = parentRel === '.' ? ent.name : `${parentRel}/${ent.name}`;
      const candRel = suffix ? `${baseRel}/${suffix}` : baseRel;
      if (resolver.isFile(path.join(resolver.root, candRel, 'package.json'))) dirs.push(candRel);
    }
  } catch {
    /* unreadable workspace parent dir */
  }
  return dirs.sort();
}

function expandDistSourceFallbacks(resolver, relTargets) {
  const out = [];
  for (const rel of relTargets) {
    out.push(rel);
    if (/(?:^|\/)(?:dist|build)\//.test(rel) && !resolver.isFile(rel)) {
      out.push(rel.replace(/(^|\/)(?:dist|build)\//, '$1src/'));
    }
  }
  return [...new Set(out)];
}

function resolveExportValueTargets(resolver, dirAbs, val) {
  const rawTargets = [];
  collectConditionTargets(val, rawTargets);
  return expandDistSourceFallbacks(resolver, resolveTargets(resolver, dirAbs, rawTargets.filter(t => t.startsWith('.'))));
}

function collectWorkspaceExports(resolver, dirAbs, pkgName, rawExports, entries) {
  if (!rawExports || Array.isArray(rawExports)) return false;
  if (typeof rawExports === 'string') {
    const targets = resolveExportValueTargets(resolver, dirAbs, rawExports);
    if (targets.length === 0) return false;
    entries.push({ key: pkgName, targets });
    return true;
  }
  if (typeof rawExports !== 'object') return false;
  const keys = Object.keys(rawExports);
  if (!keys.some(k => k === '.' || k.startsWith('./'))) {
    const targets = resolveExportValueTargets(resolver, dirAbs, rawExports);
    if (targets.length === 0) return false;
    entries.push({ key: pkgName, targets });
    return true;
  }
  let hasRoot = false;
  for (const [subKey, val] of Object.entries(rawExports)) {
    if (subKey !== '.' && !subKey.startsWith('./')) continue;
    const targets = resolveExportValueTargets(resolver, dirAbs, val);
    if (targets.length === 0) continue;
    entries.push({ key: subKey === '.' ? pkgName : `${pkgName}/${subKey.slice(2)}`, targets });
    if (subKey === '.') hasRoot = true;
  }
  return hasRoot;
}

function addWorkspaceMemberEntries(resolver, pkgDirRel, entries) {
  const dirAbs = pkgDirRel === '.' ? resolver.root : path.join(resolver.root, pkgDirRel);
  const pkg = resolver.readJsonc(path.join(dirAbs, 'package.json'));
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name.trim()) return;
  const pkgName = pkg.name.trim();
  const hasRoot = collectWorkspaceExports(resolver, dirAbs, pkgName, pkg.exports, entries);

  if (!hasRoot) {
    const fallbacks = [pkg.source, pkg.module, pkg.main, pkg.types, './src/index', './index'].filter(t => typeof t === 'string' && t.trim());
    const targets = expandDistSourceFallbacks(resolver, resolveTargets(resolver, dirAbs, fallbacks));
    if (targets.length > 0) entries.push({ key: pkgName, targets });
  }
  if (!pkg.exports && pkgDirRel !== '.') {
    entries.push({ key: `${pkgName}/*`, targets: [`${pkgDirRel}/*`, `${pkgDirRel}/src/*`] });
  }
}

export function listJsTsWorkspacePackageDirs(resolver) {
  if (resolver.cache.jsTsWorkspaceDirs !== undefined) return resolver.cache.jsTsWorkspaceDirs;
  const patterns = readWorkspacePatterns(resolver);
  if (patterns.length === 0) {
    resolver.cache.jsTsWorkspaceDirs = [];
    return resolver.cache.jsTsWorkspaceDirs;
  }
  const memberDirs = new Set();
  for (const pat of patterns) {
    for (const dir of expandJsWorkspaceDirs(resolver, pat)) memberDirs.add(dir);
  }
  resolver.cache.jsTsWorkspaceDirs = [...memberDirs].sort();
  return resolver.cache.jsTsWorkspaceDirs;
}

function getJsTsWorkspaceEntries(resolver) {
  if (resolver.cache.jsTsWorkspace !== undefined) return resolver.cache.jsTsWorkspace;
  const memberDirs = listJsTsWorkspacePackageDirs(resolver);
  if (memberDirs.length === 0) {
    resolver.cache.jsTsWorkspace = [];
    return resolver.cache.jsTsWorkspace;
  }
  const entries = [];
  for (const dir of memberDirs) addWorkspaceMemberEntries(resolver, dir, entries);
  resolver.cache.jsTsWorkspace = sortPatternEntries(entries);
  return resolver.cache.jsTsWorkspace;
}

function loadPkgSubpathImports(resolver, pkgAbs) {
  const pkg = resolver.readJsonc(pkgAbs);
  if (!pkg?.imports || typeof pkg.imports !== 'object') return [];
  const dirAbs = path.dirname(pkgAbs);
  const entries = [];
  for (const [key, val] of Object.entries(pkg.imports)) {
    if (!key.startsWith('#')) continue;
    const rawTargets = [];
    collectConditionTargets(val, rawTargets);
    const targets = resolveTargets(resolver, dirAbs, rawTargets.filter(t => t.startsWith('.')));
    if (targets.length > 0) entries.push({ key, targets });
  }
  return sortPatternEntries(entries);
}

function findNearestManifests(resolver, fromDirRel) {
  const visited = [];
  let cur = fromDirRel;
  let tsCfgAbs = null;
  let pkgAbs = null;
  let tsCfgHitIdx = -1;
  let pkgHitIdx = -1;
  while (true) {
    const idx = visited.length;
    visited.push(cur);
    const dirAbs = cur === '.' ? resolver.root : path.join(resolver.root, cur);
    if (!tsCfgAbs) {
      tsCfgAbs = ['tsconfig.json', 'jsconfig.json'].map(f => path.join(dirAbs, f)).find(p => resolver.isFile(p)) ?? null;
      if (tsCfgAbs) tsCfgHitIdx = idx;
    }
    if (!pkgAbs && resolver.isFile(path.join(dirAbs, 'package.json'))) {
      pkgAbs = path.join(dirAbs, 'package.json');
      pkgHitIdx = idx;
    }
    if ((tsCfgAbs && pkgAbs) || cur === '.') break;
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const safeCacheEnd = Math.min(
    tsCfgHitIdx === -1 ? visited.length - 1 : tsCfgHitIdx,
    pkgHitIdx === -1 ? visited.length - 1 : pkgHitIdx
  );
  return { cacheableDirs: visited.slice(0, safeCacheEnd + 1), tsCfgAbs, pkgAbs };
}

function getJsTsDirConfig(resolver, fromDirRel) {
  if (!resolver.cache.jsTs) resolver.cache.jsTs = new Map();
  const cache = resolver.cache.jsTs;
  if (cache.has(fromDirRel)) return cache.get(fromDirRel);
  const { cacheableDirs, tsCfgAbs, pkgAbs } = findNearestManifests(resolver, fromDirRel);
  const tsCfg = tsCfgAbs ? loadTsConfigChain(resolver, tsCfgAbs, 0, new Set()) : { baseUrlRel: null, paths: [] };
  const result = {
    baseUrlRel: tsCfg.baseUrlRel,
    paths: tsCfg.paths,
    pkgImports: pkgAbs ? loadPkgSubpathImports(resolver, pkgAbs) : [],
  };
  for (const d of cacheableDirs) if (!cache.has(d)) cache.set(d, result);
  return result;
}

function resolveJsTsExisting(resolver, baseRel) {
  const cleanRel = resolver.normalizePosix(baseRel);
  if (!cleanRel || cleanRel.startsWith('..')) return null;
  if (resolver.isFile(cleanRel)) return cleanRel;
  const ext = path.posix.extname(cleanRel);
  if (ext && JS_EXT_REMAP[ext]) {
    const stem = cleanRel.slice(0, -ext.length);
    return JS_EXT_REMAP[ext].map(alt => `${stem}${alt}`).find(c => resolver.isFile(c)) ?? null;
  }
  if (!ext) {
    const direct = JS_TS_EXTS.map(e => `${cleanRel}${e}`).find(c => resolver.isFile(c));
    if (direct) return direct;
    return JS_TS_INDEX_EXTS.map(e => `${cleanRel}/index${e}`).find(c => resolver.isFile(c)) ?? null;
  }
  return null;
}

function matchAndResolve(resolver, spec, entries) {
  for (const entry of entries) {
    const matched = resolver.matchPattern(spec, entry.key);
    if (matched === null) continue;
    const expanded = entry.targets.map(t => (t.includes('*') ? t.replace('*', matched) : t));
    const hit = expanded.map(c => resolveJsTsExisting(resolver, c)).find(Boolean);
    return hit ?? resolver.normalizePosix(expanded[0]);
  }
  return null;
}

function stripQueryHash(raw) {
  const start = raw.startsWith('#') ? 1 : 0;
  const q = raw.indexOf('?', start);
  const h = raw.indexOf('#', start);
  const cut = Math.min(q === -1 ? raw.length : q, h === -1 ? raw.length : h);
  return raw.slice(0, cut).trim();
}

function resolveJsTsSpecifier(resolver, fromDirRel, raw) {
  const clean = stripQueryHash(raw);
  if (!clean) return null;
  const builtin = normalizeNodeBuiltin(clean);
  if (builtin) return { kind: 'stdlib', target: builtin };

  if (clean.startsWith('./') || clean.startsWith('../') || clean === '.' || clean === '..') {
    const norm = resolver.normalizePosix(fromDirRel === '.' ? clean : path.posix.join(fromDirRel, clean));
    if (!norm || norm.startsWith('..')) return { kind: 'external', target: clean };
    return { kind: 'internal', target: resolveJsTsExisting(resolver, norm) ?? norm };
  }
  const aliasMapped = resolver.resolveAlias(clean);
  if (aliasMapped) return { kind: 'internal', target: resolveJsTsExisting(resolver, aliasMapped) ?? aliasMapped };

  const cfg = getJsTsDirConfig(resolver, fromDirRel);
  const mapped = (clean.startsWith('#') && matchAndResolve(resolver, clean, cfg.pkgImports))
    || matchAndResolve(resolver, clean, cfg.paths)
    || matchAndResolve(resolver, clean, getJsTsWorkspaceEntries(resolver));
  if (mapped) return { kind: 'internal', target: mapped };
  if (cfg.baseUrlRel !== null) {
    const cand = cfg.baseUrlRel === '.' ? clean : path.posix.join(cfg.baseUrlRel, clean);
    const hit = resolveJsTsExisting(resolver, cand);
    if (hit) return { kind: 'internal', target: hit };
  }
  return { kind: 'external', target: clean };
}

function extractSfcScripts(content) {
  const out = [];
  let i = 0;
  let hasScript = false;
  const blank = s => s.replace(/[^\n]/g, ' ');
  while (i < content.length) {
    if (content.startsWith('<!--', i)) {
      const end = content.indexOf('-->', i + 4);
      const stop = end === -1 ? content.length : end + 3;
      out.push(blank(content.slice(i, stop)));
      i = stop;
    } else if (content[i] === '<' && /^<script(?:\s[^>]*)?>/i.test(content.slice(i))) {
      const openTag = /^<script(?:\s[^>]*)?>/i.exec(content.slice(i))[0];
      const bodyStart = i + openTag.length;
      const closeIdx = content.slice(bodyStart).search(/<\/script\s*>/i);
      const bodyEnd = closeIdx === -1 ? content.length : bodyStart + closeIdx;
      out.push(blank(openTag), content.slice(bodyStart, bodyEnd));
      hasScript = true;
      if (closeIdx === -1) break;
      const closeTag = /^<\/script\s*>/i.exec(content.slice(bodyEnd))[0];
      out.push(blank(closeTag));
      i = bodyEnd + closeTag.length;
    } else {
      out.push(content[i] === '\n' ? '\n' : ' ');
      i++;
    }
  }
  return hasScript ? out.join('') : null;
}

function findQuoteClose(str, start, quote) {
  for (let i = start + 1; i < str.length; i++) {
    if (str[i] === '\\') i++;
    else if (str[i] === quote) return i;
  }
  return -1;
}

function stepTemplateTick(strLine, state) {
  const ch = strLine[state.s];
  if (ch === '\\' && state.s + 1 < strLine.length) { state.s += 2; state.c += 1; return true; }
  if (ch === '$' && strLine[state.s + 1] === '{') {
    state.inTick = false; state.exprDepths.push(1); state.s += 2; state.c += 2; return true;
  }
  state.s += 1; state.c += 1;
  if (ch === '`') { state.inTick = false; return false; }
  return true;
}

const REGEX_PREV_KW = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do',
]);

function canStartRegexInExpr(strLine, slashPos) {
  const next = strLine[slashPos + 1];
  if (!next || next === '/' || next === '*') return false;
  let j = slashPos - 1;
  while (j >= 0 && /\s/.test(strLine[j])) j--;
  if (j < 0) return true;
  const prev = strLine[j];
  if (prev === ')' || prev === ']') return false;
  if ((prev === '+' && strLine[j - 1] === '+') || (prev === '-' && strLine[j - 1] === '-')) return false;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let w = j;
    while (w > 0 && /[\w$]/.test(strLine[w - 1])) w--;
    if (/\d/.test(strLine[w]) || (w > 0 && strLine[w - 1] === '.')) return false;
    return REGEX_PREV_KW.has(strLine.slice(w, j + 1));
  }
  return true;
}

function stepTemplateExpr(strLine, state) {
  const ch = strLine[state.s];
  if (ch === '"' || ch === "'") {
    const end = findQuoteClose(strLine, state.s, ch);
    const len = end === -1 ? 1 : end - state.s + 1;
    state.s += len; state.c += len; return;
  }
  if (ch === '/' && canStartRegexInExpr(strLine, state.s)) {
    const end = findRegexLiteralEnd(strLine, state.s);
    if (end !== -1) {
      const len = end - state.s;
      state.s += len; state.c += len; return;
    }
  }
  state.s += 1; state.c += 1;
  if (ch === '`') { state.inTick = true; return; }
  const top = state.exprDepths.length - 1;
  if (ch === '{') state.exprDepths[top] += 1;
  else if (ch === '}') {
    state.exprDepths[top] -= 1;
    if (state.exprDepths[top] === 0) { state.exprDepths.pop(); state.inTick = true; }
  }
}

function advanceTemplateState(strLine, state) {
  while (state.s < strLine.length) {
    if (state.inTick) { if (!stepTemplateTick(strLine, state)) break; }
    else if (state.exprDepths.length > 0) stepTemplateExpr(strLine, state);
    else break;
  }
}

function consumeBlankedLiteral(codeLine, strLine, lineNum, state, tokens) {
  const ch = strLine[state.s];
  const cCh = state.c < codeLine.length ? codeLine[state.c] : '';
  if (cCh === ch) return false;
  if (ch === "'" || ch === '"') {
    const end = findQuoteClose(strLine, state.s, ch);
    if (end === -1) return false;
    tokens.push({ type: 'str', value: strLine.slice(state.s + 1, end), line: lineNum });
    state.s = end + 1;
    if (codeLine[state.c] === ' ') state.c++;
    return true;
  }
  if (ch === '`') {
    state.inTick = true; state.s += 1;
    if (codeLine[state.c] === ' ') state.c++;
    advanceTemplateState(strLine, state);
    return true;
  }
  if (ch === '/') {
    const end = findRegexLiteralEnd(strLine, state.s);
    if (end === -1) return false;
    state.s = end;
    if (codeLine[state.c] === ' ') state.c++;
    return true;
  }
  return false;
}

function tokenizeJsTs(lex) {
  const { codeLines, codeWithStringsLines } = lex;
  const tokens = [];
  const state = { inTick: false, exprDepths: [], s: 0, c: 0 };
  for (let idx = 0; idx < codeLines.length; idx++) {
    const codeLine = codeLines[idx] ?? '';
    const strLine = codeWithStringsLines[idx] ?? '';
    state.s = 0; state.c = 0;
    while (state.s < strLine.length) {
      if (state.inTick || state.exprDepths.length > 0) { advanceTemplateState(strLine, state); continue; }
      const ch = strLine[state.s];
      if (/\s/.test(ch)) {
        if (/\s/.test(codeLine[state.c] ?? '')) state.c++;
        state.s++;
      } else if (consumeBlankedLiteral(codeLine, strLine, idx + 1, state, tokens)) {
        continue;
      } else if (/[A-Za-z_$]/.test(ch)) {
        let k = state.s + 1;
        while (k < strLine.length && /[\w$]/.test(strLine[k])) k++;
        tokens.push({ type: 'id', value: strLine.slice(state.s, k), line: idx + 1 });
        state.c += k - state.s; state.s = k;
      } else {
        tokens.push({ type: 'punc', value: ch, line: idx + 1 });
        state.s++; state.c++;
      }
    }
  }
  return tokens;
}

function isAllTypeNamedClause(tokens, openBrace, closeBrace) {
  let hasSpec = false;
  let atStart = true;
  for (let k = openBrace + 1; k < closeBrace; k++) {
    const t = tokens[k];
    if (t.type === 'punc' && t.value === ',') { atStart = true; continue; }
    if (!atStart) continue;
    hasSpec = true;
    const next = tokens[k + 1];
    if (!(t.type === 'id' && t.value === 'type' && next?.type === 'id' && next.value !== 'as')) return false;
    atStart = false;
  }
  return hasSpec;
}

function scanFromClause(tokens, startIdx, initialTypeOnly) {
  let depth = 0;
  let openBrace = -1;
  let closeBrace = -1;
  let sawDefaultOrStar = false;
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type === 'punc' && t.value === '{') { if (depth === 0 && openBrace === -1) openBrace = j; depth++; continue; }
    if (t.type === 'punc' && t.value === '}') { depth = Math.max(0, depth - 1); if (depth === 0 && closeBrace === -1) closeBrace = j; continue; }
    if (depth > 0) continue;
    if (t.type === 'id' && t.value === 'from' && tokens[j + 1]?.type === 'str') {
      const isType = initialTypeOnly || (!sawDefaultOrStar && openBrace !== -1 && closeBrace !== -1 && isAllTypeNamedClause(tokens, openBrace, closeBrace));
      return { raw: tokens[j + 1].value, importKind: isType ? 'type' : 'value', nextIdx: j + 1 };
    }
    if ((t.type === 'punc' && t.value === ';') || (t.type === 'id' && STOP_SCAN_IDS.has(t.value))) return null;
    if (openBrace === -1 && (t.value === '*' || (t.type === 'id' && t.value !== 'as'))) sawDefaultOrStar = true;
  }
  return null;
}

function parseImportAt(tokens, i) {
  const tok = tokens[i];
  const t1 = tokens[i + 1];
  if (!t1 || (t1.type === 'punc' && t1.value === '.')) return null;
  if (t1.type === 'punc' && t1.value === '(') {
    const arg = tokens[i + 2];
    const after = tokens[i + 3];
    if (arg?.type === 'str' && after?.type === 'punc' && (after.value === ')' || after.value === ',')) {
      return { edge: { line: tok.line, raw: arg.value, importKind: 'value' }, nextIdx: i + 3 };
    }
    return null;
  }
  if (t1.type === 'str') return { edge: { line: tok.line, raw: t1.value, importKind: 'value' }, nextIdx: i + 1 };
  const t2 = tokens[i + 2];
  const isType = t1.type === 'id' && t1.value === 'type' && Boolean(t2) &&
    !(t2.type === 'id' && (t2.value === 'from' || t2.value === 'as')) && !(t2.type === 'punc' && t2.value === ',');
  const res = scanFromClause(tokens, isType ? i + 2 : i + 1, isType);
  return res ? { edge: { line: tok.line, raw: res.raw, importKind: res.importKind }, nextIdx: res.nextIdx } : null;
}

function parseExportAt(tokens, i) {
  const t1 = tokens[i + 1];
  const isType = t1?.type === 'id' && t1.value === 'type';
  const head = isType ? tokens[i + 2] : t1;
  if (head?.type !== 'punc' || (head.value !== '*' && head.value !== '{')) return null;
  const res = scanFromClause(tokens, isType ? i + 2 : i + 1, isType);
  return res ? { edge: { line: tokens[i].line, raw: res.raw, importKind: res.importKind }, nextIdx: res.nextIdx } : null;
}

function parseJsTsTokenImports(tokens) {
  const found = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (tok.type !== 'id' || (prev?.type === 'punc' && prev.value === '.')) continue;
    let parsed = null;
    if (tok.value === 'import') parsed = parseImportAt(tokens, i);
    else if (tok.value === 'export') parsed = parseExportAt(tokens, i);
    else if (tok.value === 'require' && !(prev?.type === 'id' && prev.value === 'function')) {
      const [t1, arg, t3] = [tokens[i + 1], tokens[i + 2], tokens[i + 3]];
      if (t1?.type === 'punc' && t1.value === '(' && arg?.type === 'str' && t3?.type === 'punc' && t3.value === ')') {
        parsed = { edge: { line: tok.line, raw: arg.value, importKind: 'value' }, nextIdx: i + 3 };
      }
    }
    if (parsed) { found.push(parsed.edge); i = parsed.nextIdx; }
  }
  return found;
}

export function extractJsTsImports(content, rel, ext, resolver, precomputedLex) {
  const lex = (ext === '.vue' || ext === '.svelte')
    ? (() => { const buf = extractSfcScripts(content); return buf ? scanFileLex(buf, '.ts') : null; })()
    : (precomputedLex ?? scanFileLex(content, ext));
  if (!lex) return [];

  const rawImports = parseJsTsTokenImports(tokenizeJsTs(lex));
  if (rawImports.length === 0) return [];
  const fromDirRel = path.posix.dirname(rel);
  const edges = [];
  const seen = new Set();
  for (const item of rawImports) {
    const resolved = resolveJsTsSpecifier(resolver, fromDirRel, item.raw);
    if (!resolved) continue;
    const key = `${item.line}|${resolved.target}|${item.importKind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ line: item.line, raw: item.raw, kind: resolved.kind, target: resolved.target, importKind: item.importKind });
  }
  return edges;
}
