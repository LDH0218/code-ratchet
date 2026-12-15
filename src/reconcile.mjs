import path from 'node:path';
import { reconcileLayoutBaseline } from './arch/layout.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_FN_LINES } from './rules.mjs';

const isMtsCtsPath = p => typeof p === 'string' && (p.endsWith('.mts') || p.endsWith('.cts'));
const isMtsCtsKey = key => isMtsCtsPath(String(key).split('::')[0]);
const isCleanGen17Key = (key, policy) =>
  Boolean(policy.freezeGen17Unmasked && !(policy.gen17DirtyFiles?.has(String(key).split('::')[0])));

function reconcileKeyedWatermarks(prevMap, curMap, kind, opts, changes) {
  const nextMap = {};
  for (const [key, cur] of Object.entries(curMap)) {
    const prev = prevMap[key];
    if (opts.acceptAll) {
      nextMap[key] = cur;
      if (prev !== cur) changes.push({ kind, key, from: prev ?? null, to: cur });
    } else if (prev !== undefined) {
      const capped = Math.min(prev, cur);
      nextMap[key] = capped;
      if (capped !== prev) changes.push({ kind, key, from: prev, to: capped });
    } else if (opts.freezeNewIf?.(cur, key)) {
      nextMap[key] = cur;
      changes.push({ kind, key, from: null, to: cur });
    }
  }
  for (const [key, prev] of Object.entries(prevMap)) {
    if (!(key in nextMap)) changes.push({ kind, key, from: prev, to: null });
  }
  return nextMap;
}

function collectAcceptedDeadExports(prevBase, curMap, changes, kind = 'deadExports') {
  const nextBase = {};
  for (const [file, syms] of Object.entries(curMap)) {
    const sorted = [...new Set(syms)].sort();
    if (sorted.length > 0) nextBase[file] = sorted;
    const prevSet = new Set(prevBase[file] ?? []);
    for (const s of sorted) {
      if (!prevSet.has(s)) changes.push({ kind, key: `${file}::${s}`, from: null, to: 'baseline' });
    }
  }
  return nextBase;
}

function tightenDeadExportsMap(prevBase, curMap) {
  const nextBase = {};
  for (const [file, prevSyms] of Object.entries(prevBase)) {
    const curSet = new Set(curMap[file] ?? []);
    const kept = prevSyms.filter(s => curSet.has(s)).sort();
    if (kept.length > 0) nextBase[file] = kept;
  }
  return nextBase;
}

function reconcileSymbolBaselineMap(prevBase, curMap, kind, acceptAll, changes, freezeNewFile = null) {
  const nextBase = acceptAll
    ? collectAcceptedDeadExports(prevBase, curMap, changes, kind)
    : tightenDeadExportsMap(prevBase, curMap);
  if (!acceptAll && freezeNewFile) {
    for (const [file, syms] of Object.entries(curMap)) {
      if (prevBase[file] !== undefined || !freezeNewFile(file)) continue;
      const sorted = [...new Set(syms)].sort();
      if (sorted.length === 0) continue;
      nextBase[file] = sorted;
      for (const s of sorted) changes.push({ kind, key: `${file}::${s}`, from: null, to: 'baseline' });
    }
  }
  for (const [file, prevSyms] of Object.entries(prevBase)) {
    const keptSet = new Set(nextBase[file] ?? []);
    for (const s of prevSyms) {
      if (!keptSet.has(s)) changes.push({ kind, key: `${file}::${s}`, from: 'baseline', to: null });
    }
  }
  return nextBase;
}

function reconcileDeadExportsBaseline(next, measurement, policy, changes) {
  if (!next.deadExports || next.deadExports.enabled === false) return;
  const prevBase = next.deadExports.baseline ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedDeadExports));
  const freezeNewFile = policy.mode === 'upgrade' && policy.freezeNewMtsCts ? isMtsCtsPath : null;
  const nextBase = reconcileSymbolBaselineMap(
    prevBase, measurement.currentDeadExports ?? {}, 'deadExports', acceptAll, changes, freezeNewFile
  );
  if (!acceptAll && policy.mode === 'upgrade' && policy.upgradedDeadExportsStrict) {
    for (const [file, details] of Object.entries(measurement.deadExportDetails ?? {})) {
      const locals = details.filter(d => d.localOnly).map(d => d.name);
      if (locals.length === 0) continue;
      const prevSet = new Set(prevBase[file] ?? []);
      nextBase[file] = [...new Set([...(nextBase[file] ?? []), ...locals])].sort();
      for (const s of locals) {
        if (!prevSet.has(s)) changes.push({ kind: 'deadExports', key: `${file}::${s}`, from: null, to: 'baseline' });
      }
    }
  }
  next.deadExports = { ...next.deadExports, baseline: nextBase };
}

function reconcileThinShimBaseline(next, measurement, policy, changes) {
  if (!next.thinShim || next.thinShim === 'off') return;
  const curCfg = typeof next.thinShim === 'string' ? { mode: next.thinShim, baseline: {} } : next.thinShim;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedThinShim));
  const freezeNewFile = policy.mode === 'upgrade' && policy.freezeNewMtsCts ? isMtsCtsPath : null;
  const nextBase = reconcileSymbolBaselineMap(
    curCfg.baseline ?? {}, measurement.currentThinShims ?? {}, 'thinShim', acceptAll, changes, freezeNewFile
  );
  next.thinShim = { ...curCfg, baseline: nextBase };
}

function reconcileDuplicateBaseline(next, measurement, policy, changes) {
  if (!next.duplicateCode || next.duplicateCode === 'off') return;
  const curCfg = typeof next.duplicateCode === 'string' ? { mode: next.duplicateCode, baseline: [] } : next.duplicateCode;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const prevList = curCfg.baseline ?? [];
  const curList = measurement.currentDuplicatePairs ?? [];
  const curSet = new Set(curList);
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedDuplicateCode));
  const freezeMts = policy.mode === 'upgrade' && Boolean(policy.freezeNewMtsCts);
  const nextList = acceptAll
    ? [...new Set(curList)].sort()
    : [
        ...prevList.filter(k => curSet.has(k)),
        ...(freezeMts ? curList.filter(k => k.split('<==>').some(isMtsCtsKey)) : []),
      ];
  const deduped = [...new Set(nextList)].sort();
  const prevSet = new Set(prevList);
  const nextSet = new Set(deduped);
  for (const k of deduped) {
    if (!prevSet.has(k)) changes.push({ kind: 'duplicateCode', key: k, from: null, to: 'baseline' });
  }
  for (const k of prevList) {
    if (!nextSet.has(k)) changes.push({ kind: 'duplicateCode', key: k, from: 'baseline', to: null });
  }
  next.duplicateCode = { ...curCfg, baseline: deduped };
}

function reconcilePlaceholderBaseline(next, measurement, policy, changes) {
  if (!next.placeholder || next.placeholder.enabled === false) return;
  const prevBase = next.placeholder.baseline ?? {};
  const curMap = measurement.currentPlaceholders ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedPlaceholder));
  const freezeNewIf = policy.mode === 'upgrade' && policy.freezeNewMtsCts ? (_, key) => isMtsCtsPath(key) : null;
  const nextBase = reconcileKeyedWatermarks(prevBase, curMap, 'placeholder', { acceptAll, freezeNewIf }, changes);
  next.placeholder = { ...next.placeholder, baseline: nextBase };
}

function reconcileTestIntegrityBaseline(next, measurement, policy, changes) {
  if (!next.testIntegrity || next.testIntegrity === false) return;
  const curCfg = next.testIntegrity === true ? { enabled: true, baseline: {} } : next.testIntegrity;
  if (typeof curCfg !== 'object' || curCfg.enabled === false) return;
  const prevBase = curCfg.baseline ?? {};
  const curMap = measurement.currentTestSkips ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedTestIntegrity));
  const nextBase = reconcileKeyedWatermarks(prevBase, curMap, 'testIntegrity', { acceptAll }, changes);
  next.testIntegrity = { ...curCfg, baseline: nextBase };
}

function reconcileFragmentationBaseline(next, measurement, policy, changes) {
  if (!next.fragmentation || next.fragmentation === 'off') return;
  const curCfg = typeof next.fragmentation === 'string' ? { mode: next.fragmentation, baseline: {} } : next.fragmentation;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const prevBase = curCfg.baseline ?? {};
  const curMap = measurement.currentSignatureBloat ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedFragmentation));
  const freezeMts = policy.mode === 'upgrade' && Boolean(policy.freezeNewMtsCts);
  const freezeGen17 = policy.mode === 'upgrade' && Boolean(policy.freezeGen17Unmasked);
  const freezeNewIf = (freezeMts || freezeGen17)
    ? (_, key) => (freezeMts && isMtsCtsKey(key)) || (freezeGen17 && isCleanGen17Key(key, policy))
    : null;
  const nextBase = reconcileKeyedWatermarks(prevBase, curMap, 'fragmentation', { acceptAll, freezeNewIf }, changes);
  next.fragmentation = { ...curCfg, baseline: nextBase };
}

function reconcileHardcodingBaseline(next, measurement, policy, changes) {
  if (!next.hardcoding || next.hardcoding === 'off') return;
  const curCfg = typeof next.hardcoding === 'string'
    ? { mode: next.hardcoding, baseline: { files: {}, spread: {} } }
    : next.hardcoding;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedHardcoding));
  const freezeNewIf = policy.mode === 'upgrade' && policy.freezeNewMtsCts ? (_, key) => isMtsCtsPath(key) : null;
  const nextFiles = reconcileKeyedWatermarks(
    curCfg.baseline?.files ?? {}, measurement.currentHardcodingFiles ?? {}, 'hardcoding', { acceptAll, freezeNewIf }, changes
  );
  const nextSpread = reconcileKeyedWatermarks(
    curCfg.baseline?.spread ?? {}, measurement.currentHardcodingSpread ?? {}, 'hardcodingSpread', { acceptAll }, changes
  );
  next.hardcoding = { ...curCfg, baseline: { files: nextFiles, spread: nextSpread } };
}

function reconcileSyncIoBaseline(next, measurement, policy, changes) {
  if (!next.syncIo || next.syncIo === 'off') return;
  const curCfg = next.syncIo === true
    ? { mode: 'error', baseline: {} }
    : typeof next.syncIo === 'string' ? { mode: next.syncIo, baseline: {} } : next.syncIo;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedSyncIo));
  const freezeNewIf = policy.mode === 'upgrade' && policy.freezeNewMtsCts ? (_, key) => isMtsCtsPath(key) : null;
  const nextBase = reconcileKeyedWatermarks(
    curCfg.baseline ?? {}, measurement.currentSyncIo ?? {}, 'syncIo', { acceptAll, freezeNewIf }, changes
  );
  next.syncIo = { ...curCfg, baseline: nextBase };
}

function reconcileNoUndefBaseline(next, measurement, policy, changes) {
  if (!next.noUndef || next.noUndef === 'off') return;
  const curCfg = next.noUndef === true
    ? { mode: 'auto', baseline: {} }
    : typeof next.noUndef === 'string' ? { mode: next.noUndef, baseline: {} } : next.noUndef;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const skipped = Boolean(measurement.noUndefSkippedReason);
  const isPartial = Boolean(measurement.noUndefPartial || measurement.isPartial || measurement.filterRelSet || policy.isPartial);
  const wasPending = Boolean(curCfg.baselinePending);
  if (skipped || (wasPending && isPartial)) {
    if (skipped && policy.mode === 'upgrade' && Boolean(policy.addedNoUndef) && !wasPending) {
      next.noUndef = { ...curCfg, baselinePending: true };
      changes.push({ kind: 'noUndef', key: '<pending>', from: null, to: 'pending' });
    }
    return;
  }
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedNoUndef)) || wasPending;
  const nextBase = reconcileKeyedWatermarks(
    curCfg.baseline ?? {}, measurement.currentNoUndef ?? {}, 'noUndef', { acceptAll }, changes
  );
  const nextSection = { ...curCfg, baseline: nextBase };
  if (wasPending) {
    delete nextSection.baselinePending;
    changes.push({ kind: 'noUndef', key: '<pending>', from: 'pending', to: 'frozen' });
  }
  next.noUndef = nextSection;
}

function reconcileDocSyncBaseline(next, measurement, policy, changes) {
  if (!next.docSync || next.docSync === 'off') return;
  const curCfg = next.docSync === true
    ? { mode: 'error', baseline: { paths: {}, scripts: {}, handoff: {} } }
    : typeof next.docSync === 'string'
      ? { mode: next.docSync, baseline: { paths: {}, scripts: {}, handoff: {} } }
      : next.docSync;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedDocSync));
  const nextPaths = reconcileKeyedWatermarks(
    curCfg.baseline?.paths ?? {}, measurement.currentDocPaths ?? {}, 'docSyncPaths', { acceptAll }, changes
  );
  const nextScripts = reconcileKeyedWatermarks(
    curCfg.baseline?.scripts ?? {}, measurement.currentDocScripts ?? {}, 'docSyncScripts', { acceptAll }, changes
  );
  const nextHandoff = reconcileKeyedWatermarks(
    curCfg.baseline?.handoff ?? {}, measurement.currentDocHandoffs ?? {}, 'docSyncHandoff', { acceptAll }, changes
  );
  next.docSync = { ...curCfg, baseline: { paths: nextPaths, scripts: nextScripts, handoff: nextHandoff } };
}

function reconcileBoundariesBaseline(next, measurement, policy, changes) {
  if (!next.boundaries || next.boundaries === 'off') return;
  const curCfg = typeof next.boundaries === 'string'
    ? { mode: next.boundaries, noCycles: true, baseline: { edges: {}, cycles: [] } }
    : next.boundaries;
  if (typeof curCfg !== 'object' || curCfg.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedBoundaries));
  const nextEdges = reconcileSymbolBaselineMap(
    curCfg.baseline?.edges ?? {}, measurement.currentBoundaryEdges ?? {}, 'boundaries', acceptAll, changes
  );
  const prevCycles = curCfg.baseline?.cycles ?? [];
  let nextCycles = prevCycles;
  if (!measurement.cyclesSkipped) {
    const curCycles = measurement.currentBoundaryCycles ?? [];
    const curCycleSet = new Set(curCycles);
    nextCycles = acceptAll
      ? [...new Set(curCycles)].sort()
      : [...new Set(prevCycles.filter(c => curCycleSet.has(c)))].sort();
    const prevSet = new Set(prevCycles);
    const nextSet = new Set(nextCycles);
    for (const c of nextCycles) {
      if (!prevSet.has(c)) changes.push({ kind: 'boundariesCycle', ruleId: 'boundaries', key: c, from: null, to: 'baseline' });
    }
    for (const c of prevCycles) {
      if (!nextSet.has(c)) changes.push({ kind: 'boundariesCycle', ruleId: 'boundaries', key: c, from: 'baseline', to: null });
    }
  }
  next.boundaries = { ...curCfg, baseline: { edges: nextEdges, cycles: nextCycles } };
}

function buildFnSizeReconcileOpts(isUpdate, isUpgrade, policy) {
  const freezeMts = isUpgrade && Boolean(policy.freezeNewMtsCts);
  const lowered = isUpgrade && Boolean(policy.loweredFnDefaultCap);
  const freezeGen17 = isUpgrade && Boolean(policy.freezeGen17Unmasked);
  const prevCapForKey = key => {
    const ext = path.extname(String(key).split('::')[0]).toLowerCase();
    return policy.oldFnTierCaps?.[ext] ?? policy.oldFnDefaultCap ?? 0;
  };
  return {
    acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedFnSize) || Boolean(policy.allowSizeRaise))),
    freezeNewIf: (lowered || freezeMts || freezeGen17)
      ? (lines, key) =>
          (lowered && lines <= prevCapForKey(key)) ||
          (freezeMts && isMtsCtsKey(key)) ||
          (freezeGen17 && isCleanGen17Key(key, policy))
      : null,
  };
}

function reconcilePatternBudgets(next, measurement, isUpdate, isUpgrade, policy, changes) {
  for (let i = 0; i < (next.patterns ?? []).length; i++) {
    const rule = next.patterns[i];
    const isNewRule = isUpgrade && Boolean(policy.newlyAddedRuleIds?.has(rule.id));
    const prevBudget = rule.budget ?? {};
    const counts = measurement.patternResults?.[i]?.counts ?? {};
    const nextBudget = {};

    for (const [file, count] of Object.entries(counts)) {
      const prev = prevBudget[file];
      if (isUpdate) {
        if (count > 0) nextBudget[file] = count;
        if ((prev ?? 0) !== count) {
          changes.push({ kind: 'pattern', ruleId: rule.id, key: file, from: prev ?? 0, to: count });
        }
      } else if (isNewRule || (isUpgrade && policy.freezeNewMtsCts && prev === undefined && isMtsCtsPath(file))) {
        if (count > 0) {
          nextBudget[file] = count;
          changes.push({ kind: 'pattern', ruleId: rule.id, key: file, from: null, to: count });
        }
      } else if (prev !== undefined) {
        const capped = Math.min(prev, count);
        if (capped > 0) nextBudget[file] = capped;
        if (capped !== prev) {
          changes.push({ kind: 'pattern', ruleId: rule.id, key: file, from: prev, to: capped });
        }
      }
    }
    if (!isNewRule) {
      for (const [file, prev] of Object.entries(prevBudget)) {
        if (!(file in nextBudget)) {
          changes.push({ kind: 'pattern', ruleId: rule.id, key: file, from: prev, to: 0 });
        }
      }
    }
    rule.budget = nextBudget;
  }
}

export function reconcileBudgets(config, measurement, policy, directiveBudget) {
  if (!policy || !['tighten', 'update', 'upgrade'].includes(policy.mode)) {
    throw makeContractError('INVALID_ARGUMENT', `Unsupported reconcile policy mode: ${policy?.mode}`);
  }
  const next = structuredClone(config);
  const changes = [];
  const isUpdate = policy.mode === 'update';
  const isUpgrade = policy.mode === 'upgrade';

  const prevFileMax = next.fileSize?.maxLines ?? {};
  const freezeMts = isUpgrade && Boolean(policy.freezeNewMtsCts);
  const addedTiers = isUpgrade && Boolean(policy.addedTierMaxLines);
  const nextFileMax = reconcileKeyedWatermarks(prevFileMax, measurement.currentMaxLines ?? {}, 'fileSize', {
    acceptAll: isUpdate || (isUpgrade && Boolean(policy.allowSizeRaise)),
    freezeNewIf: (addedTiers || freezeMts)
      ? (lines, key) => (addedTiers && lines <= policy.oldDefaultCap) || (freezeMts && isMtsCtsPath(key))
      : null,
  }, changes);
  next.fileSize = { ...(next.fileSize ?? {}), maxLines: nextFileMax };

  if (next.functionSize?.enabled !== false) {
    const nextFnMax = reconcileKeyedWatermarks(
      next.functionSize?.maxLines ?? {}, measurement.currentMaxFnLines ?? {}, 'functionSize',
      buildFnSizeReconcileOpts(isUpdate, isUpgrade, policy), changes
    );
    next.functionSize = {
      enabled: true, defaultMaxLines: next.functionSize?.defaultMaxLines ?? DEFAULT_MAX_FN_LINES,
      ...(next.functionSize ?? {}), maxLines: nextFnMax,
    };
  }

  if (next.complexity && next.complexity.enabled !== false) {
    const freezeGen17 = isUpgrade && Boolean(policy.freezeGen17Unmasked);
    const nextComp = reconcileKeyedWatermarks(next.complexity.maxScores ?? {}, measurement.currentMaxComplexity ?? {}, 'complexity', {
      acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedComplexity) || Boolean(policy.allowSizeRaise))),
      freezeNewIf: (freezeMts || freezeGen17)
        ? (_, key) => (freezeMts && isMtsCtsKey(key)) || (freezeGen17 && isCleanGen17Key(key, policy))
        : null,
    }, changes);
    next.complexity = {
      enabled: true, defaultMaxScore: next.complexity.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY,
      ...next.complexity, maxScores: nextComp,
    };
  }

  reconcilePatternBudgets(next, measurement, isUpdate, isUpgrade, policy, changes);
  reconcileDeadExportsBaseline(next, measurement, policy, changes);
  reconcileThinShimBaseline(next, measurement, policy, changes);
  reconcilePlaceholderBaseline(next, measurement, policy, changes);
  reconcileTestIntegrityBaseline(next, measurement, policy, changes);
  reconcileDuplicateBaseline(next, measurement, policy, changes);
  reconcileFragmentationBaseline(next, measurement, policy, changes);
  reconcileHardcodingBaseline(next, measurement, policy, changes);
  reconcileSyncIoBaseline(next, measurement, policy, changes);
  reconcileNoUndefBaseline(next, measurement, policy, changes);
  reconcileDocSyncBaseline(next, measurement, policy, changes);
  reconcileBoundariesBaseline(next, measurement, policy, changes);
  reconcileLayoutBaseline(next, measurement, policy, changes);

  if (isUpdate) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
    else delete next.directiveBudget;
  } else if (isUpgrade && policy.refreshDirectiveBudget && !next.directiveBudget) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
  }

  return { config: next, changes };
}
