import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { matchesPathPattern } from './rules.mjs';

export const DEFAULT_MAX_AGENT_DOC_LINES = 150;
const MAX_DOC_FILE_BYTES = 512 * 1024;
const DOC_WALK_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt', 'coverage',
  '.venv', 'venv', 'vendor', '.turbo', '.cache', 'tmp',
]);
const ROOT_DOC_RE = /^(?:README(?:\.[A-Za-z0-9_-]+)?|AGENTS|CLAUDE|GEMINI|CONTRIBUTING|ARCHITECTURE|HANDOFF)\.md$/i;
const AGENT_DOC_RE = /^(?:AGENTS|CLAUDE|GEMINI)\.md$/i;
const HANDOFF_DOC_RE = /(?:^|\/)HANDOFF\.md$/i;
const SHELL_FENCE_LANGS = new Set(['', 'sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'powershell', 'cmd']);
const PLACEHOLDER_PATH_RE = /(?:^|\/)(?:foo|bar|baz|example|sample|placeholder|path\/to|your-[a-z0-9_-]*|my-[a-z0-9_-]*)(?:\/|$)/i;
const PLACEHOLDER_SCRIPT_RE = /^(?:foo|bar|baz|xxx|script|my-script|script-name|<[^>]+>)$/i;
const PATH_EXT_RE = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const VERSION_SEG_RE = /(?:^|\/)v\d+\.\d+|@\d/i;
const PKG_MGR_CMD_RE = /(?:^|[\s;&|(`'"])(?:npm|pnpm|bun|yarn)\s+([^\n;&|`'"()]+)/g;
const CROSS_PKG_FLAGS = new Set([
  '--filter', '-F', '--workspace', '-w', '--workspaces', '-ws', '--prefix', '--cwd', '-C', '-r', '--recursive', '--if-present',
]);
const CROSS_PKG_FLAG_PREFIX_RE = /^--(?:filter|workspace|prefix|cwd)=/;
const RUN_SKIP_FLAGS = new Set(['--silent', '-s', '--quiet', '-q', '--no-color', '--color', '--stream', '--parallel']);
const VALID_SCRIPT_NAME_RE = /^[A-Za-z0-9:_][A-Za-z0-9:._-]*$/;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;
const INLINE_MD_LINK_RE = /^!?\[[^\]]*\]\([^)]+\)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function readDocTextSafe(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_DOC_FILE_BYTES) return null;
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

export function resolveDocSyncConfig(raw) {
  const defaults = {
    mode: 'off',
    docs: null,
    maxAgentDocLines: DEFAULT_MAX_AGENT_DOC_LINES,
    blockHandoff: true,
    checkScripts: true,
    checkPaths: true,
    exclude: [],
    baseline: { paths: {}, scripts: {}, handoff: {} },
  };
  if (raw === undefined || raw === null || raw === false) return defaults;
  if (raw === true) return { ...defaults, mode: 'error' };
  if (typeof raw === 'string') return { ...defaults, mode: raw };
  return {
    mode: raw.mode ?? 'error',
    docs: Array.isArray(raw.docs) ? raw.docs : null,
    maxAgentDocLines: raw.maxAgentDocLines ?? DEFAULT_MAX_AGENT_DOC_LINES,
    blockHandoff: raw.blockHandoff !== false,
    checkScripts: raw.checkScripts !== false,
    checkPaths: raw.checkPaths !== false,
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
    baseline: {
      paths: raw.baseline?.paths ?? {},
      scripts: raw.baseline?.scripts ?? {},
      handoff: raw.baseline?.handoff ?? {},
    },
  };
}

function listTopDirs(root) {
  const dirs = new Set();
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      dirs.add(ent.name);
    }
  } catch {
    /* ignore */
  }
  return dirs;
}

function readPackageScripts(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null ? pkg.scripts : {};
  } catch {
    return null;
  }
}

function walkMarkdownDir(absDir, root, out, ignorePatterns = []) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(absDir, ent.name);
    const rel = toPosix(path.relative(root, full));
    if (ent.isDirectory()) {
      if (DOC_WALK_SKIP_DIRS.has(ent.name)) continue;
      if (ignorePatterns.some(pat => matchesPathPattern(rel, pat))) continue;
      walkMarkdownDir(full, root, out, ignorePatterns);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      out.push(rel);
    }
  }
}

function isExcludedDoc(rel, config, docCfg) {
  for (const pat of [...(config.ignore ?? []), ...(docCfg.exclude ?? [])]) {
    if (matchesPathPattern(rel, pat)) return true;
  }
  return false;
}

function isTrackedDocPath(rel, docCfg) {
  if (docCfg.blockHandoff && HANDOFF_DOC_RE.test(rel)) return true;
  if (Array.isArray(docCfg.docs) && docCfg.docs.length > 0) {
    return docCfg.docs.some(pat => matchesPathPattern(rel, pat));
  }
  return ROOT_DOC_RE.test(rel) || /^docs\/.*\.md$/i.test(rel);
}

function collectTargetDocFiles(root, config, docCfg) {
  const found = new Set();
  const ignorePats = config.ignore ?? [];
  if (Array.isArray(docCfg.docs) && docCfg.docs.length > 0) {
    const allMd = [];
    walkMarkdownDir(root, root, allMd, ignorePats);
    for (const rel of allMd) {
      if (isTrackedDocPath(rel, docCfg)) found.add(rel);
    }
    return [...found].filter(rel => !isExcludedDoc(rel, config, docCfg)).sort();
  }
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        if (isTrackedDocPath(ent.name, docCfg)) found.add(ent.name);
      }
    }
  } catch {
    /* ignore */
  }
  const docsDir = path.join(root, 'docs');
  if (fs.existsSync(docsDir)) {
    const nested = [];
    walkMarkdownDir(docsDir, root, nested, ignorePats);
    for (const rel of nested) {
      if (isTrackedDocPath(rel, docCfg)) found.add(rel);
    }
  }
  return [...found].filter(rel => !isExcludedDoc(rel, config, docCfg)).sort();
}

function normalizeCandidateRepoPath(root, docRel, rawTarget, topDirs, requireExplicitPrefix) {
  let target = String(rawTarget ?? '').trim();
  if (!target) return null;
  if (requireExplicitPrefix && INLINE_MD_LINK_RE.test(target)) return null;
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
  target = target.split(/\s+/)[0].replace(/^["']|["']$/g, '');
  target = target.split('#')[0].split('?')[0].replace(/:\d+(?:-\d+)?$/, '');
  if (!target || target.startsWith('#') || target.startsWith('~') || target.startsWith('/') || target.startsWith('-')) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^(?:mailto|tel|data|javascript):/i.test(target)) return null;
  if (/[*?<>"{}$|;`]/.test(target) || target.includes('...')) return null;
  if (PLACEHOLDER_PATH_RE.test(target)) return null;
  if (target.includes('%')) {
    try { target = decodeURIComponent(target); } catch { /* keep raw */ }
  }

  const isRelDot = target.startsWith('./') || target.startsWith('../');
  const firstSeg = target.split('/')[0];
  if (requireExplicitPrefix) {
    if (!target.includes('/') || VERSION_SEG_RE.test(target)) return null;
    if (!isRelDot && !topDirs.has(firstSeg)) return null;
    if (!PATH_EXT_RE.test(target) && !target.endsWith('/')) return null;
  }

  const docDir = path.posix.dirname(docRel);
  const resolved = path.posix.normalize(docDir === '.' ? target : path.posix.join(docDir, target)).replace(/\/+$/, '');
  if (!resolved || resolved === '.' || resolved.startsWith('..')) return null;
  if (requireExplicitPrefix && !isRelDot) {
    // Backticked `src/foo.ts` in any nested doc refers to repo root when root/<firstSeg> exists
    const rootRel = path.posix.normalize(target).replace(/\/+$/, '');
    if (rootRel && !rootRel.startsWith('..') && topDirs.has(rootRel.split('/')[0])) {
      return fs.existsSync(path.join(root, rootRel)) ? null : rootRel;
    }
  }
  return fs.existsSync(path.join(root, resolved)) ? null : resolved;
}

function scanLinePaths(root, docRel, line, lineNum, topDirs, pathHits) {
  const inlineCodeSpans = [];
  const proseWithoutCode = line.replace(INLINE_CODE_RE, (full, _ticks, inner) => {
    inlineCodeSpans.push(inner);
    return ' '.repeat(full.length);
  });
  const seenOnLine = new Set();
  MD_LINK_RE.lastIndex = 0;
  for (const m of proseWithoutCode.matchAll(MD_LINK_RE)) {
    const missing = normalizeCandidateRepoPath(root, docRel, m[1], topDirs, false);
    if (missing && !seenOnLine.has(missing)) {
      seenOnLine.add(missing);
      pathHits.push({ line: lineNum, target: missing, detail: missing });
    }
  }
  for (const inner of inlineCodeSpans) {
    const missing = normalizeCandidateRepoPath(root, docRel, inner, topDirs, true);
    if (missing && !seenOnLine.has(missing)) {
      seenOnLine.add(missing);
      pathHits.push({ line: lineNum, target: missing, detail: missing });
    }
  }
}

function parseRootScriptFromArgs(argStr) {
  const tokens = argStr.trim().split(/\s+/).filter(Boolean);
  if (tokens.some(t => CROSS_PKG_FLAGS.has(t) || CROSS_PKG_FLAG_PREFIX_RE.test(t))) return null;
  const runIdx = tokens.indexOf('run');
  if (runIdx === -1) return null;
  let i = runIdx + 1;
  while (i < tokens.length && RUN_SKIP_FLAGS.has(tokens[i])) i++;
  const script = tokens[i];
  if (!script || script.startsWith('-') || !VALID_SCRIPT_NAME_RE.test(script)) return null;
  if (PLACEHOLDER_SCRIPT_RE.test(script)) return null;
  return script;
}

function lineHasPrecedingSubdirCd(line, beforeIdx) {
  const prefix = line.slice(0, beforeIdx);
  const m = prefix.match(/\bcd\s+([^\s;&|`'"]+)/g);
  if (!m) return false;
  const lastTarget = m[m.length - 1].replace(/^cd\s+/, '').replace(/^["']|["']$/g, '');
  return Boolean(lastTarget && lastTarget !== '.' && lastTarget !== '-' && !lastTarget.startsWith('..'));
}

function updateFenceSubdirState(line, currentSubdir) {
  const trimmed = line.trim();
  const m = trimmed.match(/^cd\s+([^\s;&|#]+)\s*$/);
  if (!m) return currentSubdir;
  const target = m[1].replace(/^["']|["']$/g, '');
  if (target === '.' || target === '-' || target.startsWith('..') || target === '/' || target === '~') return false;
  return true;
}

function scanLineScripts(line, lineNum, pkgScripts, fenceInSubdir, scriptHits) {
  if (fenceInSubdir) return;
  PKG_MGR_CMD_RE.lastIndex = 0;
  for (const m of line.matchAll(PKG_MGR_CMD_RE)) {
    if (lineHasPrecedingSubdirCd(line, m.index ?? 0)) continue;
    const script = parseRootScriptFromArgs(m[1]);
    if (script && !Object.prototype.hasOwnProperty.call(pkgScripts, script)) {
      scriptHits.push({ line: lineNum, script, detail: script });
    }
  }
}

function scanDocContent(root, docRel, content, docCfg, pkgScripts, topDirs) {
  const directives = parseFileDirectives(content, '.md');
  if (directives.ignoreFile) return { pathHits: [], scriptHits: [], lines: 0 };
  const lines = content.split('\n');
  const pathHits = [];
  const scriptHits = [];
  let fence = null;
  let fenceInSubdir = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;
    const fm = line.match(FENCE_RE);
    if (fm) {
      const marker = fm[1];
      if (!fence) {
        fence = { ch: marker[0], len: marker.length, lang: fm[2].trim().split(/\s+/)[0].toLowerCase() };
        fenceInSubdir = false;
      } else if (marker[0] === fence.ch && marker.length >= fence.len && !fm[2].trim()) {
        fence = null;
        fenceInSubdir = false;
      }
      continue;
    }
    if (fence && SHELL_FENCE_LANGS.has(fence.lang)) {
      fenceInSubdir = updateFenceSubdirState(line, fenceInSubdir);
    }
    if (isLineIgnoredByDirective(directives, lineNum, 'doc-sync') || isLineIgnoredByDirective(directives, lineNum - 1, 'doc-sync')) {
      continue;
    }
    if (!fence && docCfg.checkPaths) {
      scanLinePaths(root, docRel, line, lineNum, topDirs, pathHits);
    }
    if (docCfg.checkScripts && pkgScripts && (!fence || SHELL_FENCE_LANGS.has(fence.lang))) {
      scanLineScripts(line, lineNum, pkgScripts, fence ? fenceInSubdir : false, scriptHits);
    }
  }
  return { pathHits, scriptHits, lines: lines.length };
}

function selectCommitGateDocFiles(root, docFiles, filterRelSet) {
  if (!(filterRelSet instanceof Set)) return docFiles;
  let affectsCrossFileDocs = false;
  for (const rel of filterRelSet) {
    if (rel === 'package.json' || !fs.existsSync(path.join(root, rel))) {
      affectsCrossFileDocs = true;
      break;
    }
  }
  if (affectsCrossFileDocs) return docFiles;
  return docFiles.filter(rel => filterRelSet.has(rel));
}

export function measureDocSync(root, config, opts = {}) {
  const docCfg = resolveDocSyncConfig(config.docSync);
  const empty = {
    currentDocPaths: {}, docPathDetails: {},
    currentDocScripts: {}, docScriptDetails: {},
    currentDocHandoffs: {}, docHandoffDetails: {},
    docBloatFiles: [], docScannedFiles: [],
  };
  if (docCfg.mode === 'off') return empty;

  const allDocFiles = collectTargetDocFiles(root, config, docCfg);
  const docFiles = opts.isCommitGate ? selectCommitGateDocFiles(root, allDocFiles, opts.filterRelSet) : allDocFiles;
  if (docFiles.length === 0) return empty;

  const topDirs = listTopDirs(root);
  const pkgScripts = docCfg.checkScripts ? readPackageScripts(root) : null;
  const readFn = opts.readFileSafe ?? readDocTextSafe;

  for (const rel of docFiles) {
    const abs = path.join(root, rel);
    empty.docScannedFiles.push(abs);
    if (docCfg.blockHandoff && HANDOFF_DOC_RE.test(rel)) {
      empty.currentDocHandoffs[rel] = 1;
      empty.docHandoffDetails[rel] = [{ line: 1, detail: rel }];
    }
    const content = readFn(abs);
    if (content === null) continue;
    const scanned = scanDocContent(root, rel, content, docCfg, pkgScripts, topDirs);
    if (scanned.pathHits.length > 0) {
      empty.currentDocPaths[rel] = scanned.pathHits.length;
      empty.docPathDetails[rel] = scanned.pathHits;
    }
    if (scanned.scriptHits.length > 0) {
      empty.currentDocScripts[rel] = scanned.scriptHits.length;
      empty.docScriptDetails[rel] = scanned.scriptHits;
    }
    if (docCfg.maxAgentDocLines > 0 && AGENT_DOC_RE.test(rel) && scanned.lines > docCfg.maxAgentDocLines) {
      empty.docBloatFiles.push({ file: rel, lines: scanned.lines, cap: docCfg.maxAgentDocLines });
    }
  }
  return empty;
}

export function evaluateDocSync(m, config, _filterRelSet, errors, tightenHints, warnings = null) {
  const docCfg = resolveDocSyncConfig(config.docSync);
  if (docCfg.mode === 'off') return;
  const buckets = [
    {
      currentMap: m.currentDocPaths, detailsMap: m.docPathDetails, baselineMap: docCfg.baseline.paths,
      tag: 'doc-sync:path',
      formatMsg: (doc, count, base, sample) =>
        `[doc-sync:path] ${doc}: ${count} missing path ref(s) > baseline ${base} (${sample}) — FIX: update or remove dead path references`,
    },
    {
      currentMap: m.currentDocScripts, detailsMap: m.docScriptDetails, baselineMap: docCfg.baseline.scripts,
      tag: 'doc-sync:script',
      formatMsg: (doc, count, base, sample) =>
        `[doc-sync:script] ${doc}: ${count} missing package script ref(s) > baseline ${base} (${sample}) — FIX: update or remove stale npm/pnpm/yarn script names`,
    },
    {
      currentMap: m.currentDocHandoffs, detailsMap: m.docHandoffDetails, baselineMap: docCfg.baseline.handoff,
      tag: 'doc-sync:handoff',
      formatMsg: doc =>
        `[doc-sync:handoff] ${doc}: static HANDOFF.md drifts quickly — FIX: delete ${doc} and rely on source code, tests, and git history`,
    },
  ];
  for (const b of buckets) {
    for (const [docRel, count] of Object.entries(b.currentMap ?? {})) {
      const base = b.baselineMap?.[docRel] ?? 0;
      if (count > base) {
        const sample = (b.detailsMap?.[docRel] ?? []).slice(0, 3).map(h => `L${h.line} '${h.detail}'`).join(', ');
        const msg = b.formatMsg(docRel, count, base, sample);
        if (docCfg.mode === 'warn') warnings?.push(msg);
        else errors.push(msg);
      } else if (base > 0 && count < base) {
        tightenHints.push(`${b.tag} ${docRel} reduced (${base} -> ${count})`);
      }
    }
    for (const [docRel, prev] of Object.entries(b.baselineMap ?? {})) {
      if (prev > 0 && !(docRel in (b.currentMap ?? {}))) {
        tightenHints.push(`${b.tag} ${docRel} cleared (baseline ${prev})`);
      }
    }
  }
  for (const item of m.docBloatFiles ?? []) {
    warnings?.push(
      `[yellow-zone] [doc-bloat] ${item.file}: ${item.lines} lines > ${item.cap} lines — keep root agent context <= 1 screen and move details to lazy skills/`
    );
  }
}

export function evaluatePreEditDocSync({ rel, ext, oldContent, config, denyErrors }) {
  const docCfg = resolveDocSyncConfig(config.docSync);
  if (docCfg.mode !== 'error' || ext.toLowerCase() !== '.md') return;
  const norm = toPosix(rel).replace(/^\.\//, '');
  if (isExcludedDoc(norm, config, docCfg)) return;

  // PreToolUse enforces zero-mid-state HANDOFF.md prohibition; cross-file path/script checks run in Stop Hook & check
  if (docCfg.blockHandoff && HANDOFF_DOC_RE.test(norm) && !oldContent && (docCfg.baseline.handoff?.[norm] ?? 0) === 0) {
    denyErrors.push(
      `[pre-edit:doc-sync] ${norm}: static HANDOFF.md drifts quickly — rely on source code, tests, and git history instead`
    );
  }
}

export function shouldEmitDocSyncReminder(changedRelSet, config, root = null) {
  const docCfg = resolveDocSyncConfig(config?.docSync);
  if (docCfg.mode === 'off' || !(changedRelSet instanceof Set) || changedRelSet.size === 0) return false;
  let hasEntryChange = false;
  let hasDocChange = false;
  for (const rel of changedRelSet) {
    if (isTrackedDocPath(rel, docCfg)) hasDocChange = true;
    if (/^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|bin\/.+)$/i.test(rel)) {
      hasEntryChange = true;
    }
  }
  if (!hasEntryChange || hasDocChange) return false;
  if (root && collectTargetDocFiles(root, config ?? {}, docCfg).length === 0) return false;
  return true;
}
