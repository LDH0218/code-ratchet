import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './guards/doc-sync.mjs';
import { DEFAULT_COMMIT_MAX_LINES, LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN } from './profiles.mjs';
import { reconcileBudgets } from './reconcile.mjs';
import {
  DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES, JS_TS_EXTS, TS_DECL_EXCLUDES,
} from './rules.mjs';
import { measureDirectiveBudget, syncApprovedConfigOnAutoUpgrade } from './surgery.mjs';

const GEN20_POLYGLOT_SYMBOL_EXTS = new Set(['.py', '.rs', '.go']);
const GEN20_NEW_FN_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);
const GEN21_JS_TS_EXTS = new Set(JS_TS_EXTS);

function upgradeSlopAndShimSections(config, detected, prevEngineGen, upgradedFields) {
  const addedDeadExports = Boolean(detected.deadExports && !config.deadExports);
  let upgradedDeadExportsStrict = false;
  if (addedDeadExports) {
    config.deadExports = structuredClone(detected.deadExports);
    upgradedFields.push('deadExports');
  } else if (prevEngineGen < 6 && config.deadExports?.enabled !== false && config.deadExports?.mode === 'dead-only') {
    config.deadExports = { ...config.deadExports, mode: 'strict' };
    upgradedFields.push('deadExports.mode');
    upgradedDeadExportsStrict = true;
  }
  const addedThinShim = Boolean(
    detected.thinShim && (config.thinShim === undefined || (prevEngineGen < 5 && config.thinShim === 'warn'))
  );
  if (addedThinShim) {
    config.thinShim = structuredClone(detected.thinShim);
    upgradedFields.push('thinShim');
  }
  const addedPlaceholder = Boolean(detected.placeholder && !config.placeholder);
  if (addedPlaceholder) {
    config.placeholder = structuredClone(detected.placeholder);
    upgradedFields.push('placeholder');
  }
  const addedTestIntegrity = Boolean(detected.testIntegrity && config.testIntegrity === undefined);
  if (addedTestIntegrity) {
    config.testIntegrity = structuredClone(detected.testIntegrity);
    upgradedFields.push('testIntegrity');
  }
  const addedDuplicateCode = Boolean(
    detected.duplicateCode && (config.duplicateCode === undefined || (prevEngineGen < 5 && config.duplicateCode === 'warn'))
  );
  if (addedDuplicateCode) {
    config.duplicateCode = structuredClone(detected.duplicateCode);
    upgradedFields.push('duplicateCode');
  }
  const addedFragmentation = Boolean(detected.fragmentation && config.fragmentation === undefined);
  if (addedFragmentation) {
    config.fragmentation = structuredClone(detected.fragmentation);
    upgradedFields.push('fragmentation');
  }
  const addedHardcoding = Boolean(detected.hardcoding && config.hardcoding === undefined);
  if (addedHardcoding) {
    config.hardcoding = structuredClone(detected.hardcoding);
    upgradedFields.push('hardcoding');
  }
  const addedCommit = Boolean(detected.commit && config.commit === undefined);
  if (addedCommit) {
    config.commit = structuredClone(detected.commit);
    upgradedFields.push('commit');
  }
  const addedSyncIo = Boolean(detected.syncIo && config.syncIo === undefined);
  if (addedSyncIo) {
    config.syncIo = structuredClone(detected.syncIo);
    upgradedFields.push('syncIo');
  }
  const addedNoUndef = Boolean(detected.noUndef && config.noUndef === undefined);
  if (addedNoUndef) {
    config.noUndef = structuredClone(detected.noUndef);
    upgradedFields.push('noUndef');
  }
  const addedDocSync = Boolean(detected.docSync && config.docSync === undefined);
  if (addedDocSync) {
    config.docSync = structuredClone(detected.docSync);
    upgradedFields.push('docSync');
  }
  return {
    addedDeadExports, upgradedDeadExportsStrict, addedThinShim, addedPlaceholder,
    addedTestIntegrity, addedDuplicateCode, addedFragmentation, addedHardcoding,
    addedCommit, addedSyncIo, addedNoUndef, addedDocSync,
  };
}

function upgradeGen7UiErgonomics(config, detected, prevEngineGen, upgradedFields) {
  if (prevEngineGen >= 7) return;
  if (config.functionSize && !config.functionSize.tierMaxLines) {
    const fnTiers = detected.functionSize?.tierMaxLines ?? DEFAULT_TIER_MAX_FN_LINES;
    config.functionSize = { ...config.functionSize, tierMaxLines: structuredClone(fnTiers) };
    upgradedFields.push('functionSize.tierMaxLines');
  }
  if (config.complexity && !config.complexity.tierMaxScores) {
    const compTiers = detected.complexity?.tierMaxScores ?? DEFAULT_TIER_MAX_COMPLEXITY;
    config.complexity = { ...config.complexity, tierMaxScores: structuredClone(compTiers) };
    upgradedFields.push('complexity.tierMaxScores');
  }
  if (Array.isArray(config.fileSize?.exclude) && config.fileSize.exclude.includes('/generated/') && !config.fileSize.exclude.includes('/generated*/')) {
    config.fileSize.exclude = config.fileSize.exclude.map(e => (e === '/generated/' ? '/generated*/' : e));
    upgradedFields.push('fileSize.exclude');
  }
  const longRule = Array.isArray(config.patterns) ? config.patterns.find(r => r.id === 'long-line') : null;
  if (Array.isArray(longRule?.extensions) && longRule.extensions.some(ext => ext === '.tsx' || ext === '.jsx')) {
    longRule.extensions = longRule.extensions.filter(ext => ext !== '.tsx' && ext !== '.jsx');
    upgradedFields.push('patterns.long-line.extensions');
  }
}

function bumpExactTierValues(tiers, oldVal, newVal, keys) {
  if (!tiers || typeof tiers !== 'object') return false;
  let changed = false;
  for (const k of keys) {
    if (tiers[k] === oldVal) {
      tiers[k] = newVal;
      changed = true;
    }
  }
  return changed;
}

function upgradeGen8AntiFragmentation(config, prevEngineGen, deps, upgradedFields) {
  if (prevEngineGen >= 8) return;
  const uiChanged = bumpExactTierValues(config.fileSize?.tierMaxLines, 450, 650, ['.tsx', '.jsx', '.vue', '.svelte']);
  const sysChanged = bumpExactTierValues(config.fileSize?.tierMaxLines, 900, 1100, ['.rs', '.go', '.py']);
  if (uiChanged || sysChanged) upgradedFields.push('fileSize.tierMaxLines');

  if (config.functionSize?.defaultMaxLines === 120) {
    config.functionSize.defaultMaxLines = 150;
    upgradedFields.push('functionSize.defaultMaxLines');
  }
  if (bumpExactTierValues(config.functionSize?.tierMaxLines, 240, 260, ['.tsx', '.jsx'])) {
    upgradedFields.push('functionSize.tierMaxLines');
  }
  if (config.complexity?.defaultMaxScore === 20) {
    config.complexity.defaultMaxScore = deps.DEFAULT_MAX_COMPLEXITY;
    upgradedFields.push('complexity.defaultMaxScore');
  }
  if (bumpExactTierValues(config.complexity?.tierMaxScores, 40, 55, ['.tsx', '.jsx'])) {
    upgradedFields.push('complexity.tierMaxScores');
  }
  const discardRule = Array.isArray(config.patterns) ? config.patterns.find(r => r.id === 'rust-silent-discard') : null;
  if (discardRule?.pattern === LEGACY_RUST_SILENT_DISCARD_PATTERN) {
    discardRule.pattern = RUST_SILENT_DISCARD_PATTERN;
    upgradedFields.push('patterns.rust-silent-discard');
  }
}

function upgradeGen9CliffWatermarks(config, prevEngineGen, deps, upgradedFields) {
  if (prevEngineGen >= 9) return;
  const tiers = config.fileSize?.tierMaxLines;
  const uiChanged = bumpExactTierValues(tiers, 650, 750, ['.tsx', '.jsx', '.vue', '.svelte']);
  const jsChanged = bumpExactTierValues(tiers, 600, 700, ['.ts', '.js', '.mjs', '.cjs']);
  const cssChanged = bumpExactTierValues(tiers, 600, 800, ['.css', '.scss']);
  if (uiChanged || jsChanged || cssChanged) upgradedFields.push('fileSize.tierMaxLines');

  if (bumpExactTierValues(config.functionSize?.tierMaxLines, 260, 300, ['.tsx', '.jsx'])) {
    upgradedFields.push('functionSize.tierMaxLines');
  }
  if (config.complexity?.defaultMaxScore === 35) {
    config.complexity.defaultMaxScore = deps.DEFAULT_MAX_COMPLEXITY;
    upgradedFields.push('complexity.defaultMaxScore');
  }
  if (bumpExactTierValues(config.complexity?.tierMaxScores, 55, 65, ['.tsx', '.jsx'])) {
    upgradedFields.push('complexity.tierMaxScores');
  }
}

function upgradeGen22DeepModuleCaps(config, prevEngineGen, deps, upgradedFields) {
  if (prevEngineGen >= 22) return { loweredFn: false, oldFnCap: null, oldFnTierCaps: null };
  if (config.fileSize?.defaultMaxLines === 800) {
    config.fileSize.defaultMaxLines = deps.DEFAULT_MAX_LINES;
    upgradedFields.push('fileSize.defaultMaxLines');
  }
  const tiers = config.fileSize?.tierMaxLines;
  const jsRaised = bumpExactTierValues(tiers, 700, 1000, ['.ts', '.js', '.mjs', '.cjs', '.mts', '.cts']);
  const uiRaised = bumpExactTierValues(tiers, 750, 1000, ['.tsx', '.jsx', '.vue', '.svelte']);
  const cssRaised = bumpExactTierValues(tiers, 800, 1000, ['.css', '.scss']);
  const cppRaised = bumpExactTierValues(tiers, 900, 1000, ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);
  if (jsRaised || uiRaised || cssRaised || cppRaised) upgradedFields.push('fileSize.tierMaxLines');

  let loweredFn = false;
  let oldFnCap = null;
  let oldFnTierCaps = null;
  if (config.functionSize && config.functionSize.enabled !== false) {
    if (config.functionSize.defaultMaxLines === 180) {
      config.functionSize.defaultMaxLines = deps.DEFAULT_MAX_FN_LINES;
      upgradedFields.push('functionSize.defaultMaxLines');
      if (deps.DEFAULT_MAX_FN_LINES < 180) {
        loweredFn = true;
        oldFnCap = 180;
      }
    }
    if (bumpExactTierValues(config.functionSize.tierMaxLines, 300, 250, ['.tsx', '.jsx'])) {
      upgradedFields.push('functionSize.tierMaxLines');
      loweredFn = true;
      oldFnTierCaps = { '.tsx': 300, '.jsx': 300 };
    }
  }
  return { loweredFn, oldFnCap, oldFnTierCaps };
}

function upgradeGen25RelaxSub1000LineCaps(config, prevEngineGen, deps, upgradedFields) {
  if (prevEngineGen >= 25) return { raisedFnTier: false };
  let raisedFnTier = false;
  if (config.functionSize && config.functionSize.enabled !== false) {
    if (config.functionSize.defaultMaxLines === 150) {
      config.functionSize.defaultMaxLines = deps.DEFAULT_MAX_FN_LINES;
      upgradedFields.push('functionSize.defaultMaxLines');
    }
    if (bumpExactTierValues(config.functionSize.tierMaxLines, 250, 300, ['.tsx', '.jsx'])) {
      upgradedFields.push('functionSize.tierMaxLines');
      raisedFnTier = true;
    }
  }
  if (config.commit && typeof config.commit === 'object' && config.commit.maxLines === 800) {
    config.commit.maxLines = DEFAULT_COMMIT_MAX_LINES;
    upgradedFields.push('commit.maxLines');
  }
  if (config.docSync && typeof config.docSync === 'object' && config.docSync.maxAgentDocLines === 150) {
    config.docSync.maxAgentDocLines = DEFAULT_MAX_AGENT_DOC_LINES;
    upgradedFields.push('docSync.maxAgentDocLines');
  }
  return { raisedFnTier };
}

function appendMissingUnique(list, triggers, extras) {
  if (!Array.isArray(list) || !triggers.some(t => list.includes(t))) return false;
  let changed = false;
  for (const item of extras) {
    if (!list.includes(item)) {
      list.push(item);
      changed = true;
    }
  }
  return changed;
}

function upgradeGen10MtsCtsSupport(config, prevEngineGen, upgradedFields) {
  if (prevEngineGen >= 10) return false;
  if (appendMissingUnique(config.extensions, ['.ts', '.mjs', '.js'], ['.mts', '.cts'])) {
    upgradedFields.push('extensions');
  }
  const tiers = config.fileSize?.tierMaxLines;
  if (tiers && typeof tiers['.ts'] === 'number') {
    let tierChanged = false;
    for (const ext of ['.mts', '.cts']) {
      if (tiers[ext] === undefined) {
        tiers[ext] = tiers['.ts'];
        tierChanged = true;
      }
    }
    if (tierChanged) upgradedFields.push('fileSize.tierMaxLines');
  }
  if (appendMissingUnique(config.fileSize?.exclude, ['.d.ts'], TS_DECL_EXCLUDES)) {
    upgradedFields.push('fileSize.exclude');
  }
  let patChanged = false;
  for (const rule of Array.isArray(config.patterns) ? config.patterns : []) {
    if (rule.id === 'ts-explicit-any') {
      patChanged = appendMissingUnique(rule.extensions, ['.ts'], ['.mts', '.cts']) || patChanged;
      patChanged = appendMissingUnique(rule.exclude, ['.d.ts'], TS_DECL_EXCLUDES) || patChanged;
    } else if (rule.id === 'ts-empty-catch') {
      patChanged = appendMissingUnique(rule.extensions, ['.ts', '.mjs'], ['.mts', '.cts']) || patChanged;
    } else if (rule.id === 'long-line') {
      patChanged = appendMissingUnique(rule.extensions, ['.ts', '.mjs'], ['.mts', '.cts']) || patChanged;
      patChanged = appendMissingUnique(rule.exclude, ['.d.ts'], TS_DECL_EXCLUDES) || patChanged;
    }
  }
  if (patChanged) upgradedFields.push('patterns.mts-cts');
  return true;
}

function upgradeStructuralSections(config, detected, deps, upgradedFields) {
  const prevEngineGen = config.engineGen ?? 1;
  if (prevEngineGen < deps.CURRENT_ENGINE_GEN) {
    config.engineGen = deps.CURRENT_ENGINE_GEN;
    upgradedFields.push('engineGen');
  }

  const prevFileSize = config.fileSize ?? {};
  const addedTierMaxLines = !prevFileSize.tierMaxLines;
  const oldDefaultCap = prevFileSize.defaultMaxLines ?? deps.DEFAULT_MAX_LINES;
  if (!config.fileSize) {
    config.fileSize = structuredClone(detected.fileSize);
    upgradedFields.push('fileSize');
  } else if (addedTierMaxLines) {
    config.fileSize = {
      defaultMaxLines: oldDefaultCap,
      tierMaxLines: structuredClone(detected.fileSize.tierMaxLines),
      ...prevFileSize,
    };
    upgradedFields.push('fileSize.tierMaxLines');
  }

  const addedFnSize = !config.functionSize;
  let loweredFnDefaultCap = false;
  let oldFnDefaultCap = null;
  if (addedFnSize) {
    config.functionSize = {
      enabled: true, defaultMaxLines: deps.DEFAULT_MAX_FN_LINES,
      tierMaxLines: structuredClone(detected.functionSize?.tierMaxLines ?? DEFAULT_TIER_MAX_FN_LINES), maxLines: {},
    };
    upgradedFields.push('functionSize');
  } else if (prevEngineGen < 6 && config.functionSize.enabled !== false && config.functionSize.defaultMaxLines === 160) {
    oldFnDefaultCap = 160;
    config.functionSize = { ...config.functionSize, defaultMaxLines: deps.DEFAULT_MAX_FN_LINES };
    upgradedFields.push('functionSize.defaultMaxLines');
    loweredFnDefaultCap = true;
  }

  const addedComplexity = !config.complexity;
  if (addedComplexity) {
    config.complexity = {
      enabled: true, defaultMaxScore: deps.DEFAULT_MAX_COMPLEXITY,
      tierMaxScores: structuredClone(detected.complexity?.tierMaxScores ?? DEFAULT_TIER_MAX_COMPLEXITY), maxScores: {},
    };
    upgradedFields.push('complexity');
  }

  upgradeGen7UiErgonomics(config, detected, prevEngineGen, upgradedFields);
  upgradeGen8AntiFragmentation(config, prevEngineGen, deps, upgradedFields);
  upgradeGen9CliffWatermarks(config, prevEngineGen, deps, upgradedFields);
  const freezeNewMtsCts = upgradeGen10MtsCtsSupport(config, prevEngineGen, upgradedFields);
  const gen22 = upgradeGen22DeepModuleCaps(config, prevEngineGen, deps, upgradedFields);
  if (gen22.loweredFn) {
    loweredFnDefaultCap = true;
    if (gen22.oldFnCap !== null) oldFnDefaultCap = Math.max(oldFnDefaultCap ?? 0, gen22.oldFnCap);
  }
  const gen25 = upgradeGen25RelaxSub1000LineCaps(config, prevEngineGen, deps, upgradedFields);
  const oldFnTierCaps = gen25.raisedFnTier ? null : gen22.oldFnTierCaps;
  if (gen25.raisedFnTier && oldFnDefaultCap === null) loweredFnDefaultCap = false;
  const slopFlags = upgradeSlopAndShimSections(config, detected, prevEngineGen, upgradedFields);
  return {
    prevEngineGen, addedTierMaxLines, oldDefaultCap, addedFnSize,
    loweredFnDefaultCap, oldFnDefaultCap, oldFnTierCaps,
    addedComplexity, freezeNewMtsCts, ...slopFlags,
  };
}

function mergeDetectedPatterns(config, detected, addedRules) {
  config.patterns = Array.isArray(config.patterns) ? config.patterns : [];
  const existingIds = new Set(config.patterns.map(r => r.id));
  const newlyAddedRuleIds = new Set();
  const hasCustomRoots = Array.isArray(config.roots) && config.roots.length > 0;

  for (const detectedRule of detected.patterns) {
    if (existingIds.has(detectedRule.id)) continue;
    const cloned = structuredClone(detectedRule);
    if (hasCustomRoots) {
      if (cloned.id === 'long-line') cloned.roots = config.fileSize?.roots ?? config.roots;
      else if (cloned.id !== 'tailwind-arbitrary-px') cloned.roots = config.roots;
    }
    config.patterns.push(cloned);
    newlyAddedRuleIds.add(cloned.id);
    addedRules.push(cloned.id);
  }
  return newlyAddedRuleIds;
}

function freezeCleanSymbolEntries(section, curMap, kind, dirtyFiles, changes, extSet, mergeExisting = false) {
  if (!section || typeof section !== 'object' || section.enabled === false || section.mode === 'off') return;
  const baseline = section.baseline ?? {};
  let mutated = false;
  for (const [file, syms] of Object.entries(curMap ?? {})) {
    if (!extSet.has(path.extname(file).toLowerCase()) || dirtyFiles?.has(file)) continue;
    if (!mergeExisting && baseline[file] !== undefined) continue;
    const prevSet = new Set(baseline[file] ?? []);
    const added = [...new Set(syms)].filter(sym => !prevSet.has(sym)).sort();
    if (added.length === 0) continue;
    baseline[file] = [...new Set([...prevSet, ...added])].sort();
    mutated = true;
    for (const sym of added) changes.push({ kind, key: `${file}::${sym}`, from: null, to: 'baseline' });
  }
  if (mutated) section.baseline = baseline;
}

function freezeCleanFnMetrics(section, mapField, curMap, kind, dirtyFiles, changes) {
  if (!section || typeof section !== 'object' || section.enabled === false) return;
  const baseline = section[mapField] ?? {};
  let mutated = false;
  for (const [key, val] of Object.entries(curMap ?? {})) {
    const file = String(key).split('::')[0];
    if (!GEN20_NEW_FN_EXTS.has(path.extname(file).toLowerCase())) continue;
    if (dirtyFiles?.has(file) || baseline[key] !== undefined) continue;
    baseline[key] = val;
    mutated = true;
    changes.push({ kind, key, from: null, to: val });
  }
  if (mutated) section[mapField] = baseline;
}

function sccHasDirtyNode(nodes, dirtyFiles) {
  if (!dirtyFiles || dirtyFiles.size === 0) return false;
  for (const node of nodes) {
    if (dirtyFiles.has(node)) return true;
    for (const dirty of dirtyFiles) {
      if (dirty.startsWith(`${node}/`) || (node === '.' && !dirty.includes('/'))) return true;
    }
  }
  return false;
}

function seedGen23BoundarySccs(nextConfig, m, prevEngineGen, dirtyFiles, changes) {
  if (prevEngineGen >= 23) return;
  const b = nextConfig.boundaries;
  if (!b || typeof b !== 'object' || b.mode === 'off') return;
  const baseCycles = b.baseline?.cycles;
  if (!Array.isArray(baseCycles) || baseCycles.length === 0) return;
  if (Array.isArray(b.baseline?.sccs) && b.baseline.sccs.length > 0) return;
  const cycleNodes = new Set();
  for (const cyc of baseCycles) {
    for (const node of String(cyc).split(' -> ')) cycleNodes.add(node);
  }
  const seeded = (m.boundarySccs ?? [])
    .filter(s => s.size >= 3 && s.nodes.some(n => cycleNodes.has(n)) && !sccHasDirtyNode(s.nodes, dirtyFiles))
    .map(s => ({ nodes: [...s.nodes].sort(), edges: s.internalEdges }))
    .sort((a, b) => a.nodes[0].localeCompare(b.nodes[0]) || a.nodes.length - b.nodes.length);
  if (seeded.length === 0) return;
  b.baseline = { ...b.baseline, sccs: seeded };
  for (const s of seeded) {
    changes.push({
      kind: 'boundariesScc', ruleId: 'boundaries', key: s.nodes[0],
      from: null, to: `${s.nodes.length}n/${s.edges}e`,
    });
  }
}

function freezeGen20PolyglotBaseline(nextConfig, m, prevEngineGen, dirtyFiles, changes) {
  if (prevEngineGen < 20) {
    freezeCleanSymbolEntries(nextConfig.deadExports, m.currentDeadExports, 'deadExports', dirtyFiles, changes, GEN20_POLYGLOT_SYMBOL_EXTS);
    freezeCleanSymbolEntries(nextConfig.thinShim, m.currentThinShims, 'thinShim', dirtyFiles, changes, GEN20_POLYGLOT_SYMBOL_EXTS);
    freezeCleanFnMetrics(nextConfig.functionSize, 'maxLines', m.currentMaxFnLines, 'functionSize', dirtyFiles, changes);
    freezeCleanFnMetrics(nextConfig.complexity, 'maxScores', m.currentMaxComplexity, 'complexity', dirtyFiles, changes);
  }
  if (prevEngineGen < 21) {
    freezeCleanSymbolEntries(nextConfig.deadExports, m.currentDeadExports, 'deadExports', dirtyFiles, changes, GEN21_JS_TS_EXTS, true);
  }
}

function freezeGen24DocSyncBaseline(root, nextConfig, m, prevEngineGen, dirtyFiles, changes) {
  if (prevEngineGen >= 24) return;
  const ds = nextConfig.docSync;
  if (!ds || typeof ds !== 'object' || ds.mode === 'off') return;
  const base = {
    paths: { ...(ds.baseline?.paths ?? {}) },
    scripts: { ...(ds.baseline?.scripts ?? {}) },
    handoff: { ...(ds.baseline?.handoff ?? {}) },
    bloat: { ...(ds.baseline?.bloat ?? {}) },
  };
  const hasDeletedDirty = dirtyFiles && [...dirtyFiles].some(f => !fs.existsSync(path.join(root, f)));
  const hasManifestDirty = Boolean(dirtyFiles?.has('package.json') || dirtyFiles?.has('Makefile'));
  const buckets = [
    ['paths', m.currentDocPaths, 'docSyncPaths', Boolean(hasDeletedDirty)],
    ['scripts', m.currentDocScripts, 'docSyncScripts', hasManifestDirty],
    ['handoff', m.currentDocHandoffs, 'docSyncHandoff', false],
    ['bloat', m.currentDocBloat, 'docSyncBloat', false],
  ];
  let mutated = false;
  for (const [field, curMap, kind, skipAll] of buckets) {
    if (skipAll) continue;
    for (const [docRel, val] of Object.entries(curMap ?? {})) {
      if (dirtyFiles?.has(docRel)) continue;
      const prev = base[field][docRel] ?? 0;
      if (val > prev) {
        base[field][docRel] = val;
        mutated = true;
        changes.push({ kind, key: docRel, from: prev || null, to: val });
      }
    }
  }
  if (mutated) nextConfig.docSync = { ...ds, baseline: base };
}

function computeUpgradedConfig(root, config, options, deps) {
  const { stackTags, config: detected } = deps.detectProjectProfile(root);
  const allowSizeRaise = Boolean(options.allowSizeRaise);
  const addedRules = [];
  const upgradedFields = [];

  const flags = upgradeStructuralSections(config, detected, deps, upgradedFields);

  const probeNested = Boolean(detected.nestedButton && config.nestedButton === undefined);

  if (detected.tauriIpc && !config.tauriIpc) {
    const ipc = deps.checkTauriIpc(root, detected.tauriIpc);
    if (ipc.count > 0 && ipc.errors.length === 0) {
      config.tauriIpc = detected.tauriIpc;
      upgradedFields.push('tauriIpc');
    }
  }

  const newlyAddedRuleIds = mergeDetectedPatterns(config, detected, addedRules);
  const m = deps.measureConfig(root, probeNested ? { ...config, nestedButton: true } : config);
  if (probeNested && (m.nestedIssues?.length ?? 0) === 0) {
    config.nestedButton = true;
    upgradedFields.push('nestedButton');
  }
  const refreshDirectiveBudget = flags.prevEngineGen < deps.CURRENT_ENGINE_GEN && !config.directiveBudget;
  const dirBudget = refreshDirectiveBudget
    ? measureDirectiveBudget(root, m.antiGamingFiles ?? [...m.allScannedFiles, ...(m.docScannedFiles ?? [])], deps.relPath)
    : undefined;
  const gitChanged = flags.prevEngineGen < 24 && typeof deps.listGitChangedRelFiles === 'function'
    ? deps.listGitChangedRelFiles(root)
    : null;
  const freezeGen17Unmasked = flags.prevEngineGen < 17 && !gitChanged?.gitError;
  const gen17DirtyFiles = gitChanged instanceof Set ? gitChanged : null;
  const { config: nextConfig, changes } = reconcileBudgets(
    config,
    m,
    {
      mode: 'upgrade',
      allowSizeRaise,
      addedTierMaxLines: flags.addedTierMaxLines,
      oldDefaultCap: flags.oldDefaultCap,
      addedFnSize: flags.addedFnSize,
      loweredFnDefaultCap: flags.loweredFnDefaultCap,
      oldFnDefaultCap: flags.oldFnDefaultCap,
      oldFnTierCaps: flags.oldFnTierCaps,
      addedComplexity: flags.addedComplexity,
      addedDeadExports: flags.addedDeadExports,
      upgradedDeadExportsStrict: flags.upgradedDeadExportsStrict,
      addedThinShim: flags.addedThinShim,
      addedPlaceholder: flags.addedPlaceholder,
      addedTestIntegrity: flags.addedTestIntegrity,
      addedDuplicateCode: flags.addedDuplicateCode,
      addedFragmentation: flags.addedFragmentation,
      addedHardcoding: flags.addedHardcoding,
      addedSyncIo: flags.addedSyncIo,
      addedNoUndef: flags.addedNoUndef,
      addedDocSync: flags.addedDocSync,
      freezeNewMtsCts: flags.freezeNewMtsCts,
      freezeGen17Unmasked,
      gen17DirtyFiles,
      newlyAddedRuleIds,
      refreshDirectiveBudget,
    },
    dirBudget
  );
  if (!gitChanged?.gitError) {
    freezeGen20PolyglotBaseline(nextConfig, m, flags.prevEngineGen, gen17DirtyFiles, changes);
    seedGen23BoundarySccs(nextConfig, m, flags.prevEngineGen, gen17DirtyFiles, changes);
    freezeGen24DocSyncBaseline(root, nextConfig, m, flags.prevEngineGen, gen17DirtyFiles, changes);
  }

  return { config: nextConfig, stackTags, addedRules, upgradedFields, changes };
}

export function upgradeConfigWithDeps(root, options, deps) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    throw makeContractError('NOT_FOUND', `${CONFIG_NAME} not found in ${root}; run 'code-ratchet' first`);
  }
  const dryRun = Boolean(options?.dryRun);
  const opts = { allowSizeRaise: Boolean(options?.allowSizeRaise) };
  if (dryRun) {
    const config = readValidatedConfig(cfgPath);
    const res = computeUpgradedConfig(root, config, opts, deps);
    return { root: path.resolve(root), cfgPath, dryRun: true, ...res };
  }
  return withConfigLock(root, () => {
    const preUpgradeRaw = fs.readFileSync(cfgPath, 'utf8');
    const config = readValidatedConfig(cfgPath);
    if (options?.ifOutdated && (config.engineGen ?? 1) >= deps.CURRENT_ENGINE_GEN) {
      return {
        root: path.resolve(root), cfgPath, dryRun: false, skipped: true,
        config, stackTags: [], addedRules: [], upgradedFields: [], changes: [],
      };
    }
    const res = computeUpgradedConfig(root, config, opts, deps);
    writeConfigAtomic(cfgPath, res.config);
    if (!opts.allowSizeRaise) syncApprovedConfigOnAutoUpgrade(root, preUpgradeRaw, res.config);
    return { root: path.resolve(root), cfgPath, dryRun: false, skipped: false, ...res };
  });
}

export function maybeAutoEvolveRepoWithDeps(dir, deps) {
  const cfgPath = path.join(dir, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return { autoUpgraded: false, autoTighten: false };
  try {
    const cfg = readValidatedConfig(cfgPath);
    let autoUpgraded = false;
    if (cfg.autoUpgrade !== false && (cfg.engineGen ?? 1) < deps.CURRENT_ENGINE_GEN) {
      const up = upgradeConfigWithDeps(dir, { ifOutdated: true }, deps);
      autoUpgraded = !up.skipped;
    }
    return { autoUpgraded, autoTighten: cfg.autoTighten !== false };
  } catch {
    return { autoUpgraded: false, autoTighten: false };
  }
}

export function maybeAutoTightenAfterPassWithDeps(dir, res, evolveState, tightenFn, outChanges = null) {
  if (!evolveState?.autoTighten || !res?.ok || (res.tightenHints?.length ?? 0) === 0) {
    return 0;
  }
  try {
    const out = tightenFn(dir);
    if (Array.isArray(outChanges) && Array.isArray(out?.changes)) outChanges.push(...out.changes);
    return Number(out?.changes?.length ?? 1);
  } catch {
    return 0;
  }
}
