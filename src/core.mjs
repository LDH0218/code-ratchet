import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { resolveBoyScoutConfig } from './boy-scout.mjs';
import { DEFAULT_MAX_COMPLEXITY, measureFunctionComplexity } from './complexity.mjs';
import { CONFIG_NAME, LOCK_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import {
  getFnComplexityCap, makeContractError, parseFileDirectives, parseRatchetConfig,
} from './contracts.mjs';
import { evaluateDeadExportsAndShims, measureDeadExportsAndShims } from './dead-exports.mjs';
import {
  evaluateComplexityBudgets, evaluatePatternBudgets, evaluateSizeBudgets, fileMatchesRule, runProjectExtraChecks,
} from './evaluate.mjs';
import { maybeAutoEvolveRepoWithDeps, maybeAutoTightenAfterPassWithDeps, upgradeConfigWithDeps } from './evolve.mjs';
import { evaluateFragmentation, measureFragmentation } from './fragmentation.mjs';
import { evaluateHardcoding, measureHardcoding } from './hardcoding.mjs';
import { scanFileLex } from './lexer.mjs';
import { evaluateNoUndef, measureNoUndef } from './no-undef.mjs';
import { detectProjectProfileWithDeps } from './profiles.mjs';
import { reconcileBudgets } from './reconcile.mjs';
import {
  DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES, JS_TS_EXTS,
  defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile,
  isSizeExemptPath, matchesPathPattern,
} from './rules.mjs';
import { evaluateSlopAndDuplicates, measureSlopAndDuplicates } from './slop.mjs';
import { evaluateSyncIo, measureSyncIo } from './sync-io.mjs';
import { checkTauriIpcWithHelpers } from './tauri-ipc.mjs';
import { scanFunctions, scanNestedButton, scanPattern } from './scanner.mjs';
import { checkAntiGaming, computeYellowZoneWarnings, measureDirectiveBudget } from './surgery.mjs';
import { evaluateTestIntegrity, measureTestIntegrity } from './test-integrity.mjs';

export {
  CONFIG_NAME, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES,
  LOCK_NAME, defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile, isSizeExemptPath,
  matchesPathPattern, measureFunctionComplexity, parseFileDirectives, parseRatchetConfig,
  reconcileBudgets, withConfigLock, writeConfigAtomic,
};

export const CURRENT_ENGINE_GEN = 16;
export const DEFAULT_MAX_LINE_CHARS = 160;

const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'venv', '.venv', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor',
]);

export const DEFAULT_SOURCE_EXTS = [
  ...JS_TS_EXTS, '.vue', '.svelte', '.rs', '.go', '.py', '.css', '.scss',
];

const MARKUP_EXTS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.html']);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function relPath(root, full) {
  return toPosix(path.relative(root, full));
}

export function listGitChangedRelFiles(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    const out = execSync('git status --porcelain -uall', {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString('utf8');
    const changed = new Set();
    for (const raw of out.split('\n')) {
      if (raw.length < 4) continue;
      let filePart = raw.slice(3).trim();
      const arrowIdx = filePart.indexOf(' -> ');
      if (arrowIdx !== -1) filePart = filePart.slice(arrowIdx + 4).trim();
      if (filePart.startsWith('"') && filePart.endsWith('"')) {
        filePart = filePart.slice(1, -1);
      }
      if (filePart) changed.add(toPosix(filePart));
    }
    return changed;
  } catch {
    return null;
  }
}

export function isIgnoredRelPath(rel, ignorePaths) {
  return ignorePaths.some(prefix => {
    if (prefix.includes('*')) return matchesPathPattern(rel, prefix);
    const clean = prefix.replace(/\/$/, '');
    return rel === clean || rel.startsWith(`${clean}/`);
  });
}

function isRelInRoots(rel, roots) {
  return roots.some(r => {
    const clean = toPosix(r).replace(/\/$/, '');
    return clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
  });
}

function resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet) {
  const out = [];
  for (const rel of filterRelSet) {
    if (!isRelInRoots(rel, roots) || isIgnoredRelPath(rel, ignorePaths)) continue;
    if (extSet.size > 0 && !extSet.has(path.extname(rel))) continue;
    const abs = path.resolve(root, rel);
    try {
      if (fs.statSync(abs).isFile()) out.push(abs);
    } catch {
      /* deleted or unreadable file */
    }
  }
  return out.sort();
}

export function walkSourceFiles(root, roots, exts, ignorePaths = [], filterRelSet = null) {
  const extSet = new Set(exts);
  if (filterRelSet) return resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet);
  const out = [];

  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (isIgnoredRelPath(relPath(root, full), ignorePaths)) continue;
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && (extSet.size === 0 || extSet.has(path.extname(entry.name)))) out.push(full);
    }
  }

  const seenRoots = new Set();
  for (const r of roots) {
    const abs = path.resolve(root, r);
    if (!fs.existsSync(abs)) continue;
    let real = abs;
    try {
      real = (fs.realpathSync.native ?? fs.realpathSync)(abs);
    } catch {
      /* fallback to abs */
    }
    if (seenRoots.has(real)) continue;
    seenRoots.add(real);
    if (fs.statSync(abs).isFile()) out.push(abs);
    else visit(abs);
  }
  return [...new Set(out)].sort();
}

export function checkTauriIpc(root, cfg) {
  return checkTauriIpcWithHelpers(root, cfg, walkSourceFiles, relPath);
}

export function detectProjectProfile(root) {
  return detectProjectProfileWithDeps(root, {
    walkSourceFiles, relPath, isSizeExemptPath, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES,
    DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS, MARKUP_EXTS,
  });
}

function recordFnSizeAndComplexity(fn, fileCtx, state) {
  const { key, ext, directives, strippedLines, fileFnCap, fileCompCap } = fileCtx;
  const fnKey = `${key}::${fn.name}`;
  if (state.fnEnabled) {
    if (fn.lines > (state.allFnLengths[fnKey] ?? 0)) {
      state.allFnLengths[fnKey] = fn.lines;
      if (fn.customCap) state.customFnCaps[fnKey] = fn.customCap;
    }
    if (fn.lines > (fn.customCap ?? fileFnCap)) {
      state.currentMaxFnLines[fnKey] = Math.max(state.currentMaxFnLines[fnKey] ?? 0, fn.lines);
    }
  }
  if (!state.complexityEnabled || !strippedLines) return;
  const comp = measureFunctionComplexity(strippedLines, fn, ext);
  const compCapOverride = getFnComplexityCap(directives, fn.startLine);
  if (comp.score >= (state.allComplexity[fnKey] ?? 0)) {
    state.allComplexity[fnKey] = comp.score;
    state.complexityMeta[fnKey] = comp;
    if (compCapOverride) state.customComplexityCaps[fnKey] = compCapOverride;
  }
  if (comp.score > (compCapOverride ?? fileCompCap)) {
    state.currentMaxComplexity[fnKey] = Math.max(state.currentMaxComplexity[fnKey] ?? 0, comp.score);
  }
}

function measureFileMetrics(file, root, config, state) {
  const key = relPath(root, file);
  const content = fs.readFileSync(file, 'utf8');
  const directives = parseFileDirectives(content);
  if (directives.ignoreFile) return;
  if (directives.maxLines) state.customLineCaps[key] = directives.maxLines;
  const lines = content.split('\n').length;
  state.allLineCounts[key] = lines;
  if (lines > (directives.maxLines ?? defaultCapForFile(key, config.fileSize))) {
    state.currentMaxLines[key] = lines;
  }
  if (!state.fnEnabled && !state.complexityEnabled) return;
  const ext = path.extname(key);
  const lex = scanFileLex(content, ext);
  const strippedLines = lex.codeLines;
  const fns = scanFunctions(content, ext, directives, strippedLines);
  state.lexCache?.set(key, {
    content,
    directives,
    lex,
    strippedLines,
    strippedText: strippedLines.join('\n'),
    refText: lex.refCodeLines.join('\n'),
    codeWithStringsLines: lex.codeWithStringsLines,
    fns,
  });
  state.fnsByFile[key] = fns;
  const fileCtx = {
    key, ext, directives, strippedLines,
    fileFnCap: defaultFnCapForFile(key, config.functionSize),
    fileCompCap: defaultComplexityCapForFile(key, config.complexity),
  };
  for (const fn of fns) recordFnSizeAndComplexity(fn, fileCtx, state);
}

function measureSizeAndFunctions(root, config, rawSizeFiles, lexCache) {
  const state = {
    fnEnabled: config.functionSize?.enabled !== false,
    complexityEnabled: Boolean(config.complexity && config.complexity.enabled !== false),
    lexCache,
    fnsByFile: {}, allLineCounts: {}, customLineCaps: {}, currentMaxLines: {},
    allFnLengths: {}, customFnCaps: {}, currentMaxFnLines: {},
    allComplexity: {}, complexityMeta: {}, customComplexityCaps: {}, currentMaxComplexity: {},
  };
  for (const file of rawSizeFiles) measureFileMetrics(file, root, config, state);
  const { fnEnabled: _f, complexityEnabled: _c, lexCache: _l, ...metrics } = state;
  return metrics;
}

function readCachedContent(file, key, lexCache) {
  const existing = lexCache.get(key);
  if (existing) return existing.content;
  const content = fs.readFileSync(file, 'utf8');
  lexCache.set(key, { content });
  return content;
}

function measurePatternRules(root, config, ctx) {
  const { allFiles, allRoots, allExts, ignore, filterRelSet, lexCache } = ctx;
  const patternResults = [];
  for (const rule of config.patterns ?? []) {
    const ruleFiles = !rule.roots && !rule.extensions
      ? allFiles
      : walkSourceFiles(root, rule.roots ?? allRoots, rule.extensions ?? allExts, ignore, filterRelSet);
    const counts = {};
    const details = {};
    for (const file of ruleFiles) {
      const key = relPath(root, file);
      if (!fileMatchesRule(key, rule)) continue;
      const content = readCachedContent(file, key, lexCache);
      const cached = lexCache.get(key);
      const hits = scanPattern(content, rule, cached?.directives, cached?.strippedLines, path.extname(key));
      if (hits.length > 0) {
        counts[key] = hits.length;
        details[key] = hits;
      }
    }
    patternResults.push({ rule, files: ruleFiles, counts, details });
  }
  return patternResults;
}

export function measureConfig(root, config, filterRelSet = null, deadExportFilterSet = filterRelSet, measureOpts = {}) {
  const ignore = config.ignore ?? [];
  const fileSizeRoots = config.fileSize?.roots ?? config.roots ?? ['.'];
  const fileSizeExts = config.fileSize?.extensions ?? config.extensions ?? DEFAULT_SOURCE_EXTS;
  const fileSizeExclude = config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES;

  const rawSizeFiles = walkSourceFiles(root, fileSizeRoots, fileSizeExts, ignore, filterRelSet).filter(
    file => !isSizeExemptPath(relPath(root, file), fileSizeExclude)
  );

  const lexCache = new Map();
  const sizeMetrics = measureSizeAndFunctions(root, config, rawSizeFiles, lexCache);

  const allRoots = config.roots ?? ['.'];
  const allExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const allFiles = walkSourceFiles(root, allRoots, allExts, ignore, filterRelSet);

  const nestedIssues = [];
  if (config.nestedButton) {
    for (const file of allFiles) {
      if (!MARKUP_EXTS.has(path.extname(file))) continue;
      const key = relPath(root, file);
      const content = readCachedContent(file, key, lexCache);
      const directives = lexCache.get(key)?.directives ?? parseFileDirectives(content);
      if (directives.ignoreFile) continue;
      for (const issue of scanNestedButton(content, directives)) {
        nestedIssues.push({ file: key, ...issue });
      }
    }
  }

  const patternResults = measurePatternRules(root, config, { allFiles, allRoots, allExts, ignore, filterRelSet, lexCache });

  const deadMetrics = measureDeadExportsAndShims(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, filterRelSet, deadExportFilterSet, lexCache, ...measureOpts,
  });
  const slopMetrics = measureSlopAndDuplicates(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, scanFunctions, filterRelSet,
    changedFilterSet: deadExportFilterSet, lexCache, ...measureOpts,
  });
  const testIntegrityMetrics = measureTestIntegrity(root, config, {
    walkSourceFiles, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache,
  });
  const fragMetrics = measureFragmentation(root, config, rawSizeFiles, {
    walkSourceFiles, relPath, fnsByFile: sizeMetrics.fnsByFile, allLineCounts: sizeMetrics.allLineCounts, lexCache, ...measureOpts,
  });
  const hardcodingMetrics = measureHardcoding(root, config, {
    walkSourceFiles, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, ...measureOpts,
  });
  const readFileSafe = file => {
    try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
  };
  const syncIoMetrics = measureSyncIo(root, config, {
    walkSourceFiles, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, readFileSafe,
  });
  const noUndefMetrics = measureNoUndef(root, config, {
    walkSourceFiles, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, readFileSafe, ...measureOpts,
  });

  return {
    sizeFiles: rawSizeFiles, allScannedFiles: allFiles,
    ...sizeMetrics, ...deadMetrics, ...slopMetrics, ...testIntegrityMetrics, ...fragMetrics,
    ...hardcodingMetrics, ...syncIoMetrics, ...noUndefMetrics,
    nestedIssues, patternResults,
  };
}

export function initConfig(root) {
  return withConfigLock(root, () => {
    const { stackTags, config } = detectProjectProfile(root);
    const m = measureConfig(root, config);
    config.fileSize.maxLines = m.currentMaxLines;
    config.functionSize.maxLines = m.currentMaxFnLines;
    if (config.complexity) config.complexity.maxScores = m.currentMaxComplexity;
    if (config.deadExports) config.deadExports.baseline = m.currentDeadExports;
    if (config.thinShim && typeof config.thinShim === 'object') config.thinShim.baseline = m.currentThinShims;
    if (config.placeholder) config.placeholder.baseline = m.currentPlaceholders;
    if (config.testIntegrity && typeof config.testIntegrity === 'object') {
      config.testIntegrity.baseline = m.currentTestSkips;
    }
    if (config.duplicateCode && typeof config.duplicateCode === 'object') {
      config.duplicateCode.baseline = m.currentDuplicatePairs;
    }
    if (config.fragmentation && typeof config.fragmentation === 'object') {
      config.fragmentation.baseline = m.currentSignatureBloat;
    }
    if (config.hardcoding && typeof config.hardcoding === 'object') {
      config.hardcoding.baseline = {
        files: m.currentHardcodingFiles,
        spread: m.currentHardcodingSpread,
      };
    }
    if (config.syncIo && typeof config.syncIo === 'object') {
      config.syncIo.baseline = m.currentSyncIo;
    }
    if (config.noUndef && typeof config.noUndef === 'object') {
      config.noUndef.baseline = m.currentNoUndef;
      if (m.noUndefSkippedReason === 'oxlint-missing' || m.noUndefSkippedReason === 'oxlint-error') {
        config.noUndef.baselinePending = true;
      }
    }
    for (let i = 0; i < config.patterns.length; i++) {
      config.patterns[i].budget = m.patternResults[i].counts;
    }
    const dirBudget = measureDirectiveBudget(root, m.allScannedFiles, relPath);
    if (Object.keys(dirBudget).length > 0) config.directiveBudget = dirBudget;
    const outPath = path.join(root, CONFIG_NAME);
    writeConfigAtomic(outPath, config);
    return { outPath, stackTags, config };
  });
}

function applyReconcileForProject(root, policy, options = {}) {
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw makeContractError('INVALID_ARGUMENT', 'options must be an object (use approveConfig() instead of boolean allowRaise)');
  }
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    throw makeContractError('NOT_FOUND', `${CONFIG_NAME} not found; run 'code-ratchet' first`);
  }
  const dryRun = Boolean(options.dryRun);
  const execute = () => {
    const config = readValidatedConfig(cfgPath);
    const m = measureConfig(root, config);
    const dirBudget = policy.mode === 'update' ? measureDirectiveBudget(root, m.allScannedFiles, relPath) : undefined;
    const { config: nextConfig, changes } = reconcileBudgets(config, m, policy, dirBudget);
    if (!dryRun) writeConfigAtomic(cfgPath, nextConfig);
    return { cfgPath, config: nextConfig, dryRun, changes };
  };
  return dryRun ? execute() : withConfigLock(root, execute);
}

export function tightenConfig(root, options = {}) {
  return applyReconcileForProject(root, { mode: 'tighten' }, options);
}

export function approveConfig(root, options = {}) {
  return applyReconcileForProject(root, { mode: 'update' }, options);
}

export function runCheck(root, options = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return {
      enabled: false, skipped: true, ok: true, defaultMaxLines: DEFAULT_MAX_LINES,
      scannedFiles: 0, ruleCount: 0, ipcCount: 0, oversizedFiles: 0,
      errors: [], tightenHints: [], activeRules: [], summary: 'no .ratchet.json',
    };
  }
  const config = readValidatedConfig(cfgPath);
  const precomputedChanged = options.changedRelSet !== undefined ? options.changedRelSet : undefined;
  const filterRelSet = options.changedOnly
    ? (precomputedChanged !== undefined ? precomputedChanged : listGitChangedRelFiles(root))
    : null;
  const deadExportFilterSet = options.deadExportFilterSet ?? filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : null);
  const m = measureConfig(root, config, filterRelSet, deadExportFilterSet, {
    skipWarnings: Boolean(options.skipWarnings),
    readOnly: Boolean(options.readOnly),
    skipExternalBins: Boolean(options.skipExternalBins),
  });
  const errors = [];
  const tightenHints = [];

  const changedRelSet =
    filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : listGitChangedRelFiles(root));
  const stepCtx = {
    root, boyCfg: resolveBoyScoutConfig(config.boyScout), changedRelSet, scanFunctions, headCache: new Map(),
  };

  // 1 & 2. Tiered file & function line-count watermarks
  evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints, stepCtx);

  // 2b. Cognitive complexity watermarks
  evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints, stepCtx);

  // 3. Anti-pattern ratchets
  evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints);

  // 4. Interactive nested-button check
  for (const issue of m.nestedIssues) {
    errors.push(`[nested-button] ${issue.file}:${issue.line} ${issue.message}`);
  }

  // 5. Anti-gaming guard (blocks unauthorized new escape hatches vs HEAD) & yellow-zone warnings
  if (options.antiGaming !== false) {
    errors.push(...checkAntiGaming(root, m.allScannedFiles, config, changedRelSet, relPath));
  }
  // 5b. Dead exports, thin forwarding shims, placeholders, duplicates & anti-fragmentation
  evaluateDeadExportsAndShims(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateSlopAndDuplicates(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateTestIntegrity(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateFragmentation(m, config, filterRelSet, errors, tightenHints);
  evaluateHardcoding(m, config, deadExportFilterSet, errors, tightenHints, stepCtx);
  const warnings = computeYellowZoneWarnings(m, config, defaultCapForFile, defaultFnCapForFile, changedRelSet);
  evaluateSyncIo(m, config, filterRelSet, errors, tightenHints, warnings);
  evaluateNoUndef(m, config, filterRelSet, errors, tightenHints, warnings, options);
  const uncalibratedCommit =
    !options.isHook &&
    !options.skipWarnings &&
    config.commit &&
    typeof config.commit === 'object' &&
    config.commit.mode !== 'off' &&
    config.commit.calibrated !== true;
  if (uncalibratedCommit) {
    const modCount = Object.keys(config.commit.modules ?? {}).length;
    warnings.push(
      `[commit-calibration] .ratchet.json commit.modules (${modCount} auto-detected) is uncalibrated — ` +
      "inspect repo docs/structure, refine commit.modules, set commit.calibrated = true, and run 'code-ratchet install --git-hook .'"
    );
  }

  // 6. Optional Tauri bidirectional IPC sync
  let ipcCount = 0;
  if (config.tauriIpc) {
    const ipc = checkTauriIpc(root, config.tauriIpc);
    ipcCount = ipc.count;
    errors.push(...ipc.errors);
  }

  // 7. Optional custom fast project checks
  runProjectExtraChecks(root, config, options, changedRelSet, errors);

  const defaultMaxLines = config.fileSize?.defaultMaxLines || DEFAULT_MAX_LINES;
  const summary = `files=${m.sizeFiles.length}, rules=${(config.patterns ?? []).length}${ipcCount ? `, ipc=${ipcCount}` : ''}`;
  return {
    enabled: true, skipped: false, ok: errors.length === 0, defaultMaxLines,
    scannedFiles: m.sizeFiles.length, ruleCount: (config.patterns ?? []).length, ipcCount,
    oversizedFiles: Object.keys(config.fileSize?.maxLines ?? {}).length,
    errors, warnings, tightenHints, activeRules: (config.patterns ?? []).map(r => r.id), summary,
    noUndefSkippedReason: m.noUndefSkippedReason ?? null,
  };
}

function evolveDeps() {
  return {
    CURRENT_ENGINE_GEN, DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY,
    detectProjectProfile, measureConfig, checkTauriIpc, relPath,
  };
}

export function maybeAutoEvolveRepo(dir) {
  return maybeAutoEvolveRepoWithDeps(dir, evolveDeps());
}

export function maybeAutoTightenAfterPass(dir, res, evolveState, outChanges = null) {
  return maybeAutoTightenAfterPassWithDeps(dir, res, evolveState, tightenConfig, outChanges);
}
