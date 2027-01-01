import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './guards/doc-sync.mjs';
import { DEFAULT_COMMIT_MAX_LINES } from './profiles.mjs';
import { reconcileBudgets } from './reconcile.mjs';
import {
  DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES, DEFAULT_TIER_MAX_LINES,
} from './rules.mjs';
import { measureDirectiveBudget, syncApprovedConfigOnAutoUpgrade } from './surgery.mjs';

const MISSING_GUARD_SECTIONS = [
  ['deadExports', 'addedDeadExports', cfg => !cfg.deadExports],
  ['thinShim', 'addedThinShim', cfg => cfg.thinShim === undefined],
  ['placeholder', 'addedPlaceholder', cfg => !cfg.placeholder],
  ['testIntegrity', 'addedTestIntegrity', cfg => cfg.testIntegrity === undefined],
  ['duplicateCode', 'addedDuplicateCode', cfg => cfg.duplicateCode === undefined],
  ['fragmentation', 'addedFragmentation', cfg => cfg.fragmentation === undefined],
  ['hardcoding', 'addedHardcoding', cfg => cfg.hardcoding === undefined],
  ['commit', null, cfg => cfg.commit === undefined],
  ['syncIo', 'addedSyncIo', cfg => cfg.syncIo === undefined],
  ['noUndef', 'addedNoUndef', cfg => cfg.noUndef === undefined],
  ['docSync', 'addedDocSync', cfg => cfg.docSync === undefined],
];

function fillMissingGuardSections(config, detected, upgradedFields) {
  const flags = {};
  for (const [key, flagName, isMissing] of MISSING_GUARD_SECTIONS) {
    const shouldAdd = Boolean(detected[key] && isMissing(config));
    if (shouldAdd) {
      config[key] = structuredClone(detected[key]);
      upgradedFields.push(key);
    }
    if (flagName) flags[flagName] = shouldAdd;
  }
  return flags;
}

function alignCapToDefault(section, key, defaultVal, upgradedFields, label, zeroDisables = false) {
  if (!section || typeof section !== 'object') return false;
  const cur = section[key];
  if (zeroDisables && cur === 0) return false;
  if (cur === defaultVal) return false;
  if (typeof cur === 'number' && cur > defaultVal) return false;
  section[key] = defaultVal;
  upgradedFields.push(label);
  return true;
}

function alignTierMapToDefaults(section, tierKey, officialTiers, fallbackTiers, upgradedFields, label) {
  if (!section || typeof section !== 'object') return;
  if (!section[tierKey] || typeof section[tierKey] !== 'object') {
    section[tierKey] = structuredClone(fallbackTiers);
    upgradedFields.push(label);
    return;
  }
  let changed = false;
  for (const [ext, val] of Object.entries(section[tierKey])) {
    if (!Object.hasOwn(officialTiers, ext)) continue;
    const target = officialTiers[ext];
    if (typeof val === 'number' && val < target) {
      section[tierKey][ext] = target;
      changed = true;
    }
  }
  if (changed) upgradedFields.push(label);
}

function refreshToCurrentGeneration(config, detected, deps, upgradedFields) {
  const prevEngineGen = config.engineGen ?? 1;
  const isOutdated = prevEngineGen < deps.CURRENT_ENGINE_GEN;
  if (isOutdated) {
    config.engineGen = deps.CURRENT_ENGINE_GEN;
    upgradedFields.push('engineGen');
  }

  const prevFileSize = config.fileSize ?? {};
  const addedTierMaxLines = !prevFileSize.tierMaxLines;
  const oldDefaultCap = prevFileSize.defaultMaxLines ?? deps.DEFAULT_MAX_LINES;
  if (!config.fileSize) {
    config.fileSize = structuredClone(detected.fileSize);
    upgradedFields.push('fileSize');
  } else if (isOutdated) {
    alignCapToDefault(config.fileSize, 'defaultMaxLines', deps.DEFAULT_MAX_LINES, upgradedFields, 'fileSize.defaultMaxLines');
    alignTierMapToDefaults(
      config.fileSize, 'tierMaxLines', DEFAULT_TIER_MAX_LINES,
      detected.fileSize.tierMaxLines, upgradedFields, 'fileSize.tierMaxLines'
    );
  }

  const addedFnSize = !config.functionSize;
  if (addedFnSize) {
    config.functionSize = {
      enabled: true,
      defaultMaxLines: deps.DEFAULT_MAX_FN_LINES,
      tierMaxLines: structuredClone(detected.functionSize?.tierMaxLines ?? DEFAULT_TIER_MAX_FN_LINES),
      maxLines: {},
    };
    upgradedFields.push('functionSize');
  } else if (isOutdated && config.functionSize.enabled !== false) {
    alignCapToDefault(
      config.functionSize, 'defaultMaxLines', deps.DEFAULT_MAX_FN_LINES,
      upgradedFields, 'functionSize.defaultMaxLines'
    );
    alignTierMapToDefaults(
      config.functionSize, 'tierMaxLines', DEFAULT_TIER_MAX_FN_LINES,
      detected.functionSize?.tierMaxLines ?? DEFAULT_TIER_MAX_FN_LINES,
      upgradedFields, 'functionSize.tierMaxLines'
    );
  }

  const addedComplexity = !config.complexity;
  if (addedComplexity) {
    config.complexity = {
      enabled: true,
      defaultMaxScore: deps.DEFAULT_MAX_COMPLEXITY,
      tierMaxScores: structuredClone(detected.complexity?.tierMaxScores ?? DEFAULT_TIER_MAX_COMPLEXITY),
      maxScores: {},
    };
    upgradedFields.push('complexity');
  } else if (isOutdated && config.complexity.enabled !== false) {
    alignCapToDefault(
      config.complexity, 'defaultMaxScore', deps.DEFAULT_MAX_COMPLEXITY,
      upgradedFields, 'complexity.defaultMaxScore'
    );
    alignTierMapToDefaults(
      config.complexity, 'tierMaxScores', DEFAULT_TIER_MAX_COMPLEXITY,
      detected.complexity?.tierMaxScores ?? DEFAULT_TIER_MAX_COMPLEXITY,
      upgradedFields, 'complexity.tierMaxScores'
    );
  }

  const guardFlags = fillMissingGuardSections(config, detected, upgradedFields);

  if (isOutdated) {
    if (config.commit && typeof config.commit === 'object' && config.commit.mode !== 'off') {
      alignCapToDefault(config.commit, 'maxLines', DEFAULT_COMMIT_MAX_LINES, upgradedFields, 'commit.maxLines');
    }
    if (config.docSync && typeof config.docSync === 'object' && config.docSync.mode !== 'off') {
      alignCapToDefault(
        config.docSync, 'maxAgentDocLines', DEFAULT_MAX_AGENT_DOC_LINES,
        upgradedFields, 'docSync.maxAgentDocLines', true
      );
    }
  }

  return {
    prevEngineGen,
    addedTierMaxLines,
    oldDefaultCap,
    addedFnSize,
    addedComplexity,
    ...guardFlags,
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

  const flags = refreshToCurrentGeneration(config, detected, deps, upgradedFields);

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
  const { config: nextConfig, changes } = reconcileBudgets(
    config,
    m,
    {
      mode: 'upgrade',
      allowSizeRaise,
      addedTierMaxLines: flags.addedTierMaxLines,
      oldDefaultCap: flags.oldDefaultCap,
      addedFnSize: flags.addedFnSize,
      addedComplexity: flags.addedComplexity,
      addedDeadExports: flags.addedDeadExports,
      addedThinShim: flags.addedThinShim,
      addedPlaceholder: flags.addedPlaceholder,
      addedTestIntegrity: flags.addedTestIntegrity,
      addedDuplicateCode: flags.addedDuplicateCode,
      addedFragmentation: flags.addedFragmentation,
      addedHardcoding: flags.addedHardcoding,
      addedSyncIo: flags.addedSyncIo,
      addedNoUndef: flags.addedNoUndef,
      addedDocSync: flags.addedDocSync,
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
