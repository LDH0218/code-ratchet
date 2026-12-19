import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeRepoGraph, compileGlobBody, computeManifestFingerprint, edgeMatchesDenyTransitive,
  getGlobRegex, getRegex, IMPORT_EXTS, IMPORT_EXT_SET, inspectLineIgnoreTokens,
  isAmbiguousBareRootPattern, matchesTargetPattern, matchRulesForFile, nodeKeyForRel,
} from './boundaries-graph.mjs';
import { extractDirPrefixesFromPatterns, extractRepoPathRefs } from './path-refs.mjs';
import { parseFileDirectives } from '../contracts.mjs';
import { createProjectResolver, extractFileImports } from '../imports/index.mjs';
import { scanFileLex } from '../lexer.mjs';
import { relPath, walkSourceFiles } from '../repo-walk.mjs';
import { isInRoots, isTestFilePath, matchesPathPattern } from '../rules.mjs';

const VALID_MODES = ['off', 'warn', 'error'];
const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;
const RESOLVER_CACHE_MAX = 16;
const ENC_CACHE_MAX = 256;
const DEFAULT_ENCAPSULATE_PUBLIC = ['index.*', 'public.*', '__init__.py', 'mod.rs'];

const CORE_DIR_CANDIDATES = ['src/core', 'core', 'src/domain', 'domain', 'src/engine', 'engine'];
const OUTER_DIR_CANDIDATES = [
  'src/app', 'src/features', 'src/routes', 'src/pages', 'src/ui', 'src/components',
  'src/services', 'src/adapters', 'src/infra', 'src/cli', 'src/api',
  'app', 'ui', 'services', 'adapters', 'infra', 'cli', 'cmd', 'handlers', 'api',
];
const INTERNAL_CORE_SUBDIRS = ['core', 'domain', 'engine'];
const INTERNAL_OUTER_SUBDIRS = ['app', 'ui', 'services', 'adapters', 'infra', 'cli', 'handlers', 'api'];
const LIB_OUTER_CANDIDATES = ['app', 'components'];
const WORKSPACE_CONTAINERS = [
  { parent: 'crates', suffix: 'src' },
  { parent: 'packages', suffix: 'src' },
  { parent: 'apps', suffix: 'src' },
  { parent: 'scripts', suffix: '' },
];
const NESTED_CORE_SUBDIRS = ['core', 'domain', 'engine'];
const NESTED_OUTER_SUBDIRS = ['cli', 'commands', 'adapters', 'ui', 'subjects', 'services', 'app', 'infra', 'api'];
const SKIP_SUBDIR_NAMES = new Set(['node_modules', 'target', 'dist', 'build']);

const resolverLru = new Map();
const encDirRegexCache = new Map();

const isPlainObject = val => val !== null && typeof val === 'object' && !Array.isArray(val);

function getEncDirRegex(pattern) {
  let re = encDirRegexCache.get(pattern);
  if (re) return re;
  const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/(?:\/\*\*|\/)+$/, '');
  re = new RegExp(`^(${compileGlobBody(clean, { captureParens: false, nonEmptyStar: true })})/(.+)$`);
  if (encDirRegexCache.size >= ENC_CACHE_MAX) encDirRegexCache.delete(encDirRegexCache.keys().next().value);
  encDirRegexCache.set(pattern, re);
  return re;
}

function isBoundaryLineIgnored(directives, commentLines, lineNum, ruleId) {
  if (!directives?.inlineIgnoresByLine?.size) return false;
  for (const ln of [lineNum, lineNum - 1]) {
    const toks = inspectLineIgnoreTokens(directives, commentLines, ln);
    if (toks === '*' || (Array.isArray(toks) && toks.includes(ruleId))) return true;
  }
  return false;
}

function matchesPublicFacade(subPath, publicPatterns) {
  const noExt = path.posix.extname(subPath) === '';
  for (const pat of publicPatterns) {
    if (getGlobRegex(pat).test(subPath)) return true;
    if (noExt && pat.endsWith('.*') && !pat.slice(0, -2).includes('*') && subPath === pat.slice(0, -2)) return true;
  }
  return false;
}

function checkEncapsulateViolation(edge, rel, rule) {
  if (edge.kind !== 'internal' || edge.target === rel) return null;
  if (rule.ignoreTypeImports && edge.importKind === 'type') return null;
  for (const dirPat of rule.dirs) {
    const m = dirPat.startsWith('re:') ? getRegex(dirPat.slice(3)).exec(edge.target) : getEncDirRegex(dirPat).exec(edge.target);
    if (!m) continue;
    const moduleRoot = m[1] ?? m[0];
    const subPath = m[2] ?? (edge.target.startsWith(`${moduleRoot}/`) ? edge.target.slice(moduleRoot.length + 1) : '');
    if (!subPath || rel === moduleRoot || rel.startsWith(`${moduleRoot}/`)) continue;
    if (matchesPublicFacade(subPath, rule.public)) continue;
    return rule.message || `import '${moduleRoot}' via its public facade instead of deep path '${edge.target}'`;
  }
  return null;
}

function evaluateEdgeAgainstRule(edge, rel, rule, captures, includeDirectTransitive) {
  if (rule.kind === 'encapsulate') {
    const msg = checkEncapsulateViolation(edge, rel, rule);
    return msg === null ? null : { message: msg, isDirectTransitive: false };
  }
  if (rule.ignoreTypeImports && edge.importKind === 'type') return null;
  if (edge.kind === 'internal' && edge.target === rel) return null;
  const allowHit = rule.allow.some(p => matchesTargetPattern(p, captures, edge));
  if (rule.deny.length > 0) {
    if (!allowHit && rule.deny.some(p => matchesTargetPattern(p, captures, edge))) {
      return { message: rule.message, isDirectTransitive: false };
    }
  } else if (rule.allow.length > 0 && !rule.denyTransitive?.length) {
    if ((edge.kind === 'internal' || rule.denyExternal) && !allowHit) {
      return { message: rule.message, isDirectTransitive: false };
    }
  }
  if (includeDirectTransitive && edgeMatchesDenyTransitive(edge, captures, rule)) {
    return { message: rule.message, isDirectTransitive: true };
  }
  return null;
}

function matchesPathRulePattern(rawPat, captures, target) {
  return matchesTargetPattern(rawPat.startsWith('re:') ? rawPat : `path:${rawPat.replace(/^path:/, '')}`, captures, {
    kind: 'internal', target, raw: target, isPackageTarget: false,
  });
}

function collectRulePathViolations(rel, rule, captures, ctx, violations) {
  if (!rule.denyPaths?.length) return;
  const { edges, codeWithStringsLines, directives, commentLines } = ctx;
  const seenOcc = new Set();
  const pushHit = (line, target, raw) => {
    if (isBoundaryLineIgnored(directives, commentLines, line, rule.id)) return;
    if (rule.allowPaths?.some(p => matchesPathRulePattern(p, captures, target))) return;
    if (!rule.denyPaths.some(p => matchesPathRulePattern(p, captures, target))) return;
    const occKey = `${line}:${target}`;
    if (seenOcc.has(occKey)) return;
    seenOcc.add(occKey);
    violations.push({
      ruleId: rule.id, mode: rule.mode, message: rule.message,
      file: rel, line, target: `path:${target}`, raw, kind: 'path',
      key: `${rel} -> path:${target}`,
    });
  };
  for (const edge of edges) {
    if (edge.kind === 'internal' && edge.target !== rel) pushHit(edge.line, edge.target, edge.raw);
  }
  if (!codeWithStringsLines) return;
  const dirPrefixes = extractDirPrefixesFromPatterns(rule.denyPaths);
  for (const ref of extractRepoPathRefs(codeWithStringsLines, dirPrefixes, { allowWebAssetLeadingSlash: true })) {
    pushHit(ref.line, ref.target, ref.raw);
  }
}

function findFileRuleViolations(rel, edges, matchedRules, directives, commentLines, opts = {}) {
  const includeDirectTransitive = Boolean(opts.includeDirectTransitive);
  const codeWithStringsLines = opts.codeWithStringsLines ?? null;
  const violations = [];
  for (const { rule, captures } of matchedRules) {
    const seenOcc = new Set();
    for (const edge of edges) {
      if (isBoundaryLineIgnored(directives, commentLines, edge.line, rule.id)) continue;
      const verdict = evaluateEdgeAgainstRule(edge, rel, rule, captures, includeDirectTransitive);
      if (!verdict) continue;
      const occKey = `${edge.line}:${edge.target}`;
      if (seenOcc.has(occKey)) continue;
      seenOcc.add(occKey);
      violations.push({
        ruleId: rule.id, mode: rule.mode, message: verdict.message,
        file: rel, line: edge.line, target: edge.target, raw: edge.raw, kind: edge.kind,
        key: verdict.isDirectTransitive ? `${rel} ~~> ${edge.target}` : `${rel} -> ${edge.target}`,
        ...(verdict.isDirectTransitive ? { directKey: `${rel} -> ${edge.target}` } : {}),
      });
    }
    collectRulePathViolations(rel, rule, captures, { edges, codeWithStringsLines, directives, commentLines }, violations);
  }
  return violations;
}

function makeDisabledConfig() {
  return {
    enabled: false, mode: 'off', noCycles: { enabled: false, mode: 'off', ignoreTypeImports: true, exclude: [] },
    includeTests: false, ignoreTypeImports: false, exclude: [], aliases: {},
    rules: [], encapsulate: [], baseline: { edges: {}, cycles: [], sccs: [] },
  };
}

function normalizeNoCycles(rawNoCycles, parentMode) {
  if (rawNoCycles === true) return { enabled: true, mode: parentMode, ignoreTypeImports: true, exclude: [] };
  if (!isPlainObject(rawNoCycles)) return { enabled: false, mode: 'off', ignoreTypeImports: true, exclude: [] };
  const ncMode = VALID_MODES.includes(rawNoCycles.mode) ? rawNoCycles.mode : parentMode;
  const ncEnabled = rawNoCycles.enabled !== false && ncMode !== 'off';
  return {
    enabled: ncEnabled,
    mode: ncEnabled ? ncMode : 'off',
    ignoreTypeImports: rawNoCycles.ignoreTypeImports !== false,
    exclude: Array.isArray(rawNoCycles.exclude) ? [...rawNoCycles.exclude] : [],
  };
}

function normalizeRule(rule, parentMode, defaultIgnoreTypes) {
  return {
    id: rule.id, kind: 'rule', description: rule.description ?? '', message: rule.message ?? '',
    mode: VALID_MODES.includes(rule.mode) ? rule.mode : parentMode,
    from: Array.isArray(rule.from) ? [...rule.from] : [rule.from],
    fromNot: Array.isArray(rule.fromNot) ? [...rule.fromNot] : (typeof rule.fromNot === 'string' ? [rule.fromNot] : []),
    deny: Array.isArray(rule.deny) ? [...rule.deny] : [],
    allow: Array.isArray(rule.allow) ? [...rule.allow] : [],
    denyTransitive: Array.isArray(rule.denyTransitive) ? [...rule.denyTransitive] : [],
    denyPaths: Array.isArray(rule.denyPaths) ? [...rule.denyPaths] : [],
    allowPaths: Array.isArray(rule.allowPaths) ? [...rule.allowPaths] : [],
    denyExternal: rule.denyExternal === true,
    ignoreTypeImports: typeof rule.ignoreTypeImports === 'boolean' ? rule.ignoreTypeImports : defaultIgnoreTypes,
  };
}

function normalizeEncapsulate(entry, idx, parentMode, defaultIgnoreTypes) {
  return {
    id: entry.id ?? `encapsulate-${idx}`, kind: 'encapsulate', description: '', message: entry.message ?? '',
    mode: VALID_MODES.includes(entry.mode) ? entry.mode : parentMode,
    dirs: Array.isArray(entry.dirs) ? [...entry.dirs] : [entry.dirs],
    public: Array.isArray(entry.public) ? [...entry.public] : [...DEFAULT_ENCAPSULATE_PUBLIC],
    ignoreTypeImports: typeof entry.ignoreTypeImports === 'boolean' ? entry.ignoreTypeImports : defaultIgnoreTypes,
    from: ['**'], fromNot: [], deny: [], allow: [], denyTransitive: [], denyPaths: [], allowPaths: [], denyExternal: false,
  };
}

function normalizeBaseline(rawBaseline) {
  const edges = {};
  if (isPlainObject(rawBaseline?.edges)) {
    for (const [k, v] of Object.entries(rawBaseline.edges)) edges[k] = Array.isArray(v) ? [...v] : [];
  }
  const sccs = Array.isArray(rawBaseline?.sccs)
    ? rawBaseline.sccs
        .filter(s => isPlainObject(s) && Array.isArray(s.nodes) && typeof s.edges === 'number')
        .map(s => ({ nodes: [...s.nodes], edges: s.edges }))
    : [];
  return { edges, cycles: Array.isArray(rawBaseline?.cycles) ? [...rawBaseline.cycles] : [], sccs };
}

export function resolveBoundariesConfig(raw) {
  if (raw === undefined || raw === null || raw === false) return makeDisabledConfig();
  if (typeof raw === 'string') {
    const mode = VALID_MODES.includes(raw) ? raw : 'off';
    return mode === 'off'
      ? makeDisabledConfig()
      : { ...makeDisabledConfig(), enabled: true, mode, noCycles: { enabled: true, mode, ignoreTypeImports: true, exclude: [] } };
  }
  if (!isPlainObject(raw)) return makeDisabledConfig();

  const mode = VALID_MODES.includes(raw.mode) ? raw.mode : 'error';
  if (mode === 'off') return makeDisabledConfig();

  const ignoreTypeImports = raw.ignoreTypeImports === true;
  const noCycles = normalizeNoCycles(raw.noCycles, mode);
  const rawRules = Array.isArray(raw.rules) ? raw.rules.map(r => normalizeRule(r, mode, ignoreTypeImports)) : [];
  const encapsulate = Array.isArray(raw.encapsulate)
    ? raw.encapsulate.map((e, i) => normalizeEncapsulate(e, i, mode, ignoreTypeImports))
    : [];
  const rules = [...rawRules, ...encapsulate];
  const enabled = rules.some(r => r.mode !== 'off') || (noCycles.enabled && noCycles.mode !== 'off');
  return {
    enabled, mode, noCycles, includeTests: raw.includeTests === true, ignoreTypeImports,
    exclude: Array.isArray(raw.exclude) ? [...raw.exclude] : [],
    aliases: isPlainObject(raw.aliases) ? { ...raw.aliases } : {},
    rules, encapsulate, baseline: normalizeBaseline(raw.baseline),
  };
}

function readSourceSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size <= MAX_SCANNED_FILE_BYTES ? fs.readFileSync(filePath, 'utf8') : null;
  } catch {
    return null;
  }
}

function resolveScanExts(config) {
  if (!Array.isArray(config?.extensions) || config.extensions.length === 0) return IMPORT_EXTS;
  return config.extensions.filter(e => IMPORT_EXT_SET.has(e));
}

function getCachedProjectResolver(root, aliases) {
  const absRoot = path.resolve(root);
  const key = `${absRoot}::${computeManifestFingerprint(absRoot, aliases)}`;
  const hit = resolverLru.get(key);
  if (hit) {
    resolverLru.delete(key);
    resolverLru.set(key, hit);
    return hit;
  }
  const resolver = createProjectResolver(absRoot, { aliases });
  if (resolverLru.size >= RESOLVER_CACHE_MAX) resolverLru.delete(resolverLru.keys().next().value);
  resolverLru.set(key, resolver);
  return resolver;
}

function recordRuleHits(hits, edgeKeysByRule, detailsByRule) {
  for (const hit of hits) {
    let keySet = edgeKeysByRule.get(hit.ruleId);
    if (!keySet) { keySet = new Set(); edgeKeysByRule.set(hit.ruleId, keySet); }
    keySet.add(hit.key);
    let list = detailsByRule.get(hit.ruleId);
    if (!list) { list = []; detailsByRule.set(hit.ruleId, list); }
    list.push(hit);
  }
}

function finalizeEdgeMaps(edgeKeysByRule, detailsByRule) {
  const currentBoundaryEdges = {};
  const boundaryEdgeDetails = {};
  for (const ruleId of [...edgeKeysByRule.keys()].sort()) {
    currentBoundaryEdges[ruleId] = [...edgeKeysByRule.get(ruleId)].sort();
    boundaryEdgeDetails[ruleId] = detailsByRule.get(ruleId).sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.target.localeCompare(b.target) || a.key.localeCompare(b.key)
    );
  }
  return { currentBoundaryEdges, boundaryEdgeDetails };
}

function measureDirectRuleEdges(root, config, bCfg, ctx, edgeKeysByRule, detailsByRule) {
  const activeRules = bCfg.rules.filter(
    r => r.mode !== 'off' && (r.kind === 'encapsulate' || r.deny.length > 0 || r.denyPaths.length > 0 || (r.allow.length > 0 && r.denyTransitive.length === 0))
  );
  if (activeRules.length === 0) return;

  const { walkFn, relFn, readFileFn, scanExts, lexCache, resolver, extractedByRel, filterRelSet } = ctx;
  const ruleFiles = walkFn(root, config.roots ?? ['.'], scanExts, config.ignore ?? [], filterRelSet);
  for (const file of ruleFiles) {
    const rel = relFn(root, file);
    if (!bCfg.includeTests && isTestFilePath(rel)) continue;
    if (bCfg.exclude.some(ex => matchesPathPattern(rel, ex))) continue;
    const matchedRules = matchRulesForFile(rel, activeRules);
    if (matchedRules.length === 0) continue;

    const ext = path.posix.extname(rel);
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? readFileFn(file);
    if (content == null) continue;
    const directives = cached?.directives ?? parseFileDirectives(content, ext);
    if (directives.ignoreFile) {
      extractedByRel.set(rel, { directives, lex: null, edges: [] });
      continue;
    }
    const lex = cached?.lex ?? scanFileLex(content, ext);
    const edges = extractFileImports(content, rel, ext, resolver, lex);
    extractedByRel.set(rel, { directives, lex, edges });
    recordRuleHits(
      findFileRuleViolations(rel, edges, matchedRules, directives, lex.commentLines, { codeWithStringsLines: lex.codeWithStringsLines }),
      edgeKeysByRule, detailsByRule
    );
  }
}

function isExistingFile(root, relFile) {
  try { return fs.statSync(path.join(root, relFile)).isFile(); } catch { return false; }
}

function collectBoundaryConfigWarnings(root, bCfg) {
  const warnings = [];
  const seen = new Set();
  for (const rule of bCfg.rules) {
    if (rule.mode === 'off' || rule.kind === 'encapsulate') continue;
    for (const rawPat of [...rule.deny, ...rule.allow, ...rule.denyTransitive]) {
      if (!isAmbiguousBareRootPattern(rawPat)) continue;
      const key = `${rule.id}::${rawPat}`;
      if (seen.has(key) || !isExistingFile(root, rawPat)) continue;
      seen.add(key);
      warnings.push(
        `[boundaries:config-warn] rule '${rule.id}' pattern '${rawPat}' matches external packages only, ` +
          `but '${rawPat}' exists at repo root — use 'path:${rawPat}' for internal imports or 'ext:${rawPat}' to silence`
      );
    }
  }
  return warnings;
}

export function measureBoundaries(root, config, options = {}) {
  const empty = {
    currentBoundaryEdges: {}, boundaryEdgeDetails: {},
    currentBoundaryCycles: [], boundaryCycleDetails: [], boundarySccs: [], boundaryConfigWarnings: [],
  };
  const bCfg = resolveBoundariesConfig(config?.boundaries);
  const scanExts = resolveScanExts(config);
  if (scanExts.length === 0) return empty;

  const walkFn = options.walkSourceFiles ?? walkSourceFiles;
  const relFn = options.relPath ?? relPath;
  const readFileFn = options.readFileSafe ?? readSourceSafe;
  const lexCache = options.lexCache ?? null;
  const shouldWarmImportsCache = !options.readOnly && !options.isHook && !options.filterRelSet;

  if (!bCfg.enabled) {
    if (shouldWarmImportsCache) {
      analyzeRepoGraph(root, config, bCfg, createProjectResolver(root, { aliases: bCfg.aliases }), {
        walkFn, relFn, readFileFn, scanExts, lexCache, extractedByRel: new Map(),
        readOnly: false, runCycles: false, transitiveRules: [],
      });
    }
    return empty;
  }

  const resolver = createProjectResolver(root, { aliases: bCfg.aliases });
  const extractedByRel = new Map();
  const edgeKeysByRule = new Map();
  const detailsByRule = new Map();

  measureDirectRuleEdges(
    root, config, bCfg,
    { walkFn, relFn, readFileFn, scanExts, lexCache, resolver, extractedByRel, filterRelSet: options.filterRelSet ?? null },
    edgeKeysByRule, detailsByRule
  );

  const runCycles =
    bCfg.noCycles.enabled && bCfg.noCycles.mode !== 'off' && !(options.skipWarnings && bCfg.noCycles.mode === 'warn');
  const transitiveRules = bCfg.rules.filter(
    r => r.mode !== 'off' && r.denyTransitive.length > 0 && !(options.skipWarnings && r.mode === 'warn')
  );
  const skippedTransitiveRuleIds = bCfg.rules
    .filter(r => r.mode === 'warn' && r.denyTransitive.length > 0 && Boolean(options.skipWarnings))
    .map(r => r.id);

  let cycleRes = { currentBoundaryCycles: [], boundaryCycleDetails: [], boundarySccs: [], cyclesSkipped: bCfg.noCycles.enabled };
  if (runCycles || transitiveRules.length > 0 || shouldWarmImportsCache) {
    const graphRes = analyzeRepoGraph(root, config, bCfg, resolver, {
      walkFn, relFn, readFileFn, scanExts, lexCache, extractedByRel,
      readOnly: Boolean(options.readOnly), runCycles, transitiveRules,
    });
    recordRuleHits(graphRes.transitiveHits, edgeKeysByRule, detailsByRule);
    cycleRes = {
      currentBoundaryCycles: graphRes.currentBoundaryCycles,
      boundaryCycleDetails: graphRes.boundaryCycleDetails,
      boundarySccs: graphRes.boundarySccs ?? [],
      ...(graphRes.cyclesSkipped ? { cyclesSkipped: true } : {}),
    };
  }

  const boundaryConfigWarnings = options.skipWarnings ? [] : collectBoundaryConfigWarnings(root, bCfg);
  return { ...finalizeEdgeMaps(edgeKeysByRule, detailsByRule), ...cycleRes, skippedTransitiveRuleIds, boundaryConfigWarnings };
}

function nodeTouchesScope(node, scopeSet) {
  for (const file of scopeSet) {
    if (file === node || nodeKeyForRel(file) === node || file.startsWith(`${node}/`) || (node === '.' && !file.includes('/'))) {
      return true;
    }
  }
  return false;
}

function nodesTouchScope(nodes, scopeSet) {
  if (!scopeSet) return true;
  return nodes.some(node => nodeTouchesScope(node, scopeSet));
}

function cycleTouchesScope(cycleKey, scopeSet) {
  return nodesTouchScope(cycleKey.split(' -> '), scopeSet);
}

function findSmallestCoveringBaseline(sccNodes, baselineEntries) {
  let best = null;
  for (const entry of baselineEntries) {
    if (!sccNodes.every(n => entry.nodeSet.has(n))) continue;
    if (!best || entry.b.nodes.length < best.b.nodes.length) best = entry;
  }
  return best;
}

function findBestOverlappingBaseline(sccNodes, baselineEntries) {
  let best = null;
  let bestOverlap = 0;
  for (const entry of baselineEntries) {
    let overlap = 0;
    for (const n of sccNodes) if (entry.nodeSet.has(n)) overlap += 1;
    if (overlap === 0) continue;
    entry.expanded = true;
    if (overlap > bestOverlap || (overlap === bestOverlap && best && entry.b.nodes.length < best.b.nodes.length)) {
      best = entry;
      bestOverlap = overlap;
    }
  }
  return best;
}

function cycleBelongsToUnchangedScc(cycleKey, baselineEntries) {
  if (baselineEntries.length === 0) return false;
  const nodes = cycleKey.split(' -> ');
  if (nodes.length > 1 && nodes[0] === nodes[nodes.length - 1]) nodes.pop();
  return baselineEntries.some(e =>
    !e.expanded && e.covered.length === 1 &&
    e.nodeSum === e.b.nodes.length && e.edgeSum >= e.b.edges &&
    nodes.every(n => e.nodeSet.has(n))
  );
}

function findEscapedNodesFromAllowedCycles(c, allowedCycles) {
  const sampled = c.sampledCycles ?? [];
  if (sampled.length === 0 || !sampled.every(cyc => allowedCycles.has(cyc))) return [];
  const sampledNodes = new Set();
  for (const cyc of sampled) {
    for (const node of cyc.split(' -> ')) sampledNodes.add(node);
  }
  return c.nodes.filter(n => !sampledNodes.has(n));
}

function evaluateCyclesAndSccs(m, bCfg, config, scopeSet, errors, tightenHints, warnings) {
  const emitCycle = text => (bCfg.noCycles.mode === 'warn' ? warnings?.push(text) : errors.push(text));
  const allowedCycles = new Set(bCfg.baseline.cycles ?? []);
  const enforceSccEnvelope = config?.engineGen === undefined || config.engineGen >= 23;
  const baselineEntries = (bCfg.baseline.sccs ?? []).map(b => ({
    b, nodeSet: new Set(b.nodes), covered: [], nodeSum: 0, edgeSum: 0, expanded: false,
  }));
  const coveredCycles = new Set();

  for (const c of m.boundarySccs ?? []) {
    const cover = findSmallestCoveringBaseline(c.nodes, baselineEntries);
    if (cover) {
      cover.covered.push(c);
      cover.nodeSum += c.size;
      cover.edgeSum += c.internalEdges;
      for (const cyc of c.sampledCycles ?? []) coveredCycles.add(cyc);
      continue;
    }
    const overlap = findBestOverlappingBaseline(c.nodes, baselineEntries);
    const addedNodes = c.size >= 3 && overlap
      ? c.nodes.filter(n => !overlap.nodeSet.has(n))
      : (c.size >= 3 && enforceSccEnvelope ? findEscapedNodesFromAllowedCycles(c, allowedCycles) : []);
    if (addedNodes.length > 0) {
      const addedPreview = addedNodes.slice(0, 4).join(', ');
      emitCycle(
        `[boundaries:cycle] SCC expanded (+${addedNodes.length} node(s): ${addedPreview}; ` +
          `now ${c.size} nodes, ${c.internalEdges} edges; hub: ${c.hubs[0]?.node}) — decouple newly added node(s) from the cycle`
      );
    }
  }

  const currentCycles = m.currentBoundaryCycles ?? [];
  const currentCycleSet = new Set(currentCycles);
  for (const cycle of currentCycles) {
    if (coveredCycles.has(cycle) || allowedCycles.has(cycle)) continue;
    emitCycle(`[boundaries:cycle] ${cycle} — break circular dependency by extracting shared contract/interface or inverting dependency`);
  }

  for (const entry of baselineEntries) {
    const { b, covered, nodeSum, edgeSum, expanded } = entry;
    if (edgeSum > b.edges) {
      emitCycle(
        `[boundaries:cycle] SCC grew denser (${edgeSum} > baseline ${b.edges} internal edges within ${b.nodes.length}-node envelope) ` +
          '— remove newly added intra-SCC dependency edge(s)'
      );
    } else if (
      !expanded &&
      nodesTouchScope(b.nodes, scopeSet) &&
      (covered.length === 0 || nodeSum < b.nodes.length || edgeSum < b.edges ||
        covered.some(c => c.size < 3) || covered.length > 1)
    ) {
      tightenHints.push(`boundaries:scc ${b.nodes.length}n/${b.edges}e shrank`);
    }
  }

  for (const prevCycle of bCfg.baseline.cycles ?? []) {
    if (!cycleTouchesScope(prevCycle, scopeSet) || currentCycleSet.has(prevCycle)) continue;
    if (cycleBelongsToUnchangedScc(prevCycle, baselineEntries)) continue;
    tightenHints.push(`boundaries:cycle ${prevCycle} cleaned`);
  }
}

function formatEdgeViolation(ruleId, d, rule) {
  const msg = d.message || rule?.message || '';
  const suffix = msg ? ` — ${msg}` : '';
  if (d.isTransitive && Array.isArray(d.chain) && d.chain.length >= 2) {
    return `[boundaries:${ruleId}] ${d.file}:${d.line} -> ${d.chain.slice(1).join(' -> ')} (transitive)${suffix}`;
  }
  return `[boundaries:${ruleId}] ${d.file}:${d.line} -> ${d.target}${suffix}`;
}

function evaluateEdgeRules(m, bCfg, scopeSet, errors, tightenHints, warnings) {
  const ruleById = new Map(bCfg.rules.map(r => [r.id, r]));
  const skippedTransitive = new Set(m.skippedTransitiveRuleIds ?? []);
  for (const [ruleId, details] of Object.entries(m.boundaryEdgeDetails ?? {})) {
    const rule = ruleById.get(ruleId);
    const effectiveMode = rule?.mode ?? bCfg.mode;
    if (effectiveMode === 'off') continue;
    const allowedSet = new Set(bCfg.baseline.edges[ruleId] ?? []);
    for (const d of details) {
      if (allowedSet.has(d.key)) continue;
      const errText = formatEdgeViolation(ruleId, d, rule);
      if (effectiveMode === 'warn') warnings?.push(errText);
      else errors.push(errText);
    }
  }
  for (const [ruleId, prevEdges] of Object.entries(bCfg.baseline.edges ?? {})) {
    const curSet = new Set(m.currentBoundaryEdges?.[ruleId] ?? []);
    for (const edgeKey of prevEdges) {
      const isTransitiveKey = edgeKey.includes(' ~~> ');
      if (isTransitiveKey && skippedTransitive.has(ruleId)) continue;
      if (!isTransitiveKey && scopeSet && !scopeSet.has(edgeKey.split(' -> ')[0])) continue;
      if (!curSet.has(edgeKey)) tightenHints.push(`boundaries:${ruleId} ${edgeKey} cleaned`);
    }
  }
}

export function evaluateBoundaries(m, config, scopeSet, errors, tightenHints, warnings = []) {
  const bCfg = resolveBoundariesConfig(config?.boundaries);
  if (!bCfg.enabled) return;

  for (const w of m.boundaryConfigWarnings ?? []) warnings?.push(w);
  evaluateEdgeRules(m, bCfg, scopeSet, errors, tightenHints, warnings);

  if (!bCfg.noCycles.enabled || bCfg.noCycles.mode === 'off' || m.cyclesSkipped) return;
  evaluateCyclesAndSccs(m, bCfg, config, scopeSet, errors, tightenHints, warnings);
}

function collectOldViolationKeys(oldContent, rel, ext, resolver, matchedRules, getOldCtx) {
  const byRule = new Map();
  if (!oldContent) return byRule;
  const oldCtx = typeof getOldCtx === 'function' ? getOldCtx() : null;
  const oldDirectives = oldCtx?.directives ?? parseFileDirectives(oldContent, ext);
  const oldLex = oldCtx?.lex ?? scanFileLex(oldContent, ext);
  const oldEdges = extractFileImports(oldContent, rel, ext, resolver, oldLex);
  const oldHits = findFileRuleViolations(
    rel, oldEdges, matchedRules, oldDirectives, oldLex.commentLines,
    { includeDirectTransitive: true, codeWithStringsLines: oldLex.codeWithStringsLines }
  );
  for (const v of oldHits) {
    let set = byRule.get(v.ruleId);
    if (!set) { set = new Set(); byRule.set(v.ruleId, set); }
    set.add(v.key);
    if (v.directKey) set.add(v.directKey);
  }
  return byRule;
}

export function evaluatePreEditBoundaries(ctx) {
  const {
    root, rel, ext, oldContent, projectedContent, newDirectives, newLex, config, inConfigRoots, getOldCtx, denyErrors,
  } = ctx;
  const bCfg = resolveBoundariesConfig(config?.boundaries);
  if (!bCfg.enabled || !IMPORT_EXT_SET.has(ext) || newDirectives?.ignoreFile) return;

  const errorRules = bCfg.rules.filter(r => r.mode === 'error');
  if (errorRules.length === 0) return;
  if (!(inConfigRoots ?? isInRoots(rel, config?.roots ?? ['.']))) return;
  if (!bCfg.includeTests && isTestFilePath(rel)) return;
  if (bCfg.exclude.some(ex => matchesPathPattern(rel, ex))) return;

  const matchedRules = matchRulesForFile(rel, errorRules);
  if (matchedRules.length === 0) return;

  const resolver = getCachedProjectResolver(root ?? '.', bCfg.aliases);
  const lex = newLex ?? scanFileLex(projectedContent, ext);
  const projectedEdges = extractFileImports(projectedContent, rel, ext, resolver, lex);
  const hasPathRules = matchedRules.some(({ rule }) => rule.denyPaths?.length > 0);
  if (projectedEdges.length === 0 && !hasPathRules) return;

  const projectedViolations = findFileRuleViolations(
    rel, projectedEdges, matchedRules, newDirectives, lex.commentLines,
    { includeDirectTransitive: true, codeWithStringsLines: lex.codeWithStringsLines }
  ).filter(v => {
    const base = bCfg.baseline.edges[v.ruleId] ?? [];
    return !base.includes(v.key) && !(v.directKey && base.includes(v.directKey));
  });
  if (projectedViolations.length === 0) return;

  const oldKeys = collectOldViolationKeys(oldContent, rel, ext, resolver, matchedRules, getOldCtx);
  for (const v of projectedViolations) {
    const oldSet = oldKeys.get(v.ruleId);
    if (oldSet?.has(v.key) || (v.directKey && oldSet?.has(v.directKey))) continue;
    denyErrors.push(`[pre-edit:boundaries:${v.ruleId}] ${rel}:${v.line} -> ${v.target}${v.message ? ` — ${v.message}` : ''}`);
  }
}

function isExistingDir(root, relDir) {
  try { return fs.statSync(path.join(root, relDir)).isDirectory(); } catch { return false; }
}

function listChildDirs(root, relDir) {
  try {
    return fs.readdirSync(path.join(root, relDir), { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.') && !SKIP_SUBDIR_NAMES.has(d.name))
      .map(d => d.name)
      .sort();
  } catch {
    return [];
  }
}

function collectWorkspaceLayerRules(root, usedIds) {
  const rules = [];
  for (const { parent, suffix } of WORKSPACE_CONTAINERS) {
    if (!isExistingDir(root, parent)) continue;
    for (const child of listChildDirs(root, parent)) {
      const subRoot = suffix ? `${parent}/${child}/${suffix}` : `${parent}/${child}`;
      if (!isExistingDir(root, subRoot)) continue;
      const subCore = NESTED_CORE_SUBDIRS.filter(d => isExistingDir(root, `${subRoot}/${d}`));
      const subOuter = NESTED_OUTER_SUBDIRS.filter(d => isExistingDir(root, `${subRoot}/${d}`));
      if (subCore.length === 0 || subOuter.length === 0) continue;
      const slug = `${parent}-${child}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const id = `${slug}-core-no-outer`;
      if (usedIds.has(id)) continue;
      usedIds.add(id);
      rules.push({
        id,
        description: `Prevent ${subRoot} core/domain layer from importing sibling outer layers`,
        from: subCore.map(d => `${subRoot}/${d}/**`),
        deny: subOuter.map(d => `${subRoot}/${d}/**`),
        message: `${subRoot} core layer must not depend on outer layers — invert dependency via shared contract`,
      });
    }
  }
  return rules;
}

export function suggestBoundariesForProject(root, discoveredRoots = []) {
  const rules = [];
  const usedIds = new Set();

  const coreCandidates = [...CORE_DIR_CANDIDATES];
  const outerCandidates = [...OUTER_DIR_CANDIDATES];
  if (Array.isArray(discoveredRoots) && discoveredRoots.includes('internal')) {
    for (const sub of INTERNAL_CORE_SUBDIRS) coreCandidates.push(`internal/${sub}`);
    for (const sub of INTERNAL_OUTER_SUBDIRS) outerCandidates.push(`internal/${sub}`);
  }
  const detectedCore = coreCandidates.filter(d => isExistingDir(root, d));
  const detectedOuter = outerCandidates.filter(d => isExistingDir(root, d));
  if (detectedCore.length > 0 && detectedOuter.length > 0) {
    usedIds.add('core-no-outer');
    rules.push({
      id: 'core-no-outer',
      description: 'Prevent core/domain layer from importing outer app, UI, service, or infra layers',
      from: detectedCore.map(d => `${d}/**`),
      deny: detectedOuter.map(d => `${d}/**`),
      message: 'core/domain layer must not depend on outer layers — invert dependency via interface or shared contract',
    });
  }

  if (isExistingDir(root, 'lib')) {
    const libOuter = LIB_OUTER_CANDIDATES.filter(d => isExistingDir(root, d));
    if (libOuter.length > 0) {
      usedIds.add('lib-no-ui-or-app');
      rules.push({
        id: 'lib-no-ui-or-app',
        description: 'Prevent shared lib layer from importing app routes or UI components',
        from: ['lib/**'],
        deny: libOuter.map(d => `${d}/**`),
        message: 'lib/ must not depend on app/ or components/ — keep shared logic framework- and UI-agnostic',
      });
    }
  }

  rules.push(...collectWorkspaceLayerRules(root, usedIds));
  if (rules.length === 0) return null;

  return { mode: 'error', noCycles: true, rules, baseline: { edges: {}, cycles: [] } };
}
