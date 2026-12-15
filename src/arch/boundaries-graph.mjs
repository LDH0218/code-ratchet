import fs from 'node:fs';
import path from 'node:path';
import { parseFileDirectives } from '../contracts.mjs';
import { extractFileImports, isKnownCCppStdlib, isKnownGoStdlib, normalizeNodeBuiltin } from '../imports/index.mjs';
import { scanFileLex } from '../lexer.mjs';
import { isTestFilePath, matchesPathPattern } from '../rules.mjs';
import { resolveGitDir } from '../repo-walk.mjs';

const CACHE_FILENAME = 'code-ratchet.imports.cache.json';
const CACHE_VERSION = 4;
const MAX_CACHE_ENTRIES = 10000;
const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCC_BFS_STARTS = 200;
const MAX_CYCLES_PER_SCC = 8;
const MAX_TRANSITIVE_DEPTH = 32;
const REGEX_CACHE_MAX = 512;

const MANIFEST_FILES = [
  'tsconfig.json', 'tsconfig.base.json', 'jsconfig.json',
  'package.json', 'pnpm-workspace.yaml', 'pyproject.toml', 'go.mod', 'Cargo.toml',
];
const SCOPED_NPM_RE = /^@[A-Za-z0-9._-]+\//;
const POSIX_HEADER_PREFIX_RE = /^(?:sys|arpa|netinet)\//;
const BOUNDARY_IGNORE_RE = /\bratchet-ignore:boundaries(?::([^\s,;*)]+)|(?![A-Za-z0-9_-]))/g;

export const IMPORT_EXTS = [
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.vue', '.svelte', '.py', '.go', '.rs', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
];
export const IMPORT_EXT_SET = new Set(IMPORT_EXTS);

const regexCache = new Map();
const globRegexCache = new Map();

const escapeRegex = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nodeKeyForRel = rel => (rel.endsWith('.go') ? path.posix.dirname(rel) : rel);

function getCached(map, key, factory) {
  let val = map.get(key);
  if (val !== undefined) return val;
  val = factory();
  if (map.size >= REGEX_CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, val);
  return val;
}

export function compileGlobBody(clean, opts = {}) {
  const captureParens = opts.captureParens !== false;
  const nonEmptyStar = Boolean(opts.nonEmptyStar);
  let src = '';
  for (let i = 0; i < clean.length;) {
    if (clean.startsWith('(*)', i)) { src += captureParens ? '([^/]+)' : '[^/]+'; i += 3; }
    else if (clean.startsWith('**/', i) && (i === 0 || clean[i - 1] === '/')) { src += nonEmptyStar ? '(?:.+/)?' : '(?:.*/)?'; i += 3; }
    else if (!nonEmptyStar && clean.startsWith('/**', i) && i + 3 === clean.length) { src += '/.*'; i += 3; }
    else if (clean.startsWith('**', i)) { src += nonEmptyStar ? '.+' : '.*'; i += 2; }
    else if (clean[i] === '*') {
      const wholeSeg = (i === 0 || clean[i - 1] === '/') && (i + 1 === clean.length || clean[i + 1] === '/');
      src += nonEmptyStar && wholeSeg ? '[^/]+' : '[^/]*';
      i += 1;
    } else if (clean[i] === '?') { src += '[^/]'; i += 1; }
    else { src += escapeRegex(clean[i]); i += 1; }
  }
  return src;
}

function compileGlobToRegex(pattern) {
  const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean.includes('*') && !clean.includes('?')) return new RegExp(`^${escapeRegex(clean)}(?:/.*)?$`);
  return new RegExp(`^${compileGlobBody(clean)}$`);
}

export const getRegex = src => getCached(regexCache, src, () => new RegExp(src));
export const getGlobRegex = pat => getCached(globRegexCache, pat, () => compileGlobToRegex(pat));

function matchesAnyFromPattern(rel, patterns) {
  for (const pat of patterns) {
    const re = pat.startsWith('re:') ? getRegex(pat.slice(3)) : getGlobRegex(pat);
    if (re.test(rel)) return true;
  }
  return false;
}

export function matchRulesForFile(rel, rules) {
  const matched = [];
  for (const rule of rules) {
    if (rule.mode === 'off') continue;
    if (rule.kind === 'encapsulate') { matched.push({ rule, captures: [] }); continue; }
    if (rule.fromNot?.length > 0 && matchesAnyFromPattern(rel, rule.fromNot)) continue;
    for (const pat of rule.from) {
      const re = pat.startsWith('re:') ? getRegex(pat.slice(3)) : getGlobRegex(pat);
      const m = re.exec(rel);
      if (m) { matched.push({ rule, captures: m.slice(1) }); break; }
    }
  }
  return matched;
}

function substituteCaptures(pattern, captures, escapeForRegex) {
  if (captures.length === 0 || !pattern.includes('$')) return pattern;
  return pattern.replace(/\$(\d+)/g, (full, num) => {
    const idx = Number(num) - 1;
    if (idx < 0 || idx >= captures.length) return full;
    return escapeForRegex ? escapeRegex(captures[idx]) : captures[idx];
  });
}

function isBareSourceFilePattern(pat) {
  if (!pat || pat.includes('/') || pat.includes('*') || pat.startsWith('node:') || pat.startsWith('@') || pat.includes('::')) {
    return false;
  }
  const ext = path.posix.extname(pat).toLowerCase();
  return ext.length > 0 && IMPORT_EXT_SET.has(ext);
}

export function isAmbiguousBareRootPattern(rawPat) {
  if (!rawPat || rawPat.startsWith('re:') || rawPat.startsWith('ext:') || rawPat.startsWith('path:')) return false;
  if (rawPat.startsWith('node:') || rawPat.startsWith('@') || rawPat.includes('/') || rawPat.includes('*')) return false;
  if (rawPat.includes('::') || rawPat.includes('$') || isBareSourceFilePattern(rawPat)) return false;
  return normalizeNodeBuiltin(rawPat) === null && !isKnownGoStdlib(rawPat) && !isKnownCCppStdlib(rawPat);
}

function isExternalPattern(pat) {
  if (pat.startsWith('node:') || pat.includes('::') || SCOPED_NPM_RE.test(pat) || POSIX_HEADER_PREFIX_RE.test(pat)) {
    return true;
  }
  if (normalizeNodeBuiltin(pat) !== null || isKnownGoStdlib(pat) || isKnownCCppStdlib(pat)) return true;
  return !pat.includes('/') && !pat.includes('*');
}

function matchesInternalPath(pat, edge) {
  if (edge.kind !== 'internal') return false;
  const re = getGlobRegex(pat);
  if (re.test(edge.target)) return true;
  return (edge.isPackageTarget || path.posix.extname(edge.target) === '') && re.test(`${edge.target}/_`);
}

function matchesWildcardModule(pat, candidate) {
  if (pat === 'node:*') return Boolean((normalizeNodeBuiltin(candidate) ?? candidate).startsWith('node:'));
  if (pat.endsWith('.*') && !pat.slice(0, -2).includes('*')) {
    const base = pat.slice(0, -2);
    return candidate === base || candidate.startsWith(`${base}.`);
  }
  if (pat.endsWith('::*') && !pat.slice(0, -3).includes('*')) {
    const base = pat.slice(0, -3);
    return candidate === base || candidate.startsWith(`${base}::`);
  }
  const re = getRegex(`^${pat.split('*').map(escapeRegex).join('.*')}$`);
  return re.test(pat.startsWith('node:') ? (normalizeNodeBuiltin(candidate) ?? candidate) : candidate);
}

function matchesModuleCandidate(pat, candidate) {
  if (!candidate) return false;
  if (pat.includes('*')) return matchesWildcardModule(pat, candidate);
  const normPat = normalizeNodeBuiltin(pat);
  if (normPat) {
    const normCand = normalizeNodeBuiltin(candidate);
    if (normCand && (normCand === normPat || normCand.startsWith(`${normPat}/`))) return true;
  }
  return (
    candidate === pat || candidate.startsWith(`${pat}/`) ||
    candidate.startsWith(`${pat}.`) || candidate.startsWith(`${pat}::`)
  );
}

function matchesExternalPattern(pat, edge) {
  if (edge.kind !== 'stdlib' && edge.kind !== 'external') return false;
  return matchesModuleCandidate(pat, edge.target) ||
    Boolean(edge.raw && edge.raw !== edge.target && matchesModuleCandidate(pat, edge.raw));
}

export function matchesTargetPattern(rawPat, captures, edge) {
  if (rawPat.startsWith('re:')) {
    return getRegex(substituteCaptures(rawPat.slice(3), captures, true)).test(edge.target);
  }
  if (rawPat.startsWith('ext:')) {
    return matchesExternalPattern(substituteCaptures(rawPat.slice(4), captures, false), edge);
  }
  if (rawPat.startsWith('path:')) {
    return matchesInternalPath(substituteCaptures(rawPat.slice(5), captures, false), edge);
  }
  const pat = substituteCaptures(rawPat, captures, false);
  if (isBareSourceFilePattern(pat)) {
    return edge.kind === 'internal' ? matchesInternalPath(pat, edge) : matchesExternalPattern(pat, edge);
  }
  return isExternalPattern(pat) ? matchesExternalPattern(pat, edge) : matchesInternalPath(pat, edge);
}

export function edgeMatchesDenyTransitive(edge, captures, rule) {
  if (!rule.denyTransitive?.length) return false;
  return rule.denyTransitive.some(p => matchesTargetPattern(p, captures, edge)) &&
    !rule.allow.some(p => matchesTargetPattern(p, captures, edge));
}

export function inspectLineIgnoreTokens(directives, commentLines, ln) {
  if (ln <= 0 || !directives?.inlineIgnoresByLine) return null;
  const entry = directives.inlineIgnoresByLine.get(ln);
  if (!entry) return null;
  if (entry === 'all') return '*';
  const ids = [];
  for (const tok of entry) {
    if (tok.startsWith('boundaries-') || tok.startsWith('boundaries:')) ids.push(tok.slice(11));
  }
  if (entry.has('boundaries')) {
    const comment = commentLines?.[ln - 1];
    if (!comment) return '*';
    for (const m of comment.matchAll(BOUNDARY_IGNORE_RE)) {
      if (!m[1]) return '*';
      ids.push(m[1]);
    }
  }
  return ids.length > 0 ? ids : null;
}

export function computeManifestFingerprint(root, aliases = {}) {
  const parts = [];
  for (const name of MANIFEST_FILES) {
    try {
      const st = fs.statSync(path.join(root, name));
      if (st.isFile()) parts.push(`${name}:${st.mtimeMs}:${st.size}`);
    } catch {
      /* manifest absent */
    }
  }
  const sortedAliases = Object.keys(aliases ?? {}).sort().map(k => [k, aliases[k]]);
  return `v${CACHE_VERSION}|a=${JSON.stringify(sortedAliases)}|m=${parts.join(',')}`;
}

function readImportEdgeCache(cachePath, fingerprint) {
  if (!cachePath) return null;
  try {
    const p = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return p?.v === CACHE_VERSION && p.fp === fingerprint && p.files && typeof p.files === 'object' ? p.files : null;
  } catch {
    return null;
  }
}

function writeImportEdgeCache(cachePath, fingerprint, filesMap) {
  if (!cachePath) return;
  const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const entries = Object.entries(filesMap);
    const files = entries.length > MAX_CACHE_ENTRIES ? Object.fromEntries(entries.slice(0, MAX_CACHE_ENTRIES)) : filesMap;
    fs.writeFileSync(tmp, JSON.stringify({ v: CACHE_VERSION, fp: fingerprint, files }), 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch { /* ignore read-only or concurrent cache write failures */ } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup failure */ }
  }
}

function buildEdgeIgnoreMap(edges, directives, commentLines) {
  if (!directives?.inlineIgnoresByLine?.size) return undefined;
  const ign = {};
  let hasAny = false;
  const seenLines = new Set();
  for (const edge of edges) {
    if (seenLines.has(edge.line)) continue;
    seenLines.add(edge.line);
    const a = inspectLineIgnoreTokens(directives, commentLines, edge.line);
    const b = inspectLineIgnoreTokens(directives, commentLines, edge.line - 1);
    if (a === '*' || b === '*') { ign[edge.line] = '*'; hasAny = true; }
    else if (a || b) { ign[edge.line] = [...new Set([...(a ?? []), ...(b ?? [])])]; hasAny = true; }
  }
  return hasAny ? ign : undefined;
}

const isCachedLineIgnored = (ign, ln, ruleId) => {
  const val = ign?.[ln];
  return val === '*' || (Array.isArray(val) && val.includes(ruleId));
};

function toCompactGraphEntry(mtimeMs, size, edges, directives, commentLines) {
  const int = [];
  const ext = [];
  for (const edge of edges) {
    if (edge.importKind === 'mod') continue;
    const isType = edge.importKind === 'type' ? 1 : 0;
    if (edge.kind === 'internal') int.push([edge.target, isType, edge.line]);
    else if (edge.kind === 'stdlib' || edge.kind === 'external') ext.push([edge.target, isType, edge.raw, edge.line]);
  }
  const ign = buildEdgeIgnoreMap(edges, directives, commentLines);
  return ign ? { mtimeMs, size, ignoreFile: false, int, ext, ign } : { mtimeMs, size, ignoreFile: false, int, ext };
}

function loadFileGraphEntry(file, rel, ext, state) {
  let st = null;
  try { const s = fs.statSync(file); if (s.isFile()) st = s; } catch { return null; }
  if (!st) return null;
  const hit = state.diskFiles?.[rel];
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && Array.isArray(hit.int) && Array.isArray(hit.ext)) {
    state.nextDiskFiles[rel] = hit;
    return hit;
  }
  let entry = null;
  const pre = state.extractedByRel?.get(rel);
  if (pre) {
    entry = pre.directives?.ignoreFile
      ? { mtimeMs: st.mtimeMs, size: st.size, ignoreFile: true, int: [], ext: [] }
      : toCompactGraphEntry(st.mtimeMs, st.size, pre.edges, pre.directives, pre.lex?.commentLines);
  } else if (st.size > MAX_SCANNED_FILE_BYTES) {
    entry = { mtimeMs: st.mtimeMs, size: st.size, ignoreFile: true, int: [], ext: [] };
  } else {
    const cached = state.lexCache?.get(rel);
    const content = cached?.content ?? state.readFileFn(file);
    if (content != null) {
      const directives = cached?.directives ?? parseFileDirectives(content, ext);
      if (directives.ignoreFile) entry = { mtimeMs: st.mtimeMs, size: st.size, ignoreFile: true, int: [], ext: [] };
      else {
        const lex = cached?.lex ?? scanFileLex(content, ext);
        entry = toCompactGraphEntry(
          st.mtimeMs, st.size, extractFileImports(content, rel, ext, state.resolver, lex), directives, lex.commentLines
        );
      }
    }
  }
  if (!entry) return null;
  state.nextDiskFiles[rel] = entry;
  state.cacheDirty = true;
  return entry;
}

function popTarjanComponent(sccStack, onStack, root) {
  const comp = [];
  while (sccStack.length > 0) {
    const n = sccStack.pop();
    onStack.delete(n);
    comp.push(n);
    if (n === root) break;
  }
  return comp;
}

function findTarjanSccs(adj) {
  const nodes = [...adj.keys()].sort();
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const sccStack = [];
  const sccs = [];
  const pushNode = v => { indices.set(v, nextIndex); lowlink.set(v, nextIndex++); sccStack.push(v); onStack.add(v); };

  for (const start of nodes) {
    if (indices.has(start)) continue;
    pushNode(start);
    const callStack = [{ v: start, neighbors: adj.get(start) ?? [], i: 0 }];
    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame.i < frame.neighbors.length) {
        const w = frame.neighbors[frame.i++];
        if (!indices.has(w)) { pushNode(w); callStack.push({ v: w, neighbors: adj.get(w) ?? [], i: 0 }); }
        else if (onStack.has(w)) lowlink.set(frame.v, Math.min(lowlink.get(frame.v), indices.get(w)));
        continue;
      }
      callStack.pop();
      if (lowlink.get(frame.v) === indices.get(frame.v)) {
        const comp = popTarjanComponent(sccStack, onStack, frame.v);
        if (comp.length >= 2) sccs.push(comp.sort());
      }
      if (callStack.length > 0) {
        const p = callStack[callStack.length - 1];
        lowlink.set(p.v, Math.min(lowlink.get(p.v), lowlink.get(frame.v)));
      }
    }
  }
  return sccs;
}

function reconstructRotatedCycle(start, endNode, parent) {
  const nodes = [endNode];
  for (let cur = endNode; cur !== start;) { cur = parent.get(cur); nodes.push(cur); }
  nodes.reverse();
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i++) if (nodes[i] < nodes[minIdx]) minIdx = i;
  return [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
}

function findShortestCycleFrom(start, localAdj, maxLen) {
  const dist = new Map();
  const parent = new Map();
  const queue = [];
  for (const w of localAdj.get(start) ?? []) {
    dist.set(w, 1);
    parent.set(w, start);
    queue.push(w);
  }
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    const d = dist.get(u);
    if (d + 1 > maxLen) break;
    for (const w of localAdj.get(u) ?? []) {
      if (w === start) return reconstructRotatedCycle(start, u, parent);
      if (!dist.has(w) && d + 1 < maxLen) { dist.set(w, d + 1); parent.set(w, u); queue.push(w); }
    }
  }
  return null;
}

function extractCanonicalCycle(comp, localAdj) {
  let best = null;
  for (let i = 0; i < Math.min(comp.length, MAX_SCC_BFS_STARTS); i++) {
    const nodes = findShortestCycleFrom(comp[i], localAdj, best ? best.length : Infinity);
    if (!nodes) continue;
    const key = [...nodes, nodes[0]].join(' -> ');
    if (!best || nodes.length < best.length || (nodes.length === best.length && key < best.key)) {
      best = { key, nodes, length: nodes.length };
    }
  }
  return best;
}

function extractCyclesFromScc(comp, adj) {
  const compSet = new Set(comp);
  const localAdj = new Map(comp.map(u => [u, (adj.get(u) ?? []).filter(v => compSet.has(v))]));
  const found = [];
  for (let k = 0; k < MAX_CYCLES_PER_SCC; k++) {
    const cycle = extractCanonicalCycle(comp, localAdj);
    if (!cycle) break;
    found.push(cycle);
    for (let i = 0; i < cycle.nodes.length; i++) {
      const u = cycle.nodes[i];
      const v = cycle.nodes[(i + 1) % cycle.nodes.length];
      localAdj.set(u, (localAdj.get(u) ?? []).filter(w => w !== v));
    }
  }
  return found;
}

function computeRepoCycles(entriesByRel, bCfg) {
  const rawEdgesByNode = new Map();
  for (const [rel, entry] of entriesByRel) {
    if (bCfg.noCycles.exclude.some(ex => matchesPathPattern(rel, ex))) continue;
    const nodeKey = nodeKeyForRel(rel);
    let edgeSet = rawEdgesByNode.get(nodeKey);
    if (!edgeSet) { edgeSet = new Set(); rawEdgesByNode.set(nodeKey, edgeSet); }
    for (const [target, isTypeOnly, ln] of entry.int) {
      if ((bCfg.noCycles.ignoreTypeImports && isTypeOnly) || isCachedLineIgnored(entry.ign, ln, 'cycle')) continue;
      if (target && target !== nodeKey) edgeSet.add(target);
    }
  }
  const adj = new Map();
  for (const [u, targets] of rawEdgesByNode) {
    adj.set(u, [...targets].filter(v => v !== u && rawEdgesByNode.has(v)).sort());
  }
  const detailsByKey = new Map();
  for (const comp of findTarjanSccs(adj)) {
    for (const cycle of extractCyclesFromScc(comp, adj)) {
      if (!detailsByKey.has(cycle.key)) detailsByKey.set(cycle.key, cycle);
    }
  }
  const currentBoundaryCycles = [...detailsByKey.keys()].sort();
  return { currentBoundaryCycles, boundaryCycleDetails: currentBoundaryCycles.map(k => detailsByKey.get(k)) };
}

const toIntEdge = t => ({ kind: 'internal', target: t[0], raw: t[0], importKind: t[1] ? 'type' : 'value', line: t[2] ?? 1 });
const toExtEdge = t => ({ kind: 'external', target: t[0], raw: t[2] ?? t[0], importKind: t[1] ? 'type' : 'value', line: t[3] ?? 1 });

function indexFileForReverseTaint(rel, entry, rule, revAdj, tainted) {
  const u = nodeKeyForRel(rel);
  for (const t of entry.int) {
    if ((rule.ignoreTypeImports && t[1]) || isCachedLineIgnored(entry.ign, t[2], rule.id)) continue;
    const target = t[0];
    if (!target || target === rel || target === u) continue;
    let rev = revAdj.get(target);
    if (!rev) { rev = new Set(); revAdj.set(target, rev); }
    rev.add(u);
    if (edgeMatchesDenyTransitive(toIntEdge(t), [], rule)) tainted.add(u);
  }
  for (const t of entry.ext) {
    if ((rule.ignoreTypeImports && t[1]) || isCachedLineIgnored(entry.ign, t[3], rule.id)) continue;
    if (edgeMatchesDenyTransitive(toExtEdge(t), [], rule)) tainted.add(u);
  }
}

function computeReverseReachableTaint(entriesByRel, rule) {
  const revAdj = new Map();
  const tainted = new Set();
  for (const [rel, entry] of entriesByRel) indexFileForReverseTaint(rel, entry, rule, revAdj, tainted);
  if (tainted.size === 0) return tainted;
  const canReach = new Set(tainted);
  const queue = [...tainted].map(node => ({ node, depth: 0 }));
  for (let head = 0; head < queue.length; head++) {
    const { node, depth } = queue[head];
    if (depth >= MAX_TRANSITIVE_DEPTH) continue;
    for (const prev of revAdj.get(node) ?? []) {
      if (!canReach.has(prev)) { canReach.add(prev); queue.push({ node: prev, depth: depth + 1 }); }
    }
  }
  return canReach;
}

function reconstructTransitiveChain(startRel, startNode, endNode, target, parent) {
  const mid = [];
  for (let cur = endNode; cur !== startNode;) { mid.push(cur); cur = parent.get(cur); }
  mid.reverse();
  return [startRel, ...mid, target];
}

function scanTransitiveEdgesAtNode(entry, node, step, bfs) {
  for (const t of entry.ext) {
    if ((bfs.rule.ignoreTypeImports && t[1]) || isCachedLineIgnored(entry.ign, t[3], bfs.rule.id)) continue;
    const edgeObj = toExtEdge(t);
    if (edgeMatchesDenyTransitive(edgeObj, bfs.captures, bfs.rule)) {
      bfs.onMatch(edgeObj, node, step.isDirect ? edgeObj.line : step.firstLine, step.isDirect);
    }
  }
  for (const t of entry.int) {
    if ((bfs.rule.ignoreTypeImports && t[1]) || isCachedLineIgnored(entry.ign, t[2], bfs.rule.id)) continue;
    const edgeObj = toIntEdge(t);
    if (!edgeObj.target || edgeObj.target === node) continue;
    const lineNum = step.isDirect ? edgeObj.line : step.firstLine;
    if (edgeMatchesDenyTransitive(edgeObj, bfs.captures, bfs.rule)) bfs.onMatch(edgeObj, node, lineNum, step.isDirect);
    if (step.depth < MAX_TRANSITIVE_DEPTH && !bfs.visited.has(edgeObj.target) && bfs.entriesByNode.has(edgeObj.target) &&
      (!bfs.canReach || bfs.canReach.has(edgeObj.target))) {
      bfs.visited.add(edgeObj.target);
      bfs.parent.set(edgeObj.target, node);
      bfs.firstLineByNode.set(edgeObj.target, lineNum);
      bfs.queue.push({ node: edgeObj.target, depth: step.depth + 1 });
    }
  }
}

function findTransitiveHitsFromFile(startRel, startEntry, captures, rule, entriesByNode, canReach) {
  const startNode = nodeKeyForRel(startRel);
  const visited = new Set([startNode]);
  const parent = new Map();
  const firstLineByNode = new Map();
  const seenTargets = new Set();
  const queue = [];
  const hits = [];
  const onMatch = (edgeObj, endNode, firstLine, isDirect) => {
    if (seenTargets.has(edgeObj.target)) return;
    if (isDirect && rule.deny.length > 0 && rule.deny.some(p => matchesTargetPattern(p, captures, edgeObj))) return;
    seenTargets.add(edgeObj.target);
    const chain = isDirect ? [startRel, edgeObj.target] : reconstructTransitiveChain(startRel, startNode, endNode, edgeObj.target, parent);
    hits.push({
      ruleId: rule.id, mode: rule.mode, message: rule.message, file: startRel, line: firstLine,
      target: edgeObj.target, raw: edgeObj.raw, kind: edgeObj.kind, key: `${startRel} ~~> ${edgeObj.target}`,
      isTransitive: true, chain,
    });
  };
  const bfs = { rule, captures, visited, parent, firstLineByNode, queue, entriesByNode, canReach, onMatch };
  scanTransitiveEdgesAtNode(startEntry, startNode, { isDirect: true, firstLine: 1, depth: 0 }, bfs);
  for (let head = 0; head < queue.length; head++) {
    const { node: u, depth } = queue[head];
    const step = { isDirect: false, firstLine: firstLineByNode.get(u), depth };
    for (const entry of entriesByNode.get(u) ?? []) scanTransitiveEdgesAtNode(entry, u, step, bfs);
  }
  return hits;
}

function collectTransitiveViolations(entriesByRel, transitiveRules) {
  const entriesByNode = new Map();
  for (const [rel, entry] of entriesByRel) {
    const node = nodeKeyForRel(rel);
    let list = entriesByNode.get(node);
    if (!list) { list = []; entriesByNode.set(node, list); }
    list.push(entry);
  }
  const allHits = [];
  for (const rule of transitiveRules) {
    const hasCaptureRef = rule.denyTransitive.some(p => p.includes('$')) || rule.allow.some(p => p.includes('$'));
    const canReach = hasCaptureRef ? null : computeReverseReachableTaint(entriesByRel, rule);
    if (canReach && canReach.size === 0) continue;
    for (const [rel, entry] of entriesByRel) {
      if (canReach && !canReach.has(nodeKeyForRel(rel))) continue;
      const matched = matchRulesForFile(rel, [rule]);
      if (matched.length === 0) continue;
      allHits.push(...findTransitiveHitsFromFile(rel, entry, matched[0].captures, rule, entriesByNode, canReach));
    }
  }
  return allHits;
}

export function analyzeRepoGraph(root, config, bCfg, resolver, options) {
  const { walkFn, relFn, readFileFn, scanExts, lexCache, extractedByRel, readOnly, runCycles, transitiveRules } = options;
  const allFiles = walkFn(root, config.roots ?? ['.'], scanExts, config.ignore ?? [], null);
  const gitDir = resolveGitDir(root);
  const cachePath = gitDir ? path.join(gitDir, CACHE_FILENAME) : null;
  const fingerprint = computeManifestFingerprint(root, bCfg.aliases);
  const diskFiles = readImportEdgeCache(cachePath, fingerprint);
  const state = {
    diskFiles, nextDiskFiles: diskFiles ? { ...diskFiles } : {}, cacheDirty: !diskFiles,
    resolver, lexCache, extractedByRel, readFileFn,
  };

  const entriesByRel = new Map();
  const seenRelSet = new Set();
  for (const file of allFiles) {
    const rel = relFn(root, file);
    if ((!bCfg.includeTests && isTestFilePath(rel)) || bCfg.exclude.some(ex => matchesPathPattern(rel, ex))) continue;
    seenRelSet.add(rel);
    const entry = loadFileGraphEntry(file, rel, path.posix.extname(rel), state);
    if (entry && !entry.ignoreFile) entriesByRel.set(rel, entry);
  }

  for (const cachedRel of Object.keys(state.nextDiskFiles)) {
    if (!seenRelSet.has(cachedRel)) { delete state.nextDiskFiles[cachedRel]; state.cacheDirty = true; }
  }
  if (state.cacheDirty && cachePath && !readOnly) writeImportEdgeCache(cachePath, fingerprint, state.nextDiskFiles);

  const cycleRes = runCycles
    ? computeRepoCycles(entriesByRel, bCfg)
    : { currentBoundaryCycles: [], boundaryCycleDetails: [], cyclesSkipped: bCfg.noCycles.enabled };
  const transitiveHits = transitiveRules?.length > 0 ? collectTransitiveViolations(entriesByRel, transitiveRules) : [];
  return { ...cycleRes, transitiveHits };
}
