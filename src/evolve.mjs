import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import { makeContractError, reconcileBudgets } from './contracts.mjs';
import { LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN } from './profiles.mjs';
import { DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES } from './rules.mjs';
import { measureDirectiveBudget } from './surgery.mjs';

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
  const addedDuplicateCode = Boolean(
    detected.duplicateCode && (config.duplicateCode === undefined || (prevEngineGen < 5 && config.duplicateCode === 'warn'))
  );
  if (addedDuplicateCode) {
    config.duplicateCode = structuredClone(detected.duplicateCode);
    upgradedFields.push('duplicateCode');
  }
  return { addedDeadExports, upgradedDeadExportsStrict, addedThinShim, addedPlaceholder, addedDuplicateCode };
}

function upgradeGen7UiErgonomics(config, prevEngineGen, upgradedFields) {
  if (prevEngineGen >= 7) return;
  if (config.functionSize && !config.functionSize.tierMaxLines) {
    config.functionSize = { ...config.functionSize, tierMaxLines: structuredClone(DEFAULT_TIER_MAX_FN_LINES) };
    upgradedFields.push('functionSize.tierMaxLines');
  }
  if (config.complexity && !config.complexity.tierMaxScores) {
    config.complexity = { ...config.complexity, tierMaxScores: structuredClone(DEFAULT_TIER_MAX_COMPLEXITY) };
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
    config.functionSize.defaultMaxLines = deps.DEFAULT_MAX_FN_LINES;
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
      tierMaxLines: structuredClone(DEFAULT_TIER_MAX_FN_LINES), maxLines: {},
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
      tierMaxScores: structuredClone(DEFAULT_TIER_MAX_COMPLEXITY), maxScores: {},
    };
    upgradedFields.push('complexity');
  }

  upgradeGen7UiErgonomics(config, prevEngineGen, upgradedFields);
  upgradeGen8AntiFragmentation(config, prevEngineGen, deps, upgradedFields);
  const slopFlags = upgradeSlopAndShimSections(config, detected, prevEngineGen, upgradedFields);
  return {
    prevEngineGen, addedTierMaxLines, oldDefaultCap, addedFnSize,
    loweredFnDefaultCap, oldFnDefaultCap, addedComplexity, ...slopFlags,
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

function computeUpgradedConfig(root, config, options, deps) {
  const { stackTags, config: detected } = deps.detectProjectProfile(root);
  const allowSizeRaise = Boolean(options.allowSizeRaise);
  const addedRules = [];
  const upgradedFields = [];

  const flags = upgradeStructuralSections(config, detected, deps, upgradedFields);

  if (detected.nestedButton && config.nestedButton === undefined) {
    const probe = deps.measureConfig(root, { ...config, nestedButton: true });
    if (probe.nestedIssues.length === 0) {
      config.nestedButton = true;
      upgradedFields.push('nestedButton');
    }
  }

  if (detected.tauriIpc && !config.tauriIpc) {
    const ipc = deps.checkTauriIpc(root, detected.tauriIpc);
    if (ipc.count > 0 && ipc.errors.length === 0) {
      config.tauriIpc = detected.tauriIpc;
      upgradedFields.push('tauriIpc');
    }
  }

  const newlyAddedRuleIds = mergeDetectedPatterns(config, detected, addedRules);
  const m = deps.measureConfig(root, config);
  const refreshDirectiveBudget = flags.prevEngineGen < deps.CURRENT_ENGINE_GEN && !config.directiveBudget;
  const dirBudget = refreshDirectiveBudget ? measureDirectiveBudget(root, m.allScannedFiles, deps.relPath) : undefined;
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
      addedComplexity: flags.addedComplexity,
      addedDeadExports: flags.addedDeadExports,
      upgradedDeadExportsStrict: flags.upgradedDeadExportsStrict,
      addedThinShim: flags.addedThinShim,
      addedPlaceholder: flags.addedPlaceholder,
      addedDuplicateCode: flags.addedDuplicateCode,
      newlyAddedRuleIds,
      refreshDirectiveBudget,
    },
    dirBudget
  );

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
    const config = readValidatedConfig(cfgPath);
    const res = computeUpgradedConfig(root, config, opts, deps);
    writeConfigAtomic(cfgPath, res.config);
    return { root: path.resolve(root), cfgPath, dryRun: false, ...res };
  });
}

export function maybeAutoEvolveRepoWithDeps(dir, deps) {
  const cfgPath = path.join(dir, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return { autoUpgraded: false, autoTighten: false };
  try {
    const cfg = readValidatedConfig(cfgPath);
    let autoUpgraded = false;
    if (cfg.autoUpgrade !== false && (cfg.engineGen ?? 1) < deps.CURRENT_ENGINE_GEN) {
      upgradeConfigWithDeps(dir, {}, deps);
      autoUpgraded = true;
    }
    return { autoUpgraded, autoTighten: cfg.autoTighten !== false };
  } catch {
    return { autoUpgraded: false, autoTighten: false };
  }
}

export function maybeAutoTightenAfterPassWithDeps(dir, res, evolveState, tightenFn) {
  if (!evolveState?.autoTighten || !res?.ok || (res.tightenHints?.length ?? 0) === 0) {
    return 0;
  }
  try {
    const out = tightenFn(dir);
    return Number(out?.changes?.length ?? 1);
  } catch {
    return 0;
  }
}
