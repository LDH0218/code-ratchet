import fs from 'node:fs';
import path from 'node:path';
import { createProjectResolver, extractFileImports, listJsTsWorkspacePackageDirs } from '../imports/index.mjs';
import {
  extractManifestBasenames,
  fileStatStamp,
  getCachedGraphEntry,
  setCachedGraphBindings,
  setCachedGraphTestFlag,
  setCachedManifestBasenames,
} from './dead-exports-cache.mjs';
import { scanFileLex } from '../lexer.mjs';
import { isTestFileContent, isTestFilePath } from '../rules.mjs';

const JS_TS_GRAPH_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte']);
const JS_TS_CAND_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const SFC_EXTS = new Set(['.vue', '.svelte']);
const ENTRY_PROBES = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const ROOT_INDEX_RE = /^(?:src\/)?index\.[cm]?[jt]sx?$/i;
const TEST_INFRA_PATH_RE = /(?:^|[/_.-])(?:test[-_]?helpers?|test[-_]?utils?|fixtures?|mocks?|stubs?|fakes?|harness|testing|testkit|support)(?:[/_.-]|$)/i;
const TEST_TOOLING_ROOT_RE = /^(?:tools|scripts|qa|bench|fixtures|mocks|support)\//i;
const STOP_KW_RE = /^(?:import|export|function|class|const|let|var|return|interface|enum|namespace|default)$/;
const escapeRe = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const symRe = sym => new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(sym)}(?![A-Za-z0-9_$])`);
const readRawSafe = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const addMapSet = (map, k, v) => { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(v); };
const addMapArr = (map, k, v) => { let a = map.get(k); if (!a) { a = []; map.set(k, a); } a.push(v); };

function collectPkgStrings(val, out) {
  if (typeof val === 'string') { if (val.trim()) out.push(val.trim()); return; }
  if (Array.isArray(val)) for (const item of val) collectPkgStrings(item, out);
  else if (val && typeof val === 'object') for (const v of Object.values(val)) collectPkgStrings(v, out);
}
function resolvePkgEntryPath(resolver, raw, baseRel = '.') {
  const joined = baseRel === '.' ? raw : path.posix.join(baseRel, raw);
  const norm = resolver.normalizePosix(joined);
  if (!norm || norm.startsWith('..')) return null;
  const cands = [norm];
  if (/(?:^|\/)(?:dist|build)\//.test(norm) && !resolver.isFile(norm)) {
    cands.push(norm.replace(/(^|\/)(?:dist|build)\//, '$1src/'));
  }
  for (const cand of cands) {
    if (resolver.isFile(cand)) return cand;
    const ext = path.posix.extname(cand);
    if (ext && /^\.[cm]?js$/i.test(ext)) {
      const stem = cand.slice(0, -ext.length);
      const tsHit = ENTRY_PROBES.map(e => `${stem}${e}`).find(c => resolver.isFile(c));
      if (tsHit) return tsHit;
    } else if (!ext) {
      const hit = ENTRY_PROBES.map(e => `${cand}${e}`).find(c => resolver.isFile(c))
        ?? ENTRY_PROBES.map(e => `${cand}/index${e}`).find(c => resolver.isFile(c));
      if (hit) return hit;
    }
  }
  return null;
}
function addPkgFieldsToEntries(resolver, pkg, baseRel, fields, allRels, entries) {
  const rawPaths = [];
  for (const field of fields) if (pkg[field] !== undefined) collectPkgStrings(pkg[field], rawPaths);
  for (const raw of rawPaths) {
    if (raw.includes('*')) {
      const pat = resolver.normalizePosix(baseRel === '.' ? raw : path.posix.join(baseRel, raw));
      for (const rel of allRels) if (resolver.matchPattern(rel, pat) !== null) entries.add(rel);
      continue;
    }
    const resolved = resolvePkgEntryPath(resolver, raw, baseRel);
    if (resolved) entries.add(resolved);
  }
}
function collectPackageEntries(resolver, allRels) {
  const entries = new Set();
  const rootPkg = resolver.readJsonc(path.join(resolver.root, 'package.json'));
  if (rootPkg) addPkgFieldsToEntries(resolver, rootPkg, '.', ['main', 'module', 'bin', 'exports'], allRels, entries);
  for (const wsDir of listJsTsWorkspacePackageDirs(resolver)) {
    if (wsDir === '.') continue;
    const wsPkg = resolver.readJsonc(path.join(resolver.root, wsDir, 'package.json'));
    if (!wsPkg) continue;
    const fields = wsPkg.private === true ? ['bin'] : ['main', 'module', 'bin', 'exports'];
    addPkgFieldsToEntries(resolver, wsPkg, wsDir, fields, allRels, entries);
  }
  return entries;
}
function extractSfcScriptOnly(content) {
  const clean = content.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' ')), chunks = [];
  let lastEnd = 0;
  for (const m of clean.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script\s*>/gi)) {
    const bodyStart = m.index + m[0].indexOf('>') + 1;
    chunks.push(clean.slice(lastEnd, bodyStart).replace(/[^\n]/g, ' '), m[1]);
    lastEnd = bodyStart + m[1].length;
  }
  return chunks.length > 0 ? chunks.join('') : null;
}
function findNonLiteralDynamicImport(codeLines, strLines) {
  for (let i = 0; i < codeLines.length; i++) {
    if (!/(?:(?<![.\w$])\bimport|\bssrLoadModule)\s*\(/.test(codeLines[i] ?? '')) continue;
    const strLine = strLines[i] ?? '';
    for (const m of strLine.matchAll(/(?:(?<![.\w$])\bimport|\bssrLoadModule)\s*\(\s*/g)) {
      if (!/^(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s*[,)]/.test(strLine.slice(m.index + m[0].length))) return true;
    }
  }
  return false;
}
function parseNamedList(braced) {
  const items = [];
  for (const part of braced.split(',')) {
    const m = part.trim().replace(/^type\s+/, '').trim().match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
    if (m) items.push({ origName: m[1], alias: m[2] ?? m[1] });
  }
  return items;
}
function findNextFromClause(codeText, startPos) {
  let depth = 0;
  for (let i = startPos; i < codeText.length; i++) {
    const ch = codeText[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ';' || ch === '=')) return null;
    else if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
      let k = i + 1;
      while (k < codeText.length && /[\w$]/.test(codeText[k])) k++;
      const word = codeText.slice(i, k);
      if (word === 'from') return { clause: codeText.slice(startPos, i), fromPos: i };
      if (STOP_KW_RE.test(word)) return null;
      i = k - 1;
    }
  }
  return null;
}
function collectFromSpecsByLine(strLines, specMap) {
  const byLine = new Map();
  for (let i = 0; i < strLines.length; i++) {
    const line = strLines[i] ?? '';
    if (!line.includes('from')) continue;
    const specs = [];
    for (const m of line.matchAll(/\bfrom\s*(['"])([^'"]+)\1/g)) {
      specs.push(specMap.has(m[2]) ? specMap.get(m[2]) : null);
    }
    if (specs.length > 0) byLine.set(i, specs);
  }
  return byLine;
}
function recordImportBinding(trimmed, target, out) {
  const ns = trimmed.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/);
  if (ns) out.wildcards.push({ target, nsAlias: ns[1] });
  const ob = trimmed.indexOf('{'), cb = trimmed.lastIndexOf('}');
  if (ob === -1 || cb <= ob) return;
  for (const item of parseNamedList(trimmed.slice(ob + 1, cb))) {
    if (item.origName !== 'default') out.direct.push({ target, name: item.origName });
  }
}
function recordExportBinding(trimmed, target, out) {
  const nsRe = trimmed.match(/^\*\s*as\s+([A-Za-z_$][\w$]*)$/);
  if (nsRe) { out.nsReexports.push({ exportedName: nsRe[1], target }); return; }
  if (trimmed === '*') { out.starReexports.push(target); return; }
  const ob = trimmed.indexOf('{'), cb = trimmed.lastIndexOf('}');
  if (ob === -1 || cb <= ob) return;
  for (const item of parseNamedList(trimmed.slice(ob + 1, cb))) {
    if (item.alias !== 'default') out.namedReexports.push({ exportedName: item.alias, target, origName: item.origName });
  }
}
function resolveDynamicSpec(rel, raw, specMap, resolver) {
  if (!raw) return null;
  if (specMap.has(raw)) return specMap.get(raw);
  if (raw.startsWith('/')) return resolvePkgEntryPath(resolver, raw.slice(1));
  if (raw.startsWith('./') || raw.startsWith('../')) {
    const dir = path.posix.dirname(rel);
    return resolvePkgEntryPath(resolver, dir === '.' ? raw : path.posix.join(dir, raw));
  }
  const alias = resolver.resolveAlias(raw);
  if (alias) return resolvePkgEntryPath(resolver, alias);
  return /^[A-Za-z0-9_./-]+\.[cm]?[jt]sx?$/.test(raw) ? resolvePkgEntryPath(resolver, raw) : null;
}
function sliceBalanced(text, openPos, openCh, closeCh) {
  let depth = 0, quote = null;
  for (let i = openPos; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return text.slice(openPos + 1, i);
  }
  return null;
}
function splitTopLevelItems(text) {
  const items = [];
  let start = 0, depth = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) { items.push(text.slice(start, i)); start = i + 1; }
  }
  items.push(text.slice(start));
  return items;
}
function extractDynamicImportTarget(expr, rel, specMap, resolver) {
  const idx = expr.search(/(?<![.\w$])\bimport\s*\(/);
  if (idx === -1) return null;
  const openPos = expr.indexOf('(', idx);
  const inner = sliceBalanced(expr, openPos, '(', ')');
  if (!inner) return null;
  const lit = inner.match(/(['"])([^'"\n]+)\1/);
  return lit ? resolveDynamicSpec(rel, lit[2], specMap, resolver) : null;
}
function collectDynamicBindingWildcards(strText, rel, specMap, resolver, out) {
  if (!strText.includes('import')) return;
  for (const m of strText.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?import\s*\(/g)) {
    const inner = sliceBalanced(strText, m.index + m[0].length - 1, '(', ')');
    const lit = inner?.match(/(['"])([^'"\n]+)\1/);
    const target = lit ? resolveDynamicSpec(rel, lit[2], specMap, resolver) : null;
    if (target) { out.importedTargets.add(target); out.wildcards.push({ target, nsAlias: m[1] }); }
  }
  for (const m of strText.matchAll(/\b(?:const|let|var)\s*\[([^\]]+)\]\s*=\s*await\s+Promise\.all\s*\(\s*\[/g)) {
    const rhs = sliceBalanced(strText, m.index + m[0].length - 1, '[', ']');
    if (!rhs) continue;
    const lhsNames = m[1].split(',').map(s => s.trim());
    const rhsItems = splitTopLevelItems(rhs);
    const len = Math.min(lhsNames.length, rhsItems.length);
    for (let i = 0; i < len; i++) {
      if (!/^[A-Za-z_$][\w$]*$/.test(lhsNames[i])) continue;
      const target = extractDynamicImportTarget(rhsItems[i], rel, specMap, resolver);
      if (target) { out.importedTargets.add(target); out.wildcards.push({ target, nsAlias: lhsNames[i] }); }
    }
  }
}
function collectCallWildcards(strLines, rel, specMap, resolver, out) {
  for (const line of strLines) {
    if (!line.includes('require') && !line.includes('import') && !line.includes('ssrLoadModule')) continue;
    for (const m of line.matchAll(/(?:(?<![.\w$])\b(?:require|import)|\bssrLoadModule)\s*\(\s*(['"])([^'"]+)\1\s*[,)]/g)) {
      const target = resolveDynamicSpec(rel, m[2], specMap, resolver);
      if (target) { out.importedTargets.add(target); out.wildcards.push({ target, nsAlias: null }); }
    }
  }
  collectDynamicBindingWildcards(strLines.join('\n'), rel, specMap, resolver, out);
}
function parseJsTsBindings(content, rel, ext, resolver, lex) {
  const out = { importedTargets: new Set(), direct: [], wildcards: [], namedReexports: [], starReexports: [], nsReexports: [], hasDynamic: false };
  const sfcLex = SFC_EXTS.has(ext) ? (() => { const s = extractSfcScriptOnly(content); return s ? scanFileLex(s, '.ts') : null; })() : lex;
  if (!sfcLex) return out;
  const specMap = new Map();
  for (const e of extractFileImports(content, rel, ext, resolver, SFC_EXTS.has(ext) ? null : sfcLex)) {
    if (e.kind === 'internal' && e.target) specMap.set(e.raw, e.target);
  }
  out.hasDynamic = findNonLiteralDynamicImport(sfcLex.codeLines, sfcLex.codeWithStringsLines);
  collectCallWildcards(sfcLex.codeWithStringsLines, rel, specMap, resolver, out);
  if (specMap.size === 0) return out;
  const codeText = sfcLex.codeLines.join('\n'), fromSpecsByLine = collectFromSpecsByLine(sfcLex.codeWithStringsLines, specMap);
  const lineCursor = new Map();
  for (const m of codeText.matchAll(/(?<![.\w$])\b(import|export)\b/g)) {
    const kind = m[1], afterKw = codeText.slice(m.index + kind.length);
    if ((kind === 'import' && /^\s*[(.'"]/.test(afterKw)) || (kind === 'export' && !/^\s+(?:type\s+)?[*{'"]/.test(afterKw))) continue;
    const found = findNextFromClause(codeText, m.index + kind.length);
    if (!found) continue;
    const fromLine = (codeText.slice(0, found.fromPos).match(/\n/g) ?? []).length;
    const list = fromSpecsByLine.get(fromLine), idx = lineCursor.get(fromLine) ?? 0;
    if (!list || idx >= list.length) continue;
    lineCursor.set(fromLine, idx + 1);
    const target = list[idx];
    if (!target) continue;
    const trimmed = found.clause.trim().replace(/^type\s+/, '').trim();
    out.importedTargets.add(target);
    if (kind === 'import') recordImportBinding(trimmed, target, out);
    else recordExportBinding(trimmed, target, out);
  }
  return out;
}

function fileNeedsGraphParse(raw, candidateRe) {
  if (!raw.includes('import') && !raw.includes('from') && !raw.includes('require') && !raw.includes('ssrLoadModule')) return false;
  if ((raw.includes('export') && raw.includes('from')) || raw.includes('import(') || raw.includes('ssrLoadModule') || raw.includes('index')) {
    return true;
  }
  if ((raw.includes('*') && raw.includes('as') && raw.includes('from')) || /from\s*['"]\.\.?\/?['"]/.test(raw)) return true;
  if (!candidateRe) return true;
  candidateRe.lastIndex = 0;
  return candidateRe.test(raw);
}
function recordFileBindings(graph, rel, b, isTest) {
  graph.parsedRels.add(rel);
  for (const t of b.importedTargets) {
    graph.importedTargets.add(t);
    if (t !== rel) addMapSet(isTest ? graph.testImporters : graph.prodImporters, t, rel);
    if (isTest && t !== rel) addMapArr(graph.testWildcards, t, { callerRel: rel, nsAlias: null });
  }
  if (b.hasDynamic) (isTest ? graph.globalWildcardTest : graph.globalWildcardProd).push(rel);
  const directMap = isTest ? graph.testDirect : graph.prodDirect, wildMap = isTest ? graph.testWildcards : graph.prodWildcards;
  for (const d of b.direct) if (d.target !== rel) addMapSet(directMap, `${d.target}::${d.name}`, rel);
  for (const w of b.wildcards) if (w.target !== rel) addMapArr(wildMap, w.target, { callerRel: rel, nsAlias: w.nsAlias });
  if (isTest) return;
  for (const nr of b.namedReexports) {
    addMapArr(graph.namedReexports, `${rel}::${nr.exportedName}`, { target: nr.target, origName: nr.origName });
    addMapArr(graph.namedReexportsByBarrel, rel, nr);
  }
  for (const sr of b.starReexports) addMapSet(graph.starReexports, rel, sr);
  for (const nsr of b.nsReexports) addMapSet(graph.nsReexports, `${rel}::${nsr.exportedName}`, nsr.target);
}
function getStampCached(file, rel, ctx) {
  if (ctx?.statCache?.has(rel)) return ctx.statCache.get(rel);
  const stamp = fileStatStamp(file);
  if (ctx?.statCache) ctx.statCache.set(rel, stamp);
  return stamp;
}
function scanCorpusFile(graph, file, isTest, ctx, resolver, candidateRe) {
  const rel = ctx.relPathFn(ctx.root, file), ext = path.extname(rel).toLowerCase();
  graph.allRels.add(rel);
  graph.fileByRel.set(rel, file);
  if (!isTest) graph.prodRels.push(rel);
  if (!JS_TS_GRAPH_EXTS.has(ext)) { (isTest ? graph.globalWildcardTest : graph.globalWildcardProd).push(rel); return; }
  const stamp = ctx.graphCache ? getStampCached(file, rel, ctx) : null;
  const cachedGraph = stamp ? getCachedGraphEntry(ctx.graphCache, rel, stamp) : null;
  if (cachedGraph?.hasParse && cachedGraph.bindings) {
    recordFileBindings(graph, rel, cachedGraph.bindings, isTest);
    return;
  }
  const raw = ctx.lexCache.get(rel)?.content ?? readRawSafe(file);
  if (raw === null) return;
  if (!raw.includes('import') && !raw.includes('from') && !raw.includes('require') && !raw.includes('ssrLoadModule')) {
    if (stamp) {
      setCachedGraphBindings(ctx.graphCache, rel, stamp, isTest, {
        importedTargets: new Set(), direct: [], wildcards: [], namedReexports: [], starReexports: [], nsReexports: [], hasDynamic: false,
      }, extractManifestBasenames(raw));
    }
    return;
  }
  if (!fileNeedsGraphParse(raw, candidateRe)) return;
  const entry = ctx.getEntry(file, rel, ctx.lexCache);
  const bindings = parseJsTsBindings(entry.content, rel, ext, resolver, entry.lex);
  if (stamp) setCachedGraphBindings(ctx.graphCache, rel, stamp, isTest, bindings, extractManifestBasenames(entry.content));
  recordFileBindings(graph, rel, bindings, isTest);
}
function buildGraphData(prodCorpus, testCorpus, ctx, resolver, candidateRe) {
  const graph = {
    importedTargets: new Set(), prodDirect: new Map(), testDirect: new Map(), prodWildcards: new Map(),
    testWildcards: new Map(), namedReexports: new Map(), starReexports: new Map(), nsReexports: new Map(),
    namedReexportsByBarrel: new Map(), globalWildcardProd: [], globalWildcardTest: [],
    prodImporters: new Map(), testImporters: new Map(), parsedRels: new Set(),
    prodRels: [], allRels: new Set(), fileByRel: new Map(),
  };
  for (const file of prodCorpus) scanCorpusFile(graph, file, false, ctx, resolver, candidateRe);
  for (const file of testCorpus) scanCorpusFile(graph, file, true, ctx, resolver, candidateRe);
  return graph;
}
function markOwnerLive(candidateByName, rel, sym) {
  const owners = candidateByName.get(sym);
  if (!owners || !owners.has(rel)) return;
  owners.delete(rel);
  if (owners.size === 0) candidateByName.delete(sym);
}
function getCallerRefText(callerRel, graph, ctx) {
  const file = graph.fileByRel.get(callerRel);
  if (!file) return '';
  const entry = ctx.getEntry(file, callerRel, ctx.lexCache);
  return entry.refText ?? entry.strippedText ?? '';
}
const hasNsDynamicAccess = (refText, nsAlias) => {
  if (!nsAlias) return false;
  const id = escapeRe(nsAlias);
  return new RegExp(`(?:\\b${id}\\s*\\[|\\.\\.\\.\\s*${id}\\b|\\bObject\\.assign\\s*\\([^;\\n]*\\b${id}\\b)`).test(refText);
};
function expandWildcardTargets(wildcardMap, starReexports) {
  const expanded = new Map();
  for (const [target, callers] of wildcardMap) {
    const visited = new Set([target]), q = [target];
    while (q.length > 0) {
      const cur = q.shift();
      for (const c of callers) addMapArr(expanded, cur, c);
      for (const next of starReexports.get(cur) ?? []) if (!visited.has(next)) { visited.add(next); q.push(next); }
    }
  }
  return expanded;
}
function resolveWildcards(wildcardMap, graph, candidateByName, ctx, onHit, onAllLive) {
  for (const [target, callers] of expandWildcardTargets(wildcardMap, graph.starReexports)) {
    const syms = [];
    for (const [sym, owners] of candidateByName) if (owners.has(target)) syms.push(sym);
    const barrelNrs = graph.namedReexportsByBarrel.get(target) ?? [];
    if (syms.length === 0 && barrelNrs.length === 0) continue;
    for (const { callerRel, nsAlias } of callers) {
      if (callerRel === target) continue;
      const refText = getCallerRefText(callerRel, graph, ctx);
      if (hasNsDynamicAccess(refText, nsAlias)) { onAllLive(target, callerRel); break; }
      for (const sym of syms) if (symRe(sym).test(refText)) onHit(target, sym, callerRel);
      for (const nr of barrelNrs) if (symRe(nr.exportedName).test(refText)) onHit(nr.target, nr.origName, callerRel);
    }
  }
}
function markModAllLive(rootMod, allLive, graph, candidateByName, enqueueProd) {
  const q = [rootMod];
  while (q.length > 0) {
    const mod = q.shift();
    if (allLive.has(mod)) continue;
    allLive.add(mod);
    for (const sym of [...candidateByName.keys()]) markOwnerLive(candidateByName, mod, sym);
    for (const st of graph.starReexports.get(mod) ?? []) q.push(st);
    for (const nr of graph.namedReexportsByBarrel.get(mod) ?? []) enqueueProd(nr.target, nr.origName, new Set([mod]));
    for (const [k, targets] of graph.nsReexports) if (k.startsWith(`${mod}::`)) for (const t of targets) q.push(t);
  }
}
function drainProdQueue(prodQueue, graph, candidateByName, enqueueProd) {
  while (prodQueue.length > 0) {
    const { rel, sym, callers } = prodQueue.shift();
    markOwnerLive(candidateByName, rel, sym);
    for (const nr of graph.namedReexports.get(`${rel}::${sym}`) ?? []) enqueueProd(nr.target, nr.origName, callers);
    for (const sr of graph.starReexports.get(rel) ?? []) enqueueProd(sr, sym, callers);
    for (const nsr of graph.nsReexports.get(`${rel}::${sym}`) ?? []) {
      for (const callerRel of callers ?? []) addMapArr(graph.prodWildcards, nsr, { callerRel, nsAlias: sym });
    }
  }
}
function scanGlobalWildcards(callers, graph, candidateByName, ctx, onHit) {
  for (const callerRel of callers) {
    if (candidateByName.size === 0) break;
    const refText = getCallerRefText(callerRel, graph, ctx);
    for (const [sym, owners] of [...candidateByName]) {
      if (!symRe(sym).test(refText)) continue;
      for (const owner of [...owners]) if (owner !== callerRel) onHit(owner, sym, callerRel);
    }
  }
}
function readDynamicManifestRaw(file, rel, ownersByBase, ctx) {
  const stamp = ctx.graphCache && file ? getStampCached(file, rel, ctx) : null;
  const cachedGraph = stamp ? getCachedGraphEntry(ctx.graphCache, rel, stamp) : null;
  if (cachedGraph && Array.isArray(cachedGraph.basenames) && !cachedGraph.basenames.some(b => ownersByBase.has(b))) {
    return null;
  }
  const raw = ctx.lexCache.get(rel)?.content ?? (file ? readRawSafe(file) : null);
  if (!raw) return null;
  if (stamp && (!cachedGraph || !Array.isArray(cachedGraph.basenames))) {
    setCachedManifestBasenames(ctx.graphCache, rel, stamp, extractManifestBasenames(raw));
  }
  return raw;
}
function scanDynamicManifestRefs(graph, candidateByName, ctx, onHit) {
  if (graph.globalWildcardProd.length === 0 || candidateByName.size === 0) return;
  const ownersByBase = new Map();
  for (const [sym, owners] of candidateByName) {
    for (const owner of owners) addMapArr(ownersByBase, path.posix.basename(owner), { owner, sym });
  }
  for (const rel of graph.prodRels) {
    if (candidateByName.size === 0) break;
    const file = graph.fileByRel.get(rel);
    const raw = readDynamicManifestRaw(file, rel, ownersByBase, ctx);
    if (!raw) continue;
    let strText = null;
    for (const [base, pairs] of ownersByBase) {
      if (!raw.includes(base)) continue;
      strText ??= ctx.getEntry(file, rel, ctx.lexCache).codeWithStringsLines?.join('\n') ?? raw;
      if (!strText.includes(base)) continue;
      for (const { owner, sym } of pairs) {
        if (owner !== rel && candidateByName.get(sym)?.has(owner) && new RegExp(`['"\`]${escapeRe(sym)}['"\`]`).test(strText)) {
          onHit(owner, sym, rel);
        }
      }
    }
  }
}
function propagateProdDemand(graph, pkgEntries, candidateByName, ctx) {
  const allLive = new Set(), prodQueue = [], prodVisited = new Set();
  const enqueueProd = (rel, sym, callers = null) => {
    const k = `${rel}::${sym}`;
    if (!prodVisited.has(k)) { prodVisited.add(k); prodQueue.push({ rel, sym, callers }); }
  };
  for (const entry of pkgEntries) markModAllLive(entry, allLive, graph, candidateByName, enqueueProd);
  for (const [key, callers] of graph.prodDirect) {
    const sep = key.lastIndexOf('::');
    enqueueProd(key.slice(0, sep), key.slice(sep + 2), callers);
  }
  drainProdQueue(prodQueue, graph, candidateByName, enqueueProd);
  resolveWildcards(
    graph.prodWildcards, graph, candidateByName, ctx, (t, s, c) => enqueueProd(t, s, new Set([c])),
    t => markModAllLive(t, allLive, graph, candidateByName, enqueueProd),
  );
  drainProdQueue(prodQueue, graph, candidateByName, enqueueProd);
  scanGlobalWildcards(graph.globalWildcardProd, graph, candidateByName, ctx, (o, s, c) => enqueueProd(o, s, new Set([c])));
  scanDynamicManifestRefs(graph, candidateByName, ctx, (o, s, c) => enqueueProd(o, s, new Set([c])));
  drainProdQueue(prodQueue, graph, candidateByName, enqueueProd);
}
function propagateTestDemand(graph, candidateByName, ctx) {
  if (!ctx.testRefByKey || candidateByName.size === 0) return;
  const q = [], visited = new Set();
  const enqueue = (rel, sym, testFile) => {
    const k = `${rel}::${sym}`;
    if (!visited.has(k)) { visited.add(k); q.push({ rel, sym, testFile }); }
  };
  for (const [key, callers] of graph.testDirect) {
    const sep = key.lastIndexOf('::');
    enqueue(key.slice(0, sep), key.slice(sep + 2), callers.values().next().value);
  }
  resolveWildcards(
    graph.testWildcards, graph, candidateByName, ctx, (t, s, f) => enqueue(t, s, f),
    (t, f) => { for (const [s, owners] of candidateByName) if (owners.has(t)) enqueue(t, s, f); },
  );
  scanGlobalWildcards(graph.globalWildcardTest, graph, candidateByName, ctx, (o, s, f) => enqueue(o, s, f));
  while (q.length > 0) {
    const { rel, sym, testFile } = q.shift();
    if (candidateByName.get(sym)?.has(rel) && !ctx.testRefByKey.has(`${rel}::${sym}`)) ctx.testRefByKey.set(`${rel}::${sym}`, testFile);
    for (const nr of graph.namedReexports.get(`${rel}::${sym}`) ?? []) enqueue(nr.target, nr.origName, testFile);
    for (const sr of graph.starReexports.get(rel) ?? []) enqueue(sr, sym, testFile);
  }
}

function stemNeedleForRel(rel) {
  const base = path.posix.basename(rel, path.posix.extname(rel));
  if (base.toLowerCase() !== 'index') return base;
  const dir = path.posix.basename(path.posix.dirname(rel));
  return dir && dir !== '.' ? dir : base;
}
function expandReverseImporters(graph, owners, prodCorpus, testCorpus, ctx, resolver) {
  const unparsed = [];
  for (const file of prodCorpus) {
    const rel = ctx.relPathFn(ctx.root, file), ext = path.extname(rel).toLowerCase();
    if (!graph.parsedRels.has(rel) && JS_TS_GRAPH_EXTS.has(ext)) unparsed.push({ file, rel, ext, isTest: false });
  }
  for (const file of testCorpus) {
    const rel = ctx.relPathFn(ctx.root, file), ext = path.extname(rel).toLowerCase();
    if (!graph.parsedRels.has(rel) && JS_TS_GRAPH_EXTS.has(ext)) unparsed.push({ file, rel, ext, isTest: true });
  }
  const seen = new Set(owners);
  let frontier = [...owners];
  for (let hop = 0; hop < 6 && frontier.length > 0 && unparsed.length > 0; hop++) {
    const needles = [...new Set(frontier.map(stemNeedleForRel).filter(Boolean))];
    const nextFrontier = [];
    for (let i = unparsed.length - 1; i >= 0; i--) {
      const item = unparsed[i];
      const raw = ctx.lexCache.get(item.rel)?.content ?? readRawSafe(item.file);
      if (!raw || (!raw.includes('import') && !raw.includes('from') && !raw.includes('require') && !raw.includes('ssrLoadModule'))) {
        unparsed.splice(i, 1);
        continue;
      }
      if (!needles.some(n => raw.includes(n))) continue;
      unparsed.splice(i, 1);
      const entry = ctx.getEntry(item.file, item.rel, ctx.lexCache);
      const b = parseJsTsBindings(entry.content, item.rel, item.ext, resolver, entry.lex);
      recordFileBindings(graph, item.rel, b, item.isTest);
      if (!item.isTest && [...b.importedTargets].some(t => seen.has(t)) && !seen.has(item.rel)) {
        seen.add(item.rel);
        nextFrontier.push(item.rel);
      }
    }
    for (const rel of frontier) {
      for (const p of graph.prodImporters.get(rel) ?? []) {
        if (!seen.has(p)) { seen.add(p); nextFrontier.push(p); }
      }
    }
    frontier = nextFrontier;
  }
}
function isTestOnlyInfrastructure(rel, graph, pkgEntries) {
  if (pkgEntries.has(rel) || ROOT_INDEX_RE.test(rel)) return false;
  const directProd = graph.prodImporters.get(rel), directTest = graph.testImporters.get(rel);
  if ((directProd?.size ?? 0) + (directTest?.size ?? 0) === 0) return false;
  const testImporters = new Set(), visited = new Set([rel]), q = [rel];
  let viaHelper = false;
  while (q.length > 0) {
    const cur = q.shift();
    for (const t of graph.testImporters.get(cur) ?? []) testImporters.add(t);
    for (const p of graph.prodImporters.get(cur) ?? []) {
      if (pkgEntries.has(p) || ROOT_INDEX_RE.test(p)) return false;
      const pCount = (graph.prodImporters.get(p)?.size ?? 0) + (graph.testImporters.get(p)?.size ?? 0);
      if (pCount === 0) return false;
      viaHelper = true;
      if (!visited.has(p)) { visited.add(p); q.push(p); }
    }
  }
  if (testImporters.size === 0) return false;
  return testImporters.size >= 2 || viaHelper || TEST_INFRA_PATH_RE.test(rel) || TEST_TOOLING_ROOT_RE.test(rel);
}
function exemptTestOnlyInfraModules(graph, pkgEntries, jsTs, prodCorpus, testCorpus, ctx, resolver) {
  if (!ctx.testRefByKey || ctx.testRefByKey.size === 0 || jsTs.size === 0) return;
  const owners = new Set();
  for (const k of ctx.testRefByKey.keys()) {
    const rel = k.slice(0, k.lastIndexOf('::'));
    if (!pkgEntries.has(rel) && !ROOT_INDEX_RE.test(rel)) owners.add(rel);
  }
  if (owners.size === 0) return;
  expandReverseImporters(graph, owners, prodCorpus, testCorpus, ctx, resolver);
  const exempt = new Set();
  for (const rel of owners) if (isTestOnlyInfrastructure(rel, graph, pkgEntries)) exempt.add(rel);
  if (exempt.size === 0) return;
  for (const k of [...ctx.testRefByKey.keys()]) {
    const sep = k.lastIndexOf('::');
    const rel = k.slice(0, sep), sym = k.slice(sep + 2);
    if (!exempt.has(rel)) continue;
    ctx.testRefByKey.delete(k);
    const relSet = jsTs.get(sym);
    if (relSet) {
      relSet.delete(rel);
      if (relSet.size === 0) jsTs.delete(sym);
    }
  }
}
function partitionCorpusFiles(corpusFiles, root, relPath, cache, testOnlyMode, graphCache = null, statCache = null) {
  const prodCorpus = [], testCorpus = [];
  if (testOnlyMode === 'off') { prodCorpus.push(...corpusFiles); return { prodCorpus, testCorpus }; }
  for (const file of corpusFiles) {
    const rel = relPath(root, file);
    if (isTestFilePath(rel)) { testCorpus.push(file); continue; }
    const ext = path.extname(rel).toLowerCase();
    const isContentChecked = JS_TS_GRAPH_EXTS.has(ext) || ext === '.py';
    if (!isContentChecked) { prodCorpus.push(file); continue; }
    const stamp = graphCache ? getStampCached(file, rel, { statCache }) : null;
    const cachedGraph = stamp ? getCachedGraphEntry(graphCache, rel, stamp) : null;
    if (cachedGraph && typeof cachedGraph.isTest === 'boolean') {
      (cachedGraph.isTest ? testCorpus : prodCorpus).push(file);
      continue;
    }
    let raw = cache.get(rel)?.content;
    if (raw === undefined) {
      raw = readRawSafe(file);
      if (raw !== null) cache.set(rel, { content: raw });
    }
    const isTest = Boolean(raw && isTestFileContent(raw, ext));
    if (stamp) setCachedGraphTestFlag(graphCache, rel, stamp, isTest);
    (isTest ? testCorpus : prodCorpus).push(file);
  }
  return { prodCorpus, testCorpus };
}

function resolveJsTsCandidatesByGraph(candidateByName, prodCorpus, testCorpus, ctx) {
  const jsTs = new Map(), poly = new Map();
  for (const [sym, owners] of candidateByName) {
    for (const rel of owners) addMapSet(JS_TS_CAND_EXTS.has(path.extname(rel).toLowerCase()) ? jsTs : poly, sym, rel);
  }
  if (jsTs.size > 0) {
    const resolver = createProjectResolver(ctx.root, { aliases: ctx.aliases });
    const candidateRe = jsTs.size <= 80
      ? new RegExp(`(?<![A-Za-z0-9_$])(?:${[...jsTs.keys()].map(escapeRe).join('|')})(?![A-Za-z0-9_$])`, 'g')
      : null;
    const graph = buildGraphData(prodCorpus, testCorpus, ctx, resolver, candidateRe);
    const pkgEntries = collectPackageEntries(resolver, graph.allRels);
    if (pkgEntries.size === 0) {
      for (const rel of graph.allRels) if (ROOT_INDEX_RE.test(rel) && !graph.importedTargets.has(rel)) pkgEntries.add(rel);
    }
    propagateProdDemand(graph, pkgEntries, jsTs, ctx);
    propagateTestDemand(graph, jsTs, ctx);
    exemptTestOnlyInfraModules(graph, pkgEntries, jsTs, prodCorpus, testCorpus, ctx, resolver);
  }
  if (poly.size > 0 && ctx.resolvePolyglot) ctx.resolvePolyglot(poly);
  candidateByName.clear();
  for (const map of [jsTs, poly]) {
    for (const [sym, owners] of map) candidateByName.set(sym, new Set([...(candidateByName.get(sym) ?? []), ...owners]));
  }
}
export { partitionCorpusFiles, resolveJsTsCandidatesByGraph };
