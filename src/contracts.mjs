import { DEFAULT_MAX_COMPLEXITY } from './complexity.mjs';

const DEFAULT_FN_MAX_LINES = 160;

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
  }
}

const DIRECTIVE_INT_KEYS = [
  'maxLines',
  'maxFnCap',
  'fnCount',
  'maxComplexityCap',
  'complexityCount',
  'inlineIgnores',
];

function validateDirectiveBudget(directiveBudget, prefix) {
  assertPlainObject(directiveBudget, `${prefix}.directiveBudget`);
  for (const [file, entry] of Object.entries(directiveBudget)) {
    const label = `${prefix}.directiveBudget["${file}"]`;
    assertPlainObject(entry, label);
    if (entry.ignoreFile !== undefined && typeof entry.ignoreFile !== 'boolean') {
      throw makeContractError('VALIDATION_ERROR', `${label}.ignoreFile must be a boolean`);
    }
    for (const k of DIRECTIVE_INT_KEYS) {
      if (entry[k] !== undefined) assertPositiveInt(entry[k], `${label}.${k}`);
    }
  }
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
  if (raw.fileSize !== undefined) validateFileSizeSection(raw.fileSize, sourceLabel);

  if (raw.functionSize !== undefined) {
    assertPlainObject(raw.functionSize, `${sourceLabel}.functionSize`);
    if (raw.functionSize.enabled !== undefined && typeof raw.functionSize.enabled !== 'boolean') {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.functionSize.enabled must be a boolean`);
    }
    if (raw.functionSize.defaultMaxLines !== undefined) {
      assertPositiveInt(raw.functionSize.defaultMaxLines, `${sourceLabel}.functionSize.defaultMaxLines`);
    }
    if (raw.functionSize.maxLines !== undefined) {
      assertIntMap(raw.functionSize.maxLines, `${sourceLabel}.functionSize.maxLines`, false);
    }
  }

  if (raw.complexity !== undefined) {
    assertPlainObject(raw.complexity, `${sourceLabel}.complexity`);
    if (raw.complexity.enabled !== undefined && typeof raw.complexity.enabled !== 'boolean') {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.complexity.enabled must be a boolean`);
    }
    if (raw.complexity.defaultMaxScore !== undefined) {
      assertPositiveInt(raw.complexity.defaultMaxScore, `${sourceLabel}.complexity.defaultMaxScore`);
    }
    if (raw.complexity.maxScores !== undefined) {
      assertIntMap(raw.complexity.maxScores, `${sourceLabel}.complexity.maxScores`, false);
    }
  }

  if (raw.antiGaming !== undefined) {
    assertPlainObject(raw.antiGaming, `${sourceLabel}.antiGaming`);
    if (raw.antiGaming.enabled !== undefined && typeof raw.antiGaming.enabled !== 'boolean') {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.antiGaming.enabled must be a boolean`);
    }
  }

  if (raw.patterns !== undefined) {
    if (!Array.isArray(raw.patterns)) {
      throw makeContractError('VALIDATION_ERROR', `${sourceLabel}.patterns must be an array`);
    }
    for (let i = 0; i < raw.patterns.length; i++) {
      validatePatternRule(raw.patterns[i], i, sourceLabel);
    }
  }

  if (raw.extraChecks !== undefined) validateExtraChecks(raw.extraChecks, sourceLabel);

  if (raw.tauriIpc !== undefined) {
    assertPlainObject(raw.tauriIpc, `${sourceLabel}.tauriIpc`);
    if (raw.tauriIpc.rustEntry !== undefined) {
      assertNonEmptyString(raw.tauriIpc.rustEntry, `${sourceLabel}.tauriIpc.rustEntry`);
    }
    if (raw.tauriIpc.contractsFile !== undefined) {
      assertNonEmptyString(raw.tauriIpc.contractsFile, `${sourceLabel}.tauriIpc.contractsFile`);
    }
    if (raw.tauriIpc.srcRoot !== undefined) {
      assertNonEmptyString(raw.tauriIpc.srcRoot, `${sourceLabel}.tauriIpc.srcRoot`);
    }
  }

  if (raw.directiveBudget !== undefined) {
    validateDirectiveBudget(raw.directiveBudget, sourceLabel);
  }

  return raw;
}

function findClosingQuoteOnLine(line, startIdx, quote) {
  for (let i = startIdx + 1; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === quote) return i;
  }
  return -1;
}

function scanCommentSlicesByLine(lines) {
  const commentsByLine = [];
  let inBlock = false;
  let inHtml = false;
  let inTick = false;
  let tripleQuote = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    let buf = '';
    let i = 0;

    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          buf += line.slice(i);
          break;
        }
        buf += line.slice(i, end + 2);
        inBlock = false;
        i = end + 2;
        continue;
      }
      if (inHtml) {
        const end = line.indexOf('-->', i);
        if (end === -1) {
          buf += line.slice(i);
          break;
        }
        buf += line.slice(i, end + 3);
        inHtml = false;
        i = end + 3;
        continue;
      }
      if (tripleQuote) {
        const end = line.indexOf(tripleQuote, i);
        if (end === -1) break;
        tripleQuote = null;
        i = end + 3;
        continue;
      }
      if (inTick) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '`') inTick = false;
        i++;
        continue;
      }

      const ch = line[i];
      const next = line[i + 1];
      if ((ch === '"' || ch === "'") && line.slice(i, i + 3) === ch.repeat(3)) {
        tripleQuote = ch.repeat(3);
        i += 3;
        continue;
      }
      if (ch === '`') {
        inTick = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const close = findClosingQuoteOnLine(line, i, ch);
        i = close !== -1 ? close + 1 : i + 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlock = true;
        const end = line.indexOf('*/', i + 2);
        if (end === -1) {
          buf += line.slice(i);
          break;
        }
        buf += line.slice(i, end + 2);
        inBlock = false;
        i = end + 2;
        continue;
      }
      if (ch === '<' && line.slice(i, i + 4) === '<!--') {
        inHtml = true;
        const end = line.indexOf('-->', i + 4);
        if (end === -1) {
          buf += line.slice(i);
          break;
        }
        buf += line.slice(i, end + 3);
        inHtml = false;
        i = end + 3;
        continue;
      }
      if (
        (ch === '/' && next === '/') ||
        (ch === '#' && next !== '[') ||
        (ch === '-' && next === '-' && /\s/.test(line[i + 2] ?? ' '))
      ) {
        buf += line.slice(i);
        break;
      }
      i++;
    }
    commentsByLine.push(buf);
  }
  return commentsByLine;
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

export function reconcileBudgets(config, measurement, policy, directiveBudget) {
  if (!policy || !['tighten', 'update', 'upgrade'].includes(policy.mode)) {
    throw makeContractError('INVALID_ARGUMENT', `Unsupported reconcile policy mode: ${policy?.mode}`);
  }
  const next = structuredClone(config);
  const changes = [];
  const isUpdate = policy.mode === 'update';
  const isUpgrade = policy.mode === 'upgrade';

  const prevFileMax = next.fileSize?.maxLines ?? {};
  const nextFileMax = reconcileKeyedWatermarks(
    prevFileMax,
    measurement.currentMaxLines ?? {},
    'fileSize',
    {
      acceptAll: isUpdate || (isUpgrade && Boolean(policy.allowSizeRaise)),
      freezeNewIf: isUpgrade && policy.addedTierMaxLines ? lines => lines <= policy.oldDefaultCap : null,
    },
    changes
  );
  next.fileSize = { ...(next.fileSize ?? {}), maxLines: nextFileMax };

  if (next.functionSize?.enabled !== false) {
    const prevFnMax = next.functionSize?.maxLines ?? {};
    const nextFnMax = reconcileKeyedWatermarks(
      prevFnMax,
      measurement.currentMaxFnLines ?? {},
      'functionSize',
      {
        acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedFnSize) || Boolean(policy.allowSizeRaise))),
      },
      changes
    );
    next.functionSize = {
      enabled: true,
      defaultMaxLines: next.functionSize?.defaultMaxLines ?? DEFAULT_FN_MAX_LINES,
      ...(next.functionSize ?? {}),
      maxLines: nextFnMax,
    };
  }

  if (next.complexity && next.complexity.enabled !== false) {
    const prevComp = next.complexity.maxScores ?? {};
    const nextComp = reconcileKeyedWatermarks(
      prevComp,
      measurement.currentMaxComplexity ?? {},
      'complexity',
      {
        acceptAll: isUpdate || (isUpgrade && (Boolean(policy.addedComplexity) || Boolean(policy.allowSizeRaise))),
      },
      changes
    );
    next.complexity = {
      enabled: true,
      defaultMaxScore: next.complexity.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY,
      ...next.complexity,
      maxScores: nextComp,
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

  if (isUpdate) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
    else delete next.directiveBudget;
  } else if (isUpgrade && policy.refreshDirectiveBudget && !next.directiveBudget) {
    if (directiveBudget && Object.keys(directiveBudget).length > 0) next.directiveBudget = directiveBudget;
  }

  return { config: next, changes };
}
