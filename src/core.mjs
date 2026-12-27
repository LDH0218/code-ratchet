import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateLayout, measureLayout } from './arch/layout.mjs';
import { evaluateBoundaries, measureBoundaries } from './arch/boundaries.mjs';
import { resolveBoyScoutConfig } from './guards/boy-scout.mjs';
import { measureFunctionComplexity } from './guards/complexity.mjs';
import { CONFIG_NAME, LOCK_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import {
  getFnComplexityCap, makeContractError, parseFileDirectives, parseRatchetConfig,
} from './contracts.mjs';
import { evaluateDeadExportsAndShims, measureDeadExportsAndShims } from './guards/dead-exports.mjs';
import { evaluateDocSync, measureDocSync } from './guards/doc-sync.mjs';
import {
  evaluateComplexityBudgets, evaluatePatternBudgets, evaluateSizeBudgets,
  fileMatchesRule, isExtraCheckTrusted, runProjectExtraChecks, trustExtraCheck,
} from './evaluate.mjs';
import { maybeAutoEvolveRepoWithDeps, maybeAutoTightenAfterPassWithDeps, upgradeConfigWithDeps } from './evolve.mjs';
import { evaluateFragmentation, measureFragmentation, resolveFragmentationConfig } from './guards/fragmentation.mjs';
import { evaluateHardcoding, measureHardcoding } from './guards/hardcoding.mjs';
import { getDefaultSourceExts, getMarkupExts } from './languages/registry.mjs';
import { scanFileLex } from './lexer.mjs';
import { evaluateNoUndef, measureNoUndef } from './guards/no-undef.mjs';
import { detectProjectProfileWithDeps } from './profiles.mjs';
import { reconcileBudgets } from './reconcile.mjs';
import {
  isIgnoredRelPath, listGitChangedFilesSinceRef, listGitChangedRelFiles, listGitChangedRelFilesDetailed,
  relPath, resolveContainedPath, resolveGitMergeBase, walkSourceFiles,
} from './repo-walk.mjs';
import {
  DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES,
  defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile,
  isSizeExemptPath, matchesPathPattern,
} from './rules.mjs';
import { evaluateSlopAndDuplicates, measureSlopAndDuplicates } from './guards/slop.mjs';
import { evaluateSyncIo, measureSyncIo } from './guards/sync-io.mjs';
import { checkTauriIpcWithHelpers } from './guards/tauri-ipc.mjs';
import { scanFunctions, scanNestedButton, scanPattern } from './scanner.mjs';
import {
  checkAntiGaming, computeYellowZoneWarnings, measureDirectiveBudget,
  recordApprovedConfig, removeApprovedMarker, syncApprovedConfigOnTighten,
} from './surgery.mjs';
import { evaluateTestIntegrity, measureTestIntegrity } from './guards/test-integrity.mjs';

export {
  CONFIG_NAME, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES,
  LOCK_NAME, defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile, isIgnoredRelPath,
  isSizeExemptPath, listGitChangedFilesSinceRef, listGitChangedRelFiles, listGitChangedRelFilesDetailed,
  matchesPathPattern, measureFunctionComplexity, parseFileDirectives, parseRatchetConfig, reconcileBudgets,
  relPath, resolveContainedPath, resolveGitMergeBase, walkSourceFiles, withConfigLock, writeConfigAtomic,
};

export const CURRENT_ENGINE_GEN = 25;
export const DEFAULT_MAX_LINE_CHARS = 160;
const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;

export const DEFAULT_SOURCE_EXTS = getDefaultSourceExts();

const MARKUP_EXTS = new Set(getMarkupExts());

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

function readSourceFileSafe(file, oversizeWarnings = null, relLabel = file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > MAX_SCANNED_FILE_BYTES) {
      oversizeWarnings?.push(
        `[file-cap] skipped oversized file (${(st.size / (1024 * 1024)).toFixed(1)} MiB > 2.0 MiB): ${relLabel}`
      );
      return null;
    }
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function createLexCacheEntry(content, directives, lex, fns) {
  const strippedLines = lex.codeLines;
  let customStrippedText;
  let customRefText;
  const entry = {
    content,
    directives,
    lex,
    strippedLines,
    codeWithStringsLines: lex.codeWithStringsLines,
    fns,
  };
  Object.defineProperties(entry, {
    strippedText: {
      enumerable: true,
      configurable: true,
      get() {
        return customStrippedText !== undefined ? customStrippedText : strippedLines.join('\n');
      },
      set(val) {
        customStrippedText = val;
      },
    },
    refText: {
      enumerable: true,
      configurable: true,
      get() {
        return customRefText !== undefined ? customRefText : lex.refCodeLines.join('\n');
      },
      set(val) {
        customRefText = val;
      },
    },
  });
  return entry;
}

function measureFileLineDensity(lines) {
  const total = lines.length;
  if (total === 0) return null;
  let blank = 0;
  let nonBlankChars = 0;
  for (const line of lines) {
    if (!line.trim()) blank++;
    else nonBlankChars += line.length;
  }
  const nonBlank = total - blank;
  return {
    blankPct: Math.round((blank / total) * 100),
    avgLineLen: nonBlank > 0 ? Math.round(nonBlankChars / nonBlank) : 0,
  };
}

function measureFileMetrics(file, root, config, state) {
  const key = relPath(root, file);
  const content = readSourceFileSafe(file, state.oversizeWarnings, key);
  if (content === null) return;
  const ext = path.extname(key);
  const directives = parseFileDirectives(content, ext);
  if (directives.ignoreFile) return;
  if (directives.maxLines) state.customLineCaps[key] = directives.maxLines;
  const lines = content.split('\n');
  const lineCount = lines.length;
  state.allLineCounts[key] = lineCount;
  const effectiveCap = directives.maxLines ?? defaultCapForFile(key, config.fileSize);
  if (lineCount > effectiveCap) {
    state.currentMaxLines[key] = lineCount;
  } else if (!state.isStopHook && lineCount >= Math.ceil(effectiveCap * 0.9)) {
    const density = measureFileLineDensity(lines);
    if (density) state.fileLineDensity[key] = density;
  }
  if (!state.fnEnabled && !state.complexityEnabled && !state.fragEnabled) return;
  const lex = scanFileLex(lines, ext);
  const strippedLines = lex.codeLines;
  const fns = scanFunctions(content, ext, directives, strippedLines);
  state.lexCache?.set(key, createLexCacheEntry(content, directives, lex, fns));
  state.fnsByFile[key] = fns;
  const fileCtx = {
    key, ext, directives, strippedLines,
    fileFnCap: defaultFnCapForFile(key, config.functionSize),
    fileCompCap: defaultComplexityCapForFile(key, config.complexity),
  };
  for (const fn of fns) recordFnSizeAndComplexity(fn, fileCtx, state);
}

function measureSizeAndFunctions(root, config, rawSizeFiles, lexCache, oversizeWarnings, isStopHook = false) {
  const state = {
    isStopHook,
    fnEnabled: config.functionSize?.enabled !== false,
    complexityEnabled: Boolean(config.complexity && config.complexity.enabled !== false),
    fragEnabled: resolveFragmentationConfig(config.fragmentation).mode !== 'off',
    lexCache,
    oversizeWarnings,
    fnsByFile: {}, allLineCounts: {}, fileLineDensity: {}, customLineCaps: {}, currentMaxLines: {},
    allFnLengths: {}, customFnCaps: {}, currentMaxFnLines: {},
    allComplexity: {}, complexityMeta: {}, customComplexityCaps: {}, currentMaxComplexity: {},
  };
  for (const file of rawSizeFiles) measureFileMetrics(file, root, config, state);
  const { fnEnabled: _f, complexityEnabled: _c, fragEnabled: _fr, lexCache: _l, oversizeWarnings: _o, ...metrics } = state;
  return metrics;
}

function readCachedContent(file, key, lexCache, oversizeWarnings = null) {
  const existing = lexCache.get(key);
  if (existing) return existing.content;
  const content = readSourceFileSafe(file, oversizeWarnings, key);
  if (content === null) return null;
  lexCache.set(key, { content });
  return content;
}

function measurePatternRules(root, config, ctx) {
  const { allFiles, allRoots, allExts, ignore, filterRelSet, lexCache, walkFn, oversizeWarnings, isStopHook } = ctx;
  const patternResults = [];
  for (const rule of config.patterns ?? []) {
    if (isStopHook && rule.id === 'long-line') continue;
    const ruleFiles = !rule.roots && !rule.extensions
      ? allFiles
      : walkFn(root, rule.roots ?? allRoots, rule.extensions ?? allExts, ignore, filterRelSet);
    const counts = {};
    const details = {};
    for (const file of ruleFiles) {
      const key = relPath(root, file);
      if (!fileMatchesRule(key, rule)) continue;
      const content = readCachedContent(file, key, lexCache, oversizeWarnings);
      if (content === null) continue;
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

function createWalkCache(filterRelSet, deadExportFilterSet) {
  const fullTreeCache = new Map();
  const filteredCache = new Map();
  return function cachedWalkSourceFiles(root, roots, exts, ignorePaths = [], scopeFilter = null) {
    const baseKey = [path.resolve(root), (roots ?? []).join('\0'), (ignorePaths ?? []).join('\0')].join('\x01');
    if (scopeFilter === null) {
      let allFiles = fullTreeCache.get(baseKey);
      if (!allFiles) {
        allFiles = walkSourceFiles(root, roots, [], ignorePaths, null);
        fullTreeCache.set(baseKey, allFiles);
      }
      if (!exts || exts.length === 0) return [...allFiles];
      const extSet = new Set(exts);
      return allFiles.filter(f => extSet.has(path.extname(f)));
    }
    const filterKey = scopeFilter === filterRelSet
      ? 'FILT'
      : scopeFilter === deadExportFilterSet
        ? 'DEAD'
        : [...scopeFilter].sort().join('\0');
    const key = [baseKey, (exts ?? []).join('\0'), filterKey].join('\x01');
    let hit = filteredCache.get(key);
    if (!hit) {
      hit = walkSourceFiles(root, roots, exts, ignorePaths, scopeFilter);
      filteredCache.set(key, hit);
    }
    return [...hit];
  };
}

export function measureConfig(root, config, filterRelSet = null, deadExportFilterSet = filterRelSet, measureOpts = {}) {
  const isStopHook = Boolean(measureOpts.isStopHook ?? (measureOpts.isHook && !measureOpts.isCommitGate && !measureOpts.isPreEdit));
  const ignore = config.ignore ?? [];
  const fileSizeRoots = config.fileSize?.roots ?? config.roots ?? ['.'];
  const fileSizeExts = config.fileSize?.extensions ?? config.extensions ?? DEFAULT_SOURCE_EXTS;
  const fileSizeExclude = config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES;
  const walkFn = createWalkCache(filterRelSet, deadExportFilterSet);
  const oversizeWarnings = [];

  const rawSizeFiles = walkFn(root, fileSizeRoots, fileSizeExts, ignore, filterRelSet).filter(
    file => !isSizeExemptPath(relPath(root, file), fileSizeExclude)
  );

  const lexCache = new Map();
  const sizeMetrics = measureSizeAndFunctions(root, config, rawSizeFiles, lexCache, oversizeWarnings, isStopHook);

  const allRoots = config.roots ?? ['.'];
  const allExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const allFiles = walkFn(root, allRoots, allExts, ignore, filterRelSet);

  const nestedIssues = [];
  if (config.nestedButton) {
    for (const file of allFiles) {
      const ext = path.extname(file);
      if (!MARKUP_EXTS.has(ext)) continue;
      const key = relPath(root, file);
      const content = readCachedContent(file, key, lexCache, oversizeWarnings);
      if (content === null) continue;
      const directives = lexCache.get(key)?.directives ?? parseFileDirectives(content, ext);
      if (directives.ignoreFile) continue;
      for (const issue of scanNestedButton(content, directives)) {
        nestedIssues.push({ file: key, ...issue });
      }
    }
  }

  const patternResults = measurePatternRules(root, config, {
    allFiles, allRoots, allExts, ignore, filterRelSet, lexCache, walkFn, oversizeWarnings, isStopHook,
  });

  const deadMetrics = isStopHook
    ? { currentDeadExports: {}, deadExportDetails: {}, localOnlyExports: [], testOnlyExports: [], thinShims: [], currentThinShims: {} }
    : measureDeadExportsAndShims(root, config, {
        walkSourceFiles: walkFn, relPath, isSizeExemptPath, filterRelSet, deadExportFilterSet, lexCache, ...measureOpts,
      });
  const slopMetrics = measureSlopAndDuplicates(root, config, {
    walkSourceFiles: walkFn, relPath, isSizeExemptPath, scanFunctions, filterRelSet,
    changedFilterSet: deadExportFilterSet, lexCache, skipDuplicates: isStopHook, ...measureOpts,
  });
  const testIntegrityMetrics = measureTestIntegrity(root, config, {
    walkSourceFiles: walkFn, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache,
  });
  const fragMetrics = measureFragmentation(root, config, rawSizeFiles, {
    walkSourceFiles: walkFn,
    relPath,
    fnsByFile: sizeMetrics.fnsByFile,
    allLineCounts: sizeMetrics.allLineCounts,
    lexCache,
    filterRelSet,
    ...measureOpts,
    ...(isStopHook ? { skipCompanion: true, skipWarnings: true } : {}),
  });
  const hardcodingMetrics = measureHardcoding(root, config, {
    walkSourceFiles: walkFn, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, isStopHook, ...measureOpts,
  });
  const readFileSafe = file => readSourceFileSafe(file);
  const syncIoMetrics = measureSyncIo(root, config, {
    walkSourceFiles: walkFn, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, readFileSafe,
  });
  const noUndefMetrics = measureNoUndef(root, config, {
    walkSourceFiles: walkFn, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache, readFileSafe, ...measureOpts,
  });
  const docSyncMetrics = isStopHook
    ? {
        currentDocPaths: {}, docPathDetails: {}, currentDocScripts: {}, docScriptDetails: {},
        currentDocHandoffs: {}, docHandoffDetails: {}, currentDocBloat: {}, docBloatFiles: [], docScannedFiles: [],
      }
    : measureDocSync(root, config, {
        readFileSafe, filterRelSet, isCommitGate: Boolean(measureOpts.isCommitGate || measureOpts.isPreEdit),
      });
  const boundariesMetrics = measureBoundaries(root, config, {
    walkSourceFiles: walkFn, relPath, filterRelSet, lexCache, readFileSafe, ...measureOpts,
  });
  const layoutMetrics = measureLayout(root, config, {
    isHook: Boolean(measureOpts.isHook), filterRelSet,
  });

  const antiGamingFiles = [
    ...new Set([
      ...allFiles,
      ...(testIntegrityMetrics.testScannedFiles ?? []),
      ...(slopMetrics.placeholderScannedFiles ?? []),
      ...(docSyncMetrics.docScannedFiles ?? []),
    ]),
  ];

  return {
    isPartial: Boolean(filterRelSet),
    sizeFiles: rawSizeFiles, allScannedFiles: allFiles, antiGamingFiles,
    ...sizeMetrics, ...deadMetrics, ...slopMetrics, ...testIntegrityMetrics, ...fragMetrics,
    ...hardcodingMetrics, ...syncIoMetrics, ...noUndefMetrics, ...docSyncMetrics, ...boundariesMetrics,
    ...layoutMetrics,
    nestedIssues, patternResults,
    oversizedWarnings: [...new Set(oversizeWarnings)],
  };
}

function applyInitialBaselines(config, m) {
  config.fileSize.maxLines = m.currentMaxLines;
  config.functionSize.maxLines = m.currentMaxFnLines;
  if (config.complexity) config.complexity.maxScores = m.currentMaxComplexity;
  const initialBoundarySccs = (m.boundarySccs ?? [])
    .filter(s => s.size >= 3)
    .map(s => ({ nodes: [...s.nodes].sort(), edges: s.internalEdges }))
    .sort((a, b) => a.nodes[0].localeCompare(b.nodes[0]) || a.nodes.length - b.nodes.length);
  const boundariesBaseline = {
    edges: m.currentBoundaryEdges,
    cycles: m.currentBoundaryCycles,
    ...(initialBoundarySccs.length > 0 ? { sccs: initialBoundarySccs } : {}),
  };
  const baselineEntries = [
    ['deadExports', m.currentDeadExports],
    ['thinShim', m.currentThinShims],
    ['placeholder', m.currentPlaceholders],
    ['testIntegrity', m.currentTestSkips],
    ['duplicateCode', m.currentDuplicatePairs],
    ['fragmentation', m.currentSignatureBloat],
    ['hardcoding', { files: m.currentHardcodingFiles, spread: m.currentHardcodingSpread }],
    ['syncIo', m.currentSyncIo],
    ['noUndef', m.currentNoUndef],
    ['docSync', {
      paths: m.currentDocPaths, scripts: m.currentDocScripts,
      handoff: m.currentDocHandoffs, bloat: m.currentDocBloat,
    }],
    ['boundaries', boundariesBaseline],
    ['layout', m.currentLayout],
  ];
  for (const [key, baseline] of baselineEntries) {
    if (config[key] && typeof config[key] === 'object') config[key].baseline = baseline;
  }
  if (
    config.noUndef &&
    typeof config.noUndef === 'object' &&
    (m.noUndefSkippedReason === 'oxlint-missing' || m.noUndefSkippedReason === 'oxlint-error')
  ) {
    config.noUndef.baselinePending = true;
  }
  for (let i = 0; i < config.patterns.length; i++) config.patterns[i].budget = m.patternResults[i].counts;
}

export function initConfig(root) {
  return withConfigLock(root, () => {
    const { stackTags, config } = detectProjectProfile(root);
    const m = measureConfig(root, config);
    applyInitialBaselines(config, m);
    const dirBudget = measureDirectiveBudget(root, m.antiGamingFiles ?? [...m.allScannedFiles, ...(m.docScannedFiles ?? [])], relPath);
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
    const dirBudget = policy.mode === 'update'
      ? measureDirectiveBudget(root, m.antiGamingFiles ?? [...m.allScannedFiles, ...(m.docScannedFiles ?? [])], relPath)
      : undefined;
    const { config: nextConfig, changes } = reconcileBudgets(config, m, policy, dirBudget);
    if (!dryRun) {
      writeConfigAtomic(cfgPath, nextConfig);
      if (policy.mode === 'update') recordApprovedConfig(root, nextConfig);
      else if (policy.mode === 'tighten') syncApprovedConfigOnTighten(root, nextConfig);
    }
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

function canonicalizeJson(val) {
  if (Array.isArray(val)) return val.map(canonicalizeJson);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = canonicalizeJson(val[k]);
    }
    return out;
  }
  return val;
}

export function computeConfigFingerprint(config) {
  const canonical = JSON.stringify(canonicalizeJson(config));
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function hasConfigAtGitRef(root, baseRef) {
  try {
    execFileSync('git', ['-c', 'core.quotepath=false', 'show', `${baseRef}:${CONFIG_NAME}`], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

function buildMissingConfigResult(root, options, baseDiff, effectiveBaseRef) {
  if (baseDiff && hasConfigAtGitRef(root, effectiveBaseRef)) {
    const msg = `[anti-gaming] ${CONFIG_NAME}: deleted relative to ${options.baseRef} (${effectiveBaseRef.slice(0, 7)})`;
    return {
      enabled: true, skipped: false, ok: false, configFingerprint: null, defaultMaxLines: DEFAULT_MAX_LINES,
      scannedFiles: 0, ruleCount: 0, ipcCount: 0, oversizedFiles: 0,
      errors: [msg], warnings: [], tightenHints: [], activeRules: [], summary: 'config deleted',
      baseRef: options.baseRef, mergeBase: effectiveBaseRef,
    };
  }
  return {
    enabled: false, skipped: true, ok: true, configFingerprint: null, defaultMaxLines: DEFAULT_MAX_LINES,
    scannedFiles: 0, ruleCount: 0, ipcCount: 0, oversizedFiles: 0,
    errors: [], tightenHints: [], activeRules: [], summary: 'no .ratchet.json',
    ...(baseDiff ? { baseRef: options.baseRef, mergeBase: effectiveBaseRef } : {}),
  };
}

function resolveCheckContext(root, options) {
  const hasBaseRef = options.baseRef !== undefined && options.baseRef !== null;
  const baseDiff = hasBaseRef ? listGitChangedFilesSinceRef(root, options.baseRef) : null;
  const effectiveBaseRef = baseDiff?.mergeBase ?? 'HEAD';
  const effectiveReadOnly = Boolean(options.readOnly || hasBaseRef);
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return { earlyResult: buildMissingConfigResult(root, options, baseDiff, effectiveBaseRef) };
  }
  const config = readValidatedConfig(cfgPath);
  const configFingerprint = computeConfigFingerprint(config);
  const precomputedChanged = options.changedRelSet !== undefined ? options.changedRelSet : undefined;
  let gitStatus = null;
  if (!baseDiff && (options.changedOnly || options.measurement === undefined) && precomputedChanged === undefined) {
    gitStatus = listGitChangedRelFilesDetailed(root);
    if (gitStatus?.status === 'ok' && !gitStatus.files.has(CONFIG_NAME) && !options.isHook && !effectiveReadOnly) {
      removeApprovedMarker(root);
    }
  }
  if (!baseDiff && options.changedOnly && precomputedChanged === undefined && gitStatus?.status === 'error' && options.isHook) {
    return {
      earlyResult: {
        enabled: true, skipped: true, ok: true, configFingerprint, defaultMaxLines: config.fileSize?.defaultMaxLines || DEFAULT_MAX_LINES,
        scannedFiles: 0, ruleCount: (config.patterns ?? []).length, ipcCount: 0, oversizedFiles: 0,
        errors: [], warnings: [], tightenHints: [], activeRules: (config.patterns ?? []).map(r => r.id),
        summary: 'git status failed (fail-open)', noUndefSkippedReason: null,
      },
    };
  }
  const resolvedChanged = baseDiff
    ? baseDiff.files
    : (precomputedChanged !== undefined
        ? precomputedChanged
        : (gitStatus?.status === 'ok' ? gitStatus.files : null));
  const filterRelSet = options.changedOnly ? resolvedChanged : null;
  const deadExportFilterSet = options.deadExportFilterSet ?? filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : null);
  return {
    earlyResult: null, hasBaseRef, baseDiff, effectiveBaseRef, effectiveReadOnly, config, configFingerprint,
    resolvedChanged, filterRelSet, deadExportFilterSet,
  };
}

export function runCheck(root, options = {}) {
  const ctx = resolveCheckContext(root, options);
  if (ctx.earlyResult) return ctx.earlyResult;
  const {
    baseDiff, effectiveBaseRef, effectiveReadOnly, config, configFingerprint,
    resolvedChanged, filterRelSet, deadExportFilterSet,
  } = ctx;
  const isStopHook = Boolean(options.isHook && !options.isCommitGate && !options.isPreEdit);
  const m = options.measurement ?? measureConfig(root, config, filterRelSet, deadExportFilterSet, {
    skipWarnings: Boolean(options.skipWarnings),
    readOnly: effectiveReadOnly,
    skipExternalBins: Boolean(options.skipExternalBins),
    isHook: Boolean(options.isHook), isCommitGate: Boolean(options.isCommitGate),
    isPreEdit: Boolean(options.isPreEdit), isStopHook,
    trustLocalBins: Boolean(options.trustLocalBins),
    homeDir: options.homeDir,
    deadExportsCache: options.deadExportsCache,
    statCache: options.statCache,
  });
  const errors = [];
  const tightenHints = [];

  const changedRelSet = filterRelSet ?? resolvedChanged;
  const resolvedBoyCfg = resolveBoyScoutConfig(config.boyScout);
  const stepCtx = {
    root,
    boyCfg: isStopHook ? { ...resolvedBoyCfg, enabled: false } : resolvedBoyCfg,
    skipNumeric: isStopHook,
    changedRelSet,
    baseRef: effectiveBaseRef,
    scanFunctions,
    headCache: new Map(),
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

  // 5. Anti-gaming guard (blocks unauthorized new escape hatches & config relaxations vs baseRef) & yellow-zone warnings
  if (options.antiGaming !== false) {
    const antiGamingTargets = m.antiGamingFiles ?? [...m.allScannedFiles, ...(m.docScannedFiles ?? [])];
    errors.push(...checkAntiGaming(root, antiGamingTargets, config, changedRelSet, relPath, {
      baseRef: effectiveBaseRef,
      readOnly: effectiveReadOnly,
      isHook: Boolean(options.isHook),
      alwaysCheckConfig: Boolean(options.isCommitGate || options.isPreEdit),
    }));
  }
  // 5b. Closure-stage checks (dead exports, thin shims, duplicates, fragmentation:companionWarn, doc-sync) run in commit-gate & CLI check;
  //     Stop Hook stays fast & focused on real-time guardrails (placeholders, test integrity, signature bloat, hardcoding, boundaries, sync-io, no-undef)
  if (!isStopHook) evaluateDeadExportsAndShims(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateSlopAndDuplicates(m, config, deadExportFilterSet, errors, tightenHints, { skipDuplicates: isStopHook });
  evaluateTestIntegrity(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateFragmentation(m, config, filterRelSet, errors, tightenHints);
  evaluateHardcoding(m, config, deadExportFilterSet, errors, tightenHints, stepCtx);
  const warnings = computeYellowZoneWarnings(m, config, defaultCapForFile, defaultFnCapForFile, changedRelSet, {
    skipFileSize: isStopHook,
  });
  if (!options.skipWarnings && m.oversizedWarnings?.length) {
    warnings.push(...m.oversizedWarnings);
  }
  const scopedGuardFilter = filterRelSet ?? deadExportFilterSet;
  evaluateSyncIo(m, config, scopedGuardFilter, errors, tightenHints, warnings);
  evaluateNoUndef(m, config, scopedGuardFilter, errors, tightenHints, warnings, options);
  if (!isStopHook) evaluateDocSync(m, config, filterRelSet, errors, tightenHints, options.skipWarnings ? null : warnings);
  evaluateBoundaries(m, config, filterRelSet, errors, tightenHints, options.skipWarnings ? null : warnings);
  evaluateLayout(m, config, errors, tightenHints, options.skipWarnings ? null : warnings);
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
  if (!effectiveReadOnly && options.trustExtraChecks === 'persist') {
    for (const extra of config.extraChecks ?? []) {
      if (extra?.command && !isExtraCheckTrusted(root, extra.command, options)) {
        trustExtraCheck(root, extra.command, options);
      }
    }
  }
  runProjectExtraChecks(root, config, { ...options, readOnly: effectiveReadOnly }, changedRelSet, errors, warnings);

  const defaultMaxLines = config.fileSize?.defaultMaxLines || DEFAULT_MAX_LINES;
  const summary = `files=${m.sizeFiles.length}, rules=${(config.patterns ?? []).length}${ipcCount ? `, ipc=${ipcCount}` : ''}`;
  return {
    enabled: true, skipped: false, ok: errors.length === 0, configFingerprint, defaultMaxLines,
    scannedFiles: m.sizeFiles.length, ruleCount: (config.patterns ?? []).length, ipcCount,
    oversizedFiles: Object.keys(config.fileSize?.maxLines ?? {}).length,
    errors, warnings, tightenHints, activeRules: (config.patterns ?? []).map(r => r.id), summary,
    noUndefSkippedReason: m.noUndefSkippedReason ?? null,
    ...(baseDiff ? { baseRef: options.baseRef, mergeBase: effectiveBaseRef } : {}),
    ...(options.includeMeasurement ? { measurement: m } : {}),
  };
}

function evolveDeps() {
  return {
    CURRENT_ENGINE_GEN, DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY,
    detectProjectProfile, measureConfig, checkTauriIpc, relPath, listGitChangedRelFiles,
  };
}

export function maybeAutoEvolveRepo(dir) {
  return maybeAutoEvolveRepoWithDeps(dir, evolveDeps());
}

export function maybeAutoTightenAfterPass(dir, res, evolveState, outChanges = null) {
  return maybeAutoTightenAfterPassWithDeps(dir, res, evolveState, tightenConfig, outChanges);
}
