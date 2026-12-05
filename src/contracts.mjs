import { DEFAULT_MAX_COMPLEXITY } from './complexity.mjs';
import { scanCommentSlicesByLine } from './lexer.mjs';
import { DEFAULT_MAX_FN_LINES } from './rules.mjs';

export function makeContractError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function assertPlainObject(val, label) {
  if (!isPlainObject(val)) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a plain object`);
  }
}

function assertPositiveInt(val, label) {
  if (!Number.isInteger(val) || val <= 0) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a positive integer`);
  }
}

function assertNonNegInt(val, label) {
  if (!Number.isInteger(val) || val < 0) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a non-negative integer`);
  }
}

function assertNonEmptyString(val, label) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a non-empty string`);
  }
}

function assertStringArray(val, label, { nonEmpty = false } = {}) {
  if (!Array.isArray(val)) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be an array of strings`);
  }
  if (nonEmpty && val.length === 0) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a non-empty array`);
  }
  for (let i = 0; i < val.length; i++) {
    assertNonEmptyString(val[i], `${label}[${i}]`);
  }
}

function assertOptionalBool(val, label) {
  if (val !== undefined && typeof val !== 'boolean') {
    throw makeContractError('VALIDATION_ERROR', `${label} must be a boolean`);
  }
}

function assertModeEnum(val, label, validModes) {
  if (!validModes.includes(val)) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be ${validModes.map(m => `'${m}'`).join(', ')}`);
  }
}

function assertStringListMap(val, label) {
  assertPlainObject(val, label);
  for (const [k, list] of Object.entries(val)) assertStringArray(list, `${label}["${k}"]`);
}

function assertIntMap(val, label, allowZero) {
  assertPlainObject(val, label);
  for (const [k, v] of Object.entries(val)) {
    if (allowZero) assertNonNegInt(v, `${label}["${k}"]`);
    else assertPositiveInt(v, `${label}["${k}"]`);
  }
}

function validateFileSizeSection(fileSize, prefix) {
  assertPlainObject(fileSize, `${prefix}.fileSize`);
  if (fileSize.defaultMaxLines !== undefined) {
    assertPositiveInt(fileSize.defaultMaxLines, `${prefix}.fileSize.defaultMaxLines`);
  }
  if (fileSize.tierMaxLines !== undefined) {
    assertIntMap(fileSize.tierMaxLines, `${prefix}.fileSize.tierMaxLines`, false);
  }
  if (fileSize.maxLines !== undefined) {
    assertIntMap(fileSize.maxLines, `${prefix}.fileSize.maxLines`, false);
  }
  if (fileSize.roots !== undefined) assertStringArray(fileSize.roots, `${prefix}.fileSize.roots`, { nonEmpty: true });
  if (fileSize.extensions !== undefined) assertStringArray(fileSize.extensions, `${prefix}.fileSize.extensions`);
  if (fileSize.exclude !== undefined) assertStringArray(fileSize.exclude, `${prefix}.fileSize.exclude`);
}

function validatePatternRule(rule, idx, prefix) {
  const label = `${prefix}.patterns[${idx}]`;
  assertPlainObject(rule, label);
  assertNonEmptyString(rule.id, `${label}.id`);
  assertNonEmptyString(rule.pattern, `${label}.pattern`);
  if (rule.flags !== undefined && typeof rule.flags !== 'string') {
    throw makeContractError('VALIDATION_ERROR', `${label}.flags must be a string`);
  }
  try {
    new RegExp(rule.pattern, rule.flags ?? 'g');
  } catch (err) {
    throw makeContractError('VALIDATION_ERROR', `${label}.pattern is invalid RegExp: ${err.message}`);
  }
  if (rule.stopAtPattern !== undefined) {
    assertNonEmptyString(rule.stopAtPattern, `${label}.stopAtPattern`);
    try {
      new RegExp(rule.stopAtPattern);
    } catch (err) {
      throw makeContractError('VALIDATION_ERROR', `${label}.stopAtPattern is invalid RegExp: ${err.message}`);
    }
  }
  if (rule.budget !== undefined) assertIntMap(rule.budget, `${label}.budget`, true);
  if (rule.roots !== undefined) assertStringArray(rule.roots, `${label}.roots`, { nonEmpty: true });
  if (rule.extensions !== undefined) assertStringArray(rule.extensions, `${label}.extensions`);
  if (rule.exclude !== undefined) assertStringArray(rule.exclude, `${label}.exclude`);
}

function validateExtraChecks(extraChecks, prefix) {
  if (!Array.isArray(extraChecks)) {
    throw makeContractError('VALIDATION_ERROR', `${prefix}.extraChecks must be an array`);
  }
  for (let i = 0; i < extraChecks.length; i++) {
    const item = extraChecks[i];
    const label = `${prefix}.extraChecks[${i}]`;
    assertPlainObject(item, label);
    assertNonEmptyString(item.command, `${label}.command`);
    if (item.name !== undefined) assertNonEmptyString(item.name, `${label}.name`);
    if (item.timeoutSec !== undefined) assertPositiveInt(item.timeoutSec, `${label}.timeoutSec`);
    if (item.extensions !== undefined) assertStringArray(item.extensions, `${label}.extensions`);
    assertOptionalBool(item.onHook, `${label}.onHook`);
  }
}

const DIRECTIVE_INT_KEYS = ['maxLines', 'maxFnCap', 'fnCount', 'maxComplexityCap', 'complexityCount', 'inlineIgnores'];

function validateDirectiveBudget(directiveBudget, prefix) {
  assertPlainObject(directiveBudget, `${prefix}.directiveBudget`);
  for (const [file, entry] of Object.entries(directiveBudget)) {
    const label = `${prefix}.directiveBudget["${file}"]`;
    assertPlainObject(entry, label);
    assertOptionalBool(entry.ignoreFile, `${label}.ignoreFile`);
    for (const k of DIRECTIVE_INT_KEYS) {
      if (entry[k] !== undefined) assertPositiveInt(entry[k], `${label}.${k}`);
    }
  }
}

function validateDeadExportsSection(deadExports, prefix) {
  const label = `${prefix}.deadExports`;
  assertPlainObject(deadExports, label);
  assertOptionalBool(deadExports.enabled, `${label}.enabled`);
  if (deadExports.mode !== undefined) assertModeEnum(deadExports.mode, `${label}.mode`, ['dead-only', 'strict']);
  if (deadExports.roots !== undefined) assertStringArray(deadExports.roots, `${label}.roots`, { nonEmpty: true });
  if (deadExports.exclude !== undefined) assertStringArray(deadExports.exclude, `${label}.exclude`);
  if (deadExports.ignore !== undefined) assertStringArray(deadExports.ignore, `${label}.ignore`);
  if (deadExports.baseline !== undefined) assertStringListMap(deadExports.baseline, `${label}.baseline`);
}

function validateTauriIpcSection(tauriIpc, prefix) {
  const label = `${prefix}.tauriIpc`;
  assertPlainObject(tauriIpc, label);
  for (const k of ['rustEntry', 'contractsFile', 'srcRoot']) {
    if (tauriIpc[k] !== undefined) assertNonEmptyString(tauriIpc[k], `${label}.${k}`);
  }
}

function validateThinShimSection(thinShim, prefix) {
  const label = `${prefix}.thinShim`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof thinShim === 'string') return assertModeEnum(thinShim, label, validModes);
  assertPlainObject(thinShim, label);
  if (thinShim.mode !== undefined) assertModeEnum(thinShim.mode, `${label}.mode`, validModes);
  if (thinShim.exclude !== undefined) assertStringArray(thinShim.exclude, `${label}.exclude`);
  if (thinShim.ignore !== undefined) assertStringArray(thinShim.ignore, `${label}.ignore`);
  if (thinShim.baseline !== undefined) assertStringListMap(thinShim.baseline, `${label}.baseline`);
}

function validatePlaceholderSection(placeholder, prefix) {
  const label = `${prefix}.placeholder`;
  assertPlainObject(placeholder, label);
  assertOptionalBool(placeholder.enabled, `${label}.enabled`);
  if (placeholder.exclude !== undefined) assertStringArray(placeholder.exclude, `${label}.exclude`);
  if (placeholder.baseline !== undefined) assertIntMap(placeholder.baseline, `${label}.baseline`, true);
}

function validateDuplicateCodeSection(dup, prefix) {
  const label = `${prefix}.duplicateCode`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof dup === 'string') return assertModeEnum(dup, label, validModes);
  assertPlainObject(dup, label);
  if (dup.mode !== undefined) assertModeEnum(dup.mode, `${label}.mode`, validModes);
  if (dup.minLines !== undefined) assertPositiveInt(dup.minLines, `${label}.minLines`);
  if (dup.minTokens !== undefined) assertPositiveInt(dup.minTokens, `${label}.minTokens`);
  if (dup.exclude !== undefined) assertStringArray(dup.exclude, `${label}.exclude`);
  if (dup.baseline !== undefined) assertStringArray(dup.baseline, `${label}.baseline`);
}

function validateFunctionSizeSection(fnSize, prefix) {
  const label = `${prefix}.functionSize`;
  assertPlainObject(fnSize, label);
  assertOptionalBool(fnSize.enabled, `${label}.enabled`);
  if (fnSize.defaultMaxLines !== undefined) assertPositiveInt(fnSize.defaultMaxLines, `${label}.defaultMaxLines`);
  if (fnSize.tierMaxLines !== undefined) assertIntMap(fnSize.tierMaxLines, `${label}.tierMaxLines`, false);
  if (fnSize.maxLines !== undefined) assertIntMap(fnSize.maxLines, `${label}.maxLines`, false);
}

function validateComplexitySection(comp, prefix) {
  const label = `${prefix}.complexity`;
  assertPlainObject(comp, label);
  assertOptionalBool(comp.enabled, `${label}.enabled`);
  if (comp.defaultMaxScore !== undefined) assertPositiveInt(comp.defaultMaxScore, `${label}.defaultMaxScore`);
  if (comp.tierMaxScores !== undefined) assertIntMap(comp.tierMaxScores, `${label}.tierMaxScores`, false);
  if (comp.maxScores !== undefined) assertIntMap(comp.maxScores, `${label}.maxScores`, false);
}

export function parseRatchetConfig(raw, sourceLabel = '.ratchet.json') {
  assertPlainObject(raw, sourceLabel);
  if (raw.version !== undefined) assertPositiveInt(raw.version, `${sourceLabel}.version`);
  if (raw.engineGen !== undefined) assertPositiveInt(raw.engineGen, `${sourceLabel}.engineGen`);
  for (const boolKey of ['autoUpgrade', 'autoTighten', 'nestedButton']) {
    if (raw[boolKey] !== undefined && typeof raw[boolKey] !== 'boolean') {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.${boolKey} must be a boolean`);
    }
  }
  if (raw.roots !== undefined) assertStringArray(raw.roots, `${sourceLabel}.roots`, { nonEmpty: true });
  if (raw.extensions !== undefined) assertStringArray(raw.extensions, `${sourceLabel}.extensions`);
  if (raw.ignore !== undefined) assertStringArray(raw.ignore, `${sourceLabel}.ignore`);
  if (raw.protectedPaths !== undefined) assertStringArray(raw.protectedPaths, `${sourceLabel}.protectedPaths`);

  if (raw.antiGaming !== undefined) {
    assertPlainObject(raw.antiGaming, `${sourceLabel}.antiGaming`);
    assertOptionalBool(raw.antiGaming.enabled, `${sourceLabel}.antiGaming.enabled`);
  }

  if (raw.patterns !== undefined) {
    if (!Array.isArray(raw.patterns)) {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.patterns must be an array`);
    }
    for (let i = 0; i < raw.patterns.length; i++) {
      validatePatternRule(raw.patterns[i], i, sourceLabel);
    }
  }

  for (const [key, validator] of [
    ['fileSize', validateFileSizeSection],
    ['functionSize', validateFunctionSizeSection],
    ['complexity', validateComplexitySection],
    ['extraChecks', validateExtraChecks],
    ['tauriIpc', validateTauriIpcSection],
    ['deadExports', validateDeadExportsSection],
    ['thinShim', validateThinShimSection],
    ['placeholder', validatePlaceholderSection],
    ['duplicateCode', validateDuplicateCodeSection],
    ['directiveBudget', validateDirectiveBudget],
  ]) {
    if (raw[key] !== undefined) validator(raw[key], sourceLabel);
  }

  return raw;
}

export function parseFileDirectives(content) {
  const empty = {
    ignoreFile: false,
    maxLines: null,
    maxFnLines: [],
    maxFnCapByLine: new Map(),
    maxComplexity: [],
    maxComplexityByLine: new Map(),
    inlineIgnoresByLine: new Map(),
    inlineIgnores: 0,
    total: 0,
  };
  if (!content || !content.includes('ratchet-')) return empty;

  const lines = content.split('\n');
  const commentsByLine = scanCommentSlicesByLine(lines);

  let ignoreFile = false;
  let maxLines = null;
  const maxFnLines = [];
  const maxFnCapByLine = new Map();
  const maxComplexity = [];
  const maxComplexityByLine = new Map();
  const inlineIgnoresByLine = new Map();
  let inlineIgnores = 0;

  for (let i = 0; i < commentsByLine.length; i++) {
    const comment = commentsByLine[i];
    if (!comment || !comment.includes('ratchet-')) continue;
    const lineNum = i + 1;

    if (lineNum <= 10) {
      if (/\bratchet-ignore-file\b/.test(comment)) ignoreFile = true;
      const mFile = comment.match(/\bratchet-max-lines:\s*(\d+)/);
      if (mFile) {
        const n = Number(mFile[1]);
        if (n > 0) maxLines = Math.max(maxLines ?? 0, n);
      }
    }

    for (const mFn of comment.matchAll(/\bratchet-max-fn-lines:\s*(\d+)/g)) {
      const n = Number(mFn[1]);
      if (n > 0) {
        maxFnLines.push({ line: lineNum, value: n });
        maxFnCapByLine.set(lineNum, Math.max(maxFnCapByLine.get(lineNum) ?? 0, n));
      }
    }

    for (const mComp of comment.matchAll(/\bratchet-max-complexity:\s*(\d+)/g)) {
      const n = Number(mComp[1]);
      if (n > 0) {
        maxComplexity.push({ line: lineNum, value: n });
        maxComplexityByLine.set(lineNum, Math.max(maxComplexityByLine.get(lineNum) ?? 0, n));
      }
    }

    for (const mIgn of comment.matchAll(/\bratchet-ignore(?!-file)(?::([A-Za-z0-9_-]+))?\b/g)) {
      inlineIgnores++;
      const ruleId = mIgn[1] ?? null;
      const cur = inlineIgnoresByLine.get(lineNum);
      if (ruleId === null) {
        inlineIgnoresByLine.set(lineNum, 'all');
      } else if (cur !== 'all') {
        const set = cur instanceof Set ? cur : new Set();
        set.add(ruleId);
        inlineIgnoresByLine.set(lineNum, set);
      }
    }
  }

  const total =
    (ignoreFile ? 1 : 0) +
    (maxLines !== null ? 1 : 0) +
    maxFnLines.length +
    maxComplexity.length +
    inlineIgnores;
  return {
    ignoreFile,
    maxLines,
    maxFnLines,
    maxFnCapByLine,
    maxComplexity,
    maxComplexityByLine,
    inlineIgnoresByLine,
    inlineIgnores,
    total,
  };
}

export function isLineIgnoredByDirective(directives, lineNumber, ruleId) {
  const entry = directives?.inlineIgnoresByLine?.get(lineNumber);
  if (!entry) return false;
  if (entry === 'all') return true;
  return Boolean(ruleId && entry.has(ruleId));
}

export function getFnDirectiveCap(directives, fnStartLine) {
  if (!directives?.maxFnCapByLine?.size) return null;
  const same = directives.maxFnCapByLine.get(fnStartLine) ?? 0;
  const prev = directives.maxFnCapByLine.get(fnStartLine - 1) ?? 0;
  const cap = Math.max(same, prev);
  return cap > 0 ? cap : null;
}

export function getFnComplexityCap(directives, fnStartLine) {
  if (!directives?.maxComplexityByLine?.size) return null;
  const same = directives.maxComplexityByLine.get(fnStartLine) ?? 0;
  const prev = directives.maxComplexityByLine.get(fnStartLine - 1) ?? 0;
  const cap = Math.max(same, prev);
  return cap > 0 ? cap : null;
}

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
    } else if (opts.freezeNewIf?.(cur)) {
      nextMap[key] = cur;
      changes.push({ kind, key, from: null, to: cur });
    }
  }
  for (const [key, prev] of Object.entries(prevMap)) {
    if (!(key in nextMap)) changes.push({ kind, key, from: prev, to: null });
  }
  return nextMap;
}

function reconcileSymbolBaselineMap(prevBase, curMap, kind, acceptAll, changes) {
  const nextBase = acceptAll
    ? collectAcceptedDeadExports(prevBase, curMap, changes, kind)
    : tightenDeadExportsMap(prevBase, curMap);
  for (const [file, prevSyms] of Object.entries(prevBase)) {
    const keptSet = new Set(nextBase[file] ?? []);
    for (const s of prevSyms) {
      if (!keptSet.has(s)) changes.push({ kind, key: `${file}::${s}`, from: 'baseline', to: null });
    }
  }
  return nextBase;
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

function reconcileDeadExportsBaseline(next, measurement, policy, changes) {
  if (!next.deadExports || next.deadExports.enabled === false) return;
  const prevBase = next.deadExports.baseline ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedDeadExports));
  const nextBase = reconcileSymbolBaselineMap(
    prevBase, measurement.currentDeadExports ?? {}, 'deadExports', acceptAll, changes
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
  if (!next.thinShim || typeof next.thinShim !== 'object' || next.thinShim.mode === 'off') return;
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedThinShim));
  const nextBase = reconcileSymbolBaselineMap(
    next.thinShim.baseline ?? {}, measurement.currentThinShims ?? {}, 'thinShim', acceptAll, changes
  );
  next.thinShim = { ...next.thinShim, baseline: nextBase };
}

function reconcileDuplicateBaseline(next, measurement, policy, changes) {
  if (!next.duplicateCode || typeof next.duplicateCode !== 'object' || next.duplicateCode.mode === 'off') return;
  const prevList = next.duplicateCode.baseline ?? [];
  const curList = measurement.currentDuplicatePairs ?? [];
  const curSet = new Set(curList);
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedDuplicateCode));
  const nextList = acceptAll ? [...new Set(curList)].sort() : prevList.filter(k => curSet.has(k)).sort();
  const prevSet = new Set(prevList);
  const nextSet = new Set(nextList);
  for (const k of nextList) {
    if (!prevSet.has(k)) changes.push({ kind: 'duplicateCode', key: k, from: null, to: 'baseline' });
  }
  for (const k of prevList) {
    if (!nextSet.has(k)) changes.push({ kind: 'duplicateCode', key: k, from: 'baseline', to: null });
  }
  next.duplicateCode = { ...next.duplicateCode, baseline: nextList };
}

function reconcilePlaceholderBaseline(next, measurement, policy, changes) {
  if (!next.placeholder || next.placeholder.enabled === false) return;
  const prevBase = next.placeholder.baseline ?? {};
  const curMap = measurement.currentPlaceholders ?? {};
  const acceptAll = policy.mode === 'update' || (policy.mode === 'upgrade' && Boolean(policy.addedPlaceholder));
  const nextBase = reconcileKeyedWatermarks(prevBase, curMap, 'placeholder', { acceptAll }, changes);
  next.placeholder = { ...next.placeholder, baseline: nextBase };
}

function buildFnSizeReconcileOpts(isUpdate, isUpgrade, policy) {
  return {
    acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedFnSize) || Boolean(policy.allowSizeRaise))),
    freezeNewIf: isUpgrade && policy.loweredFnDefaultCap ? lines => lines <= policy.oldFnDefaultCap : null,
  };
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
  const nextFileMax = reconcileKeyedWatermarks(prevFileMax, measurement.currentMaxLines ?? {}, 'fileSize', {
    acceptAll: isUpdate || (isUpgrade && Boolean(policy.allowSizeRaise)),
    freezeNewIf: isUpgrade && policy.addedTierMaxLines ? lines => lines <= policy.oldDefaultCap : null,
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
    const nextComp = reconcileKeyedWatermarks(next.complexity.maxScores ?? {}, measurement.currentMaxComplexity ?? {}, 'complexity', {
      acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedComplexity) || Boolean(policy.allowSizeRaise))),
    }, changes);
    next.complexity = {
      enabled: true, defaultMaxScore: next.complexity.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY,
      ...next.complexity, maxScores: nextComp,
    };
  }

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
      } else if (isNewRule) {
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

  reconcileDeadExportsBaseline(next, measurement, policy, changes);
  reconcileThinShimBaseline(next, measurement, policy, changes);
  reconcilePlaceholderBaseline(next, measurement, policy, changes);
  reconcileDuplicateBaseline(next, measurement, policy, changes);

  if (isUpdate) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
    else delete next.directiveBudget;
  } else if (isUpgrade && policy.refreshDirectiveBudget && !next.directiveBudget) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
  }

  return { config: next, changes };
}
