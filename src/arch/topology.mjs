import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { scanFileLex } from '../lexer.mjs';
import { hasPyvenvMarker, isIgnoredRelPath, isPythonEnvDirName } from '../repo-walk.mjs';
import { isTestFilePath } from '../rules.mjs';
import { extractRepoPathRefs } from './path-refs.mjs';

const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', 'coverage', 'venv', '.venv',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor',
  '.build', '.gradle', '.mvn', '.dart_tool', 'cmake-build-debug', 'cmake-build-release', 'Pods',
]);
const OS_JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const ONE_MIB = 1024 * 1024;

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte',
  '.py', '.rs', '.go', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.swift', '.kt', '.java',
]);
const STRUCTURED_DATA_EXTS = new Set(['.json', '.jsonl', '.ndjson', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.xml']);
const DOC_TEXT_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.pdf', '.html']);
const MEDIA_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.avif', '.bmp', '.tiff',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.mov', '.webm', '.ttf', '.woff', '.woff2', '.otf', '.icns',
]);
const RUNTIME_DB_LOG_EXTS = new Set(['.db', '.sqlite', '.sqlite3', '.wal', '.shm', '.log', '.pid', '.bak', '.gz', '.zip', '.tar', '.tgz']);

const CODE_CONTAINER_DIRS = new Set([
  'src', 'src-tauri', 'crates', 'packages', 'apps', 'lib', 'app', 'components', 'cmd', 'internal',
  'pkg', 'server', 'backend', 'services', 'bin', 'scripts', 'tests', 'test', '__tests__', 'e2e',
  'tools', 'plugins', 'client', 'ios', 'android', 'Sources', 'packaging', 'ops', 'admin-web',
  'docs', 'commands', 'skills', 'hooks',
]);
const DATA_OR_SCRATCH_DIR_NAMES = new Set([
  'data', 'datasets', 'public', 'assets', 'static', 'storage', 'var', 'tmp', 'temp',
  'outputs', 'output', 'artifacts', 'cache', 'backups', 'logs', 'uploads', 'raw', 'content', 'media',
]);
const SCRATCH_DIR_NAMES = new Set(['tmp', 'temp', 'outputs', 'output', 'cache', 'logs', 'scratch']);
const CONFIG_OR_DECL_FILE_RE = /(?:\.d\.[cm]?ts$|\.config\.[mc]?[jt]sx?$|rc\.[mc]?js$)/i;
const MIXED_SUBDIR_HINT_RE = new RegExp(
  '(?:^|[-_])(generated|gen|cache|caches|backup|backups|tmp|temp|raw|audit|audits|' +
    'capture|captures|log|logs|staging|scratch|profile|profiles|output|outputs)(?:$|[-_])',
  'i'
);

function formatMiB(bytes) {
  return `${(bytes / ONE_MIB).toFixed(1)} MiB`;
}

function classifyExtCategory(ext) {
  if (CODE_EXTS.has(ext)) return 'code-scripts';
  if (STRUCTURED_DATA_EXTS.has(ext)) return 'structured-data';
  if (DOC_TEXT_EXTS.has(ext)) return 'docs-text';
  if (MEDIA_EXTS.has(ext)) return 'media-assets';
  if (RUNTIME_DB_LOG_EXTS.has(ext)) return 'runtime-db-logs';
  return 'opaque-binary';
}

function loadGitTopologyInfo(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return { isGit: false, tracked: null, packBytes: 0 };
  let tracked = null;
  let packBytes = 0;
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, timeout: 4000,
    }).toString('utf8');
    tracked = new Set();
    for (const entry of out.split('\0')) {
      if (entry) tracked.add(entry.split(path.sep).join('/'));
    }
  } catch {
    tracked = null;
  }
  try {
    const co = execFileSync('git', ['count-objects', '-v'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000,
    }).toString('utf8');
    const num = key => {
      const m = co.match(new RegExp(`^${key}:\\s*(\\d+)`, 'm'));
      return m ? Number(m[1]) : 0;
    };
    packBytes = (num('size') + num('size-pack')) * 1024;
  } catch {
    packBytes = 0;
  }
  return { isGit: true, tracked, packBytes };
}

function ensureTopStat(map, top) {
  let st = map.get(top);
  if (!st) {
    st = {
      dir: top, files: 0, codeFiles: 0, tracked: 0, bytes: 0, trackedBytes: 0,
      looseFiles: 0, subdirs: new Set(), exts: {}, categories: {},
    };
    map.set(top, st);
  }
  return st;
}

function recordWalkedFile(absFile, relDir, name, state) {
  const rel = relDir === '.' ? name : `${relDir}/${name}`;
  let size = 0;
  try { size = fs.statSync(absFile).size; } catch { size = 0; }
  const ext = path.posix.extname(name).toLowerCase() || '<noext>';
  const isCode = CODE_EXTS.has(ext);
  const isTracked = state.trackedSet ? state.trackedSet.has(rel) : false;

  state.totalFiles++;
  state.totalBytes += size;
  if (isTracked) {
    state.trackedBytes += size;
    if (size >= 2 * ONE_MIB) state.largeTrackedBlobs.push({ file: rel, bytes: size });
  }
  if (isCode) {
    state.totalCodeFiles++;
    if (!isIgnoredRelPath(rel, state.ignorePaths)) state.codeFiles.push(rel);
    if (!isTestFilePath(rel)) {
      state.dirCodeCounts.set(relDir, (state.dirCodeCounts.get(relDir) ?? 0) + 1);
    }
  }
  if (relDir === '.') {
    state.rootLooseFiles++;
    return;
  }
  const parts = rel.split('/');
  const st = ensureTopStat(state.topStats, parts[0]);
  st.files++;
  st.bytes += size;
  if (isCode) st.codeFiles++;
  if (isTracked) { st.tracked++; st.trackedBytes += size; }
  if (parts.length === 2) st.looseFiles++;
  else st.subdirs.add(parts[1]);
  st.exts[ext] = (st.exts[ext] ?? 0) + 1;
  const cat = classifyExtCategory(ext);
  st.categories[cat] = (st.categories[cat] ?? 0) + 1;
}

function walkRepoTree(root, trackedSet, ignorePaths) {
  const state = {
    trackedSet, ignorePaths,
    topStats: new Map(), dirCodeCounts: new Map(), codeFiles: [], largeTrackedBlobs: [],
    totalFiles: 0, totalCodeFiles: 0, totalBytes: 0, trackedBytes: 0, rootLooseFiles: 0,
  };

  function visit(absDir, relDir) {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    if (hasPyvenvMarker(entries)) return;
    for (const ent of entries) {
      if (OS_JUNK_FILES.has(ent.name)) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || isPythonEnvDirName(ent.name) || ent.name.startsWith('.')) continue;
        visit(path.join(absDir, ent.name), relDir === '.' ? ent.name : `${relDir}/${ent.name}`);
      } else if (ent.isFile() && !(relDir === '.' && ent.name.startsWith('.'))) {
        recordWalkedFile(path.join(absDir, ent.name), relDir, ent.name, state);
      }
    }
  }

  visit(root, '.');
  state.largeTrackedBlobs.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  return state;
}

function classifyNonCodeDirs(topStats, totalFiles) {
  const list = [];
  for (const st of topStats.values()) {
    const codeRatio = st.codeFiles / Math.max(st.files, 1);
    const isExplicitData = DATA_OR_SCRATCH_DIR_NAMES.has(st.dir.toLowerCase());
    const isScratch = SCRATCH_DIR_NAMES.has(st.dir.toLowerCase());
    if (!isExplicitData && CODE_CONTAINER_DIRS.has(st.dir)) continue;
    if (codeRatio >= 0.2 && !isScratch) continue;
    if (!isScratch && st.files < 12 && st.bytes < 5 * ONE_MIB) continue;
    if (isScratch && st.files < 5) continue;

    const untracked = st.files - st.tracked;
    const subdirs = [...st.subdirs].sort();
    const mixedSubdirs = subdirs.filter(d => MIXED_SUBDIR_HINT_RE.test(d));
    const activeCats = Object.entries(st.categories).filter(([, n]) => n >= 2 || (n >= 1 && st.files < 30));
    const topExts = Object.entries(st.exts).sort((a, b) => b[1] - a[1]).slice(0, 6);
    list.push({
      dir: st.dir, files: st.files, sharePct: Math.round((st.files / Math.max(totalFiles, 1)) * 100),
      tracked: st.tracked, untracked, bytes: st.bytes, trackedBytes: st.trackedBytes,
      looseFiles: st.looseFiles, subdirs, mixedSubdirs, isScratch,
      categories: Object.fromEntries(activeCats), topExts,
    });
  }
  return list.sort((a, b) => b.files - a.files || b.bytes - a.bytes);
}

function loadCodeLinesForCoupling(root, rel, targetNames, lexCache) {
  const cached = lexCache?.get(rel);
  const pre = cached?.codeWithStringsLines ?? cached?.lex?.codeWithStringsLines ?? null;
  if (pre) return pre;
  let content = cached?.content ?? null;
  if (content === null) {
    const abs = path.join(root, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  }
  if (!targetNames.some(name => content.includes(name))) return null;
  return scanFileLex(content, path.posix.extname(rel).toLowerCase()).codeWithStringsLines;
}

function scanCodeToDataCoupling(root, codeFiles, nonCodeDirs, lexCache) {
  if (nonCodeDirs.length === 0 || codeFiles.length === 0) return [];
  const targetNames = nonCodeDirs.map(d => d.dir);
  const byDir = new Map(targetNames.map(d => [d, { dir: d, byLayer: {}, files: new Set(), samples: [] }]));

  for (const rel of codeFiles) {
    if (isTestFilePath(rel) || CONFIG_OR_DECL_FILE_RE.test(rel)) continue;
    const lines = loadCodeLinesForCoupling(root, rel, targetNames, lexCache);
    if (!lines) continue;
    const refs = extractRepoPathRefs(lines, targetNames).filter(r => !r.raw.includes('**'));
    if (refs.length === 0) continue;
    const layer = rel.includes('/') ? rel.split('/')[0] : '<root>';
    for (const ref of refs) {
      const bucket = byDir.get(ref.dir);
      if (!bucket) continue;
      if (!bucket.files.has(rel)) {
        bucket.files.add(rel);
        bucket.byLayer[layer] = (bucket.byLayer[layer] ?? 0) + 1;
      }
      if (bucket.samples.length < 5) bucket.samples.push(`${rel}:${ref.line} -> ${ref.target}`);
    }
  }

  return [...byDir.values()]
    .filter(b => b.files.size > 0)
    .map(b => ({
      dir: b.dir, totalFiles: b.files.size, layerCount: Object.keys(b.byLayer).length,
      byLayer: b.byLayer, files: [...b.files].sort(), samples: b.samples,
    }))
    .sort((a, b) => b.totalFiles - a.totalFiles || a.dir.localeCompare(b.dir));
}

function appendDirFindings(d, coupling, isGit, findings) {
  if (isGit && d.files >= 20 && d.tracked >= 3 && d.untracked >= 10) {
    findings.push({
      id: 'tracked-untracked-mix', severity: 'high', category: 'data-lifecycle', target: `${d.dir}/`,
      title: `'${d.dir}/' mixes git-tracked (${d.tracked}) and untracked/generated (${d.untracked}) files in one tree`,
      evidence: `${d.tracked}/${d.files} tracked (${Math.round((d.tracked / d.files) * 100)}%), ${formatMiB(d.bytes)} on disk`,
      fix: `Split checked-in assets from generated/runtime outputs into separate roots ` +
        `(e.g. '${d.dir}/curated/' vs gitignored dir) and lock with .ratchet.json 'layout'`,
      meta: { tracked: d.tracked, untracked: d.untracked, total: d.files, bytes: d.bytes },
    });
  }

  const catCount = Object.keys(d.categories).length;
  const hasLifecycleMix = (d.files >= 30 || d.bytes >= 10 * ONE_MIB) &&
    (catCount >= 3 || (d.mixedSubdirs.length > 0 && d.subdirs.length >= 2));
  if (hasLifecycleMix) {
    const cats = Object.entries(d.categories).map(([k, n]) => `${k}:${n}`).join(', ');
    const subNote = d.mixedSubdirs.length ? `; volatile subdirs=[${d.mixedSubdirs.slice(0, 5).join(', ')}]` : '';
    findings.push({
      id: 'data-mixing', severity: 'high', category: 'data-lifecycle', target: `${d.dir}/`,
      title: `'${d.dir}/' mixes ${catCount} file lifecycles across ${d.subdirs.length} subdir(s) (${d.files} files, ${formatMiB(d.bytes)})`,
      evidence: `categories=[${cats}]${subNote}`,
      fix: `Separate curated source data, compiled artifacts, pipeline scratch, and runtime DB/caches by lifecycle, then enforce with .ratchet.json 'layout'`,
      meta: { files: d.files, bytes: d.bytes, categories: d.categories, mixedSubdirs: d.mixedSubdirs },
    });
  } else if (d.isScratch) {
    findings.push({
      id: 'scratch-dir', severity: d.sharePct >= 30 ? 'high' : 'medium', category: 'data-lifecycle', target: `${d.dir}/`,
      title: `Scratch/output directory '${d.dir}/' sits inside repo (${d.files} files, ${d.sharePct}% of workspace)`,
      evidence: `${d.tracked}/${d.files} tracked, ${formatMiB(d.bytes)}`,
      fix: `Move ephemeral outputs/scratch out of the repo tree (or .gitignore & isolate from source roots)`,
      meta: { files: d.files, sharePct: d.sharePct, tracked: d.tracked },
    });
  } else if ((d.sharePct >= 50 && d.files >= 100) || d.bytes >= 50 * ONE_MIB) {
    findings.push({
      id: 'data-dominance', severity: 'high', category: 'data-lifecycle', target: `${d.dir}/`,
      title: `'${d.dir}/' dominates repository (${d.files} files = ${d.sharePct}% of repo, ${formatMiB(d.bytes)})`,
      evidence: `tracked=${d.tracked}/${d.files}, top exts=${d.topExts.slice(0, 4).map(([e, n]) => `${e}:${n}`).join(', ')}`,
      fix: `Audit whether '${d.dir}/' belongs in external storage / build output rather than alongside application code`,
      meta: { files: d.files, sharePct: d.sharePct, bytes: d.bytes },
    });
  }

  if (coupling && ((coupling.layerCount >= 2 && coupling.totalFiles >= 3) || coupling.totalFiles >= 10)) {
    const layerText = Object.entries(coupling.byLayer).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}:${n}`).join(', ');
    findings.push({
      id: 'data-coupling', severity: coupling.layerCount >= 2 ? 'high' : 'medium', category: 'data-coupling', target: `${d.dir}/`,
      title: `${coupling.totalFiles} prod code file(s) across ${coupling.layerCount} layer(s) directly reference '${d.dir}/' paths`,
      evidence: `layers=[${layerText}] (e.g. ${coupling.samples.slice(0, 2).join('; ')})`,
      fix: `Centralize '${d.dir}/' IO behind one Data Gateway/Store module and lock callers with boundaries.rules[].denyPaths: ["${d.dir}/**"]`,
      meta: { totalFiles: coupling.totalFiles, byLayer: coupling.byLayer },
    });
  }
}

function appendDataAndGitFindings(ctx, findings) {
  const { nonCodeDirs, dataCoupling, gitInfo, trackedBytes, largeTrackedBlobs } = ctx;
  const couplingByDir = new Map(dataCoupling.map(c => [c.dir, c]));
  for (const d of nonCodeDirs) appendDirFindings(d, couplingByDir.get(d.dir), gitInfo.isGit, findings);

  const ratio = trackedBytes > 0 ? Number((gitInfo.packBytes / trackedBytes).toFixed(1)) : 0;
  if (gitInfo.isGit && gitInfo.packBytes >= 10 * ONE_MIB && ratio >= 4) {
    findings.push({
      id: 'git-bloat', severity: 'medium', category: 'git-hygiene', target: '.git/',
      title: `Git history (${formatMiB(gitInfo.packBytes)}) is ${ratio}x larger than current tracked checkout (${formatMiB(trackedBytes)})`,
      evidence: `git objects=${formatMiB(gitInfo.packBytes)} vs checkout=${formatMiB(trackedBytes)}`,
      fix: `Inspect oversized historical blobs with 'git rev-list --objects --all' and prevent binary/data check-ins via .gitignore + layout`,
      meta: { packBytes: gitInfo.packBytes, trackedBytes, ratio },
    });
  }
  if (largeTrackedBlobs.length > 0) {
    const biggest = largeTrackedBlobs[0];
    findings.push({
      id: 'large-tracked-blob', severity: biggest.bytes >= 5 * ONE_MIB ? 'high' : 'medium',
      category: 'git-hygiene', target: biggest.file,
      title: `${largeTrackedBlobs.length} git-tracked file(s) >= 2 MiB (largest: ${biggest.file}, ${formatMiB(biggest.bytes)})`,
      evidence: largeTrackedBlobs.slice(0, 3).map(b => `${b.file} (${formatMiB(b.bytes)})`).join(', '),
      fix: `Move large static assets/datasets out of Git (Git LFS or external storage) to keep clones fast`,
      meta: { count: largeTrackedBlobs.length, top: largeTrackedBlobs.slice(0, 5) },
    });
  }
}

function collectFlatDirs(dirCodeCounts, rootLooseFiles, findings) {
  const flatDirs = [];
  for (const [dir, count] of dirCodeCounts.entries()) {
    const threshold = dir === '.' ? 25 : 30;
    if (count < threshold) continue;
    flatDirs.push({ dir: dir === '.' ? '<root>' : dir, codeFiles: count });
  }
  flatDirs.sort((a, b) => b.codeFiles - a.codeFiles || a.dir.localeCompare(b.dir));
  if (flatDirs.length === 0 && rootLooseFiles < 30) return flatDirs;
  if (flatDirs.length > 0) {
    const top = flatDirs[0];
    findings.push({
      id: 'flat-dir', severity: top.codeFiles >= 45 || top.dir === '<root>' ? 'medium' : 'info',
      category: 'directory-shape', target: top.dir === '<root>' ? '.' : `${top.dir}/`,
      title: `${flatDirs.length} overloaded flat code dir(s) (largest: ${top.dir} with ${top.codeFiles} direct code files)`,
      evidence: flatDirs.slice(0, 4).map(d => `${d.dir}:${d.codeFiles}`).join(', '),
      fix: `Group flat directories by domain/feature slice when next refactoring and optionally cap with layout.rules[].maxEntries`,
      meta: { flatDirs: flatDirs.slice(0, 8) },
    });
  }
  return flatDirs;
}

/**
 * Analyze physical repository topology, data-lifecycle entropy, git bloat, flat dirs,
 * and runtime code-to-data path coupling. Read-only, CLI-only (never called from Stop Hook).
 */
export function analyzeTopology(root, options = {}) {
  const ignorePaths = options.config?.ignore ?? [];
  const gitInfo = loadGitTopologyInfo(root);
  const tree = walkRepoTree(root, gitInfo.tracked, ignorePaths);
  const nonCodeDirs = classifyNonCodeDirs(tree.topStats, tree.totalFiles);
  const dataCoupling = scanCodeToDataCoupling(root, tree.codeFiles, nonCodeDirs, options.lexCache ?? null);
  const findings = [];
  appendDataAndGitFindings(
    { nonCodeDirs, dataCoupling, gitInfo, trackedBytes: tree.trackedBytes, largeTrackedBlobs: tree.largeTrackedBlobs },
    findings
  );
  const flatDirs = collectFlatDirs(tree.dirCodeCounts, tree.rootLooseFiles, findings);

  return {
    stats: {
      totalFiles: tree.totalFiles,
      codeFiles: tree.totalCodeFiles,
      nonCodeFiles: tree.totalFiles - tree.totalCodeFiles,
      trackedFiles: gitInfo.tracked?.size ?? 0,
      rootLooseFiles: tree.rootLooseFiles,
      totalBytes: tree.totalBytes,
      trackedBytes: tree.trackedBytes,
      gitPackBytes: gitInfo.packBytes,
      historyBloatRatio: tree.trackedBytes > 0 ? Number((gitInfo.packBytes / tree.trackedBytes).toFixed(1)) : 0,
    },
    nonCodeDirs,
    dataCoupling,
    flatDirs,
    findings,
  };
}
