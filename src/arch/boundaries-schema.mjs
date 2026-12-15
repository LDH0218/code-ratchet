const VALID_MODES = ['off', 'warn', 'error'];

function makeValidationError(message) {
  const err = new Error(message);
  err.code = 'VALIDATION_ERROR';
  return err;
}

const isPlainObject = val => val !== null && typeof val === 'object' && !Array.isArray(val);

function assertNonEmptyStr(val, label) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw makeValidationError(`${label} must be a non-empty string`);
  }
}

function assertMode(val, label) {
  if (!VALID_MODES.includes(val)) throw makeValidationError(`${label} must be 'off', 'warn', 'error'`);
}

function assertOptionalBool(val, label) {
  if (val !== undefined && typeof val !== 'boolean') throw makeValidationError(`${label} must be a boolean`);
}

function assertStringList(val, label) {
  if (!Array.isArray(val)) throw makeValidationError(`${label} must be an array of strings`);
  for (let i = 0; i < val.length; i++) assertNonEmptyStr(val[i], `${label}[${i}]`);
}

function validatePatternEntry(pat, label, allowTargetPrefixes) {
  assertNonEmptyStr(pat, label);
  if (pat.startsWith('re:')) {
    const body = pat.slice(3);
    if (!body) throw makeValidationError(`${label} 're:' pattern must not be empty`);
    try { new RegExp(body); } catch (err) { throw makeValidationError(`${label} is invalid RegExp: ${err.message}`); }
    return;
  }
  if (allowTargetPrefixes && (pat.startsWith('ext:') || pat.startsWith('path:')) && !pat.slice(pat.indexOf(':') + 1).trim()) {
    throw makeValidationError(`${label} prefix pattern must not be empty`);
  }
}

function validateRuleFrom(from, label) {
  if (typeof from === 'string') return validatePatternEntry(from, label, false);
  if (Array.isArray(from) && from.length > 0) {
    for (let i = 0; i < from.length; i++) validatePatternEntry(from[i], `${label}[${i}]`, false);
    return;
  }
  throw makeValidationError(`${label} must be a non-empty string or non-empty string[]`);
}

function validateTargetPatternList(list, label) {
  assertStringList(list, label);
  for (let i = 0; i < list.length; i++) validatePatternEntry(list[i], `${label}[${i}]`, true);
}

function validateBoundaryRule(rule, idx, label, seenIds) {
  const rLabel = `${label}.rules[${idx}]`;
  if (!isPlainObject(rule)) throw makeValidationError(`${rLabel} must be a plain object`);
  assertNonEmptyStr(rule.id, `${rLabel}.id`);
  if (seenIds.has(rule.id)) throw makeValidationError(`${rLabel}.id '${rule.id}' is duplicated`);
  seenIds.add(rule.id);

  validateRuleFrom(rule.from, `${rLabel}.from`);
  if (rule.fromNot !== undefined) validateRuleFrom(rule.fromNot, `${rLabel}.fromNot`);
  if (rule.deny !== undefined) validateTargetPatternList(rule.deny, `${rLabel}.deny`);
  if (rule.allow !== undefined) validateTargetPatternList(rule.allow, `${rLabel}.allow`);
  if (rule.denyTransitive !== undefined) validateTargetPatternList(rule.denyTransitive, `${rLabel}.denyTransitive`);
  if (rule.denyPaths !== undefined) validateTargetPatternList(rule.denyPaths, `${rLabel}.denyPaths`);
  if (rule.allowPaths !== undefined) validateTargetPatternList(rule.allowPaths, `${rLabel}.allowPaths`);
  if (!(rule.deny?.length > 0) && !(rule.allow?.length > 0) && !(rule.denyTransitive?.length > 0) && !(rule.denyPaths?.length > 0)) {
    throw makeValidationError(`${rLabel} must provide a non-empty 'deny', 'allow', 'denyTransitive', or 'denyPaths' array`);
  }
  if (rule.description !== undefined) assertNonEmptyStr(rule.description, `${rLabel}.description`);
  if (rule.message !== undefined) assertNonEmptyStr(rule.message, `${rLabel}.message`);
  if (rule.mode !== undefined) assertMode(rule.mode, `${rLabel}.mode`);
  assertOptionalBool(rule.denyExternal, `${rLabel}.denyExternal`);
  assertOptionalBool(rule.ignoreTypeImports, `${rLabel}.ignoreTypeImports`);
}

function validateEncapsulateEntry(entry, idx, label, seenIds) {
  const eLabel = `${label}.encapsulate[${idx}]`;
  if (!isPlainObject(entry)) throw makeValidationError(`${eLabel} must be a plain object`);
  if (entry.id !== undefined) assertNonEmptyStr(entry.id, `${eLabel}.id`);
  const resolvedId = entry.id ?? `encapsulate-${idx}`;
  if (seenIds.has(resolvedId)) throw makeValidationError(`${eLabel}.id '${resolvedId}' is duplicated`);
  seenIds.add(resolvedId);

  validateRuleFrom(entry.dirs, `${eLabel}.dirs`);
  if (entry.public !== undefined) assertStringList(entry.public, `${eLabel}.public`);
  if (entry.mode !== undefined) assertMode(entry.mode, `${eLabel}.mode`);
  assertOptionalBool(entry.ignoreTypeImports, `${eLabel}.ignoreTypeImports`);
  if (entry.message !== undefined) assertNonEmptyStr(entry.message, `${eLabel}.message`);
}

function validateNoCycles(noCycles, label) {
  if (typeof noCycles === 'boolean') return;
  if (!isPlainObject(noCycles)) throw makeValidationError(`${label} must be a boolean or plain object`);
  assertOptionalBool(noCycles.enabled, `${label}.enabled`);
  if (noCycles.mode !== undefined) assertMode(noCycles.mode, `${label}.mode`);
  assertOptionalBool(noCycles.ignoreTypeImports, `${label}.ignoreTypeImports`);
  if (noCycles.exclude !== undefined) assertStringList(noCycles.exclude, `${label}.exclude`);
}

function validateBaselineSccs(sccs, label) {
  if (!Array.isArray(sccs)) throw makeValidationError(`${label} must be an array`);
  for (let i = 0; i < sccs.length; i++) {
    const entry = sccs[i];
    const sLabel = `${label}[${i}]`;
    if (!isPlainObject(entry)) throw makeValidationError(`${sLabel} must be a plain object`);
    assertStringList(entry.nodes, `${sLabel}.nodes`);
    if (entry.nodes.length < 3) throw makeValidationError(`${sLabel}.nodes must contain at least 3 nodes`);
    const seenNodes = new Set();
    for (const node of entry.nodes) {
      if (seenNodes.has(node)) throw makeValidationError(`${sLabel}.nodes contains duplicate node '${node}'`);
      seenNodes.add(node);
    }
    if (!Number.isInteger(entry.edges) || entry.edges < entry.nodes.length) {
      throw makeValidationError(`${sLabel}.edges must be an integer >= ${entry.nodes.length}`);
    }
  }
}

function validateBaseline(baseline, label) {
  if (!isPlainObject(baseline)) throw makeValidationError(`${label} must be a plain object`);
  if (baseline.edges !== undefined) {
    if (!isPlainObject(baseline.edges)) throw makeValidationError(`${label}.edges must be a plain object`);
    for (const [k, list] of Object.entries(baseline.edges)) assertStringList(list, `${label}.edges["${k}"]`);
  }
  if (baseline.cycles !== undefined) assertStringList(baseline.cycles, `${label}.cycles`);
  if (baseline.sccs !== undefined) validateBaselineSccs(baseline.sccs, `${label}.sccs`);
}

export function validateBoundariesSection(boundaries, prefix = '.ratchet.json') {
  const label = `${prefix}.boundaries`;
  if (typeof boundaries === 'string') return assertMode(boundaries, label);
  if (!isPlainObject(boundaries)) {
    throw makeValidationError(`${label} must be 'off'|'warn'|'error' or a plain object`);
  }
  if (boundaries.mode !== undefined) assertMode(boundaries.mode, `${label}.mode`);
  if (boundaries.noCycles !== undefined) validateNoCycles(boundaries.noCycles, `${label}.noCycles`);
  assertOptionalBool(boundaries.includeTests, `${label}.includeTests`);
  assertOptionalBool(boundaries.ignoreTypeImports, `${label}.ignoreTypeImports`);
  if (boundaries.exclude !== undefined) assertStringList(boundaries.exclude, `${label}.exclude`);
  if (boundaries.aliases !== undefined) {
    if (!isPlainObject(boundaries.aliases)) throw makeValidationError(`${label}.aliases must be a plain object`);
    for (const [k, v] of Object.entries(boundaries.aliases)) {
      assertNonEmptyStr(k, `${label}.aliases key`);
      assertNonEmptyStr(v, `${label}.aliases["${k}"]`);
    }
  }
  const seenIds = new Set();
  if (boundaries.rules !== undefined) {
    if (!Array.isArray(boundaries.rules)) throw makeValidationError(`${label}.rules must be an array`);
    for (let i = 0; i < boundaries.rules.length; i++) validateBoundaryRule(boundaries.rules[i], i, label, seenIds);
  }
  if (boundaries.encapsulate !== undefined) {
    if (!Array.isArray(boundaries.encapsulate)) throw makeValidationError(`${label}.encapsulate must be an array`);
    for (let i = 0; i < boundaries.encapsulate.length; i++) {
      validateEncapsulateEntry(boundaries.encapsulate[i], i, label, seenIds);
    }
  }
  if (boundaries.baseline !== undefined) validateBaseline(boundaries.baseline, `${label}.baseline`);
}
