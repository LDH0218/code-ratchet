import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildCommitPlan,
  classifyFileModule,
  findContractCutoverAnchors,
  isAllowedModuleScope,
  STRUCTURAL_COMMIT_TYPES,
} from './commit-plan.mjs';
import { isTestFilePath } from '../rules.mjs';
import { toPosix } from './commit-git.mjs';

const CROSS_MODULE_LINE_RE = /^[ \t]*Cross-module:[ \t]*(\S[^\r\n]*)$/mi;
const ISOLATED_REF_FILES = new Set(['.ratchet.json', 'AGENTS.md', 'REVIEW.md']);
const ISOLATED_LOCK_FILES = new Set(['package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock']);
const SYSTEMD_UNIT_EXTS = new Set([
  '.service', '.timer', '.socket', '.path', '.target', '.mount', '.automount', '.slice',
]);
const ENV_TEMPLATE_RE = /(?:^|\/)(?:\.env\.[^/]*\.(?:example|sample|template|tmpl)|[^/]*\.(?:example|sample|template|tmpl))$/i;
const DOC_COMPANION_RE = /^(?:docs\/|.*\/docs\/|.+\.md$)/i;
const MAX_GREP_FILE_BYTES = 256 * 1024;
const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_SYMBOLS_PER_COMMIT = 64;

const COMMON_SYMBOL_STOPWORDS = new Set([
  'default', 'config', 'options', 'params', 'result', 'results', 'status', 'values',
  'length', 'format', 'handler', 'helper', 'create', 'update', 'delete', 'remove',
  'module', 'object', 'record', 'errors', 'string', 'number', 'boolean', 'symbol',
  'export', 'import', 'return', 'target', 'source', 'output', 'inputs', 'offset',
  'limits', 'enabled', 'disable', 'disabled', 'timeout', 'version', 'payload',
  'headers', 'context', 'request', 'response', 'message', 'callback', 'promise',
  'process', 'console', 'window', 'document', 'buffer', 'stream', 'logger', 'client',
  'server', 'router', 'filter', 'mapper', 'parser', 'reader', 'writer', 'runner',
  'worker', 'common', 'shared', 'global', 'locals', 'fields', 'labels', 'reason',
  'action', 'detail', 'details', 'schema', 'prefix', 'suffix', 'parent', 'children',
  'active', 'hidden', 'public', 'static', 'native', 'cached', 'loaded', 'parsed',
]);

const EXPORT_NAME_PATTERNS = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_][A-Za-z0-9_]*)/,
  /^(?:func|type|var|const)\s+(?:\([^)]*\)\s+)?([A-Z][A-Za-z0-9_]*)/,
  /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/,
];

const CONFIG_KEY_PATTERNS = [
  /^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:=]\s*/,
  /^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??\s*:\s*/,
  /process\.env\.([A-Z][A-Z0-9_]{3,})/,
];

function normalizeRel(filePath) {
  return toPosix(String(filePath ?? '')).replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Classify a path into Tier C (always isolated, cannot mix with ordinary code or across classes).
 * Returns 'referee' | 'lockfile' | 'privileged-ops' | null.
 */
function classifyIsolatedClass(filePath) {
  const norm = normalizeRel(filePath);
  if (!norm) return null;
  const base = path.posix.basename(norm);

  if (ISOLATED_REF_FILES.has(base) || /(?:^|\/)\.agents\/skills(?:\/|$)/.test(norm)) {
    return 'referee';
  }
  if (ISOLATED_LOCK_FILES.has(base)) {
    return 'lockfile';
  }
  if (/(?:^|\/)ops\/vps(?:\/|$)/.test(norm) || base === 'allowed_signers') {
    return 'privileged-ops';
  }
  if (/(?:^|\/)systemd(?:\/|$)/.test(norm)) {
    return 'privileged-ops';
  }
  const ext = path.posix.extname(base).toLowerCase();
  if (SYSTEMD_UNIT_EXTS.has(ext)) {
    return 'privileged-ops';
  }
  return null;
}

/** Human-readable label for a Tier C isolation class. */
function isolatedClassLabel(cls) {
  if (cls === 'referee') return 'referee/governance';
  if (cls === 'lockfile') return 'dependency/lockfile';
  if (cls === 'privileged-ops') return 'privileged-ops/deploy';
  return String(cls);
}

/**
 * Inspect staged entries for Tier C isolation violations.
 * Same-class commits (e.g. package.json + package-lock.json) pass; any mix with other files or classes is hard-blocked.
 */
function evaluateIsolatedClassViolations(stagedEntries) {
  const byClass = new Map();
  const nonIsolated = [];
  for (const entry of stagedEntries ?? []) {
    const candidates = [entry.file];
    if (entry.oldFile && String(entry.status ?? '').toUpperCase().startsWith('R')) {
      candidates.push(entry.oldFile);
    }
    let matched = null;
    for (const cand of candidates) {
      const cls = classifyIsolatedClass(cand);
      if (cls) {
        matched = cls;
        if (!byClass.has(cls)) byClass.set(cls, new Set());
        byClass.get(cls).add(normalizeRel(cand));
      }
    }
    if (!matched) nonIsolated.push(normalizeRel(entry.file));
  }
  if (byClass.size === 0) return { isolatedOnly: false, isolatedClass: null, errors: [] };
  if (byClass.size === 1 && nonIsolated.length === 0) {
    return { isolatedOnly: true, isolatedClass: [...byClass.keys()][0], errors: [] };
  }
  const classSummary = [...byClass.entries()]
    .map(([cls, files]) => `${isolatedClassLabel(cls)} [${[...files].slice(0, 4).join(', ')}]`)
    .join('; ');
  const otherSummary = nonIsolated.length > 0
    ? ` with non-isolated file(s) [${nonIsolated.slice(0, 4).join(', ')}]`
    : '';
  return {
    isolatedOnly: false,
    isolatedClass: [...byClass.keys()][0],
    errors: [
      `[commit:mixed-modules] Isolated ${classSummary} cannot be mixed${otherSummary}` +
      ' — FIX: commit referee/lockfile/privileged-ops files separately (Cross-module: does not override this rule)',
    ],
  };
}

/** Parse a non-empty `Cross-module: <reason>` declaration from commit message body (ignoring comment lines). */
function parseCrossModuleReason(rawMessage) {
  if (!rawMessage) return null;
  const cleanLines = String(rawMessage).replace(/\r\n/g, '\n').split('\n').filter(l => !l.trim().startsWith('#'));
  const body = cleanLines.slice(1).join('\n');
  const match = body.match(CROSS_MODULE_LINE_RE);
  if (!match) return null;
  const reason = match[1].trim();
  return reason.length > 0 ? reason : null;
}

/** Return true for Tier A static config mirror / env template files. */
function isConfigMirrorFile(filePath) {
  const norm = normalizeRel(filePath);
  if (!norm || classifyIsolatedClass(norm)) return false;
  return ENV_TEMPLATE_RE.test(norm);
}

/** Return true for Tier A doc companion files (excluding Tier C referee files). */
function isDocCompanionFile(filePath, scope, commitCfg) {
  const norm = normalizeRel(filePath);
  if (!norm || classifyIsolatedClass(norm)) return false;
  if (DOC_COMPANION_RE.test(norm)) return true;
  if (scope) {
    const spec = commitCfg?.modules?.[scope];
    if (spec?.risk === 'docs' || scope === 'docs') return true;
  }
  return false;
}

function isModuleTestPath(filePath, primaryScope) {
  if (!primaryScope) return false;
  const norm = normalizeRel(filePath).toLowerCase();
  const target = String(primaryScope).toLowerCase();
  if (!target || target === 'test' || target === 'docs' || target === 'chore') return false;
  return (
    norm.startsWith(`test/${target}/`) ||
    norm.startsWith(`tests/${target}/`) ||
    norm.includes(`/tests/${target}/`) ||
    norm.includes(`/__tests__/${target}/`)
  );
}

function isUsefulSymbol(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const sym = raw.trim();
  const isUpperConst = /^[A-Z][A-Z0-9_]+$/.test(sym) && sym.includes('_');
  if (isUpperConst) return sym.length >= 5;
  if (sym.length < 6) return false;
  if (COMMON_SYMBOL_STOPWORDS.has(sym.toLowerCase())) return false;
  return sym.length >= 8 || /[A-Z_]/.test(sym.slice(1));
}

function extractSymbolsFromLine(line, out) {
  for (const re of EXPORT_NAME_PATTERNS) {
    const m = line.match(re);
    if (m?.[1] && isUsefulSymbol(m[1])) out.add(m[1]);
  }
  const exportListMatch = line.match(/^\s*export\s*\{([^}]+)\}/);
  if (exportListMatch) {
    for (const part of exportListMatch[1].split(',')) {
      const tokens = part.trim().split(/\s+as\s+/);
      const exported = (tokens[1] ?? tokens[0] ?? '').replace(/^type\s+/, '').trim();
      if (isUsefulSymbol(exported)) out.add(exported);
    }
  }
  for (const re of CONFIG_KEY_PATTERNS) {
    const m = line.match(re);
    if (m?.[1] && isUsefulSymbol(m[1])) out.add(m[1]);
  }
}

function runGitTextSafe(root, args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: MAX_DIFF_BYTES,
    }).toString('utf8');
  } catch {
    return '';
  }
}

function readDiskTextSafe(absPath, maxBytes = MAX_GREP_FILE_BYTES) {
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytes);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function collectDiffLines(root, diffArgs, files, out) {
  if (files.length === 0) return;
  const diff = runGitTextSafe(root, [...diffArgs, '--', ...files]);
  for (const line of diff.split('\n')) {
    const isAdded = line.startsWith('+') && !line.startsWith('+++');
    const isRemoved = line.startsWith('-') && !line.startsWith('---');
    if (isAdded || isRemoved) out.push(line.slice(1));
  }
}

function readEntryDiffLines(root, entries) {
  const cachedFiles = [];
  const wtFiles = [];
  const addedFiles = [];
  for (const entry of entries) {
    const norm = normalizeRel(entry.file);
    if (!norm) continue;
    if (entry.status === 'A' && entry.fromWorkingTree) addedFiles.push(norm);
    else if (entry.fromWorkingTree) wtFiles.push(norm);
    else cachedFiles.push(norm);
  }

  const lines = [];
  collectDiffLines(root, ['diff', '--cached', '-U0'], cachedFiles, lines);
  collectDiffLines(root, ['diff', '-U0'], wtFiles, lines);
  for (const rel of addedFiles) {
    const content = readDiskTextSafe(path.join(root, rel));
    if (content) lines.push(...content.split('\n'));
  }
  return lines;
}

/** Extract exported names and config keys modified/added in the primary module's staged diff. */
function extractChangedSymbols(root, primaryEntries) {
  if (!root || !Array.isArray(primaryEntries) || primaryEntries.length === 0) return [];
  const diffLines = readEntryDiffLines(root, primaryEntries);
  const symbols = new Set();
  for (const line of diffLines) {
    if (symbols.size >= MAX_SYMBOLS_PER_COMMIT) break;
    extractSymbolsFromLine(line, symbols);
  }
  return [...symbols];
}

function readCandidateContent(root, entry) {
  const norm = normalizeRel(entry.file);
  if (!norm) return '';
  if (!entry.fromWorkingTree) {
    const staged = runGitTextSafe(root, ['show', `:${norm}`]);
    if (staged) return staged.slice(0, MAX_GREP_FILE_BYTES);
  }
  return readDiskTextSafe(path.join(root, norm));
}

function fileReferencesAnySymbol(root, entry, symbolRegexes) {
  if (symbolRegexes.length === 0) return false;
  const content = readCandidateContent(root, entry);
  if (!content) return false;
  return symbolRegexes.some(re => re.test(content));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineCountOf(entry) {
  if (typeof entry.total === 'number' && entry.total >= 0) return entry.total;
  const add = typeof entry.add === 'number' ? entry.add : 0;
  const del = typeof entry.del === 'number' ? entry.del : 0;
  return add + del;
}

function pickPrimaryScope(codeEntriesByScope) {
  let best = null;
  for (const [scope, stats] of codeEntriesByScope.entries()) {
    const better =
      !best ||
      stats.lines > best.lines ||
      (stats.lines === best.lines && stats.count > best.count) ||
      (stats.lines === best.lines && stats.count === best.count && scope.localeCompare(best.scope) < 0);
    if (better) best = { scope, lines: stats.lines, count: stats.count };
  }
  return best?.scope ?? null;
}

function addToBucket(map, key, val) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(val);
}

function incrementScopeStats(map, scope, entry) {
  const prev = map.get(scope) ?? { lines: 0, count: 0 };
  prev.lines += lineCountOf(entry);
  prev.count += 1;
  map.set(scope, prev);
}

function groupClassifiedEntries(classified, commitCfg, root) {
  const allModules = new Map();
  const codeByScope = new Map();
  const codeEntriesByScope = new Map();
  const fallbackByScope = new Map();
  for (const item of classified) {
    const scope = item.scope;
    const modList = allModules.get(scope) ?? [];
    if (!modList.includes(item.norm)) modList.push(item.norm);
    allModules.set(scope, modList);
    incrementScopeStats(fallbackByScope, scope, item.entry);
    if (!item.isMirror && !item.isDoc && !item.isTest) {
      incrementScopeStats(codeByScope, scope, item.entry);
      addToBucket(codeEntriesByScope, scope, item.entry);
    }
    const isRename = String(item.entry.status ?? '').trim().toUpperCase().startsWith('R');
    if (isRename && item.entry.oldFile) {
      const oldNorm = normalizeRel(item.entry.oldFile);
      const oldInfo = classifyFileModule(oldNorm, commitCfg, root);
      if (oldInfo.scope !== scope) {
        const oldList = allModules.get(oldInfo.scope) ?? [];
        if (!oldList.includes(oldNorm)) oldList.push(oldNorm);
        allModules.set(oldInfo.scope, oldList);
        incrementScopeStats(fallbackByScope, oldInfo.scope, item.entry);
        if (!oldInfo.isTest && !isConfigMirrorFile(oldNorm) && !isDocCompanionFile(oldNorm, oldInfo.scope, commitCfg)) {
          addToBucket(codeEntriesByScope, oldInfo.scope, item.entry);
        }
      }
    }
  }
  const primaryScope = pickPrimaryScope(codeByScope) ?? pickPrimaryScope(fallbackByScope);
  return { allModules, codeEntriesByScope, primaryScope };
}

function partitionByCompanionTier(root, classified, primaryScope, primaryEntries, symbolRegexes, commitCfg) {
  const primaryFiles = [];
  const companionFiles = [];
  const crossModuleEntries = [];
  const crossModuleScopeSet = new Set();

  for (const item of classified) {
    const isRename = String(item.entry.status ?? '').trim().toUpperCase().startsWith('R');
    if (isRename && item.entry.oldFile) {
      const oldScope = classifyFileModule(normalizeRel(item.entry.oldFile), commitCfg, root).scope;
      if (oldScope !== item.scope) {
        crossModuleEntries.push(item.entry);
        crossModuleScopeSet.add(oldScope);
        if (item.scope !== primaryScope) crossModuleScopeSet.add(item.scope);
        continue;
      }
    }
    if (item.scope === primaryScope) {
      primaryFiles.push(item.norm);
      continue;
    }
    const isCompanion =
      item.isMirror ||
      item.isDoc ||
      (item.isTest && isModuleTestPath(item.norm, primaryScope)) ||
      (primaryEntries.length > 0 && fileReferencesAnySymbol(root, item.entry, symbolRegexes));
    if (isCompanion) {
      companionFiles.push(item.norm);
      continue;
    }
    crossModuleEntries.push(item.entry);
    crossModuleScopeSet.add(item.scope);
  }
  return { primaryFiles, companionFiles, crossModuleEntries, crossModuleScopes: [...crossModuleScopeSet] };
}

/**
 * Analyze staged commit entries using the 3-tier atomic-commit policy:
 * - Tier C: isolated referee/lockfile/privileged-ops (hard block, ignores Cross-module: & cutover !)
 * - Tier A: companions (config mirrors, docs, primary module tests, files referencing changed symbols)
 * - Tier B: unrelated cross-module files (blocked unless `Cross-module: <reason>` downgrades to warning)
 */
export function evaluateCommitPolicy(root, stagedEntries, commitCfg, classifyFn, options = {}) {
  const entries = Array.isArray(stagedEntries) ? stagedEntries : [];
  const isolated = evaluateIsolatedClassViolations(entries);
  if (isolated.errors.length > 0) {
    return {
      tier: 'C',
      isolatedOnly: false,
      isolatedClass: isolated.isolatedClass,
      isolatedErrors: isolated.errors,
      primaryScope: null,
      primaryFiles: [],
      companionFiles: [],
      crossModuleEntries: [],
      crossModuleScopes: [],
      changedSymbols: [],
      allModules: new Map(),
      crossModuleReason: null,
    };
  }
  if (isolated.isolatedOnly) {
    const defaultScope = isolated.isolatedClass === 'referee' ? 'ratchet' : 'chore';
    const files = entries.map(e => normalizeRel(e.file));
    const allModules = new Map([[defaultScope, files]]);
    return {
      tier: 'isolated-only',
      isolatedOnly: true,
      isolatedClass: isolated.isolatedClass,
      isolatedErrors: [],
      primaryScope: defaultScope,
      primaryFiles: files,
      companionFiles: [],
      crossModuleEntries: [],
      crossModuleScopes: [],
      changedSymbols: [],
      allModules,
      crossModuleReason: null,
    };
  }

  const classified = entries.map(entry => {
    const info = classifyFn(entry.file, commitCfg, root);
    const isMirror = isConfigMirrorFile(entry.file);
    const isDoc = !isMirror && isDocCompanionFile(entry.file, info.scope, commitCfg);
    const isTest = !isMirror && !isDoc && (info.isTest || isTestFilePath(info.file));
    const scope = isMirror ? 'chore' : info.scope;
    return { entry, info, isMirror, isDoc, isTest, scope, norm: normalizeRel(entry.file) };
  });

  const { allModules, codeEntriesByScope, primaryScope } = groupClassifiedEntries(classified, commitCfg, root);
  const primaryEntries = codeEntriesByScope.get(primaryScope) ?? [];
  const changedSymbols = extractChangedSymbols(root, primaryEntries);
  const symbolRegexes = changedSymbols.map(s => new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(s)}(?![A-Za-z0-9_])`));
  const parts = partitionByCompanionTier(root, classified, primaryScope, primaryEntries, symbolRegexes, commitCfg);
  const crossModuleReason = parseCrossModuleReason(options.rawMessage ?? null);
  const tier = parts.crossModuleEntries.length === 0 ? 'A' : 'B';

  return {
    tier,
    isolatedOnly: false,
    isolatedClass: null,
    isolatedErrors: [],
    primaryScope,
    ...parts,
    changedSymbols,
    allModules,
    crossModuleReason,
  };
}

/** Format a Tier B warning or blocking mixed-modules message with suggested atomic split batches. */
export function buildMixedModulesNotice(root, commitCfg, staged, modules, cutoverAnchors, options = {}) {
  const activeScopes = [...modules.keys()];
  const breakdown = activeScopes.map(s => `${s} (${modules.get(s).length})`).join(', ');
  const plan = buildCommitPlan(root, commitCfg, {
    entries: staged.map(s => ({
      file: s.file,
      ...(s.oldFile ? { oldFile: s.oldFile } : {}),
      xy: `${s.status} `,
      lines: s.total,
      isUntracked: s.status === 'A',
    })),
  });
  const planPreview = plan.batches.slice(0, 4).map((b, i) => `  Batch ${i + 1} [${b.scope}]: ${b.suggestedAddCmd}`).join('\n');
  const cutoverHint = cutoverAnchors.length > 0
    ? `\n  OR for an atomic breaking contract cutover from [${cutoverAnchors.join(', ')}], ` +
      `use '<type>(${cutoverAnchors[0]})!: <subject>' with a Why/Changes/Verified body`
    : '';
  if (options.crossModuleReason) {
    return (
      `[commit:mixed-modules] Warning: cross-module commit allowed via Cross-module declaration ` +
      `(${options.crossModuleReason}) across [${breakdown}] — consider splitting if independent:\n${planPreview}`
    );
  }
  return (
    `[commit:mixed-modules] Staged files span ${activeScopes.length} modules [${breakdown}]` +
    ` — FIX: split into atomic module commits (or add 'Cross-module: <reason>' in commit body):\n${planPreview}${cutoverHint}`
  );
}

function checkIsolatedOnlyScope(scope, stagedEntries, isolatedClass, commitCfg, root, errors) {
  if (!scope) return;
  const normScopes = new Set(stagedEntries.map(e => classifyFileModule(e.file, commitCfg, root).scope));
  if (isolatedClass === 'referee') {
    const hasOnlyRatchet = stagedEntries.every(e => path.posix.basename(normalizeRel(e.file)) === '.ratchet.json');
    const allowed = hasOnlyRatchet
      ? new Set(['ratchet', 'chore', 'config'])
      : new Set(['ratchet', 'chore', 'config', 'docs', 'plugin']);
    if (!allowed.has(scope) && !normScopes.has(scope)) {
      errors.push(
        `[commit:scope-mismatch] Only referee/governance files staged, but scope is '${scope}'` +
        " — FIX: use 'chore(ratchet): ...'"
      );
    }
    return;
  }
  const allowed = isolatedClass === 'lockfile'
    ? new Set(['chore', 'deps', 'build', 'ci'])
    : new Set(['ops', 'infra', 'deploy', 'chore']);
  if (!allowed.has(scope) && !normScopes.has(scope)) {
    errors.push(
      `[commit:scope-mismatch] Only ${isolatedClass} files staged, but scope is '${scope}'` +
      ` — FIX: use matching module scope or '${[...allowed][0]}'`
    );
  }
}

function checkPureDirRename(pureDirRename, type, scope, errors) {
  if (!STRUCTURAL_COMMIT_TYPES.has(type)) {
    errors.push(
      `[commit:mixed-refactor] Pure directory rename (${pureDirRename.fromScope} -> ${pureDirRename.toScope}) ` +
      `must use a structural commit type (${[...STRUCTURAL_COMMIT_TYPES].join('/')}), not '${type}'` +
      ' — FIX: separate directory renames from feature/fix commits'
    );
  }
  if (scope && scope !== pureDirRename.toScope) {
    errors.push(
      `[commit:scope-mismatch] Pure directory rename scope '(${scope})' must target destination module ` +
      `'${pureDirRename.toScope}' — FIX: use 'refactor(${pureDirRename.toScope}): ...'`
    );
  }
}

function pushScopeMismatch(errors, scope, isBreaking, stagedScopes, modules, suffix = '') {
  const mismatches = stagedScopes.filter(s => s !== scope && !(scope === 'ratchet' && s === 'chore'));
  const offending = mismatches.flatMap(s => (modules.get(s) ?? []).slice(0, 3).map(f => `${f} (${s})`));
  const label = `${scope}${isBreaking ? '!' : ''}`;
  errors.push(
    `[commit:scope-mismatch] Commit scope '(${label})' does not match staged modules ` +
    `[${mismatches.join(', ')}]: ${offending.join(', ')} — FIX: split commits by module or match scope${suffix}`
  );
}

/** Validate commit message scope & cross-module policy against staged entries. */
export function evaluateScopeParityPolicy(ctx, errors, warnings = []) {
  const { parsed, stagedEntries, commitCfg, root, rawMessage, inMergeOrRebase } = ctx;
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return { isContractCutover: false };
  const { scope, isBreaking, type } = parsed;
  const policy = evaluateCommitPolicy(root, stagedEntries, commitCfg, classifyFileModule, { rawMessage });
  if (policy.tier === 'C') {
    errors.push(...policy.isolatedErrors);
    return { isContractCutover: false };
  }
  if (policy.isolatedOnly) {
    checkIsolatedOnlyScope(scope, stagedEntries, policy.isolatedClass, commitCfg, root, errors);
    return { isContractCutover: false };
  }

  const { modules, cutoverAnchors, pureDirRename } = findContractCutoverAnchors(stagedEntries, commitCfg, root);
  const stagedScopes = [...policy.allModules.keys()];
  if (inMergeOrRebase && (!scope || stagedScopes.includes(scope))) return { isContractCutover: false };
  if (pureDirRename) {
    checkPureDirRename(pureDirRename, type, scope, errors);
    return { isContractCutover: false };
  }

  const primaryScope = policy.primaryScope ?? stagedScopes[0];
  const primaryMatches =
    !scope ||
    isAllowedModuleScope(scope, primaryScope, policy.primaryFiles ?? [], commitCfg) ||
    isAllowedModuleScope(scope, primaryScope, modules.get(primaryScope) ?? [], commitCfg);

  if (policy.tier === 'A') {
    if (!primaryMatches) {
      pushScopeMismatch(errors, scope, false, stagedScopes, policy.allModules, ` '${primaryScope}'`);
    }
    return { isContractCutover: false };
  }

  if (isBreaking && scope && cutoverAnchors.includes(scope)) return { isContractCutover: true };
  if (policy.crossModuleReason) {
    const notice = buildMixedModulesNotice(root, commitCfg, stagedEntries, policy.allModules, cutoverAnchors, {
      crossModuleReason: policy.crossModuleReason,
    });
    if (!warnings.includes(notice)) warnings.push(notice);
    if (!primaryMatches) {
      pushScopeMismatch(errors, scope, isBreaking, stagedScopes, policy.allModules, ` '${primaryScope}'`);
    }
    return { isContractCutover: false };
  }

  const breakdown = stagedScopes.map(s => `${s} (${(policy.allModules.get(s) ?? []).length})`).join(', ');
  const fix = cutoverAnchors.length > 0
    ? `split by module, add 'Cross-module: <reason>', OR use '${type}(${cutoverAnchors[0]})!: <subject>'`
    : "split commits by module or add 'Cross-module: <reason>' in commit body";
  errors.push(`[commit:mixed-modules] Staged files span ${stagedScopes.length} modules [${breakdown}] — FIX: ${fix}`);
  return { isContractCutover: false };
}
