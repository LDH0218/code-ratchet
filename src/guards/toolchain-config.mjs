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
const MYPY_STRICT_FAMILY = new Set([
  'disallow_untyped_defs',
  'check_untyped_defs',
  'warn_return_any',
  'disallow_any_generics',
  'disallow_subclassing_any',
  'disallow_untyped_calls',
  'disallow_incomplete_defs',
  'disallow_untyped_decorators',
  'warn_redundant_casts',
  'warn_unused_ignores',
  'no_implicit_reexport',
  'strict_equality',
  'extra_checks',
]);
const PY_BOOL_STRICT_KEYS = new Set(['strict', 'disallow_untyped_defs', 'check_untyped_defs', 'warn_return_any']);
const PY_LIST_EXEMPT_KEYS = new Set(['ignore', 'extend-ignore', 'exclude', 'extend-exclude']);
const PYRIGHT_MODE_RANK = { off: 0, basic: 1, standard: 2, strict: 3 };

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

const GLOB_META_RE = /[*?[\]{}]/;
const PY_PATH_EXEMPT_KEYS = new Set(['exclude', 'extend-exclude']);

function normalizePathIgnorePattern(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.startsWith('!')) return null;
  const stripped = trimmed.replace(/^(?:\.\/)+/, '');
  if (!stripped || stripped.includes('..') || /[{}|]/.test(stripped)) return null;
  return stripped;
}

function compileOldPathIgnoreMatchers(oldList) {
  if (oldList.some(item => typeof item === 'string' && item.trim().startsWith('!'))) return null;
  const matchers = [];
  for (const raw of oldList) {
    const norm = normalizePathIgnorePattern(raw);
    if (!norm) continue;
    const anchored = norm.startsWith('/');
    const body = anchored ? norm.slice(1) : norm;
    let recursivePrefix = null;
    if (body.endsWith('/**')) {
      const candidate = body.slice(0, -3).replace(/\/+$/, '');
      if (candidate && !GLOB_META_RE.test(candidate)) recursivePrefix = candidate;
    } else if (body.endsWith('/')) {
      const candidate = body.replace(/\/+$/, '');
      if (candidate && !GLOB_META_RE.test(candidate)) recursivePrefix = candidate;
    }
    matchers.push({ norm, anchored, recursivePrefix });
  }
  return matchers;
}

function isCoveredByOldPathIgnore(item, matchers) {
  if (!matchers || matchers.length === 0) return false;
  const norm = normalizePathIgnorePattern(item);
  if (!norm) return false;
  const anchored = norm.startsWith('/');
  const body = anchored ? norm.slice(1) : norm;
  return matchers.some(m => (
    m.norm === norm || (m.recursivePrefix !== null && m.anchored === anchored && body.startsWith(`${m.recursivePrefix}/`))
  ));
}

function diffAddedExempts(oldArr, newArr, label, relaxations, { isPathGlob = false } = {}) {
  if (!Array.isArray(newArr)) return;
  const oldList = Array.isArray(oldArr) ? oldArr : [];
  const oSet = new Set(oldList);
  const pathMatchers = isPathGlob ? compileOldPathIgnoreMatchers(oldList) : null;
  const added = newArr.filter(item => !oSet.has(item) && !(isPathGlob && isCoveredByOldPathIgnore(item, pathMatchers)));
  if (added.length > 0) relaxations.push(`adding to ${label} (${added.slice(0, 2).join(', ')})`);
}

function normalizeExtendsList(val) {
  if (typeof val === 'string') return [val];
  if (Array.isArray(val)) return val.every(item => typeof item === 'string') ? val : null;
  return null;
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
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  try {
    return { ok: true, value: JSON.parse(stripJsonTrailingCommas(stripJsoncComments(clean))) };
  } catch {
    return { ok: false, value: null };
  }
}

function sameTsExtends(oldVal, newVal) {
  const o = normalizeExtendsList(oldVal);
  const n = normalizeExtendsList(newVal);
  if (!o || !n || o.length !== n.length) return false;
  return o.every((item, idx) => item === n[idx]);
}

function diffTsScopeField(oldCfg, newCfg, key, otherKey, relaxations) {
  const oldVal = oldCfg[key];
  const newVal = newCfg[key];
  if (newVal !== undefined && !Array.isArray(newVal)) {
    relaxations.push(`invalid tsconfig.${key}`);
    return;
  }
  if (Array.isArray(oldVal)) {
    if (Array.isArray(newVal)) {
      const nSet = new Set(newVal);
      const removed = oldVal.filter(item => !nSet.has(item));
      if (removed.length > 0) relaxations.push(`removing from tsconfig.${key} (${removed.slice(0, 2).join(', ')})`);
    } else if (Array.isArray(newCfg[otherKey])) {
      relaxations.push(`removing tsconfig.${key} while keeping tsconfig.${otherKey}`);
    }
    return;
  }
  if (!Array.isArray(oldCfg[otherKey]) && Array.isArray(newVal)) {
    relaxations.push(`narrowing tsconfig.${key}`);
  }
}

function diffTsconfigStrictness(oldCfg, newCfg, relaxations) {
  const hasExtends = oldCfg.extends !== undefined;
  if (hasExtends) {
    if (newCfg.extends === undefined) relaxations.push('removing tsconfig.extends');
    else if (!sameTsExtends(oldCfg.extends, newCfg.extends)) relaxations.push('modifying tsconfig.extends');
  }
  const oldCo = isPlainObject(oldCfg.compilerOptions) ? oldCfg.compilerOptions : {};
  const newCo = isPlainObject(newCfg.compilerOptions) ? newCfg.compilerOptions : {};
  for (const k of TS_STRICT_FLAGS) {
    const wasOn = oldCo[k] === true || (oldCo.strict === true && TS_STRICT_FAMILY.has(k) && oldCo[k] !== false);
    if (oldCo[k] === true && newCo[k] !== true) {
      relaxations.push(
        newCo[k] === false
          ? `disabling compilerOptions.${k}`
          : newCo[k] === undefined
            ? `removing compilerOptions.${k}`
            : `invalidating compilerOptions.${k}`
      );
    } else if (wasOn && newCo[k] !== undefined && newCo[k] !== true) {
      relaxations.push(`disabling compilerOptions.${k}`);
    } else if (hasExtends && newCo[k] !== undefined && newCo[k] !== true && (oldCo[k] === undefined || oldCo[k] === true)) {
      relaxations.push(`disabling inherited compilerOptions.${k}`);
    }
  }
  for (const k of TS_SKIP_FLAGS) {
    if (oldCo[k] !== true && newCo[k] === true) relaxations.push(`enabling compilerOptions.${k}`);
  }
  diffTsScopeField(oldCfg, newCfg, 'include', 'files', relaxations);
  diffTsScopeField(oldCfg, newCfg, 'files', 'include', relaxations);
  diffAddedExempts(oldCfg.exclude, newCfg.exclude, 'tsconfig.exclude', relaxations, { isPathGlob: true });
}

function normalizeLinterRuleSeverity(val) {
  const head = Array.isArray(val) ? val[0] : (isPlainObject(val) ? val.level : val);
  if (head === 2 || head === 'error') return 2;
  if (head === 1 || head === 'warn' || head === 'warning') return 1;
  if (head === 0 || head === 'off') return 0;
  return undefined;
}

function collectSeverityObjectMap(obj) {
  const map = new Map();
  if (!isPlainObject(obj)) return map;
  for (const [id, val] of Object.entries(obj)) {
    const sev = normalizeLinterRuleSeverity(val);
    if (sev !== undefined) map.set(id, sev);
  }
  return map;
}

function collectLinterRulesMap(cfg) {
  const map = collectSeverityObjectMap(cfg.rules);
  if (isPlainObject(cfg.linter?.rules)) {
    for (const [group, entry] of Object.entries(cfg.linter.rules)) {
      if (group === 'recommended' || group === 'all') continue;
      if (!isPlainObject(entry)) {
        const sev = normalizeLinterRuleSeverity(entry);
        if (sev !== undefined) map.set(group, sev);
        continue;
      }
      for (const [id, val] of Object.entries(entry)) {
        if (id === 'recommended' || id === 'all') continue;
        const sev = normalizeLinterRuleSeverity(val);
        if (sev !== undefined) map.set(`${group}/${id}`, sev);
      }
    }
  }
  return map;
}

function diffBiomeRuleToggles(oldRules, newRules, prefix, relaxations) {
  const o = isPlainObject(oldRules) ? oldRules : {};
  const n = isPlainObject(newRules) ? newRules : {};
  if (o.recommended !== false && n.recommended === false) {
    relaxations.push(`disabling ${prefix}rules.recommended`);
  }
  if (o.all !== false && n.all === false) {
    relaxations.push(`disabling ${prefix}rules.all`);
  } else if (o.all === true && n.all === undefined) {
    relaxations.push(`removing ${prefix}rules.all`);
  }
  const groups = new Set([...Object.keys(o), ...Object.keys(n)]);
  for (const group of groups) {
    if (group === 'recommended' || group === 'all') continue;
    const og = isPlainObject(o[group]) ? o[group] : {};
    const ng = isPlainObject(n[group]) ? n[group] : {};
    if (og.recommended !== false && ng.recommended === false) {
      relaxations.push(`disabling ${prefix}rules.${group}.recommended`);
    }
    if (og.all !== false && ng.all === false) {
      relaxations.push(`disabling ${prefix}rules.${group}.all`);
    } else if (og.all === true && ng.all === undefined) {
      relaxations.push(`removing ${prefix}rules.${group}.all`);
    }
  }
}

function diffSeverityMap(oldMap, newMap, kindLabel, relaxations, baselineMap = null) {
  for (const [id, newSev] of newMap) {
    const oldSev = oldMap.get(id);
    if (oldSev !== undefined && newSev < oldSev) {
      relaxations.push(`weakening ${kindLabel} "${id}"`);
    } else if (oldSev === undefined && newSev === 0) {
      relaxations.push(`disabling ${kindLabel} "${id}"`);
    } else if (oldSev === undefined && baselineMap?.has(id) && newSev < baselineMap.get(id)) {
      relaxations.push(`weakening ${kindLabel} "${id}"`);
    }
  }
  for (const [id, oldSev] of oldMap) {
    if (oldSev > 0 && !newMap.has(id)) relaxations.push(`removing ${kindLabel} "${id}"`);
  }
}

function diffLinterExtends(oldVal, newVal, relaxations) {
  const oldList = normalizeExtendsList(oldVal);
  if (!oldList || oldList.length === 0) return;
  if (newVal === undefined) {
    relaxations.push('removing linter extends');
    return;
  }
  const newList = normalizeExtendsList(newVal);
  if (!newList) {
    relaxations.push('invalidating linter extends');
    return;
  }
  const nSet = new Set(newList);
  const removed = oldList.filter(item => !nSet.has(item));
  if (removed.length > 0) relaxations.push(`removing from linter extends (${removed.slice(0, 2).join(', ')})`);
}

function overrideSignature(entry) {
  const norm = v => (typeof v === 'string' ? [v] : Array.isArray(v) ? [...v].sort() : []);
  return JSON.stringify({
    files: norm(entry.files),
    excludedFiles: norm(entry.excludedFiles),
    include: norm(entry.include),
    includes: norm(entry.includes),
  });
}

function indexOverrides(list) {
  const map = new Map();
  const seen = new Map();
  if (!Array.isArray(list)) return map;
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    const sig = overrideSignature(entry);
    const idx = seen.get(sig) ?? 0;
    seen.set(sig, idx + 1);
    map.set(`${sig}#${idx}`, entry);
  }
  return map;
}

function hasStrictOverrideConfig(entry) {
  if (entry.linter?.enabled === true) return true;
  if (entry.linter?.rules?.recommended === true || entry.linter?.rules?.all === true) return true;
  if (isPlainObject(entry.linter?.rules)) {
    for (const [group, val] of Object.entries(entry.linter.rules)) {
      if (group === 'recommended' || group === 'all') continue;
      if (isPlainObject(val) && (val.recommended === true || val.all === true)) return true;
    }
  }
  for (const sev of collectLinterRulesMap(entry).values()) {
    if (sev > 0) return true;
  }
  for (const sev of collectSeverityObjectMap(entry.categories).values()) {
    if (sev > 0) return true;
  }
  const exts = normalizeExtendsList(entry.extends);
  return Boolean(exts && exts.length > 0);
}

function diffLinterOverrides(oldList, newList, topOldRules, topOldCats, relaxations) {
  const oldMap = indexOverrides(oldList);
  const newMap = indexOverrides(newList);
  for (const [key, oldEntry] of oldMap) {
    if (!newMap.has(key) && hasStrictOverrideConfig(oldEntry)) {
      relaxations.push('removing or narrowing strict linter override');
    }
  }
  for (const [key, newEntry] of newMap) {
    const oldEntry = oldMap.get(key);
    const newRules = collectLinterRulesMap(newEntry);
    const newCats = collectSeverityObjectMap(newEntry.categories);
    if (!oldEntry) {
      if (newEntry.linter?.enabled === false) relaxations.push('disabling override linter.enabled');
      diffBiomeRuleToggles(undefined, newEntry.linter?.rules, 'override linter.', relaxations);
      for (const [id, sev] of newRules) {
        if (sev === 0) relaxations.push(`disabling override rule "${id}"`);
        else if (topOldRules.has(id) && sev < topOldRules.get(id)) relaxations.push(`weakening override rule "${id}"`);
      }
      for (const [id, sev] of newCats) {
        if (sev === 0) relaxations.push(`disabling override category "${id}"`);
        else if (topOldCats.has(id) && sev < topOldCats.get(id)) relaxations.push(`weakening override category "${id}"`);
      }
      continue;
    }
    if (oldEntry.linter?.enabled !== false && newEntry.linter?.enabled === false) {
      relaxations.push('disabling override linter.enabled');
    }
    diffBiomeRuleToggles(oldEntry.linter?.rules, newEntry.linter?.rules, 'override linter.', relaxations);
    diffLinterExtends(oldEntry.extends, newEntry.extends, relaxations);
    diffSeverityMap(collectLinterRulesMap(oldEntry), newRules, 'override rule', relaxations, topOldRules);
    diffSeverityMap(collectSeverityObjectMap(oldEntry.categories), newCats, 'override category', relaxations, topOldCats);
  }
}

function normalizeIgnorePatterns(val) {
  if (typeof val === 'string') return [val];
  return Array.isArray(val) ? val : null;
}

function diffJsonLinterStrictness(oldCfg, newCfg, relaxations) {
  if (oldCfg.linter?.enabled !== false && newCfg.linter?.enabled === false) {
    relaxations.push('disabling linter.enabled');
  }
  diffBiomeRuleToggles(oldCfg.linter?.rules, newCfg.linter?.rules, 'linter.', relaxations);
  diffLinterExtends(oldCfg.extends, newCfg.extends, relaxations);
  const topOldRules = collectLinterRulesMap(oldCfg);
  const topOldCats = collectSeverityObjectMap(oldCfg.categories);
  diffSeverityMap(topOldRules, collectLinterRulesMap(newCfg), 'rule', relaxations);
  diffSeverityMap(topOldCats, collectSeverityObjectMap(newCfg.categories), 'category', relaxations);
  diffLinterOverrides(oldCfg.overrides, newCfg.overrides, topOldRules, topOldCats, relaxations);
  if (newCfg.ignorePatterns !== undefined && normalizeIgnorePatterns(newCfg.ignorePatterns) === null) {
    relaxations.push('invalid ignorePatterns');
  } else {
    diffAddedExempts(
      normalizeIgnorePatterns(oldCfg.ignorePatterns),
      normalizeIgnorePatterns(newCfg.ignorePatterns),
      'ignorePatterns',
      relaxations,
      { isPathGlob: true }
    );
  }
  diffAddedExempts(oldCfg.files?.ignore, newCfg.files?.ignore, 'files.ignore', relaxations, { isPathGlob: true });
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

function splitTomlKeyValue(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '=') {
      const rawKey = line.slice(0, i).trim();
      const rawVal = line.slice(i + 1).trim();
      return rawKey && rawVal ? [rawKey, rawVal] : null;
    }
  }
  return null;
}

function unquoteTomlPart(part) {
  const s = part.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  return s;
}

function splitTomlPathParts(rawPath) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < rawPath.length; i++) {
    const ch = rawPath[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"') { cur += rawPath[++i] ?? ''; }
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(unquoteTomlPart(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(unquoteTomlPart(cur));
  return parts;
}

function isTomlDelimClosed(str, openCh, closeCh) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) return true;
    }
  }
  return false;
}

function extractTomlStringItems(str) {
  const items = [];
  for (const m of str.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)) {
    items.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2]);
  }
  return items;
}

function parseTomlInlinePerFileIgnores(str, bucket) {
  const inner = str.trim().replace(/^\{/, '').replace(/\}$/, '');
  let pos = 0;
  while (pos < inner.length) {
    while (pos < inner.length && /[\s,]/.test(inner[pos])) pos++;
    if (pos >= inner.length) break;
    const eqIdx = inner.indexOf('=', pos);
    if (eqIdx === -1) break;
    const filePat = unquoteTomlPart(inner.slice(pos, eqIdx));
    let vStart = eqIdx + 1;
    while (vStart < inner.length && /\s/.test(inner[vStart])) vStart++;
    let vEnd = vStart;
    let depth = 0;
    let quote = null;
    for (; vEnd < inner.length; vEnd++) {
      const ch = inner[vEnd];
      if (quote) {
        if (ch === '\\' && quote === '"') vEnd++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') {
        depth++;
      } else if (ch === ']') {
        depth--;
      } else if (ch === ',' && depth === 0) {
        break;
      }
    }
    const items = extractTomlStringItems(inner.slice(vStart, vEnd));
    if (filePat && items.length > 0) {
      const tagged = items.map(code => `${filePat}:${code}`);
      bucket.lists['per-file-ignores'] = [...(bucket.lists['per-file-ignores'] ?? []), ...tagged];
    }
    pos = vEnd + 1;
  }
}

function resolvePyTomlTarget(curTableParts, isArrayTable, rawKey, isRuffFile) {
  if (!isRuffFile && isArrayTable) {
    if (curTableParts.length === 3 && curTableParts[0] === 'tool' && curTableParts[1] === 'mypy' && curTableParts[2] === 'overrides') {
      return { kind: 'mypy-override', key: unquoteTomlPart(rawKey) };
    }
    return null;
  }
  if (isArrayTable) return null;
  const keyParts = splitTomlPathParts(rawKey);
  if (keyParts.length === 0) return null;
  const full = isRuffFile ? ['tool', 'ruff', ...curTableParts, ...keyParts] : [...curTableParts, ...keyParts];
  if (full[0] !== 'tool') return null;
  if ((full[1] === 'mypy' || full[1] === 'pyright') && full.length === 3) {
    return { kind: 'kv', sec: full[1], key: full[2] };
  }
  if (full[1] === 'ruff') {
    if (full.length === 3) return { kind: 'kv', sec: 'ruff', key: full[2] };
    if (full.length === 4 && full[2] === 'lint') return { kind: 'kv', sec: 'ruff', key: full[3] };
    if (full.length === 4 && full[2] === 'per-file-ignores') return { kind: 'per-file-ignores', sec: 'ruff', filePat: full[3] };
    if (full.length === 5 && full[2] === 'lint' && full[3] === 'per-file-ignores') {
      return { kind: 'per-file-ignores', sec: 'ruff', filePat: full[4] };
    }
  }
  return null;
}

function findTomlTripleClose(str, delim) {
  if (delim === "'''") return str.indexOf("'''", 3);
  for (let i = 3; i + 2 < str.length; i++) {
    if (str[i] === '\\') { i++; continue; }
    if (str[i] === '"' && str[i + 1] === '"' && str[i + 2] === '"') return i;
  }
  return -1;
}

function parseTomlScalarString(val) {
  if (val.startsWith('"""') && val.endsWith('"""') && val.length >= 6) {
    return val.slice(3, -3).replace(/\\(["\\])/g, '$1');
  }
  if (val.startsWith("'''") && val.endsWith("'''") && val.length >= 6) {
    return val.slice(3, -3);
  }
  if (/^(?:"(?:\\.|[^"\\])*"|'[^']*')$/.test(val)) return unquoteTomlPart(val);
  return null;
}

function recordPyTomlValue(target, val, getSec) {
  if (target.kind === 'mypy-override') {
    if (target.key === 'ignore_errors' && val === 'true') getSec('mypy').overrideIgnoreCount++;
    return;
  }
  const bucket = getSec(target.sec);
  if (target.kind === 'per-file-ignores') {
    const items = extractTomlStringItems(val);
    if (items.length > 0) {
      const tagged = items.map(code => `${target.filePat}:${code}`);
      bucket.lists['per-file-ignores'] = [...(bucket.lists['per-file-ignores'] ?? []), ...tagged];
    }
    return;
  }
  const { key } = target;
  const scalarStr = parseTomlScalarString(val);
  if (val === 'true' || val === 'false') {
    bucket.bools[key] = val === 'true';
  } else if (scalarStr !== null) {
    bucket.strings[key] = scalarStr;
    if (PY_LIST_EXEMPT_KEYS.has(key)) {
      bucket.lists[key] = [...(bucket.lists[key] ?? []), scalarStr];
    }
  } else if (key === 'per-file-ignores' && val.startsWith('{')) {
    parseTomlInlinePerFileIgnores(val, bucket);
  } else if (val.startsWith('[') && PY_LIST_EXEMPT_KEYS.has(key)) {
    const items = extractTomlStringItems(val);
    bucket.lists[key] = [...(bucket.lists[key] ?? []), ...items];
  }
}

function parsePyStrictSections(raw, isRuffFile) {
  const sections = new Map();
  let curTableParts = [];
  let isArrayTable = false;
  const clean = String(raw ?? '').replace(/^\uFEFF/, '');
  const lines = clean.split('\n');
  const getSec = name => {
    if (!sections.has(name)) sections.set(name, { bools: {}, strings: {}, lists: {}, overrideIgnoreCount: 0 });
    return sections.get(name);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    const arrSecMatch = line.match(/^\[\[(.+)\]\]$/);
    if (arrSecMatch) {
      curTableParts = splitTomlPathParts(arrSecMatch[1]);
      isArrayTable = true;
      continue;
    }
    const secMatch = line.match(/^\[(.+)\]$/);
    if (secMatch) {
      curTableParts = splitTomlPathParts(secMatch[1]);
      isArrayTable = false;
      continue;
    }
    const kv = splitTomlKeyValue(line);
    if (!kv) continue;
    const [rawKey, initVal] = kv;
    let val = initVal;
    if (val.startsWith('"""') || val.startsWith("'''")) {
      const delim = val.slice(0, 3);
      let closeIdx = findTomlTripleClose(val, delim);
      while (closeIdx === -1 && i + 1 < lines.length) {
        i++;
        val += `\n${lines[i]}`;
        closeIdx = findTomlTripleClose(val, delim);
      }
      if (closeIdx !== -1) val = val.slice(0, closeIdx + 3);
    } else if (val.startsWith('[')) {
      while (!isTomlDelimClosed(val, '[', ']') && i + 1 < lines.length) {
        i++;
        val += ` ${stripTomlComment(lines[i]).trim()}`;
      }
    } else if (val.startsWith('{')) {
      while (!isTomlDelimClosed(val, '{', '}') && i + 1 < lines.length) {
        i++;
        val += ` ${stripTomlComment(lines[i]).trim()}`;
      }
    }
    const target = resolvePyTomlTarget(curTableParts, isArrayTable, rawKey, isRuffFile);
    if (target) recordPyTomlValue(target, val, getSec);
  }
  return sections;
}

function diffPyrightTypeCheckingMode(sec, oldMode, newMode, relaxations) {
  if (oldMode === newMode) return;
  if (oldMode !== undefined) {
    const oldRank = PYRIGHT_MODE_RANK[oldMode];
    if (newMode === undefined) {
      if (oldRank === undefined || oldRank > 0) relaxations.push(`removing ${sec}.typeCheckingMode`);
      return;
    }
    const newRank = PYRIGHT_MODE_RANK[newMode];
    if (newRank === undefined || (oldRank !== undefined && newRank < oldRank)) {
      relaxations.push(`weakening ${sec}.typeCheckingMode (${oldMode} -> ${newMode})`);
    }
    return;
  }
  if (newMode === 'off') relaxations.push(`disabling ${sec}.typeCheckingMode`);
}

function diffPyTomlStrictness(rel, oldRaw, newRaw, relaxations) {
  const isRuffFile = /^\.?ruff\.toml$/i.test(String(rel).replace(/\\/g, '/').split('/').pop() ?? '');
  const oldSecs = parsePyStrictSections(oldRaw, isRuffFile);
  const newSecs = parsePyStrictSections(newRaw, isRuffFile);
  for (const sec of new Set([...oldSecs.keys(), ...newSecs.keys()])) {
    const o = oldSecs.get(sec) ?? { bools: {}, strings: {}, lists: {}, overrideIgnoreCount: 0 };
    const n = newSecs.get(sec) ?? { bools: {}, strings: {}, lists: {}, overrideIgnoreCount: 0 };
    for (const k of PY_BOOL_STRICT_KEYS) {
      if (o.bools[k] === true && n.bools[k] !== true) {
        relaxations.push(n.bools[k] === false ? `disabling ${sec}.${k}` : `removing ${sec}.${k}`);
      }
    }
    if (sec === 'mypy' && o.bools.strict === true) {
      for (const k of MYPY_STRICT_FAMILY) {
        if (o.bools[k] !== true && o.bools[k] !== false && n.bools[k] === false) {
          relaxations.push(`disabling ${sec}.${k}`);
        }
      }
    }
    if (o.bools.ignore_errors !== true && n.bools.ignore_errors === true) {
      relaxations.push(`enabling ${sec}.ignore_errors`);
    }
    if (n.overrideIgnoreCount > o.overrideIgnoreCount) {
      relaxations.push(`enabling ${sec}.overrides.ignore_errors`);
    }
    diffPyrightTypeCheckingMode(sec, o.strings.typeCheckingMode, n.strings.typeCheckingMode, relaxations);
    for (const k of [...PY_LIST_EXEMPT_KEYS, 'per-file-ignores']) {
      diffAddedExempts(o.lists[k], n.lists[k], `${sec}.${k}`, relaxations, {
        isPathGlob: sec !== 'mypy' && PY_PATH_EXEMPT_KEYS.has(k),
      });
    }
  }
}

export function classifyToolchainConfigEdit(rel, oldRaw, newRaw) {
  const kind = getToolchainConfigKind(rel);
  if (!kind || oldRaw === null || oldRaw === undefined) return { allow: true, relaxations: [] };
  if (newRaw === null) return { allow: false, relaxations: ['deleting toolchain strictness config'] };
  if (typeof newRaw !== 'string') return { allow: false, relaxations: ['destructive or unprojected toolchain config edit'] };
  if (oldRaw === newRaw) return { allow: true, relaxations: [] };

  const relaxations = [];
  if (kind === 'tsconfig' || kind === 'json-linter') {
    const o = parseJsoncSafe(oldRaw);
    if (!o.ok || !isPlainObject(o.value)) {
      return { allow: true, relaxations: [] };
    }
    const n = parseJsoncSafe(newRaw);
    if (!n.ok || !isPlainObject(n.value)) {
      return { allow: false, relaxations: ['invalidating or emptying valid toolchain config'] };
    }
    if (kind === 'tsconfig') diffTsconfigStrictness(o.value, n.value, relaxations);
    else diffJsonLinterStrictness(o.value, n.value, relaxations);
  } else if (kind === 'py-toml') {
    diffPyTomlStrictness(rel, oldRaw, newRaw, relaxations);
  }
  return { allow: relaxations.length === 0, relaxations };
}
