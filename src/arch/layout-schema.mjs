import path from 'node:path';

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

function assertStringList(val, label, { nonEmpty = false } = {}) {
  if (!Array.isArray(val)) throw makeValidationError(`${label} must be an array of strings`);
  if (nonEmpty && val.length === 0) throw makeValidationError(`${label} must be a non-empty array`);
  for (let i = 0; i < val.length; i++) assertNonEmptyStr(val[i], `${label}[${i}]`);
}

function assertContainedRelDir(dir, label) {
  assertNonEmptyStr(dir, label);
  if (path.isAbsolute(dir) || /^[A-Za-z]:[\\/]/.test(dir)) {
    throw makeValidationError(`${label} must be a repository-relative path`);
  }
  const norm = path.posix.normalize(dir.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (norm === '..' || norm.startsWith('../')) {
    throw makeValidationError(`${label} must not escape repository root`);
  }
}

function validateLayoutRule(rule, idx, label, seenIds) {
  const rLabel = `${label}.rules[${idx}]`;
  if (!isPlainObject(rule)) throw makeValidationError(`${rLabel} must be a plain object`);
  assertNonEmptyStr(rule.id, `${rLabel}.id`);
  if (seenIds.has(rule.id)) throw makeValidationError(`${rLabel}.id '${rule.id}' is duplicated`);
  seenIds.add(rule.id);

  assertContainedRelDir(rule.dir, `${rLabel}.dir`);
  if (rule.mode !== undefined) assertMode(rule.mode, `${rLabel}.mode`);
  if (rule.message !== undefined) assertNonEmptyStr(rule.message, `${rLabel}.message`);
  assertOptionalBool(rule.denyRootFiles, `${rLabel}.denyRootFiles`);
  assertOptionalBool(rule.trackedOnly, `${rLabel}.trackedOnly`);
  if (rule.allowSubdirs !== undefined) assertStringList(rule.allowSubdirs, `${rLabel}.allowSubdirs`);
  if (rule.denySubdirs !== undefined) assertStringList(rule.denySubdirs, `${rLabel}.denySubdirs`);
  if (rule.allowRootFiles !== undefined) assertStringList(rule.allowRootFiles, `${rLabel}.allowRootFiles`);
  if (rule.denyExtensions !== undefined) assertStringList(rule.denyExtensions, `${rLabel}.denyExtensions`, { nonEmpty: true });
  if (rule.allowExtensions !== undefined) assertStringList(rule.allowExtensions, `${rLabel}.allowExtensions`, { nonEmpty: true });
  if (rule.exclude !== undefined) assertStringList(rule.exclude, `${rLabel}.exclude`);
  if (rule.maxEntries !== undefined && (!Number.isInteger(rule.maxEntries) || rule.maxEntries <= 0)) {
    throw makeValidationError(`${rLabel}.maxEntries must be a positive integer`);
  }

  const hasConstraint =
    rule.allowSubdirs !== undefined ||
    (rule.denySubdirs?.length ?? 0) > 0 ||
    rule.denyRootFiles === true ||
    (rule.denyExtensions?.length ?? 0) > 0 ||
    (rule.allowExtensions?.length ?? 0) > 0 ||
    rule.maxEntries !== undefined;
  if (!hasConstraint) {
    throw makeValidationError(
      `${rLabel} must specify at least one constraint (allowSubdirs, denySubdirs, denyRootFiles, denyExtensions, allowExtensions, or maxEntries)`
    );
  }
}

export function validateLayoutSection(layout, prefix = '.ratchet.json') {
  const label = `${prefix}.layout`;
  if (typeof layout === 'string') return assertMode(layout, label);
  if (!isPlainObject(layout)) throw makeValidationError(`${label} must be 'off'|'warn'|'error' or a plain object`);
  if (layout.mode !== undefined) assertMode(layout.mode, `${label}.mode`);
  if (layout.rules !== undefined) {
    if (!Array.isArray(layout.rules)) throw makeValidationError(`${label}.rules must be an array`);
    const seenIds = new Set();
    for (let i = 0; i < layout.rules.length; i++) validateLayoutRule(layout.rules[i], i, label, seenIds);
  }
  if (layout.baseline !== undefined) {
    if (!isPlainObject(layout.baseline)) throw makeValidationError(`${label}.baseline must be a plain object`);
    for (const [k, list] of Object.entries(layout.baseline)) assertStringList(list, `${label}.baseline["${k}"]`);
  }
}

function normalizeExt(raw) {
  const clean = String(raw).trim().toLowerCase();
  return clean.startsWith('.') ? clean : `.${clean}`;
}

function normalizeDir(raw) {
  const clean = path.posix.normalize(String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || '.');
  return clean === '' ? '.' : clean;
}

export function resolveLayoutConfig(raw) {
  const disabled = { enabled: false, mode: 'off', rules: [], baseline: {} };
  if (raw === undefined || raw === null || raw === false) return disabled;
  if (typeof raw === 'string') return disabled;
  if (!isPlainObject(raw)) return disabled;
  const mode = VALID_MODES.includes(raw.mode) ? raw.mode : 'error';
  if (mode === 'off') return disabled;
  const rules = Array.isArray(raw.rules)
    ? raw.rules.map(r => ({
        id: r.id,
        dir: normalizeDir(r.dir),
        mode: VALID_MODES.includes(r.mode) ? r.mode : mode,
        message: r.message ?? '',
        allowSubdirs: Array.isArray(r.allowSubdirs) ? [...r.allowSubdirs] : null,
        denySubdirs: Array.isArray(r.denySubdirs) ? [...r.denySubdirs] : [],
        denyRootFiles: r.denyRootFiles === true,
        allowRootFiles: Array.isArray(r.allowRootFiles) ? [...r.allowRootFiles] : [],
        denyExtensions: Array.isArray(r.denyExtensions) ? r.denyExtensions.map(normalizeExt) : [],
        allowExtensions: Array.isArray(r.allowExtensions) ? r.allowExtensions.map(normalizeExt) : null,
        maxEntries: Number.isInteger(r.maxEntries) ? r.maxEntries : null,
        trackedOnly: r.trackedOnly === true,
        exclude: Array.isArray(r.exclude) ? [...r.exclude] : [],
      }))
    : [];
  const baseline = {};
  if (isPlainObject(raw.baseline)) {
    for (const [k, v] of Object.entries(raw.baseline)) {
      baseline[k] = Array.isArray(v) ? [...v] : [];
    }
  }
  const enabled = rules.some(r => r.mode !== 'off');
  return { enabled, mode, rules, baseline };
}
