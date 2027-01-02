import { validateLayoutSection } from './arch/layout-schema.mjs';
import { validateBoundariesSection } from './arch/boundaries-schema.mjs';
import { scanCommentSlicesByLine, scanFileLex } from './lexer.mjs';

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
  if (rule.flags !== undefined) {
    if (typeof rule.flags !== 'string') {
      throw makeContractError('VALIDATION_ERROR', `${label}.flags must be a string`);
    }
    if (!/^[dgimsuvy]*$/.test(rule.flags) || new Set(rule.flags).size !== rule.flags.length) {
      throw makeContractError('VALIDATION_ERROR', `${label}.flags contains invalid or duplicate regex flags`);
    }
  }
  try {
    const effectiveFlags = rule.flags === undefined ? 'g' : (rule.flags.includes('g') ? rule.flags : `${rule.flags}g`);
    new RegExp(rule.pattern, effectiveFlags);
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
  if (rule.message !== undefined) assertNonEmptyString(rule.message, `${label}.message`);
  if (rule.roots !== undefined) assertStringArray(rule.roots, `${label}.roots`, { nonEmpty: true });
  if (rule.extensions !== undefined) assertStringArray(rule.extensions, `${label}.extensions`);
  if (rule.exclude !== undefined) assertStringArray(rule.exclude, `${label}.exclude`);
}

function validateExtraChecks(extraChecks, prefix) {
  if (!Array.isArray(extraChecks)) {
    throw makeContractError('VALIDATION_ERROR', `${prefix}.extraChecks must be an array`);
  }
  const seenKeys = new Set();
  for (let i = 0; i < extraChecks.length; i++) {
    const item = extraChecks[i];
    const label = `${prefix}.extraChecks[${i}]`;
    assertPlainObject(item, label);
    assertNonEmptyString(item.command, `${label}.command`);
    if (item.name !== undefined) assertNonEmptyString(item.name, `${label}.name`);
    const key = item.name ?? item.command;
    if (seenKeys.has(key)) {
      throw makeContractError('VALIDATION_ERROR', `${label}: duplicate extraChecks key "${key}"`);
    }
    seenKeys.add(key);
    if (item.timeoutSec !== undefined) assertPositiveInt(item.timeoutSec, `${label}.timeoutSec`);
    if (item.extensions !== undefined) assertStringArray(item.extensions, `${label}.extensions`);
    assertOptionalBool(item.onHook, `${label}.onHook`);
    assertOptionalBool(item.onCommit, `${label}.onCommit`);
  }
}

const DIRECTIVE_INT_KEYS = [
  'maxLines', 'maxFnCap', 'fnCount', 'maxComplexityCap', 'complexityCount', 'inlineIgnores', 'toolSuppressions',
];

function validateDirectiveBudget(directiveBudget, prefix) {
  assertPlainObject(directiveBudget, `${prefix}.directiveBudget`);
  for (const [file, entry] of Object.entries(directiveBudget)) {
    const label = `${prefix}.directiveBudget["${file}"]`;
    assertPlainObject(entry, label);
    assertOptionalBool(entry.ignoreFile, `${label}.ignoreFile`);
    assertOptionalBool(entry.toolSuppressionsFileWide, `${label}.toolSuppressionsFileWide`);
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
  if (deadExports.testOnlyMode !== undefined) {
    assertModeEnum(deadExports.testOnlyMode, `${label}.testOnlyMode`, ['off', 'warn', 'error']);
  }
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
  if (placeholder.roots !== undefined) assertStringArray(placeholder.roots, `${label}.roots`, { nonEmpty: true });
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

function validateFragmentationSection(frag, prefix) {
  const label = `${prefix}.fragmentation`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof frag === 'string') return assertModeEnum(frag, label, validModes);
  assertPlainObject(frag, label);
  if (frag.mode !== undefined) assertModeEnum(frag.mode, `${label}.mode`, validModes);
  if (frag.maxParams !== undefined) assertPositiveInt(frag.maxParams, `${label}.maxParams`);
  if (frag.maxProps !== undefined) assertPositiveInt(frag.maxProps, `${label}.maxProps`);
  assertOptionalBool(frag.companionWarn, `${label}.companionWarn`);
  if (frag.exclude !== undefined) assertStringArray(frag.exclude, `${label}.exclude`);
  if (frag.baseline !== undefined) assertIntMap(frag.baseline, `${label}.baseline`, false);
}

function validateBoyScoutSection(boyScout, prefix) {
  const label = `${prefix}.boyScout`;
  if (typeof boyScout === 'boolean') return;
  assertPlainObject(boyScout, label);
  assertOptionalBool(boyScout.enabled, `${label}.enabled`);
  if (boyScout.stepDownLines !== undefined) assertPositiveInt(boyScout.stepDownLines, `${label}.stepDownLines`);
  if (boyScout.stepDownComplexity !== undefined) {
    assertPositiveInt(boyScout.stepDownComplexity, `${label}.stepDownComplexity`);
  }
  if (boyScout.exclude !== undefined) assertStringArray(boyScout.exclude, `${label}.exclude`);
}

function validateTestIntegritySection(ti, prefix) {
  const label = `${prefix}.testIntegrity`;
  if (typeof ti === 'boolean') return;
  assertPlainObject(ti, label);
  assertOptionalBool(ti.enabled, `${label}.enabled`);
  const modes = ['off', 'warn', 'error'];
  if (ti.disabledMode !== undefined) assertModeEnum(ti.disabledMode, `${label}.disabledMode`, modes);
  if (ti.tautology !== undefined) assertModeEnum(ti.tautology, `${label}.tautology`, modes);
  if (ti.emptyTest !== undefined) assertModeEnum(ti.emptyTest, `${label}.emptyTest`, modes);
  assertOptionalBool(ti.noAssertWarn, `${label}.noAssertWarn`);
  if (ti.roots !== undefined) assertStringArray(ti.roots, `${label}.roots`, { nonEmpty: true });
  if (ti.exclude !== undefined) assertStringArray(ti.exclude, `${label}.exclude`);
  if (ti.baseline !== undefined) assertIntMap(ti.baseline, `${label}.baseline`, true);
}

function assertMinSpreadFiles(val, label) {
  if (!Number.isInteger(val) || val < 2) {
    throw makeContractError('VALIDATION_ERROR', `${label} must be an integer >= 2`);
  }
}

const VALID_COMMIT_MODES = ['off', 'warn', 'strict'];
const VALID_COMMIT_RISKS = ['business', 'infra', 'shared', 'ui', 'extension', 'data', 'docs', 'test', 'chore'];

function validateCommitModuleEntry(entry, label) {
  if (Array.isArray(entry)) {
    assertStringArray(entry, label, { nonEmpty: true });
    return;
  }
  assertPlainObject(entry, label);
  assertStringArray(entry.paths, `${label}.paths`, { nonEmpty: true });
  if (entry.risk !== undefined) assertModeEnum(entry.risk, `${label}.risk`, VALID_COMMIT_RISKS);
  if (entry.testPaths !== undefined) assertStringArray(entry.testPaths, `${label}.testPaths`);
  if (entry.maxLines !== undefined) assertPositiveInt(entry.maxLines, `${label}.maxLines`);
  assertOptionalBool(entry.exemptTooLarge, `${label}.exemptTooLarge`);
  assertOptionalBool(entry.allowCutover, `${label}.allowCutover`);
}

function validateCommitSection(commit, prefix) {
  const label = `${prefix}.commit`;
  if (typeof commit === 'boolean') {
    if (commit === false) return;
    throw makeContractError('VALIDATION_ERROR', `${label} boolean must be false or an object/mode string`);
  }
  if (typeof commit === 'string') return assertModeEnum(commit, label, VALID_COMMIT_MODES);
  assertPlainObject(commit, label);
  if (commit.mode !== undefined) assertModeEnum(commit.mode, `${label}.mode`, VALID_COMMIT_MODES);
  for (const k of [
    'calibrated', 'requireBody', 'blockNoVerify', 'blockBulkAddCommit',
    'runExtraChecks', 'requireOpsOnBreaking', 'hardCutoverReminder', 'testSyncReminder',
  ]) {
    assertOptionalBool(commit[k], `${label}.${k}`);
  }
  if (commit.maxFiles !== undefined) assertPositiveInt(commit.maxFiles, `${label}.maxFiles`);
  if (commit.maxLines !== undefined) assertPositiveInt(commit.maxLines, `${label}.maxLines`);
  if (commit.allowMixedPaths !== undefined) assertStringArray(commit.allowMixedPaths, `${label}.allowMixedPaths`);
  if (commit.tooLargeExclude !== undefined) assertStringArray(commit.tooLargeExclude, `${label}.tooLargeExclude`);
  if (commit.opsPaths !== undefined) assertStringArray(commit.opsPaths, `${label}.opsPaths`);
  if (commit.modules !== undefined) {
    assertPlainObject(commit.modules, `${label}.modules`);
    for (const [modName, modSpec] of Object.entries(commit.modules)) {
      validateCommitModuleEntry(modSpec, `${label}.modules.${modName}`);
    }
  }
}

function validateSyncIoSection(syncIo, prefix) {
  const label = `${prefix}.syncIo`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof syncIo === 'boolean') return;
  if (typeof syncIo === 'string') return assertModeEnum(syncIo, label, validModes);
  assertPlainObject(syncIo, label);
  if (syncIo.mode !== undefined) assertModeEnum(syncIo.mode, `${label}.mode`, validModes);
  if (syncIo.scope !== undefined) assertModeEnum(syncIo.scope, `${label}.scope`, ['async', 'runtime']);
  if (syncIo.syncHelperMode !== undefined) assertModeEnum(syncIo.syncHelperMode, `${label}.syncHelperMode`, validModes);
  if (syncIo.exclude !== undefined) assertStringArray(syncIo.exclude, `${label}.exclude`);
  if (syncIo.baseline !== undefined) assertIntMap(syncIo.baseline, `${label}.baseline`, true);
}

function validateNoUndefSection(noUndef, prefix) {
  const label = `${prefix}.noUndef`;
  const validModes = ['auto', 'off', 'warn', 'error'];
  if (typeof noUndef === 'boolean') return;
  if (typeof noUndef === 'string') return assertModeEnum(noUndef, label, validModes);
  assertPlainObject(noUndef, label);
  if (noUndef.mode !== undefined) assertModeEnum(noUndef.mode, `${label}.mode`, validModes);
  assertOptionalBool(noUndef.baselinePending, `${label}.baselinePending`);
  if (noUndef.exclude !== undefined) assertStringArray(noUndef.exclude, `${label}.exclude`);
  if (noUndef.baseline !== undefined) assertIntMap(noUndef.baseline, `${label}.baseline`, true);
}

function validateHardcodingSection(hc, prefix) {
  const label = `${prefix}.hardcoding`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof hc === 'string') return assertModeEnum(hc, label, validModes);
  assertPlainObject(hc, label);
  if (hc.mode !== undefined) assertModeEnum(hc.mode, `${label}.mode`, validModes);
  for (const k of ['userPath', 'localhost', 'envFallback']) assertOptionalBool(hc[k], `${label}.${k}`);
  if (hc.numericSpread !== undefined && hc.numericSpread !== false) {
    assertModeEnum(hc.numericSpread, `${label}.numericSpread`, validModes);
  }
  if (hc.minEnvFiles !== undefined) assertMinSpreadFiles(hc.minEnvFiles, `${label}.minEnvFiles`);
  if (hc.minLiteralFiles !== undefined) assertMinSpreadFiles(hc.minLiteralFiles, `${label}.minLiteralFiles`);
  if (hc.minNumericFiles !== undefined) assertMinSpreadFiles(hc.minNumericFiles, `${label}.minNumericFiles`);
  if (hc.ignoreNumbers !== undefined) assertStringArray(hc.ignoreNumbers, `${label}.ignoreNumbers`);
  if (hc.configEntry !== undefined) assertNonEmptyString(hc.configEntry, `${label}.configEntry`);
  if (hc.exclude !== undefined) assertStringArray(hc.exclude, `${label}.exclude`);
  if (hc.ignore !== undefined) assertStringArray(hc.ignore, `${label}.ignore`);
  if (hc.baseline !== undefined) {
    assertPlainObject(hc.baseline, `${label}.baseline`);
    if (hc.baseline.files !== undefined) assertIntMap(hc.baseline.files, `${label}.baseline.files`, true);
    if (hc.baseline.spread !== undefined) assertIntMap(hc.baseline.spread, `${label}.baseline.spread`, false);
  }
}

function validateDocSyncSection(docSync, prefix) {
  const label = `${prefix}.docSync`;
  const validModes = ['off', 'warn', 'error'];
  if (typeof docSync === 'boolean') return;
  if (typeof docSync === 'string') return assertModeEnum(docSync, label, validModes);
  assertPlainObject(docSync, label);
  if (docSync.mode !== undefined) assertModeEnum(docSync.mode, `${label}.mode`, validModes);
  if (docSync.docs !== undefined) assertStringArray(docSync.docs, `${label}.docs`);
  if (docSync.maxAgentDocLines !== undefined && docSync.maxAgentDocLines !== 0) {
    assertPositiveInt(docSync.maxAgentDocLines, `${label}.maxAgentDocLines`);
  }
  for (const k of ['blockHandoff', 'checkScripts', 'checkPaths']) assertOptionalBool(docSync[k], `${label}.${k}`);
  if (docSync.exclude !== undefined) assertStringArray(docSync.exclude, `${label}.exclude`);
  if (docSync.baseline !== undefined) {
    assertPlainObject(docSync.baseline, `${label}.baseline`);
    for (const bk of ['paths', 'scripts', 'handoff', 'bloat']) {
      if (docSync.baseline[bk] !== undefined) assertIntMap(docSync.baseline[bk], `${label}.baseline.${bk}`, true);
    }
  }
}

const PARITY_KNOWN_KEYS = new Set(['mode', 'groups']);
const PARITY_GROUP_KNOWN_KEYS = new Set(['id', 'files', 'reason']);

function assertKnownKeys(obj, knownKeys, label) {
  for (const key of Object.keys(obj)) {
    if (!knownKeys.has(key)) {
      throw makeContractError('VALIDATION_ERROR', `${label} contains unknown key '${key}'`);
    }
  }
}

function normalizeParityFileEntry(raw) {
  return raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function validateParityGroupFiles(files, label) {
  assertStringArray(files, label, { nonEmpty: true });
  const distinct = new Set();
  for (let i = 0; i < files.length; i++) {
    const norm = normalizeParityFileEntry(files[i]);
    if (!norm) {
      throw makeContractError('VALIDATION_ERROR', `${label}[${i}] must normalize to a non-empty path`);
    }
    distinct.add(norm);
  }
  if (distinct.size < 2) {
    throw makeContractError('VALIDATION_ERROR', `${label} must contain at least 2 distinct normalized paths`);
  }
}

const VERIFY_SKILL_KNOWN_KEYS = new Set(['mode', 'enabled', 'staleCommitThreshold']);

function validateVerifySkillSection(verifySkill, prefix) {
  const label = `${prefix}.verifySkill`;
  if (typeof verifySkill === 'boolean') return;
  if (typeof verifySkill === 'string') return assertModeEnum(verifySkill, label, ['off', 'warn']);
  assertPlainObject(verifySkill, label);
  assertKnownKeys(verifySkill, VERIFY_SKILL_KNOWN_KEYS, label);
  if (verifySkill.mode !== undefined) assertModeEnum(verifySkill.mode, `${label}.mode`, ['off', 'warn']);
  assertOptionalBool(verifySkill.enabled, `${label}.enabled`);
  if (verifySkill.staleCommitThreshold !== undefined) {
    assertPositiveInt(verifySkill.staleCommitThreshold, `${label}.staleCommitThreshold`);
  }
}

function validateParitySection(parity, prefix) {
  const label = `${prefix}.parity`;
  assertPlainObject(parity, label);
  assertKnownKeys(parity, PARITY_KNOWN_KEYS, label);
  if (parity.mode !== undefined) {
    assertModeEnum(parity.mode, `${label}.mode`, ['off', 'warn', 'error']);
  }
  if (parity.groups === undefined) return;
  if (!Array.isArray(parity.groups)) {
    throw makeContractError('VALIDATION_ERROR', `${label}.groups must be an array`);
  }
  const seenIds = new Set();
  for (let i = 0; i < parity.groups.length; i++) {
    const group = parity.groups[i];
    const gLabel = `${label}.groups[${i}]`;
    assertPlainObject(group, gLabel);
    assertKnownKeys(group, PARITY_GROUP_KNOWN_KEYS, gLabel);
    assertNonEmptyString(group.id, `${gLabel}.id`);
    const idKey = group.id.trim();
    if (seenIds.has(idKey)) {
      throw makeContractError('VALIDATION_ERROR', `${gLabel}.id '${group.id}' is duplicated`);
    }
    seenIds.add(idKey);
    validateParityGroupFiles(group.files, `${gLabel}.files`);
    if (group.reason !== undefined && typeof group.reason !== 'string') {
      throw makeContractError('VALIDATION_ERROR', `${gLabel}.reason must be a string`);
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
  if (raw.protectedPaths !== undefined) assertStringArray(raw.protectedPaths, `${sourceLabel}.protectedPaths`);

  if (raw.antiGaming !== undefined) {
    assertPlainObject(raw.antiGaming, `${sourceLabel}.antiGaming`);
    assertOptionalBool(raw.antiGaming.enabled, `${sourceLabel}.antiGaming.enabled`);
    assertOptionalBool(raw.antiGaming.toolSuppressions, `${sourceLabel}.antiGaming.toolSuppressions`);
    assertOptionalBool(raw.antiGaming.toolchainConfig, `${sourceLabel}.antiGaming.toolchainConfig`);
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
    ['fragmentation', validateFragmentationSection],
    ['boyScout', validateBoyScoutSection],
    ['testIntegrity', validateTestIntegritySection],
    ['hardcoding', validateHardcodingSection],
    ['syncIo', validateSyncIoSection],
    ['noUndef', validateNoUndefSection],
    ['docSync', validateDocSyncSection],
    ['verifySkill', validateVerifySkillSection],
    ['parity', validateParitySection],
    ['boundaries', validateBoundariesSection],
    ['layout', validateLayoutSection],
    ['commit', validateCommitSection],
    ['directiveBudget', validateDirectiveBudget],
  ]) {
    if (raw[key] !== undefined) validator(raw[key], sourceLabel);
  }

  return raw;
}

const MD_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MD_INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;

function maskMarkdownInlineCodeFrom(line, startIdx) {
  return line.slice(0, startIdx) + line.slice(startIdx).replace(MD_INLINE_CODE_RE, m => ' '.repeat(m.length));
}

function extractHtmlCommentsOutsideCode(line, inHtml) {
  let out = '';
  let state = inHtml;
  let masked = state ? null : maskMarkdownInlineCodeFrom(line, 0);
  let i = 0;
  while (i < line.length) {
    if (state) {
      const end = line.indexOf('-->', i);
      if (end === -1) {
        out += line.slice(i);
        return { comment: out, inHtml: true };
      }
      out += line.slice(i, end + 3);
      i = end + 3;
      state = false;
      masked = maskMarkdownInlineCodeFrom(line, i);
      continue;
    }
    const start = masked.indexOf('<!--', i);
    if (start === -1) break;
    const end = line.indexOf('-->', start + 4);
    if (end === -1) {
      out += line.slice(start);
      return { comment: out, inHtml: true };
    }
    out += line.slice(start, end + 3);
    i = end + 3;
    masked = maskMarkdownInlineCodeFrom(line, i);
  }
  return { comment: out, inHtml: state };
}

function scanMarkdownCommentSlicesByLine(lines) {
  const out = new Array(lines.length).fill('');
  let fence = null;
  let inHtml = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(MD_FENCE_RE);
    if (fm && !inHtml) {
      const marker = fm[1];
      if (!fence) fence = { ch: marker[0], len: marker.length };
      else if (marker[0] === fence.ch && marker.length >= fence.len && !fm[2].trim()) fence = null;
      continue;
    }
    if (fence) continue;
    const res = extractHtmlCommentsOutsideCode(line, inHtml);
    out[i] = res.comment;
    inHtml = res.inHtml;
  }
  return out;
}

export function parseFileDirectives(content, ext = '') {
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
  const commentsByLine = ext.toLowerCase() === '.md'
    ? scanMarkdownCommentSlicesByLine(lines)
    : scanCommentSlicesByLine(lines, ext);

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

    for (const mIgn of comment.matchAll(/\bratchet-ignore(?!-file)(?::([A-Za-z0-9_-]+(?::[A-Za-z0-9_.-]+)?))?\b/g)) {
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

const JS_TS_SUPPRESSION_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte',
]);
const C_CPP_SUPPRESSION_EXTS = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);
const JS_SUPPRESSION_QUICK_RE = /@ts-|eslint-disable|oxlint-disable|biome-ignore/;
const JS_SUPPRESSION_RE =
  /(?:(?:^|\*\/)\s*(?:\/\/+|\/\*+)\s*|^\s*\*\s*)(@ts-nocheck|@ts-ignore|eslint-disable(?:-next-line|-line)?|oxlint-disable(?:-next-line|-line)?|biome-ignore(?:-all)?)\b/g;
const JS_TS_EXPECT_ERROR_RE =
  /(?:(?:^|\*\/)\s*(?:\/\/+|\/\*+)\s*|^\s*\*\s*)(@ts-expect-error)\b/g;
const JS_BLOCK_START_SUPPRESSION_RE =
  /^\s*(@ts-nocheck|@ts-ignore|eslint-disable(?:-next-line|-line)?|oxlint-disable(?:-next-line|-line)?|biome-ignore(?:-all)?)\b/;
const JS_BLOCK_START_EXPECT_ERROR_RE = /^\s*(@ts-expect-error)\b/;
const PY_SUPPRESSION_QUICK_RE =
  /(?:type:\s*ignore|noqa|pylint:\s*(?:disable|skip-file)|mypy:\s*ignore-errors|nosec|pyright:\s*ignore)/i;
const PY_SUPPRESSION_RE =
  /(?:\btype:\s*ignore\b|\b(?:ruff|flake8):\s*noqa\b|\bnoqa\b|\bpylint:\s*(?:disable|skip-file)\b|\bmypy:\s*ignore-errors\b|\bnosec\b|\bpyright:\s*ignore\b)/gi;
const PY_FILE_WIDE_RE = /^(?:(?:ruff|flake8):\s*noqa|pylint:\s*skip-file|mypy:\s*ignore-errors)$/i;
const RUST_ALLOW_BODY_RE = /^\s*allow\s*\(([\s\S]+)\)\s*$/;
const RUST_DANGEROUS_ALLOW_RE = /^(?:warnings|clippy::[A-Za-z0-9_]+|dead_code|unused(?:_[a-z]+)?|unsafe_code)$/;
const RUST_FILE_WIDE_ALLOW_SET = new Set(['warnings', 'clippy::all', 'dead_code', 'unused']);

function isJsFileWideSuppression(kind) {
  return kind === '@ts-nocheck' || kind === 'biome-ignore-all' || kind === 'eslint-disable' || kind === 'oxlint-disable';
}

function countNewlines(text, start, end) {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (text[i] === '\n') count++;
  }
  return count;
}

function findRustAttrEnd(text, openBracketIdx) {
  let depth = 0;
  for (let i = openBracketIdx; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isRustCfgTestAttr(attrBody) {
  const m = attrBody.match(/^\s*cfg\s*\(([\s\S]+)\)\s*$/);
  if (!m) return false;
  const inner = m[1].trim();
  if (inner === 'test') return true;
  const allM = inner.match(/^all\s*\(([\s\S]+)\)$/);
  if (!allM) return false;
  return allM[1].split(',').some(part => part.trim() === 'test');
}

function skipRustAttachedItem(text, startIdx, startLine) {
  let i = startIdx;
  let lineNum = startLine;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) {
      if (text[i] === '\n') lineNum++;
      i++;
    }
    if (text[i] === '#' && text[i + 1] === '[') {
      const end = findRustAttrEnd(text, i + 1);
      if (end === -1) return { nextIdx: text.length, lineNum };
      lineNum += countNewlines(text, i, end + 1);
      i = end + 1;
      continue;
    }
    break;
  }
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let seenBrace = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') lineNum++;
    else if (ch === '{') { braceDepth++; seenBrace = true; }
    else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      if (seenBrace && braceDepth === 0) return { nextIdx: i + 1, lineNum };
    } else if (!seenBrace) {
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      else if (ch === ';' && parenDepth === 0 && bracketDepth === 0) return { nextIdx: i + 1, lineNum };
    }
  }
  return { nextIdx: text.length, lineNum };
}

function scanRustToolSuppressions(lines) {
  const { codeLines } = scanFileLex(lines, '.rs');
  const text = codeLines.join('\n');
  const hits = [];
  let fileWide = false;
  let lineNum = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') { lineNum++; continue; }
    if (ch !== '#') continue;
    const isInner = text[i + 1] === '!' && text[i + 2] === '[';
    const openIdx = isInner ? i + 2 : (text[i + 1] === '[' ? i + 1 : -1);
    if (openIdx === -1) continue;
    const closeIdx = findRustAttrEnd(text, openIdx);
    if (closeIdx === -1) break;
    const attrStartLine = lineNum;
    const attrBody = text.slice(openIdx + 1, closeIdx);
    lineNum += countNewlines(text, i, closeIdx + 1);
    i = closeIdx;

    if (isRustCfgTestAttr(attrBody)) {
      if (isInner) break;
      const skipped = skipRustAttachedItem(text, closeIdx + 1, lineNum);
      i = skipped.nextIdx - 1;
      lineNum = skipped.lineNum;
      continue;
    }

    const allowMatch = attrBody.match(RUST_ALLOW_BODY_RE);
    if (!allowMatch) continue;
    let relOffset = attrBody.indexOf('(') + 1;
    for (const rawPart of allowMatch[1].split(',')) {
      const item = rawPart.trim();
      if (item && RUST_DANGEROUS_ALLOW_RE.test(item)) {
        const leadWs = rawPart.indexOf(item);
        const itemLine = attrStartLine + countNewlines(attrBody, 0, relOffset + leadWs);
        hits.push({ line: itemLine, kind: `#${isInner ? '!' : ''}[allow(${item})]` });
        if (isInner && RUST_FILE_WIDE_ALLOW_SET.has(item)) fileWide = true;
      }
      relOffset += rawPart.length + 1;
    }
  }
  return { count: hits.length, fileWide, hits };
}

function scanCommentToolSuppressions(lines, ext, regexList, fileWidePredicate, blockStartRegexList = null) {
  const commentsByLine = scanCommentSlicesByLine(lines, ext);
  const hits = [];
  let fileWide = false;
  let afterEmptyBlockOpen = false;
  for (let i = 0; i < commentsByLine.length; i++) {
    const comment = commentsByLine[i];
    if (!comment) {
      afterEmptyBlockOpen = false;
      continue;
    }
    const prevHitCount = hits.length;
    for (const re of regexList) {
      for (const m of comment.matchAll(re)) {
        const kind = (m[1] ?? m[0]).replace(/\s+/g, ' ').trim();
        hits.push({ line: i + 1, kind });
        if (fileWidePredicate && fileWidePredicate(kind)) fileWide = true;
      }
    }
    if (blockStartRegexList) {
      if (afterEmptyBlockOpen && comment.trim() !== '') {
        if (hits.length === prevHitCount) {
          for (const bre of blockStartRegexList) {
            const bm = comment.match(bre);
            if (bm) {
              const kind = bm[1].replace(/\s+/g, ' ').trim();
              hits.push({ line: i + 1, kind });
              if (fileWidePredicate && fileWidePredicate(kind)) fileWide = true;
            }
          }
        }
        afterEmptyBlockOpen = /\/\*+\s*$/.test(comment);
      } else if (!afterEmptyBlockOpen) {
        afterEmptyBlockOpen = /\/\*+\s*$/.test(comment);
      }
    }
  }
  return { count: hits.length, fileWide, hits };
}

export function parseToolSuppressions(content, ext = '', options = {}) {
  const empty = { count: 0, fileWide: false, hits: [] };
  if (!content || typeof content !== 'string') return empty;
  const lowerExt = String(ext || '').toLowerCase();
  const isTest = Boolean(options.isTest);

  if (JS_TS_SUPPRESSION_EXTS.has(lowerExt)) {
    if (!JS_SUPPRESSION_QUICK_RE.test(content)) return empty;
    const regexList = isTest ? [JS_SUPPRESSION_RE] : [JS_SUPPRESSION_RE, JS_TS_EXPECT_ERROR_RE];
    const blockStartRegexList = isTest
      ? [JS_BLOCK_START_SUPPRESSION_RE]
      : [JS_BLOCK_START_SUPPRESSION_RE, JS_BLOCK_START_EXPECT_ERROR_RE];
    return scanCommentToolSuppressions(content.split('\n'), lowerExt, regexList, isJsFileWideSuppression, blockStartRegexList);
  }
  if (lowerExt === '.py') {
    if (!PY_SUPPRESSION_QUICK_RE.test(content)) return empty;
    return scanCommentToolSuppressions(
      content.split('\n'),
      '.py',
      [PY_SUPPRESSION_RE],
      k => PY_FILE_WIDE_RE.test(k)
    );
  }
  if (lowerExt === '.rs') {
    if (isTest || !/\ballow\s*\(/.test(content)) return empty;
    return scanRustToolSuppressions(content.split('\n'));
  }
  if (C_CPP_SUPPRESSION_EXTS.has(lowerExt)) {
    if (!content.includes('NOLINT')) return empty;
    return scanCommentToolSuppressions(content.split('\n'), lowerExt, [/\bNOLINT(?:NEXTLINE|BEGIN)?\b/g], null);
  }
  return empty;
}
