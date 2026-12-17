const isPlainObject = val => val !== null && typeof val === 'object' && !Array.isArray(val);

const TSCONFIG_FILE_RE = /^tsconfig(?:\.[^/]+)?\.json$/i;
const JSON_LINTER_FILE_RE = /^(?:\.eslintrc|\.oxlintrc|oxlintrc|biome)\.jsonc?$/i;
const PY_TOML_FILE_RE = /^(?:\.?ruff|pyproject)\.toml$/i;

const TS_STRICT_FAMILY = new Set([
  'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply',
  'strictPropertyInitialization', 'noImplicitThis', 'alwaysStrict',
]);
const TS_STRICT_FLAGS = [
  'strict', ...TS_STRICT_FAMILY, 'noUnusedLocals', 'noUnusedParameters', 'noImplicitReturns',
  'noFallthroughCasesInSwitch', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'checkJs',
];
const TS_SKIP_FLAGS = ['skipLibCheck', 'skipDefaultLibCheck'];
const PY_BOOL_STRICT_KEYS = new Set(['strict', 'disallow_untyped_defs', 'check_untyped_defs', 'warn_return_any']);
const PY_LIST_EXEMPT_KEYS = new Set(['ignore', 'extend-ignore', 'exclude', 'extend-exclude']);

function getToolchainConfigKind(rel) {
  const base = String(rel ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  if (TSCONFIG_FILE_RE.test(base)) return 'tsconfig';
  if (JSON_LINTER_FILE_RE.test(base)) return 'json-linter';
  if (PY_TOML_FILE_RE.test(base)) return 'py-toml';
  return null;
}

export function isToolchainConfigFile(rel) {
  return getToolchainConfigKind(rel) !== null;
}

function diffAddedExempts(oldArr, newArr, label, relaxations) {
  if (!Array.isArray(newArr)) return;
  const oSet = new Set(Array.isArray(oldArr) ? oldArr : []);
  const added = newArr.filter(item => !oSet.has(item));
  if (added.length > 0) relaxations.push(`adding to ${label} (${added.slice(0, 2).join(', ')})`);
}

function stripJsoncComments(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const nxt = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && nxt === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && nxt === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripJsonTrailingCommas(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (raw[j] === '}' || raw[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function parseJsoncSafe(raw) {
  if (typeof raw !== 'string') return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(stripJsonTrailingCommas(stripJsoncComments(raw))) };
  } catch {
    return { ok: false, value: null };
  }
}

function diffTsconfigStrictness(oldCfg, newCfg, relaxations) {
  const oldCo = isPlainObject(oldCfg.compilerOptions) ? oldCfg.compilerOptions : {};
  const newCo = isPlainObject(newCfg.compilerOptions) ? newCfg.compilerOptions : {};
  for (const k of TS_STRICT_FLAGS) {
    const wasOn = oldCo[k] === true || (oldCo.strict === true && TS_STRICT_FAMILY.has(k) && oldCo[k] !== false);
    if (wasOn && newCo[k] === false) relaxations.push(`disabling compilerOptions.${k}`);
    else if (k === 'strict' && oldCo.strict === true && newCo.strict === undefined) {
      relaxations.push('removing compilerOptions.strict');
    }
  }
  for (const k of TS_SKIP_FLAGS) {
    if (oldCo[k] !== true && newCo[k] === true) relaxations.push(`enabling compilerOptions.${k}`);
  }
  diffAddedExempts(oldCfg.exclude, newCfg.exclude, 'tsconfig.exclude', relaxations);
}

function normalizeLinterRuleSeverity(val) {
  const head = Array.isArray(val) ? val[0] : (isPlainObject(val) ? val.level : val);
  if (head === 2 || head === 'error') return 2;
  if (head === 1 || head === 'warn' || head === 'warning') return 1;
  if (head === 0 || head === 'off') return 0;
  return undefined;
}

function collectLinterRulesMap(cfg) {
  const map = new Map();
  if (isPlainObject(cfg.rules)) {
    for (const [id, val] of Object.entries(cfg.rules)) {
      const sev = normalizeLinterRuleSeverity(val);
      if (sev !== undefined) map.set(id, sev);
    }
  }
  if (isPlainObject(cfg.linter?.rules)) {
    for (const [group, entry] of Object.entries(cfg.linter.rules)) {
      if (!isPlainObject(entry)) continue;
      for (const [id, val] of Object.entries(entry)) {
        const sev = normalizeLinterRuleSeverity(val);
        if (sev !== undefined) map.set(`${group}/${id}`, sev);
      }
    }
  }
  return map;
}

function diffJsonLinterStrictness(oldCfg, newCfg, relaxations) {
  if (oldCfg.linter?.enabled !== false && newCfg.linter?.enabled === false) {
    relaxations.push('disabling linter.enabled');
  }
  if (oldCfg.linter?.rules?.recommended === true && newCfg.linter?.rules?.recommended === false) {
    relaxations.push('disabling linter.rules.recommended');
  }
  const oldRules = collectLinterRulesMap(oldCfg);
  const newRules = collectLinterRulesMap(newCfg);
  for (const [id, newSev] of newRules) {
    const oldSev = oldRules.get(id);
    if (oldSev !== undefined && newSev < oldSev) relaxations.push(`weakening rule "${id}"`);
    else if (oldSev === undefined && newSev === 0) relaxations.push(`disabling rule "${id}"`);
  }
  diffAddedExempts(oldCfg.ignorePatterns, newCfg.ignorePatterns, 'ignorePatterns', relaxations);
  diffAddedExempts(oldCfg.files?.ignore, newCfg.files?.ignore, 'files.ignore', relaxations);
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parsePyStrictSections(raw, isRuffFile) {
  const sections = new Map();
  let curSec = isRuffFile ? 'ruff' : '';
  const lines = String(raw ?? '').split('\n');
  const getSec = name => {
    if (!sections.has(name)) sections.set(name, { bools: {}, strings: {}, lists: {} });
    return sections.get(name);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      const name = secMatch[1].trim();
      if (isRuffFile) curSec = (name === 'lint' || name.startsWith('lint.')) ? 'ruff' : '';
      else if (name === 'tool.mypy') curSec = 'mypy';
      else if (name === 'tool.pyright') curSec = 'pyright';
      else if (name === 'tool.ruff' || name === 'tool.ruff.lint') curSec = 'ruff';
      else curSec = '';
      continue;
    }
    if (!curSec) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    let val = kv[2].trim();
    const bucket = getSec(curSec);
    if (val === 'true' || val === 'false') {
      bucket.bools[key] = val === 'true';
    } else if (/^["'][^"']*["']$/.test(val)) {
      bucket.strings[key] = val.slice(1, -1);
    } else if (val.startsWith('[') && PY_LIST_EXEMPT_KEYS.has(key)) {
      while (!val.includes(']') && i + 1 < lines.length) {
        i++;
        val += ` ${stripTomlComment(lines[i]).trim()}`;
      }
      const items = [...val.matchAll(/["']([^"']+)["']/g)].map(m => m[1]);
      bucket.lists[key] = [...(bucket.lists[key] ?? []), ...items];
    }
  }
  return sections;
}

function diffPyTomlStrictness(rel, oldRaw, newRaw, relaxations) {
  const isRuffFile = /^\.?ruff\.toml$/i.test(String(rel).replace(/\\/g, '/').split('/').pop() ?? '');
  const oldSecs = parsePyStrictSections(oldRaw, isRuffFile);
  const newSecs = parsePyStrictSections(newRaw, isRuffFile);
  for (const sec of new Set([...oldSecs.keys(), ...newSecs.keys()])) {
    const o = oldSecs.get(sec) ?? { bools: {}, strings: {}, lists: {} };
    const n = newSecs.get(sec) ?? { bools: {}, strings: {}, lists: {} };
    for (const k of PY_BOOL_STRICT_KEYS) {
      if (o.bools[k] === true && n.bools[k] === false) relaxations.push(`disabling ${sec}.${k}`);
    }
    if (o.bools.ignore_errors !== true && n.bools.ignore_errors === true) {
      relaxations.push(`enabling ${sec}.ignore_errors`);
    }
    if (o.strings.typeCheckingMode !== 'off' && n.strings.typeCheckingMode === 'off') {
      relaxations.push(`disabling ${sec}.typeCheckingMode`);
    }
    for (const k of PY_LIST_EXEMPT_KEYS) {
      diffAddedExempts(o.lists[k], n.lists[k], `${sec}.${k}`, relaxations);
    }
  }
}

export function classifyToolchainConfigEdit(rel, oldRaw, newRaw) {
  const kind = getToolchainConfigKind(rel);
  if (!kind || oldRaw === null || oldRaw === undefined) return { allow: true, relaxations: [] };
  if (newRaw === null) return { allow: false, relaxations: ['deleting toolchain strictness config'] };
  if (typeof newRaw !== 'string' || oldRaw === newRaw) return { allow: true, relaxations: [] };

  const relaxations = [];
  if (kind === 'tsconfig' || kind === 'json-linter') {
    const o = parseJsoncSafe(oldRaw);
    const n = parseJsoncSafe(newRaw);
    if (!o.ok || !n.ok || !isPlainObject(o.value) || !isPlainObject(n.value)) {
      return { allow: true, relaxations: [] };
    }
    if (kind === 'tsconfig') diffTsconfigStrictness(o.value, n.value, relaxations);
    else diffJsonLinterStrictness(o.value, n.value, relaxations);
  } else if (kind === 'py-toml') {
    diffPyTomlStrictness(rel, oldRaw, newRaw, relaxations);
  }
  return { allow: relaxations.length === 0, relaxations };
}
