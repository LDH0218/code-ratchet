import fs from 'node:fs';
import path from 'node:path';
import { IMPORT_EXTS, nodeKeyForRel } from './boundaries-graph.mjs';
import { summarizeTarjanSccs } from './scc.mjs';
import { createProjectResolver, extractFileImports } from '../imports/index.mjs';
import { scanFileLex } from '../lexer.mjs';
import { relPath, walkSourceFiles } from '../repo-walk.mjs';
import { isTestFilePath } from '../rules.mjs';

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
export const GOD_MODULE_FANOUT_THRESHOLD = 25;

const IO_STDLIB_TARGETS = new Set([
  'node:fs', 'node:fs/promises', 'fs', 'fs/promises',
  'node:child_process', 'child_process',
  'std::fs', 'std::process', 'os/exec',
  'pathlib', 'shutil', 'subprocess', 'sqlite3',
  'fstream', 'stdio.h', 'cstdio', 'sys/socket.h',
]);

const ENTRY_DIR_RE = /(?:^|\/)(?:bin|scripts|tools|cmd|ops|migrations|examples|benchmarks)\//;
const SCRATCH_SKIP_RE = /(?:^|\/)(?:tmp|temp|outputs|output|scratch)\//;
const ENTRY_BASENAME_RE = new RegExp(
  '^(?:index|main|cli|server|app|worker|sw|service-worker|middleware|instrumentation|' +
    'proxy|setup|bootstrap|lib|mod|__init__|__main__|vite-env|next-env|env|global|globals)\\.[^/]+$',
  'i'
);
const NEXT_APP_ROUTE_RE = new RegExp(
  '(?:^|/)app/(?:.*/)?(?:page|layout|route|loading|error|global-error|not-found|' +
    'template|default|opengraph-image|twitter-image|sitemap|robots|icon|apple-icon|manifest)\\.[^/]+$',
  'i'
);
const NEXT_PAGES_RE = /(?:^|\/)pages\/.+$/i;
const CONFIG_OR_DECL_RE = /(?:\.d\.[cm]?ts$|\.config\.[mc]?[jt]sx?$|rc\.[mc]?js$)/i;
const MOCK_OR_FIXTURE_RE = /(?:^|\/)(?:mock[-_]|.*[-_]mock\.[^/]+$|fixtures?\/)/i;
const HTML_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*['"]([^'"?#]+)['"]/gi;
const IMPORT_SCRIPTS_RE = /\bimportScripts\s*\(([^)]{1,1200})\)/g;
const BUILD_ENTRY_FILE_RE = /['"]([^'"\n]+\.(?:[mc]?[jt]sx?|vue|svelte))['"]/g;

function readTextSafe(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return null;
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(absPath) {
  const txt = readTextSafe(absPath);
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

function addNormHint(hints, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return;
  const norm = path.posix.normalize(raw.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (norm && !norm.startsWith('..')) hints.add(norm);
}

function walkExportTargets(hints, val) {
  if (typeof val === 'string') return addNormHint(hints, val);
  if (Array.isArray(val)) return val.forEach(item => walkExportTargets(hints, item));
  if (val && typeof val === 'object') Object.values(val).forEach(item => walkExportTargets(hints, item));
}

function collectPackageEntryHints(pkg, hints) {
  if (!pkg) return;
  for (const k of ['main', 'module', 'browser', 'types', 'typings', 'source']) addNormHint(hints, pkg[k]);
  walkExportTargets(hints, pkg.bin);
  walkExportTargets(hints, pkg.exports);
  if (!pkg.scripts || typeof pkg.scripts !== 'object') return;
  for (const cmd of Object.values(pkg.scripts)) {
    if (typeof cmd !== 'string') continue;
    for (const m of cmd.matchAll(/\b([A-Za-z0-9_./-]+\.(?:[mc]?[jt]sx?|py|sh))\b/g)) addNormHint(hints, m[1]);
  }
}

function collectHtmlScriptHints(root, htmlRel, hints) {
  if (!htmlRel || typeof htmlRel !== 'string') return;
  const normHtml = path.posix.normalize(htmlRel.replace(/\\/g, '/').replace(/^\.\//, ''));
  const html = readTextSafe(path.join(root, normHtml));
  if (!html) return;
  const htmlDir = path.posix.dirname(normHtml);
  HTML_SCRIPT_SRC_RE.lastIndex = 0;
  for (const m of html.matchAll(HTML_SCRIPT_SRC_RE)) {
    const src = m[1].trim();
    if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src)) continue;
    addNormHint(hints, htmlDir === '.' ? src : path.posix.join(htmlDir, src));
  }
}

function collectChromeManifestHints(root, manifest, hints) {
  if (!manifest) return;
  addNormHint(hints, manifest.background?.service_worker);
  for (const s of manifest.background?.scripts ?? []) addNormHint(hints, s);
  for (const cs of manifest.content_scripts ?? []) {
    for (const f of cs?.js ?? []) addNormHint(hints, f);
  }
  for (const wr of manifest.web_accessible_resources ?? []) {
    for (const r of wr?.resources ?? []) addNormHint(hints, r);
  }
  const htmlRefs = [manifest.action?.default_popup, manifest.browser_action?.default_popup, manifest.options_page, manifest.options_ui?.page];
  for (const htmlRel of htmlRefs) collectHtmlScriptHints(root, htmlRel, hints);
}

function collectManifestEntryHints(root) {
  const hints = new Set();
  collectPackageEntryHints(readJsonSafe(path.join(root, 'package.json')), hints);
  collectChromeManifestHints(root, readJsonSafe(path.join(root, 'manifest.json')), hints);
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.html')) collectHtmlScriptHints(root, ent.name, hints);
    }
  } catch { /* ignore unreadable root */ }
  return hints;
}

function isKnownEntrypoint(rel, manifestHints) {
  if (manifestHints.has(rel) || CONFIG_OR_DECL_RE.test(rel) || MOCK_OR_FIXTURE_RE.test(rel)) return true;
  if (ENTRY_DIR_RE.test(rel)) return true;
  if (ENTRY_BASENAME_RE.test(path.posix.basename(rel))) return true;
  if (NEXT_APP_ROUTE_RE.test(rel) || NEXT_PAGES_RE.test(rel)) return true;
  return rel.startsWith('src-tauri/') || rel.includes('/src/bin/') || rel.endsWith('/build.rs');
}

function collectImportScriptTargets(rel, lines, importedAny) {
  const fromDir = path.posix.dirname(rel);
  IMPORT_SCRIPTS_RE.lastIndex = 0;
  for (const m of lines.join('\n').matchAll(IMPORT_SCRIPTS_RE)) {
    for (const s of m[1].matchAll(/['"]([^'"\n]+)['"]/g)) {
      const joined = path.posix.normalize(fromDir === '.' ? s[1] : path.posix.join(fromDir, s[1])).replace(/^\.\//, '');
      if (joined && !joined.startsWith('..')) importedAny.add(joined);
    }
  }
}

function collectBuildEntryTargets(rel, lines, allRelSet, importedAny) {
  const fromDir = path.posix.dirname(rel);
  const parentDir = path.posix.dirname(fromDir);
  const baseDirs = [...new Set([fromDir, parentDir, parentDir === '.' ? 'src' : `${parentDir}/src`])];
  const joinedText = lines.join('\n');
  BUILD_ENTRY_FILE_RE.lastIndex = 0;
  for (const m of joinedText.matchAll(BUILD_ENTRY_FILE_RE)) {
    const raw = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (allRelSet.has(raw)) { importedAny.add(raw); continue; }
    for (const dir of baseDirs) {
      const cand = path.posix.normalize(dir === '.' ? raw : path.posix.join(dir, raw)).replace(/^\.\//, '');
      if (cand && !cand.startsWith('..') && allRelSet.has(cand)) importedAny.add(cand);
    }
  }
}

function isIoEdge(edge) {
  if (edge.kind !== 'stdlib' && edge.kind !== 'external') return false;
  if (IO_STDLIB_TARGETS.has(edge.target) || IO_STDLIB_TARGETS.has(edge.raw)) return true;
  return edge.target.startsWith('node:fs/') || edge.target.startsWith('std::fs::') || edge.target.startsWith('std::process::');
}

const WORKSPACE_ROOT_DIRS = new Set(['crates', 'packages', 'apps', 'services', 'libs', 'plugins']);

function createFolderBucketer(prodFiles) {
  const subdirsByRoot = new Map();
  const addSubdir = (rootKey, subdir) => {
    let set = subdirsByRoot.get(rootKey);
    if (!set) { set = new Set(); subdirsByRoot.set(rootKey, set); }
    set.add(subdir);
  };
  for (const rel of prodFiles) {
    const parts = rel.split('/');
    if (WORKSPACE_ROOT_DIRS.has(parts[0]) && parts[2] === 'src' && parts.length >= 5) {
      addSubdir(`${parts[0]}/${parts[1]}/src`, parts[3]);
    } else if (parts[1] === 'src' && parts.length >= 4) {
      addSubdir(`${parts[0]}/src`, parts[2]);
    }
  }
  const expandedRoots = new Set();
  for (const [rootKey, subdirs] of subdirsByRoot) {
    if (subdirs.size >= 3) expandedRoots.add(rootKey);
  }
  return rel => {
    const parts = rel.split('/');
    if (expandedRoots.size > 0) {
      if (WORKSPACE_ROOT_DIRS.has(parts[0]) && parts[2] === 'src' && parts.length >= 4) {
        const rootKey = `${parts[0]}/${parts[1]}/src`;
        if (expandedRoots.has(rootKey)) return parts.length >= 5 ? `${rootKey}/${parts[3]}` : rootKey;
      } else if (parts[1] === 'src' && parts.length >= 3) {
        const rootKey = `${parts[0]}/src`;
        if (expandedRoots.has(rootKey)) return parts.length >= 4 ? `${rootKey}/${parts[2]}` : rootKey;
      }
    }
    if (parts.length <= 1) return '.';
    return parts.length === 2 ? parts[0] : `${parts[0]}/${parts[1]}`;
  };
}

const ENTRY_FOLDER_SET = new Set(['bin', 'scripts', 'tools', 'cmd', 'ops', 'app', 'cli', 'pages', 'routes']);

function computeFolderCoupling(prodFiles, internalOut, folderInstability, folderBucket) {
  const edgeMap = new Map();
  const folderTotalOut = new Map();
  for (const src of prodFiles) {
    const from = folderBucket(src);
    const targets = internalOut.get(src);
    if (!targets || from === '.') continue;
    for (const dst of targets) {
      const to = folderBucket(dst);
      if (to === '.' || to === from) continue;
      folderTotalOut.set(from, (folderTotalOut.get(from) ?? 0) + 1);
      const key = `${from}\0${to}`;
      let entry = edgeMap.get(key);
      if (!entry) {
        entry = { from, to, count: 0, samples: [] };
        edgeMap.set(key, entry);
      }
      entry.count += 1;
      if (entry.samples.length < 3) entry.samples.push(`${src} -> ${dst}`);
    }
  }
  const allEdges = [...edgeMap.values()];
  const folderEdges = allEdges
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .slice(0, 12);

  const mutualFolders = [];
  const seenPairs = new Set();
  for (const e of allEdges) {
    const rev = edgeMap.get(`${e.to}\0${e.from}`);
    if (!rev) continue;
    const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from];
    const pairKey = `${a}\0${b}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const fwd = edgeMap.get(`${a}\0${b}`);
    const bwd = edgeMap.get(`${b}\0${a}`);
    mutualFolders.push({
      a, b, ab: fwd.count, ba: bwd.count,
      samplesAtoB: fwd.samples.slice(0, 2),
      samplesBtoA: bwd.samples.slice(0, 2),
    });
  }
  mutualFolders.sort((x, y) => Math.min(y.ab, y.ba) - Math.min(x.ab, x.ba) || (y.ab + y.ba) - (x.ab + x.ba));

  const sparseCrossLinks = [];
  for (const e of allEdges) {
    const fromLeaf = e.from.split('/').pop();
    if (e.count > 2 || ENTRY_FOLDER_SET.has(e.from) || ENTRY_FOLDER_SET.has(fromLeaf)) continue;
    const revCount = edgeMap.get(`${e.to}\0${e.from}`)?.count ?? 0;
    const toInstability = folderInstability.get(e.to) ?? 1;
    if (revCount === 0 && (toInstability <= 0.25 || (folderTotalOut.get(e.from) ?? 0) <= 2)) continue;
    const sameParent = e.from.includes('/') && e.to.includes('/') &&
      path.posix.dirname(e.from) === path.posix.dirname(e.to);
    const weakBackEdge = revCount >= 4;
    if (!sameParent && !weakBackEdge) continue;
    sparseCrossLinks.push({ from: e.from, to: e.to, count: e.count, reverseCount: revCount, samples: e.samples });
  }
  sparseCrossLinks.sort((a, b) => a.count - b.count || b.reverseCount - a.reverseCount || a.from.localeCompare(b.from));

  return {
    folderEdges,
    mutualFolders: mutualFolders.slice(0, 8),
    sparseCrossLinks: sparseCrossLinks.slice(0, 8),
  };
}

const BARREL_BASENAME_RE = /^(?:index|mod|__init__|public)\.[^/]+$/i;

function computeMixedRoleDirs(prodFiles, fanInMap, internalOut) {
  const byFolder = new Map();
  for (const file of prodFiles) {
    const dir = path.posix.dirname(file);
    if (!dir || dir === '.') continue;
    const ca = fanInMap.get(file) ?? 0;
    const ce = internalOut.get(file)?.size ?? 0;
    if (ca + ce === 0) continue;
    const i = Number((ce / (ca + ce)).toFixed(2));
    if (!byFolder.has(dir)) byFolder.set(dir, { hubs: [], orchestrators: [] });
    const bucket = byFolder.get(dir);
    if (ca >= 4 && i <= 0.3) bucket.hubs.push({ file, ca, ce, i });
    if (ce >= 8 && i >= 0.65 && !BARREL_BASENAME_RE.test(path.posix.basename(file))) {
      bucket.orchestrators.push({ file, ca, ce, i });
    }
  }
  const mixed = [];
  for (const [folder, bucket] of byFolder.entries()) {
    if (bucket.hubs.length === 0 || bucket.orchestrators.length === 0) continue;
    bucket.hubs.sort((a, b) => b.ca - a.ca || a.file.localeCompare(b.file));
    bucket.orchestrators.sort((a, b) => b.ce - a.ce || a.file.localeCompare(b.file));
    mixed.push({
      folder,
      stableHubs: bucket.hubs.slice(0, 3),
      orchestrators: bucket.orchestrators.slice(0, 3),
    });
  }
  return mixed.sort(
    (a, b) => (b.stableHubs.length + b.orchestrators.length) - (a.stableHubs.length + a.orchestrators.length) ||
      a.folder.localeCompare(b.folder)
  );
}

function computeFolderInstability(prodFiles, internalOut, folderBucket) {
  const folderCa = new Map();
  const folderCe = new Map();
  for (const src of prodFiles) {
    const srcFolder = folderBucket(src);
    const targets = internalOut.get(src);
    if (!targets) continue;
    for (const dst of targets) {
      const dstFolder = folderBucket(dst);
      if (dstFolder === srcFolder) continue;
      if (!folderCe.has(srcFolder)) folderCe.set(srcFolder, new Set());
      folderCe.get(srcFolder).add(dst);
      if (!folderCa.has(dstFolder)) folderCa.set(dstFolder, new Set());
      folderCa.get(dstFolder).add(src);
    }
  }
  const allFolders = new Set([...folderCa.keys(), ...folderCe.keys()]);
  const instabilityByFolder = new Map();
  const list = [];
  for (const folder of allFolders) {
    if (folder === '.') continue;
    const ca = folderCa.get(folder)?.size ?? 0;
    const ce = folderCe.get(folder)?.size ?? 0;
    if (ca + ce === 0) continue;
    const instability = Number((ce / (ca + ce)).toFixed(2));
    instabilityByFolder.set(folder, instability);
    if (ca + ce < 3) continue;
    list.push({ folder, ca, ce, instability });
  }
  return {
    folderMetrics: list.sort((a, b) => (b.ca + b.ce) - (a.ca + a.ce) || a.folder.localeCompare(b.folder)).slice(0, 10),
    instabilityByFolder,
  };
}

function collectFileEdges(rel, edges, ctx) {
  const uniqueTargets = new Set();
  const internalTargets = new Set();
  const cycleTargets = new Set();
  for (const edge of edges) {
    if (edge.kind === 'internal' && edge.target !== rel) {
      ctx.importedAny.add(edge.target);
      if (edge.importKind === 'mod') continue;
      internalTargets.add(edge.target);
      uniqueTargets.add(edge.target);
      if (!ctx.isTest && !(ctx.ignoreTypeImports && edge.importKind === 'type')) {
        cycleTargets.add(edge.target);
      }
    } else if (edge.kind === 'stdlib' || edge.kind === 'external') {
      uniqueTargets.add(edge.target);
      if (!ctx.isTest && isIoEdge(edge)) ctx.ioFileSet.add(rel);
    }
  }
  return { internalTargets, uniqueTargets, cycleTargets };
}

function recordCycleOut(cycleOut, rel, targets) {
  const nodeKey = nodeKeyForRel(rel);
  let out = cycleOut.get(nodeKey);
  if (!out) { out = new Set(); cycleOut.set(nodeKey, out); }
  for (const tgt of targets) {
    if (tgt && tgt !== nodeKey) out.add(tgt);
  }
}

function computeCycleSccs(cycleOut, folderBucket) {
  const cycleAdj = new Map();
  for (const [u, targets] of cycleOut) {
    cycleAdj.set(u, [...targets].filter(v => v !== u && cycleOut.has(v)).sort());
  }
  return summarizeTarjanSccs(cycleAdj, { folderForNode: n => folderBucket(n), maxHubs: 5 });
}

/**
 * Compute 5-language dependency graph health metrics (hubs, god-modules, folder instability,
 * cross-layer IO spread, Tarjan SCCs, and orphan production modules) for active CLI audit.
 */
export function analyzeGraphHealth(root, options = {}) {
  const config = options.config ?? null;
  const ignore = config?.ignore ?? [];
  const lexCache = options.lexCache ?? null;
  const aliases = config?.boundaries?.aliases ?? {};
  const ignoreTypeImports = config?.boundaries?.noCycles?.ignoreTypeImports ?? true;
  const scanRoots = Array.isArray(config?.roots) && config.roots.length > 0 ? [...new Set(['.', ...config.roots])] : ['.'];
  const allFiles = walkSourceFiles(root, scanRoots, IMPORT_EXTS, ignore);
  const allRelSet = new Set(allFiles.map(f => relPath(root, f)));
  const resolver = createProjectResolver(root, { aliases });

  const prodFiles = [];
  const internalOut = new Map();
  const cycleOut = new Map();
  const fanInMap = new Map();
  const fanOutMap = new Map();
  const ioByLayer = {};
  const ioFileSet = new Set();
  const importedAny = new Set();

  for (const absFile of allFiles) {
    const rel = relPath(root, absFile);
    if (SCRATCH_SKIP_RE.test(rel)) continue;
    const isTest = isTestFilePath(rel);
    const ext = path.posix.extname(rel).toLowerCase();
    const cached = lexCache?.get(rel);
    const content = cached?.content ?? readTextSafe(absFile);
    if (content === null) continue;
    const lex = cached?.lex ?? scanFileLex(content, ext);
    const edges = extractFileImports(content, rel, ext, resolver, lex);
    if (content.includes('importScripts')) collectImportScriptTargets(rel, lex.codeWithStringsLines, importedAny);
    if ((ENTRY_DIR_RE.test(rel) || CONFIG_OR_DECL_RE.test(rel)) && /\b(?:entryPoints?|input)\b/.test(content)) {
      collectBuildEntryTargets(rel, lex.codeWithStringsLines, allRelSet, importedAny);
    }

    const { internalTargets, uniqueTargets, cycleTargets } = collectFileEdges(
      rel, edges, { isTest, ignoreTypeImports, importedAny, ioFileSet }
    );
    if (isTest) continue;
    prodFiles.push(rel);
    internalOut.set(rel, internalTargets);
    fanOutMap.set(rel, uniqueTargets.size);
    for (const tgt of internalTargets) fanInMap.set(tgt, (fanInMap.get(tgt) ?? 0) + 1);
    recordCycleOut(cycleOut, rel, cycleTargets);
  }

  for (const rel of ioFileSet) {
    const layer = rel.includes('/') ? rel.split('/')[0] : '<root>';
    ioByLayer[layer] = (ioByLayer[layer] ?? 0) + 1;
  }

  const manifestHints = collectManifestEntryHints(root);
  const orphans = prodFiles
    .filter(rel => !importedAny.has(rel) && !isKnownEntrypoint(rel, manifestHints) && !rel.endsWith('_tests.rs'))
    .sort();

  const topFanIn = [...fanInMap.entries()]
    .map(([file, fanIn]) => ({ file, fanIn }))
    .sort((a, b) => b.fanIn - a.fanIn || a.file.localeCompare(b.file))
    .slice(0, 6);
  const topFanOut = [...fanOutMap.entries()]
    .map(([file, fanOut]) => ({ file, fanOut }))
    .sort((a, b) => b.fanOut - a.fanOut || a.file.localeCompare(b.file))
    .slice(0, 6);
  const godModules = topFanOut.filter(item => item.fanOut >= GOD_MODULE_FANOUT_THRESHOLD);
  const folderBucket = createFolderBucketer(prodFiles);
  const { folderMetrics, instabilityByFolder } = computeFolderInstability(prodFiles, internalOut, folderBucket);
  const { folderEdges, mutualFolders, sparseCrossLinks } = computeFolderCoupling(
    prodFiles, internalOut, instabilityByFolder, folderBucket
  );
  const mixedRoleDirs = computeMixedRoleDirs(prodFiles, fanInMap, internalOut);
  const sccs = computeCycleSccs(cycleOut, folderBucket);

  return {
    scannedModules: prodFiles.length,
    topFanIn,
    topFanOut,
    godModules,
    folderMetrics,
    folderEdges,
    mutualFolders,
    sparseCrossLinks,
    mixedRoleDirs,
    sccs,
    ioSpread: { totalFiles: ioFileSet.size, byLayer: ioByLayer },
    orphans,
  };
}
