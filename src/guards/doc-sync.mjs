import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { stripCodeByLine } from '../lexer.mjs';
import { hasPyvenvMarker, isPythonEnvDirName } from '../repo-walk.mjs';
import { matchesPathPattern } from '../rules.mjs';

export const DEFAULT_MAX_AGENT_DOC_LINES = 200;
const MAX_DOC_FILE_BYTES = 512 * 1024;
const BUILD_OUTPUT_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', 'coverage', 'tmp',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  'vendor', '.build', '.gradle', '.mvn', 'cmake-build-debug', 'cmake-build-release', 'Pods',
]);
const ROOT_DOC_RE = /^(?:README(?:\.[A-Za-z0-9_-]+)?|AGENTS|CLAUDE|GEMINI|CONTRIBUTING|ARCHITECTURE|HANDOFF)\.md$/i;
const AGENT_CONTEXT_DOC_RE = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/i;
const AGENT_DIR_DOC_RE = /^(?:\.(?:agents|claude|cursor)\/(?:skills|rules|commands)|skills|commands)\/.+\.(?:md|mdc)$/i;
const HANDOFF_DOC_RE = /(?:^|\/)HANDOFF\.md$/i;
const AGENT_SCAN_DIRS = [
  '.agents/skills', '.agents/rules', '.agents/commands',
  '.claude/skills', '.claude/rules', '.claude/commands',
  '.cursor/skills', '.cursor/rules', 'skills', 'commands',
];
const NESTED_AGENT_FILENAMES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'HANDOFF.md'];
const MONOREPO_CONTAINER_DIRS = new Set(['packages', 'apps', 'services', 'libs', 'modules', 'crates']);
const SHELL_FENCE_LANGS = new Set(['', 'sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'powershell', 'cmd']);
const PLACEHOLDER_PATH_RE = /(?:^|\/)(?:foo|bar|baz|example|sample|placeholder|path\/to|your-[a-z0-9_-]*|my-[a-z0-9_-]*)(?:\/|$)/i;
const PLACEHOLDER_SCRIPT_RE = /^(?:foo|bar|baz|xxx|script|my-script|script-name|<[^>]+>)$/i;
const PATH_EXT_RE = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const VERSION_SEG_RE = /(?:^|\/)v\d+\.\d+|@\d/i;
const PKG_MGR_CMD_RE = /(?:^|[\s;&|(`'"])(npm|pnpm|bun|yarn)\s+([^\n;&|`'"()]+)/g;
const MAKE_CMD_RE = /(?:^|[\s;&|(`'"])make\s+([^\n;&|`'"()]+)/g;
const CROSS_PKG_FLAGS = new Set([
  '--filter', '-F', '--workspace', '-w', '--workspaces', '-ws', '--prefix', '--cwd', '-C', '-r', '--recursive', '--if-present',
]);
const CROSS_PKG_FLAG_PREFIX_RE = /^--(?:filter|workspace|prefix|cwd)=/;
const MAKE_SKIP_FLAGS = new Set(['-C', '-f', '--directory', '--file', '-n', '--dry-run', '--just-print']);
const MAKE_SKIP_PREFIX_RE = /^--(?:directory|file)=/;
const RUN_SKIP_FLAGS = new Set(['--silent', '-s', '--quiet', '-q', '--no-color', '--color', '--stream', '--parallel']);
const VALID_SCRIPT_NAME_RE = /^[A-Za-z0-9:_][A-Za-z0-9:._-]*$/;
const SKIP_PATH_COMMANDS = new Set(['mkdir', 'touch', 'rm', 'rmdir', 'mv', 'cp', 'ln', 'git', 'echo', 'printf']);
const OUTPUT_REDIRECT_FLAGS = new Set(['>', '>>', '1>', '2>', '&>', '-o', '--out', '--output']);
const REF_REMINDER_IGNORE_FILES = new Set([
  '.ratchet.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'bun.lock', 'bun.lockb', 'cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock',
]);
const TEST_FILE_REF_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.test|\.spec|_test)\.[^/]+$/i;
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
    baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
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
      bloat: raw.baseline?.bloat ?? {},
    },
  };
}

function listTopDirs(root) {
  const dirs = new Set();
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (BUILD_OUTPUT_DIRS.has(ent.name) || isPythonEnvDirName(ent.name)) continue;
      dirs.add(ent.name);
    }
  } catch {
    /* ignore */
  }
  return dirs;
}

function isBuildArtifactPath(rel) {
  return rel.split('/').some(seg => BUILD_OUTPUT_DIRS.has(seg) || isPythonEnvDirName(seg));
}

function globToRegexSource(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob.startsWith('**/', i)) {
        out += '(?:.*/)?';
        i += 2;
      } else if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function compileGitignoreRule(rawLine) {
  const trimmed = rawLine.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '');
  if (!trimmed || trimmed.startsWith('#')) return null;
  let pat = trimmed;
  let negated = false;
  if (pat.startsWith('!')) {
    negated = true;
    pat = pat.slice(1);
  } else if (pat.startsWith('\\#') || pat.startsWith('\\!')) {
    pat = pat.slice(1);
  }
  if (!pat) return null;
  const anchored = pat.startsWith('/') || pat.replace(/\/+$/, '').includes('/');
  pat = pat.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!pat) return null;
  const body = globToRegexSource(pat);
  const re = new RegExp(anchored ? `^${body}(?:/.*)?$` : `(?:^|/)${body}(?:/.*)?$`);
  return { negated, re };
}

function loadGitignoreMatcher(root) {
  const content = readDocTextSafe(path.join(root, '.gitignore'));
  if (content === null) return null;
  const rules = [];
  for (const line of content.split('\n')) {
    const rule = compileGitignoreRule(line);
    if (rule) rules.push(rule);
  }
  if (rules.length === 0) return null;
  return rel => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.negated) {
        if (ignored && rule.re.test(rel)) ignored = false;
      } else if (!ignored && rule.re.test(rel)) {
        ignored = true;
      }
    }
    return ignored;
  };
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

function readMakefileTargets(root) {
  const mkPath = path.join(root, 'Makefile');
  if (!fs.existsSync(mkPath)) return null;
  const content = readDocTextSafe(mkPath);
  if (content === null) return null;
  if (/^\s*-?include\s+/m.test(content) || /^[^#\n]*%[^#\n]*:/m.test(content)) return null;
  const targets = new Set();
  for (const rawLine of content.split('\n')) {
    if (!rawLine || /^\s/.test(rawLine) || rawLine.startsWith('#')) continue;
    const phony = rawLine.match(/^\.PHONY\s*:\s*(.+)$/);
    if (phony) {
      for (const t of phony[1].trim().split(/\s+/)) {
        if (t && VALID_SCRIPT_NAME_RE.test(t)) targets.add(t);
      }
      continue;
    }
    const m = rawLine.match(/^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)*)\s*:(?!=)/);
    if (!m) continue;
    for (const t of m[1].trim().split(/\s+/)) {
      if (t && !t.startsWith('.') && VALID_SCRIPT_NAME_RE.test(t)) targets.add(t);
    }
  }
  return targets.size > 0 ? targets : null;
}

function walkMarkdownDir(absDir, root, out, ignorePatterns = [], allowMdc = false) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  if (hasPyvenvMarker(entries)) return;
  for (const ent of entries) {
    const full = path.join(absDir, ent.name);
    const rel = toPosix(path.relative(root, full));
    if (ent.isDirectory()) {
      if (BUILD_OUTPUT_DIRS.has(ent.name) || isPythonEnvDirName(ent.name)) continue;
      if (ignorePatterns.some(pat => matchesPathPattern(rel, pat))) continue;
      walkMarkdownDir(full, root, out, ignorePatterns, allowMdc);
    } else if (ent.isFile()) {
      const lower = ent.name.toLowerCase();
      if (lower.endsWith('.md') || (allowMdc && lower.endsWith('.mdc'))) out.push(rel);
    }
  }
}

function isExcludedDoc(rel, config, docCfg) {
  for (const pat of [...(config.ignore ?? []), ...(docCfg.exclude ?? [])]) {
    if (matchesPathPattern(rel, pat)) return true;
  }
  return false;
}

function isAgentContextDoc(rel) {
  return AGENT_CONTEXT_DOC_RE.test(rel);
}

function isAgentProceduralDoc(rel) {
  return AGENT_DIR_DOC_RE.test(rel);
}

function isTrackedDocPath(rel, docCfg) {
  if (docCfg.blockHandoff && HANDOFF_DOC_RE.test(rel)) return true;
  if (Array.isArray(docCfg.docs) && docCfg.docs.length > 0) {
    return docCfg.docs.some(pat => matchesPathPattern(rel, pat));
  }
  return ROOT_DOC_RE.test(rel) || /^docs\/.*\.md$/i.test(rel) || isAgentContextDoc(rel) || isAgentProceduralDoc(rel);
}

function probeNestedAgentDocs(root, relDir, found, docCfg) {
  for (const fname of NESTED_AGENT_FILENAMES) {
    const rel = `${relDir}/${fname}`;
    if (!isTrackedDocPath(rel, docCfg)) continue;
    if (fs.existsSync(path.join(root, rel))) found.add(rel);
  }
}

function collectBoundedNestedAgentDocs(root, found, ignorePats, docCfg) {
  let topEntries;
  try {
    topEntries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of topEntries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    if (BUILD_OUTPUT_DIRS.has(ent.name) || isPythonEnvDirName(ent.name)) continue;
    if (ignorePats.some(pat => matchesPathPattern(ent.name, pat))) continue;
    probeNestedAgentDocs(root, ent.name, found, docCfg);
    if (!MONOREPO_CONTAINER_DIRS.has(ent.name)) continue;
    let subEntries;
    try {
      subEntries = fs.readdirSync(path.join(root, ent.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
      if (BUILD_OUTPUT_DIRS.has(sub.name) || isPythonEnvDirName(sub.name)) continue;
      const subRel = `${ent.name}/${sub.name}`;
      if (ignorePats.some(pat => matchesPathPattern(subRel, pat))) continue;
      probeNestedAgentDocs(root, subRel, found, docCfg);
    }
  }
}

function collectTargetDocFiles(root, config, docCfg) {
  const found = new Set();
  const ignorePats = config.ignore ?? [];
  if (Array.isArray(docCfg.docs) && docCfg.docs.length > 0) {
    const allMd = [];
    walkMarkdownDir(root, root, allMd, ignorePats, true);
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
  for (const relDir of ['docs', ...AGENT_SCAN_DIRS]) {
    if (ignorePats.some(pat => matchesPathPattern(relDir, pat))) continue;
    const absDir = path.join(root, relDir);
    if (!fs.existsSync(absDir)) continue;
    const nested = [];
    walkMarkdownDir(absDir, root, nested, ignorePats, relDir === '.cursor/rules');
    for (const rel of nested) {
      if (isTrackedDocPath(rel, docCfg)) found.add(rel);
    }
  }
  collectBoundedNestedAgentDocs(root, found, ignorePats, docCfg);
  return [...found].filter(rel => !isExcludedDoc(rel, config, docCfg)).sort();
}

const NON_REPO_PREFIX_RE = /^(?:[#~/%\-]|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript):)/i;

function isIgnoredDocTarget(rel, pathCtx) {
  if (isBuildArtifactPath(rel)) return true;
  if (pathCtx.docExclude.some(pat => matchesPathPattern(rel, pat))) return true;
  return Boolean(pathCtx.isGitignored && pathCtx.isGitignored(rel));
}

function cleanRawDocTarget(rawTarget, requireExplicitPrefix) {
  let target = String(rawTarget ?? '').trim();
  if (!target || (requireExplicitPrefix && INLINE_MD_LINK_RE.test(target))) return null;
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
  target = target.split(/\s+/)[0].replace(/^["']|["']$/g, '');
  target = target.split('#')[0].split('?')[0].replace(/:\d+(?:-\d+)?$/, '');
  if (!target || NON_REPO_PREFIX_RE.test(target)) return null;
  if (/[*?<>"{}$|;`]/.test(target) || target.includes('...') || PLACEHOLDER_PATH_RE.test(target)) return null;
  if (target.includes('%')) {
    try { target = decodeURIComponent(target); } catch { /* keep raw */ }
  }
  return target;
}

function resolveRepoTargetState(candidateRel, pathCtx) {
  if (isIgnoredDocTarget(candidateRel, pathCtx)) return { ignored: true, exists: false, isFile: false, rel: candidateRel };
  try {
    const st = fs.statSync(path.join(pathCtx.root, candidateRel));
    return { ignored: false, exists: true, isFile: st.isFile(), rel: candidateRel };
  } catch {
    return { ignored: false, exists: false, isFile: false, rel: candidateRel };
  }
}

function resolveCandidateRepoPath(pathCtx, docRel, rawTarget, requireExplicitPrefix, allowRootFileRef = false) {
  const target = cleanRawDocTarget(rawTarget, requireExplicitPrefix);
  if (!target) return null;

  const isRelDot = target.startsWith('./') || target.startsWith('../');
  const firstSeg = target.split('/')[0];
  if (requireExplicitPrefix) {
    if (VERSION_SEG_RE.test(target)) return null;
    if (!target.includes('/')) {
      if (!allowRootFileRef || !PATH_EXT_RE.test(target)) return null;
      const rootState = resolveRepoTargetState(target, pathCtx);
      return rootState.exists && rootState.isFile ? rootState : null;
    }
    if (!isRelDot && !pathCtx.topDirs.has(firstSeg)) return null;
    if (!PATH_EXT_RE.test(target) && !target.endsWith('/')) return null;
  }

  const docDir = path.posix.dirname(docRel);
  const resolved = path.posix.normalize(docDir === '.' ? target : path.posix.join(docDir, target)).replace(/\/+$/, '');
  if (!resolved || resolved === '.' || resolved.startsWith('..')) return null;
  if (requireExplicitPrefix && !isRelDot) {
    const rootRel = path.posix.normalize(target).replace(/\/+$/, '');
    if (rootRel && !rootRel.startsWith('..') && pathCtx.topDirs.has(rootRel.split('/')[0])) {
      return resolveRepoTargetState(rootRel, pathCtx);
    }
  }
  return resolveRepoTargetState(resolved, pathCtx);
}

function extractCommandPathTokens(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed || INLINE_MD_LINK_RE.test(trimmed)) return [];
  const noComment = trimmed.replace(/(?:^|\s)#.*$/, '').trim();
  if (!noComment) return [];
  const tokens = noComment.split(/\s+/);
  const out = [];
  let isCmdPos = true;
  let skipCmd = false;
  let skipNext = false;

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (!raw) continue;
    if (raw === '&&' || raw === '||' || raw === ';' || raw === '|') {
      isCmdPos = true;
      skipCmd = false;
      skipNext = false;
      continue;
    }
    if (OUTPUT_REDIRECT_FLAGS.has(raw)) {
      skipNext = true;
      continue;
    }
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (raw.startsWith('>') || raw.startsWith('1>') || raw.startsWith('2>')) continue;
    const cleaned = raw.replace(/^[([{"']+|[)\]}"',;]+$/g, '');
    if (!cleaned) continue;
    if (isCmdPos) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) continue;
      if (cleaned === 'cd' && tokens[i + 1]) {
        const cdTarget = tokens[i + 1].replace(/^["']|["']$/g, '');
        if (cdTarget && cdTarget !== '.' && cdTarget !== '-' && !cdTarget.startsWith('..')) {
          skipCmd = true;
        }
        isCmdPos = false;
        continue;
      }
      isCmdPos = false;
      if (SKIP_PATH_COMMANDS.has(cleaned)) {
        skipCmd = true;
        continue;
      }
    }
    if (skipCmd) continue;
    if (cleaned.startsWith('-')) {
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx > 1) {
        const val = cleaned.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
        if (val) out.push(val);
      }
      continue;
    }
    out.push(cleaned);
  }
  return out;
}

function recordCandidatePath(state, lineNum, seenOnLine, pathHits, existingFileRefs) {
  if (!state || state.ignored) return;
  if (!state.exists) {
    if (pathHits && !seenOnLine.has(state.rel)) {
      seenOnLine.add(state.rel);
      pathHits.push({ line: lineNum, target: state.rel, detail: state.rel });
    }
  } else if (state.isFile && existingFileRefs && !existingFileRefs.has(state.rel)) {
    existingFileRefs.set(state.rel, lineNum);
  }
}

function scanLinePaths(pathCtx, docRel, line, lineNum, pathHits, existingFileRefs = null) {
  const inlineCodeSpans = [];
  const proseWithoutCode = line.replace(INLINE_CODE_RE, (full, _ticks, inner) => {
    inlineCodeSpans.push(inner);
    return ' '.repeat(full.length);
  });
  const seenOnLine = new Set();
  MD_LINK_RE.lastIndex = 0;
  for (const m of proseWithoutCode.matchAll(MD_LINK_RE)) {
    const state = resolveCandidateRepoPath(pathCtx, docRel, m[1], false);
    recordCandidatePath(state, lineNum, seenOnLine, pathHits, existingFileRefs);
  }
  for (const inner of inlineCodeSpans) {
    const tokens = extractCommandPathTokens(inner);
    for (const tok of tokens) {
      const state = resolveCandidateRepoPath(pathCtx, docRel, tok, true, Boolean(existingFileRefs));
      recordCandidatePath(state, lineNum, seenOnLine, pathHits, existingFileRefs);
    }
  }
}

function scanShellFencePaths(pathCtx, docRel, line, lineNum, fenceInSubdir, pathHits, existingFileRefs = null) {
  if (fenceInSubdir) return;
  const seenOnLine = new Set();
  for (const tok of extractCommandPathTokens(line)) {
    const state = resolveCandidateRepoPath(pathCtx, docRel, tok, true, Boolean(existingFileRefs));
    recordCandidatePath(state, lineNum, seenOnLine, pathHits, existingFileRefs);
  }
}

function parseRootScriptFromArgs(pkgMgr, argStr) {
  const tokens = argStr.trim().split(/\s+/).filter(Boolean);
  if (tokens.some(t => CROSS_PKG_FLAGS.has(t) || CROSS_PKG_FLAG_PREFIX_RE.test(t))) return null;
  const runIdx = tokens.indexOf('run');
  if (runIdx === -1) {
    if (pkgMgr !== 'bun' && tokens[0] === 'test') return 'test';
    return null;
  }
  let i = runIdx + 1;
  while (i < tokens.length && RUN_SKIP_FLAGS.has(tokens[i])) i++;
  const script = tokens[i];
  if (!script || script.startsWith('-') || !VALID_SCRIPT_NAME_RE.test(script)) return null;
  if (PLACEHOLDER_SCRIPT_RE.test(script)) return null;
  return script;
}

function parseMakeTargetFromArgs(argStr) {
  const tokens = argStr.trim().split(/\s+/).filter(Boolean);
  if (tokens.some(t => MAKE_SKIP_FLAGS.has(t) || MAKE_SKIP_PREFIX_RE.test(t))) return null;
  for (const tok of tokens) {
    if (tok.startsWith('-') || tok.includes('=')) continue;
    if (!VALID_SCRIPT_NAME_RE.test(tok) || PLACEHOLDER_SCRIPT_RE.test(tok)) return null;
    return tok;
  }
  return null;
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

function scanLineScripts(line, lineNum, pkgScripts, makeTargets, fenceInSubdir, scriptHits) {
  if (fenceInSubdir) return;
  if (pkgScripts) {
    PKG_MGR_CMD_RE.lastIndex = 0;
    for (const m of line.matchAll(PKG_MGR_CMD_RE)) {
      if (lineHasPrecedingSubdirCd(line, m.index ?? 0)) continue;
      const script = parseRootScriptFromArgs(m[1], m[2]);
      if (script && !Object.prototype.hasOwnProperty.call(pkgScripts, script)) {
        scriptHits.push({ line: lineNum, script, detail: script });
      }
    }
  }
  if (makeTargets) {
    MAKE_CMD_RE.lastIndex = 0;
    for (const m of line.matchAll(MAKE_CMD_RE)) {
      if (lineHasPrecedingSubdirCd(line, m.index ?? 0)) continue;
      const target = parseMakeTargetFromArgs(m[1]);
      if (target && !makeTargets.has(target)) {
        scriptHits.push({ line: lineNum, script: target, detail: `make ${target}` });
      }
    }
  }
}

function scanDocContent(pathCtx, docRel, content, docCfg, scriptSources, existingFileRefs = null) {
  const directives = parseFileDirectives(content, '.md');
  if (directives.ignoreFile) return { pathHits: [], scriptHits: [], lines: 0 };
  const lines = content.split('\n');
  const pathHits = [];
  const scriptHits = [];
  const scanFencePaths = isAgentContextDoc(docRel) || isAgentProceduralDoc(docRel);
  const { pkgScripts = null, makeTargets = null } = scriptSources ?? {};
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
    if (docCfg.checkPaths) {
      if (!fence) {
        scanLinePaths(pathCtx, docRel, line, lineNum, pathHits, existingFileRefs);
      } else if (scanFencePaths && SHELL_FENCE_LANGS.has(fence.lang)) {
        scanShellFencePaths(pathCtx, docRel, line, lineNum, fenceInSubdir, pathHits, existingFileRefs);
      }
    }
    if (docCfg.checkScripts && (pkgScripts || makeTargets) && (!fence || SHELL_FENCE_LANGS.has(fence.lang))) {
      scanLineScripts(line, lineNum, pkgScripts, makeTargets, fence ? fenceInSubdir : false, scriptHits);
    }
  }
  return { pathHits, scriptHits, lines: lines.length };
}

function selectCommitGateDocFiles(root, docFiles, filterRelSet) {
  if (!(filterRelSet instanceof Set)) return docFiles;
  let affectsCrossFileDocs = false;
  for (const rel of filterRelSet) {
    if (rel === 'package.json' || rel === 'Makefile' || !fs.existsSync(path.join(root, rel))) {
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
    currentDocBloat: {}, docBloatFiles: [], docScannedFiles: [],
  };
  if (docCfg.mode === 'off') return empty;

  const allDocFiles = collectTargetDocFiles(root, config, docCfg);
  const docFiles = opts.isCommitGate ? selectCommitGateDocFiles(root, allDocFiles, opts.filterRelSet) : allDocFiles;
  if (docFiles.length === 0) return empty;

  const pathCtx = {
    root,
    topDirs: listTopDirs(root),
    docExclude: docCfg.exclude ?? [],
    isGitignored: loadGitignoreMatcher(root),
  };
  const scriptSources = docCfg.checkScripts
    ? { pkgScripts: readPackageScripts(root), makeTargets: readMakefileTargets(root) }
    : null;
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
    const scanned = scanDocContent(pathCtx, rel, content, docCfg, scriptSources);
    if (scanned.pathHits.length > 0) {
      empty.currentDocPaths[rel] = scanned.pathHits.length;
      empty.docPathDetails[rel] = scanned.pathHits;
    }
    if (scanned.scriptHits.length > 0) {
      empty.currentDocScripts[rel] = scanned.scriptHits.length;
      empty.docScriptDetails[rel] = scanned.scriptHits;
    }
    if (docCfg.maxAgentDocLines > 0 && isAgentContextDoc(rel) && scanned.lines > docCfg.maxAgentDocLines) {
      empty.currentDocBloat[rel] = scanned.lines;
      empty.docBloatFiles.push({ file: rel, lines: scanned.lines, cap: docCfg.maxAgentDocLines });
    }
  }
  return empty;
}

export function evaluateDocSync(m, config, filterRelSet, errors, tightenHints, warnings = null) {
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
      formatMsg: (doc, count, base, sample) => {
        const hasMake = sample.includes("'make ");
        const kindLabel = hasMake ? 'missing script/target ref(s)' : 'missing package script ref(s)';
        return `[doc-sync:script] ${doc}: ${count} ${kindLabel} > baseline ${base} (${sample}) — FIX: update or remove stale script/Makefile names`;
      },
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
      if (filterRelSet && !filterRelSet.has(docRel)) continue;
      if (prev > 0 && !(docRel in (b.currentMap ?? {}))) {
        tightenHints.push(`${b.tag} ${docRel} cleared (baseline ${prev})`);
      }
    }
  }
  evaluateDocBloat(m, docCfg, filterRelSet, errors, tightenHints, warnings);
}

function evaluateDocBloat(m, docCfg, filterRelSet, errors, tightenHints, warnings) {
  const bloatBase = docCfg.baseline.bloat ?? {};
  const liveBloat = m.currentDocBloat ?? {};
  for (const item of m.docBloatFiles ?? []) {
    const base = bloatBase[item.file];
    const limit = base !== undefined ? Math.max(base, item.cap) : item.cap;
    if (item.lines > limit) {
      const limitLabel = base !== undefined ? `baseline ${base} (cap ${item.cap})` : `max ${item.cap} lines`;
      const msg =
        `[doc-sync:bloat] ${item.file}: ${item.lines} lines > ${limitLabel} — ` +
        'FIX: slim root agent context <= 1 screen and move procedures to lazy skills/ or docs/';
      if (docCfg.mode === 'warn') warnings?.push(msg);
      else errors.push(msg);
    } else {
      if (base !== undefined && item.lines < base) {
        tightenHints.push(`doc-sync:bloat ${item.file} reduced (${base} -> ${item.lines})`);
      }
      const frozenNote = base !== undefined ? ` (frozen at ${base})` : '';
      warnings?.push(
        `[yellow-zone] [doc-bloat] ${item.file}: ${item.lines} lines > ${item.cap} lines${frozenNote} — ` +
          'keep root agent context <= 1 screen and move details to lazy skills/ or docs/'
      );
    }
  }
  for (const [docRel, prev] of Object.entries(bloatBase)) {
    if (filterRelSet && !filterRelSet.has(docRel)) continue;
    if (prev > 0 && !(docRel in liveBloat)) {
      tightenHints.push(`doc-sync:bloat ${docRel} cleared (baseline ${prev})`);
    }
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

const JS_EXPORT_RE =
  /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
const RUST_EXPORT_RE =
  /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_][\w]*)/gm;
const PY_EXPORT_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][\w]*)/gm;
const JS_TS_DOC_EXPORT_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte']);

function extractPublicExportNames(content, ext = '') {
  const names = new Set();
  const lowerExt = String(ext || '').toLowerCase();
  const text = stripCodeByLine(String(content ?? ''), lowerExt).join('\n');
  const patterns = JS_TS_DOC_EXPORT_EXTS.has(lowerExt)
    ? [JS_EXPORT_RE]
    : lowerExt === '.rs'
      ? [RUST_EXPORT_RE]
      : lowerExt === '.py'
        ? [PY_EXPORT_RE]
        : [JS_EXPORT_RE, RUST_EXPORT_RE, PY_EXPORT_RE];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (m[1]) names.add(m[1]);
    }
  }
  if (!lowerExt || JS_TS_DOC_EXPORT_EXTS.has(lowerExt)) {
    for (const m of text.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        const tok = cleaned.split(/\s+as\s+/);
        const name = (tok[1] ?? tok[0] ?? '').trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
      }
    }
  }
  return names;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function readGitShowSafe(root, spec) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', 'show', spec], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      maxBuffer: MAX_DOC_FILE_BYTES,
    }).toString('utf8');
  } catch {
    return null;
  }
}

function listRenamedOrDeletedFiles(root) {
  const hit = new Set();
  for (const args of [
    ['diff', '--cached', '--name-status', '-z'],
    ['diff', '--name-status', '-z'],
  ]) {
    try {
      const raw = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      }).toString('utf8');
      const parts = raw.split('\0');
      for (let i = 0; i < parts.length; i++) {
        const st = parts[i];
        if (!st) continue;
        if (st.startsWith('R') || st.startsWith('C')) {
          const oldF = parts[++i];
          const newF = parts[++i];
          if (st.startsWith('R')) {
            if (oldF) hit.add(toPosix(oldF));
            if (newF) hit.add(toPosix(newF));
          }
        } else {
          const f = parts[++i];
          if (st.startsWith('D') && f) hit.add(toPosix(f));
        }
      }
    } catch {
      /* ignore non-git or timeout */
    }
  }
  return hit;
}

function hasStructuralChangeForDocRef(root, rel, deletedOrRenamed) {
  if (!root || !fs.existsSync(path.join(root, '.git'))) return true;
  if (deletedOrRenamed.has(rel)) return true;
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return true;
  const headText = readGitShowSafe(root, `HEAD:${rel}`);
  if (headText === null) return false;
  const indexText = readGitShowSafe(root, `:${rel}`);
  const curText = indexText === null || indexText === headText ? readDocTextSafe(abs) : indexText;
  if (curText === null) return false;
  if (headText === curText) return false;
  const ext = path.extname(rel);
  return !setsEqual(extractPublicExportNames(headText, ext), extractPublicExportNames(curText, ext));
}

function collectReverseRefMatches(root, config, docCfg, docFiles, changedRelSet) {
  const deletedOrRenamed = root ? listRenamedOrDeletedFiles(root) : new Set();
  const changedCode = new Set();
  for (const rel of changedRelSet) {
    if (isTrackedDocPath(rel, docCfg)) continue;
    if (REF_REMINDER_IGNORE_FILES.has(path.posix.basename(rel).toLowerCase()) || TEST_FILE_REF_RE.test(rel)) continue;
    if (!hasStructuralChangeForDocRef(root, rel, deletedOrRenamed)) continue;
    changedCode.add(rel);
  }
  if (changedCode.size === 0) return [];

  const pathCtx = {
    root,
    topDirs: listTopDirs(root),
    docExclude: docCfg.exclude ?? [],
    isGitignored: loadGitignoreMatcher(root),
  };
  const byFile = new Map();
  const scanCfg = { ...docCfg, checkPaths: true, checkScripts: false };
  for (const docRel of docFiles) {
    if (changedRelSet.has(docRel)) continue;
    if (!isAgentContextDoc(docRel) && !isAgentProceduralDoc(docRel)) continue;
    const content = readDocTextSafe(path.join(root, docRel));
    if (content === null) continue;
    const refs = new Map();
    scanDocContent(pathCtx, docRel, content, scanCfg, null, refs);
    for (const [targetRel, lineNum] of refs.entries()) {
      if (!changedCode.has(targetRel)) continue;
      if (!byFile.has(targetRel)) byFile.set(targetRel, []);
      byFile.get(targetRel).push({ doc: docRel, line: lineNum });
    }
  }
  return [...byFile.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([file, docs]) => ({
      file,
      docs: docs.sort((a, b) =>
        Number(isAgentContextDoc(b.doc)) - Number(isAgentContextDoc(a.doc)) ||
        a.doc.localeCompare(b.doc) ||
        a.line - b.line
      ),
    }));
}

export function collectDocSyncReminder(changedRelSet, config, root = null) {
  const docCfg = resolveDocSyncConfig(config?.docSync);
  if (docCfg.mode === 'off' || !(changedRelSet instanceof Set) || changedRelSet.size === 0) return null;
  const docFiles = root ? collectTargetDocFiles(root, config ?? {}, docCfg) : [];
  if (root && docFiles.length === 0) return null;

  if (root && docCfg.checkPaths) {
    const refMatches = collectReverseRefMatches(root, config ?? {}, docCfg, docFiles, changedRelSet);
    if (refMatches.length > 0) {
      const sample = refMatches.slice(0, 3).map(item => {
        const docRefs = item.docs.slice(0, 2).map(d => `${d.doc}:L${d.line}`).join(', ');
        const moreDocs = item.docs.length > 2 ? ` +${item.docs.length - 2}` : '';
        return `${item.file} (${docRefs}${moreDocs})`;
      }).join('; ');
      const extra = refMatches.length > 3 ? ` (+${refMatches.length - 3} more)` : '';
      return {
        kind: 'ref',
        matches: refMatches,
        message:
          `[code-ratchet] [doc-sync:ref] Referenced code changed structurally (delete/rename/export) without doc updates: ${sample}${extra} — ` +
          'verify rules still hold (if updating governance/skill docs, commit them separately).',
      };
    }
  }

  let hasDocChange = false;
  const entryFiles = [];
  for (const rel of changedRelSet) {
    if (isTrackedDocPath(rel, docCfg)) hasDocChange = true;
    if (/^(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|Makefile|bin\/.+)$/i.test(rel)) {
      entryFiles.push(rel);
    }
  }
  if (entryFiles.length === 0 || hasDocChange) return null;
  return {
    kind: 'entry',
    files: entryFiles.sort(),
    message:
      '[code-ratchet] [doc-sync] Entry/manifest files changed without doc updates — ' +
      'verify README/AGENTS.md scripts and paths stay current.',
  };
}
