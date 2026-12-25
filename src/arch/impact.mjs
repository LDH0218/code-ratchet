import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CONFIG_NAME, readValidatedConfig } from '../config-io.mjs';
import { makeContractError } from '../contracts.mjs';
import { resolveGitDir } from '../env-paths.mjs';
import { findMatchingParityGroups, resolveParityConfig } from '../parity-groups.mjs';
import { createProjectResolver, extractFileImports } from '../imports/index.mjs';
import { scanFileLex } from '../lexer.mjs';
import { relPath, resolveContainedPath, walkSourceFiles } from '../repo-walk.mjs';
import { isTestFilePath } from '../rules.mjs';
import {
  CACHE_FILENAME as IMPORTS_CACHE_FILENAME,
  CACHE_VERSION as IMPORTS_CACHE_VERSION,
  IMPORT_EXTS,
  computeManifestFingerprint,
  getGlobRegex,
  nodeKeyForRel,
} from './boundaries-graph.mjs';
import {
  GENERIC_STEMS,
  computeCoChangeSiblings,
  escapeRegex,
  findScopedReviewHazards,
  memoPut,
  readTextCapped,
  toPosix,
} from './impact-signals.mjs';

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_IMPORTS_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_REVIEW_FULL_BYTES = 512 * 1024;
const MAX_REVIEW_PRE_EDIT_BYTES = 64 * 1024;
const MAX_REPORT_BYTES = 4096;
const PRE_EDIT_FAN_IN_THRESHOLD = 8;
const PRE_EDIT_MAX_LINES = 8;
const PRE_EDIT_MAX_CHARS = 600;

const memImportsCache = new Map();

function assertValidRoot(root) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'Repository root must be a non-empty path string');
  }
  const resolvedRoot = path.resolve(root);
  let stat;
  try {
    stat = fs.statSync(resolvedRoot);
  } catch {
    throw makeContractError('INVALID_ARGUMENT', `Repository directory does not exist: ${resolvedRoot}`);
  }
  if (!stat.isDirectory()) {
    throw makeContractError('INVALID_ARGUMENT', `Repository path is not a directory: ${resolvedRoot}`);
  }
  return resolvedRoot;
}

const TRUNC_NOTE = '  ... (truncated to fit <4KB brief budget; use --json for full details)';
const TRUNC_NOTE_BYTES = Buffer.byteLength(TRUNC_NOTE, 'utf8');
const MAX_SYMLINK_HOPS = 8;

function isWithinDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRealPrefix(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = (fs.realpathSync.native ?? fs.realpathSync)(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function followSymlinkChain(startPath, realRoot, rawLabel) {
  let cur = startPath;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    let lst;
    try { lst = fs.lstatSync(cur); } catch { return cur; }
    if (!lst.isSymbolicLink()) return cur;
    const linkTarget = fs.readlinkSync(cur);
    const nextAbs = path.isAbsolute(linkTarget)
      ? path.resolve(linkTarget)
      : path.resolve(path.dirname(cur), linkTarget);
    const nextReal = resolveRealPrefix(nextAbs);
    if (!isWithinDir(realRoot, nextReal)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file symlink escapes repository root: ${rawLabel}`);
    }
    cur = nextReal;
  }
  throw makeContractError('INVALID_ARGUMENT', `Target file symlink chain too deep: ${rawLabel}`);
}

function assertNoEscapingSymlink(resolvedRoot, absTarget, rawLabel) {
  const realRoot = resolveRealPrefix(resolvedRoot);
  const relParts = path.relative(resolvedRoot, absTarget).split(path.sep).filter(Boolean);
  let cur = resolvedRoot;
  for (let i = 0; i < relParts.length; i++) {
    cur = path.join(cur, relParts[i]);
    let lst;
    try { lst = fs.lstatSync(cur); } catch { break; }
    if (!lst.isSymbolicLink()) continue;
    const resolvedDirOrFile = followSymlinkChain(cur, realRoot, rawLabel);
    const rest = relParts.slice(i + 1);
    if (rest.length === 0) return;
    cur = resolvedDirOrFile;
  }
}

function normalizeTargetFiles(resolvedRoot, targetFiles) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'targetFiles must be a non-empty array of file paths');
  }
  const normalized = [];
  const seen = new Set();
  for (const raw of targetFiles) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw makeContractError('INVALID_ARGUMENT', 'Each target file must be a non-empty path string');
    }
    const trimmed = raw.trim();
    const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedRoot, trimmed);
    const relRaw = path.relative(resolvedRoot, abs);
    if (!relRaw || relRaw === '.' || relRaw.startsWith('..') || path.isAbsolute(relRaw)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file escapes repository root: ${raw}`);
    }
    assertNoEscapingSymlink(resolvedRoot, abs, raw);
    if (fs.existsSync(abs) && !resolveContainedPath(resolvedRoot, abs)) {
      throw makeContractError('INVALID_ARGUMENT', `Target file symlink escapes repository root: ${raw}`);
    }
    const posixRel = toPosix(relRaw);
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      normalized.push(posixRel);
    }
  }
  return normalized;
}

function loadOptionalConfig(resolvedRoot, explicitConfig) {
  if (explicitConfig && typeof explicitConfig === 'object') return explicitConfig;
  const cfgPath = path.join(resolvedRoot, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return readValidatedConfig(cfgPath);
  } catch {
    return null;
  }
}

function resolveCommitModuleForRel(rel, commitModules) {
  if (!commitModules || typeof commitModules !== 'object') return null;
  let best = null;
  let bestScore = -1;
  for (const [name, entry] of Object.entries(commitModules)) {
    const paths = Array.isArray(entry) ? entry : (Array.isArray(entry?.paths) ? entry.paths : []);
    const risk = Array.isArray(entry) ? 'business' : (entry?.risk ?? 'business');
    const allowCutover = Array.isArray(entry) ? false : (entry?.allowCutover ?? (risk === 'shared'));
    for (const pat of paths) {
      if (typeof pat !== 'string' || !pat.trim()) continue;
      if (getGlobRegex(pat).test(rel)) {
        const specificity = pat.replace(/\*/g, '').length;
        if (specificity > bestScore) {
          bestScore = specificity;
          best = { name, risk, allowCutover };
        }
      }
    }
  }
  return best;
}

function readImportsCacheFile(cachePath) {
  if (!cachePath) return null;
  let st;
  try {
    st = fs.statSync(cachePath);
    if (!st.isFile() || st.size > MAX_IMPORTS_CACHE_BYTES) return null;
  } catch {
    return null;
  }
  const memoKey = `${cachePath}|${st.mtimeMs}|${st.size}`;
  const memo = memImportsCache.get(memoKey);
  if (memo) return memo;
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const rec = { raw, parsed: null, files: null, v: null, fp: null, revMap: null };
    memoPut(memImportsCache, memoKey, rec);
    return rec;
  } catch {
    return null;
  }
}

function ensureParsedImportsCache(rec) {
  if (!rec) return null;
  if (rec.parsed !== null) return rec.files;
  rec.parsed = true;
  try {
    const parsed = JSON.parse(rec.raw);
    rec.v = parsed?.v ?? null;
    rec.fp = parsed?.fp ?? null;
    rec.files = parsed?.files && typeof parsed.files === 'object'
      ? parsed.files
      : (parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : null);
  } catch {
    rec.files = null;
  }
  return rec.files;
}

function getCachedDirectDependents(rec, rel) {
  if (!rec) return [];
  const nk = nodeKeyForRel(rel);
  if (rec.parsed === null && !rec.raw.includes(rel) && (nk === rel || !rec.raw.includes(nk))) {
    return [];
  }
  const filesMap = ensureParsedImportsCache(rec);
  if (!filesMap || rec.v !== IMPORTS_CACHE_VERSION) return [];
  if (!rec.revMap) {
    const revMap = new Map();
    for (const [importerRel, entry] of Object.entries(filesMap)) {
      if (!entry || entry.ignoreFile || isTestFilePath(importerRel) || !Array.isArray(entry.int)) continue;
      for (const tuple of entry.int) {
        const target = Array.isArray(tuple) ? tuple[0] : (tuple?.target ?? null);
        if (target && target !== importerRel) addRevTarget(revMap, target, importerRel);
      }
    }
    rec.revMap = revMap;
  }
  return [...collectRevSet(rec.revMap, rel)].sort();
}

function addRevTarget(map, target, importer) {
  if (!target || target === importer) return;
  let set = map.get(target);
  if (!set) { set = new Set(); map.set(target, set); }
  set.add(importer);
}

function recordFileImports(absFile, rel, isTest, ctx) {
  let st;
  try {
    st = fs.statSync(absFile);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return;
  } catch {
    return;
  }
  const hit = !isTest ? ctx.diskFiles?.[rel] : null;
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && Array.isArray(hit.int)) {
    if (hit.ignoreFile) return;
    for (const tuple of hit.int) addRevTarget(ctx.prodRevAdj, tuple[0], rel);
    return;
  }
  const read = readTextCapped(absFile, MAX_SCAN_BYTES);
  if (!read) return;
  const ext = path.posix.extname(rel).toLowerCase();
  if (!ctx.resolver) ctx.resolver = createProjectResolver(ctx.resolvedRoot, { aliases: ctx.aliases });
  const lex = scanFileLex(read.text, ext);
  const edges = extractFileImports(read.text, rel, ext, ctx.resolver, lex);
  const revMap = isTest ? ctx.testRevAdj : ctx.prodRevAdj;
  for (const edge of edges) {
    if (edge.kind === 'internal' && edge.importKind !== 'mod') addRevTarget(revMap, edge.target, rel);
  }
}

function buildReverseImportIndex(resolvedRoot, config) {
  const ignore = config?.ignore ?? [];
  const aliases = config?.boundaries?.aliases ?? {};
  const allFiles = walkSourceFiles(resolvedRoot, ['.'], IMPORT_EXTS, ignore);
  const gitDir = resolveGitDir(resolvedRoot);
  const cachePath = gitDir ? path.join(gitDir, IMPORTS_CACHE_FILENAME) : null;
  const cached = readImportsCacheFile(cachePath);
  const expectedFp = cachePath ? computeManifestFingerprint(resolvedRoot, aliases) : null;
  const cachedFiles = ensureParsedImportsCache(cached);
  const diskFiles = cached && cachedFiles && cached.v === IMPORTS_CACHE_VERSION && cached.fp === expectedFp ? cachedFiles : null;

  const ctx = {
    resolvedRoot,
    aliases,
    diskFiles,
    resolver: null,
    prodRevAdj: new Map(),
    testRevAdj: new Map(),
  };
  const testFiles = [];
  for (const absFile of allFiles) {
    const rel = relPath(resolvedRoot, absFile);
    const isTest = isTestFilePath(rel);
    if (isTest) testFiles.push(rel);
    recordFileImports(absFile, rel, isTest, ctx);
  }
  return { prodRevAdj: ctx.prodRevAdj, testRevAdj: ctx.testRevAdj, testFiles };
}

function collectRevSet(revAdj, rel) {
  const out = new Set(revAdj.get(rel) ?? []);
  const nk = nodeKeyForRel(rel);
  if (nk !== rel) {
    for (const dep of revAdj.get(nk) ?? []) out.add(dep);
  }
  out.delete(rel);
  return out;
}

function computeBlastRadius(targets, prodRevAdj, commitModules) {
  const targetSet = new Set(targets);
  const targetModules = new Set();
  const byTarget = [];
  const unionDirect = new Set();
  const unionTwoHop = new Set();

  for (const file of targets) {
    const mod = resolveCommitModuleForRel(file, commitModules);
    if (mod) targetModules.add(mod.name);
    const directSet = collectRevSet(prodRevAdj, file);
    const twoHopSet = new Set();
    for (const dep of directSet) {
      unionDirect.add(dep);
      for (const hop2 of collectRevSet(prodRevAdj, dep)) {
        if (!targetSet.has(hop2) && !directSet.has(hop2)) {
          twoHopSet.add(hop2);
          unionTwoHop.add(hop2);
        }
      }
    }
    byTarget.push({
      file,
      fanIn: directSet.size,
      dependents: [...directSet].sort(),
      twoHopDependents: [...twoHopSet].sort(),
      module: mod?.name ?? null,
    });
  }
  for (const t of targets) {
    unionDirect.delete(t);
    unionTwoHop.delete(t);
  }
  for (const d of unionDirect) unionTwoHop.delete(d);

  const spreadMap = new Map();
  const recordSpread = (rel, hop) => {
    const mod = resolveCommitModuleForRel(rel, commitModules);
    if (!mod || targetModules.has(mod.name)) return;
    let rec = spreadMap.get(mod.name);
    if (!rec) { rec = { module: mod.name, count: 0, hops: new Set(), samples: [] }; spreadMap.set(mod.name, rec); }
    rec.count += 1;
    rec.hops.add(hop);
    if (rec.samples.length < 3) rec.samples.push(rel);
  };
  for (const d of [...unionDirect].sort()) recordSpread(d, 1);
  for (const d of [...unionTwoHop].sort()) recordSpread(d, 2);

  const crossModuleSpread = [...spreadMap.values()]
    .map(r => ({ module: r.module, count: r.count, hops: [...r.hops].sort((a, b) => a - b), samples: r.samples }))
    .sort((a, b) => b.count - a.count || a.module.localeCompare(b.module));

  const maxFanIn = byTarget.reduce((m, item) => Math.max(m, item.fanIn), 0);
  return {
    totalDirectDependents: unionDirect.size,
    totalTwoHopDependents: unionTwoHop.size,
    maxFanIn,
    directDependents: [...unionDirect].sort(),
    twoHopDependents: [...unionTwoHop].sort(),
    byTarget,
    crossModuleSpread,
  };
}

function findCompanionTests(targets, testRevAdj, testFiles) {
  const directSet = new Set();
  for (const t of targets) {
    for (const testRel of collectRevSet(testRevAdj, t)) directSet.add(testRel);
  }
  const stems = [];
  for (const t of targets) {
    const stem = path.posix.basename(t).replace(/\.[^.]+$/, '').toLowerCase();
    if (stem.length >= 4 && !GENERIC_STEMS.has(stem)) stems.push(stem);
  }
  const stemMatches = [];
  if (stems.length > 0) {
    const stemRes = stems.map(s => new RegExp(`(?:^|[-_.])${escapeRegex(s)}(?:[-_.]|$)`, 'i'));
    for (const tf of testFiles) {
      if (directSet.has(tf)) continue;
      const base = path.posix.basename(tf).toLowerCase();
      if (stemRes.some(re => re.test(base))) stemMatches.push(tf);
    }
  }
  return [...[...directSet].sort(), ...stemMatches.sort()].slice(0, 15);
}

function findContractAnchors(targets, commitModules) {
  const anchors = [];
  for (const file of targets) {
    const mod = resolveCommitModuleForRel(file, commitModules);
    if (mod && (mod.risk === 'shared' || mod.allowCutover === true)) {
      anchors.push({ file, module: mod.name, risk: mod.risk, allowCutover: Boolean(mod.allowCutover) });
    }
  }
  return anchors;
}

function computeRiskLevel(blastRadius, parity, contractAnchors, reviewHazards, coChange) {
  if (
    blastRadius.maxFanIn >= 8 ||
    contractAnchors.length > 0 ||
    blastRadius.crossModuleSpread.length >= 2
  ) {
    return 'high';
  }
  if (
    blastRadius.totalDirectDependents >= 3 ||
    parity.length > 0 ||
    reviewHazards.length > 0 ||
    coChange.length > 0
  ) {
    return 'medium';
  }
  return 'low';
}

export function analyzeImpact(root, targetFiles, options = {}) {
  const t0 = performance.now();
  const resolvedRoot = assertValidRoot(root);
  const targets = normalizeTargetFiles(resolvedRoot, targetFiles);
  const config = loadOptionalConfig(resolvedRoot, options.config ?? null);
  const commitModules = config?.commit?.modules ?? null;

  const { prodRevAdj, testRevAdj, testFiles } = buildReverseImportIndex(resolvedRoot, config);
  const blastRadius = computeBlastRadius(targets, prodRevAdj, commitModules);
  const parityCfg = resolveParityConfig(config?.parity);
  const parity = parityCfg.mode === 'off' ? [] : findMatchingParityGroups(targets, parityCfg);
  const coChange = computeCoChangeSiblings(resolvedRoot, targets, options);
  const parityIds = parity.map(g => g.id);
  const reviewHazards = findScopedReviewHazards(resolvedRoot, targets, parityIds, MAX_REVIEW_FULL_BYTES, 5);
  const contractAnchors = findContractAnchors(targets, commitModules);
  const companionTests = findCompanionTests(targets, testRevAdj, testFiles);
  const riskLevel = computeRiskLevel(blastRadius, parity, contractAnchors, reviewHazards, coChange);
  const elapsedMs = Math.round(performance.now() - t0);

  const summary =
    `${riskLevel.toUpperCase()} (${targets.length} target(s), ` +
    `fanIn=${blastRadius.totalDirectDependents} direct / ${blastRadius.totalTwoHopDependents} 2-hop, ` +
    `parity=${parity.length}, coChange=${coChange.length}, review=${reviewHazards.length}, tests=${companionTests.length})`;

  return {
    root: resolvedRoot,
    elapsedMs,
    targets,
    riskLevel,
    summary,
    blastRadius,
    parity,
    coChange,
    reviewHazards,
    contractAnchors,
    companionTests,
  };
}

function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo);
}

function fitReportLinesToBudget(lines, maxBytes) {
  if (Buffer.byteLength(lines.join('\n'), 'utf8') <= maxBytes) return lines;
  const budget = Math.max(0, maxBytes - TRUNC_NOTE_BYTES - 1);
  const out = [];
  let used = 0;
  for (const line of lines) {
    const add = Buffer.byteLength(line, 'utf8') + (out.length > 0 ? 1 : 0);
    if (used + add > budget) {
      if (out.length === 0 && budget > 3) {
        out.push(`${truncateUtf8(line, budget - 3)}...`);
      }
      out.push(TRUNC_NOTE);
      break;
    }
    out.push(line);
    used += add;
  }
  return out;
}

export function formatImpactReport(report) {
  const targetPreview = report.targets.slice(0, 3).join(', ') +
    (report.targets.length > 3 ? ` +${report.targets.length - 3}` : '');
  const lines = [
    `[code-ratchet] Design-Time Impact Brief: ${targetPreview} (${report.riskLevel.toUpperCase()} · ${report.elapsedMs}ms)`,
    `  Summary : ${report.summary}`,
  ];

  const br = report.blastRadius;
  lines.push('\n## Blast Radius (Reverse Dependents)');
  if (br.totalDirectDependents === 0) {
    lines.push('  - 0 direct prod dependents (leaf module)');
  } else {
    const directSample = br.directDependents.slice(0, 8).join(', ') +
      (br.directDependents.length > 8 ? ` +${br.directDependents.length - 8}` : '');
    lines.push(`  - Direct (1-hop, ${br.totalDirectDependents}): ${directSample}`);
    if (br.totalTwoHopDependents > 0) {
      const hop2Sample = br.twoHopDependents.slice(0, 6).join(', ') +
        (br.twoHopDependents.length > 6 ? ` +${br.twoHopDependents.length - 6}` : '');
      lines.push(`  - Transitive (2-hop, ${br.totalTwoHopDependents}): ${hop2Sample}`);
    }
    if (br.crossModuleSpread.length > 0) {
      const spread = br.crossModuleSpread.slice(0, 5).map(s => `${s.module}(${s.count})`).join(', ');
      lines.push(`  - Cross-module spread: ${spread}`);
    }
  }

  if (report.contractAnchors.length > 0) {
    lines.push('\n## Contract Anchors');
    for (const a of report.contractAnchors.slice(0, 4)) {
      lines.push(`  - ${a.file} -> module '${a.module}' (risk=${a.risk}, allowCutover=${a.allowCutover})`);
    }
  }

  if (report.parity.length > 0) {
    lines.push('\n## Explicit Parity Siblings (.ratchet.json)');
    for (const g of report.parity.slice(0, 5)) {
      const sibs = g.untouched.length > 0 ? g.untouched.join(', ') : '(all targets included)';
      const why = g.reason ? ` — ${g.reason}` : '';
      lines.push(`  - [${g.id}] untouched: ${sibs}${why}`);
    }
  }

  if (report.coChange.length > 0) {
    lines.push('\n## Auto Git Co-Change Siblings');
    for (const c of report.coChange.slice(0, 6)) {
      const pct = Math.round(c.ratio * 100);
      lines.push(`  - ${c.file} (${c.coCount}/${c.targetCommits} commits = ${pct}%)`);
    }
  }

  if (report.reviewHazards.length > 0) {
    lines.push('\n## Scoped REVIEW.md Hazards');
    for (const h of report.reviewHazards.slice(0, 5)) {
      const prefix = h.heading ? `[${h.heading}] ` : '';
      lines.push(`  - ${prefix}${h.text}`);
    }
  }

  if (report.companionTests.length > 0) {
    lines.push('\n## Companion Tests');
    const preview = report.companionTests.slice(0, 8).join(', ') +
      (report.companionTests.length > 8 ? ` +${report.companionTests.length - 8}` : '');
    lines.push(`  - ${preview}`);
  }

  return fitReportLinesToBudget(lines, MAX_REPORT_BYTES);
}

function buildCompactPreEditBriefText(normRel, data) {
  const lines = [`[code-ratchet] [design-impact] ${normRel} (${data.reasons.join(' · ')})`];
  if (data.fanIn >= PRE_EDIT_FAN_IN_THRESHOLD) {
    const sample = data.dependents.slice(0, 4).join(', ') +
      (data.fanIn > 4 ? ` +${data.fanIn - 4}` : '');
    lines.push(`Dependents (${data.fanIn}): ${sample}`);
  }
  if (data.anchorMod) {
    lines.push(`Shared anchor: module '${data.anchorMod.name}' (risk=${data.anchorMod.risk}) — verify callers`);
  }
  if (data.parityUntouched.length > 0) {
    const sample = data.parityUntouched.slice(0, 4).join(', ') +
      (data.parityUntouched.length > 4 ? ` +${data.parityUntouched.length - 4}` : '');
    lines.push(`Parity siblings: ${sample}`);
  }
  const reviewCap = lines.length >= 4 ? 1 : 2;
  for (const hit of data.reviewHits.slice(0, reviewCap)) {
    const snippet = hit.text.length > 96 ? `${hit.text.slice(0, 93)}...` : hit.text;
    lines.push(`REVIEW.md: ${snippet}`);
  }
  lines.push('Hard Cutover: delete replaced branches/fields & update old tests (no compat fallbacks).');
  lines.push(`Run 'code-ratchet audit . --impact ${normRel}' for full blast radius & tests.`);
  const capped = lines.slice(0, PRE_EDIT_MAX_LINES).join('\n');
  return capped.length <= PRE_EDIT_MAX_CHARS ? capped : `${capped.slice(0, PRE_EDIT_MAX_CHARS - 3)}...`;
}

/**
 * Pure cache-only O(1) lookup (<1ms, NEVER spawns git or walks repo) for Claude PreToolUse additionalContext.
 * Returns null immediately for ordinary leaf files.
 */
export function lookupPreEditImpactBrief(root, rel, config = null) {
  if (!root || !rel || typeof root !== 'string' || typeof rel !== 'string') return null;
  const normRel = toPosix(rel).trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (!normRel) return null;

  const gitDir = resolveGitDir(root);
  const cachePath = gitDir ? path.join(gitDir, IMPORTS_CACHE_FILENAME) : null;
  const cached = readImportsCacheFile(cachePath);
  const dependents = cached ? getCachedDirectDependents(cached, normRel) : [];
  const fanIn = dependents.length;

  const parityCfg = resolveParityConfig(config?.parity);
  const parityMatches = parityCfg.mode === 'off' ? [] : findMatchingParityGroups([normRel], parityCfg);
  const parityUntouched = [...new Set(parityMatches.flatMap(g => g.untouched))];

  const mod = resolveCommitModuleForRel(normRel, config?.commit?.modules);
  const isSharedAnchor = Boolean(mod && (mod.risk === 'shared' || mod.allowCutover === true));

  const isReviewDoc = path.posix.basename(normRel).toLowerCase() === 'review.md';
  const reviewHits = isReviewDoc
    ? []
    : findScopedReviewHazards(
        root,
        [normRel],
        parityMatches.map(g => g.id),
        MAX_REVIEW_PRE_EDIT_BYTES,
        3
      );

  if (
    fanIn < PRE_EDIT_FAN_IN_THRESHOLD &&
    !isSharedAnchor &&
    parityUntouched.length === 0 &&
    reviewHits.length === 0
  ) {
    return null;
  }

  const reasons = [];
  if (fanIn >= PRE_EDIT_FAN_IN_THRESHOLD) reasons.push(`fanIn=${fanIn}`);
  if (isSharedAnchor) reasons.push(`shared-anchor:${mod.name}`);
  if (parityUntouched.length > 0) reasons.push(`parity:${parityMatches.map(g => g.id).join(',')}`);
  if (reviewHits.length > 0) reasons.push(`review:${reviewHits.length}`);

  const briefText = buildCompactPreEditBriefText(normRel, {
    reasons,
    fanIn,
    dependents,
    anchorMod: isSharedAnchor ? mod : null,
    parityUntouched,
    reviewHits,
  });
  const key = `impact:${crypto.createHash('sha1').update(`${normRel}|${reasons.join('|')}`).digest('hex').slice(0, 16)}`;

  return {
    key,
    reasons,
    fanIn,
    dependents: dependents.slice(0, 10),
    parityUntouched,
    reviewHits,
    briefText,
  };
}
