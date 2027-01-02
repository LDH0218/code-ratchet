import { DEFAULT_MAX_AGENT_DOC_LINES } from './guards/doc-sync.mjs';
import { DEFAULT_MAX_PARAMS, DEFAULT_MAX_PROPS } from './guards/fragmentation.mjs';
import { DEFAULT_MIN_ENV_FILES, DEFAULT_MIN_LITERAL_FILES, DEFAULT_MIN_NUMERIC_FILES } from './guards/hardcoding.mjs';
import { DEFAULT_DUP_MIN_LINES, DEFAULT_DUP_MIN_TOKENS } from './guards/slop.mjs';
import { DEFAULT_COMMIT_MAX_FILES, DEFAULT_COMMIT_MAX_LINES } from './profiles.mjs';
import {
  DEFAULT_MAX_COMPLEXITY,
  DEFAULT_MAX_FN_LINES,
  DEFAULT_MAX_LINES,
  DEFAULT_SIZE_EXCLUDES,
  DEFAULT_TIER_MAX_LINES,
} from './rules.mjs';

const MODE_RANK = {
  off: 0,
  warn: 1,
  'dead-only': 1,
  auto: 2,
  error: 3,
  strict: 4,
};

const SYNC_SCOPE_RANK = { async: 1, runtime: 2 };
const DIRECTIVE_INT_KEYS = [
  'maxLines', 'maxFnCap', 'fnCount', 'maxComplexityCap', 'complexityCount', 'inlineIgnores', 'toolSuppressions',
];
const DIRECTIVE_KNOWN_KEYS = new Set([...DIRECTIVE_INT_KEYS, 'ignoreFile', 'toolSuppressionsFileWide']);

const KNOWN_TOP_KEYS = new Set([
  'version', 'engineGen', 'autoUpgrade', 'autoTighten', 'nestedButton',
  'roots', 'extensions', 'ignore', 'protectedPaths', 'antiGaming',
  'fileSize', 'functionSize', 'complexity', 'patterns', 'extraChecks',
  'tauriIpc', 'deadExports', 'thinShim', 'placeholder', 'duplicateCode',
  'fragmentation', 'boyScout', 'testIntegrity', 'hardcoding', 'syncIo',
  'noUndef', 'docSync', 'verifySkill', 'parity', 'boundaries', 'layout', 'commit', 'directiveBudget',
]);

const isPlainObject = val => val !== null && typeof val === 'object' && !Array.isArray(val);
const toStrArr = val => (typeof val === 'string' ? [val] : Array.isArray(val) ? val : []);

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function diffMode(oldMode, newMode, defaultMode, label, relaxations) {
  const o = oldMode ?? defaultMode;
  const n = newMode ?? defaultMode;
  if (o === n) return;
  const oRank = MODE_RANK[o];
  const nRank = MODE_RANK[n];
  if (nRank === undefined || (oRank !== undefined && nRank < oRank)) {
    relaxations.push(`weakening ${label} (${String(o)} -> ${String(n)})`);
  }
}

function diffBoolGuard(oldVal, newVal, defaultVal, label, relaxations) {
  const o = oldVal ?? defaultVal;
  const n = newVal ?? defaultVal;
  if (typeof n !== 'boolean' || (o === true && n === false)) {
    relaxations.push(`disabling ${label}`);
  }
}

function diffBoolExemption(oldVal, newVal, defaultVal, label, relaxations) {
  const o = oldVal ?? defaultVal;
  const n = newVal ?? defaultVal;
  if (typeof n !== 'boolean' || (o === false && n === true)) {
    relaxations.push(`enabling relaxation ${label}`);
  }
}

function diffCapNumber(oldVal, newVal, label, relaxations, zeroDisables = false, defaultVal = undefined) {
  if (oldVal === newVal) return;
  if (oldVal !== undefined && newVal === undefined) {
    relaxations.push(`removing cap ${label}`);
    return;
  }
  if (newVal !== undefined && typeof newVal !== 'number') {
    relaxations.push(`invalid cap ${label}`);
    return;
  }
  const effOld = oldVal === undefined ? defaultVal : oldVal;
  if (zeroDisables && typeof effOld === 'number' && effOld > 0 && newVal === 0) {
    relaxations.push(`disabling ${label} (${effOld} -> 0)`);
    return;
  }
  if (typeof effOld === 'number' && typeof newVal === 'number' && newVal > effOld) {
    relaxations.push(`raising ${label} (${effOld} -> ${newVal})`);
  }
}

function diffFloorNumber(oldVal, newVal, defaultVal, label, relaxations) {
  const o = oldVal ?? defaultVal;
  const n = newVal ?? defaultVal;
  if (o === n) return;
  if (typeof n !== 'number' || n < o) {
    relaxations.push(`lowering ${label} (${o} -> ${String(n)})`);
  }
}

function diffScopeList(oldArr, newArr, label, relaxations) {
  if (newArr === undefined) return;
  if (!Array.isArray(newArr)) {
    relaxations.push(`invalid ${label}`);
    return;
  }
  const oList = Array.isArray(oldArr) ? oldArr : [];
  if (oList.length === 0) {
    if (newArr.length > 0) {
      relaxations.push(`narrowing ${label} (unscoped -> ${newArr.slice(0, 2).join(', ')})`);
    }
    return;
  }
  const nSet = new Set(newArr);
  const removed = oList.filter(item => !nSet.has(item));
  if (removed.length > 0) {
    relaxations.push(`removing from ${label} (${removed.slice(0, 2).join(', ')})`);
  }
}

function diffRequiredSet(oldArr, newArr, label, relaxations) {
  if (!Array.isArray(newArr) && newArr !== undefined) {
    relaxations.push(`invalid ${label}`);
    return;
  }
  const oList = Array.isArray(oldArr) ? oldArr : [];
  const nSet = new Set(Array.isArray(newArr) ? newArr : []);
  const removed = oList.filter(item => !nSet.has(item));
  if (removed.length > 0) {
    relaxations.push(`removing from ${label} (${removed.slice(0, 2).join(', ')})`);
  }
}

function diffTopScopeList(oldArr, newArr, label, relaxations) {
  if (!Array.isArray(oldArr) || oldArr.length === 0) {
    if (Array.isArray(newArr) && newArr.length > 0) {
      relaxations.push(`narrowing ${label} (unscoped -> ${newArr.slice(0, 2).join(', ')})`);
    }
    return;
  }
  diffRequiredSet(oldArr, newArr, label, relaxations);
}

function diffExemptSet(oldArr, newArr, label, relaxations) {
  if (newArr === undefined) return;
  if (!Array.isArray(newArr)) {
    relaxations.push(`invalid ${label}`);
    return;
  }
  const oSet = new Set(Array.isArray(oldArr) ? oldArr : []);
  const added = newArr.filter(item => !oSet.has(item));
  if (added.length > 0) {
    relaxations.push(`adding to ${label} (${added.slice(0, 2).join(', ')})`);
  }
}

function diffNumericMap(oldMap, newMap, label, relaxations, baselineCap = null) {
  if (newMap === undefined) return;
  if (!isPlainObject(newMap)) {
    relaxations.push(`invalid ${label}`);
    return;
  }
  const oMap = isPlainObject(oldMap) ? oldMap : {};
  for (const [k, nv] of Object.entries(newMap)) {
    if (typeof nv !== 'number') {
      relaxations.push(`invalid ${label}["${k}"]`);
      continue;
    }
    const ov = oMap[k];
    if (ov === undefined) {
      if (baselineCap === null || nv > baselineCap) {
        relaxations.push(`adding ${label}["${k}"] (${nv})`);
      }
    } else if (nv > ov) {
      relaxations.push(`raising ${label}["${k}"] (${ov} -> ${nv})`);
    }
  }
}

function diffSymbolBaselineMap(oldMap, newMap, label, relaxations) {
  if (newMap === undefined) return;
  if (!isPlainObject(newMap)) {
    relaxations.push(`invalid ${label}`);
    return;
  }
  const oMap = isPlainObject(oldMap) ? oldMap : {};
  for (const [k, list] of Object.entries(newMap)) {
    if (!Array.isArray(list)) {
      relaxations.push(`invalid ${label}["${k}"]`);
      continue;
    }
    const oSet = new Set(Array.isArray(oMap[k]) ? oMap[k] : []);
    const added = list.filter(item => !oSet.has(item));
    if (added.length > 0) relaxations.push(`adding to ${label}["${k}"]`);
  }
}

function normalizeSection(val, trueMode = 'error', boolEnabled = false) {
  if (val === undefined) return null;
  if (typeof val === 'boolean') return boolEnabled ? { enabled: val } : { mode: val ? trueMode : 'off' };
  if (typeof val === 'string') return { mode: val };
  return isPlainObject(val) ? val : { __invalid: true };
}

function isSectionActive(norm, defaultMode = 'error', boolEnabled = false) {
  if (!norm || norm.__invalid) return false;
  if (boolEnabled) return norm.enabled !== false;
  return (norm.mode ?? defaultMode) !== 'off';
}

function diffSizeSection(oldSec, newSec, spec, relaxations, oldTopCfg = null) {
  const { name, capKey, tierKey, mapKey, defaultCap } = spec;
  if (!oldSec) {
    if (name === 'fileSize' && newSec !== undefined) {
      if (!isPlainObject(newSec)) {
        relaxations.push(`removing ${name}`);
        return;
      }
      oldSec = {
        tierMaxLines: DEFAULT_TIER_MAX_LINES,
        maxLines: {},
        roots: oldTopCfg?.roots,
        extensions: oldTopCfg?.extensions,
        exclude: DEFAULT_SIZE_EXCLUDES,
      };
    } else {
      if (isPlainObject(newSec)) {
        if (newSec.enabled === false) relaxations.push(`disabling ${name}.enabled`);
        if (typeof newSec[capKey] === 'number' && newSec[capKey] > defaultCap) {
          relaxations.push(`raising ${name}.${capKey} (${defaultCap} -> ${newSec[capKey]})`);
        }
      }
      return;
    }
  }
  if (!isPlainObject(newSec)) {
    relaxations.push(`removing ${name}`);
    return;
  }
  if (name !== 'fileSize') diffBoolGuard(oldSec.enabled, newSec.enabled, true, `${name}.enabled`, relaxations);
  diffCapNumber(oldSec[capKey], newSec[capKey], `${name}.${capKey}`, relaxations, false, defaultCap);
  const effCap = typeof oldSec[capKey] === 'number' ? oldSec[capKey] : defaultCap;
  const newEffCap = typeof newSec[capKey] === 'number' ? newSec[capKey] : defaultCap;
  diffNumericMap(oldSec[tierKey], newSec[tierKey], `${name}.${tierKey}`, relaxations, effCap);
  if (isPlainObject(oldSec[tierKey])) {
    const newTier = isPlainObject(newSec[tierKey]) ? newSec[tierKey] : {};
    for (const [k, ov] of Object.entries(oldSec[tierKey])) {
      if (typeof ov === 'number' && !Object.hasOwn(newTier, k) && ov < newEffCap) {
        relaxations.push(`removing stricter ${name}.${tierKey}["${k}"] (${ov} -> ${newEffCap})`);
      }
    }
  }
  diffNumericMap(oldSec[mapKey], newSec[mapKey], `${name}.${mapKey}`, relaxations);
  if (name === 'fileSize') {
    diffScopeList(oldSec.roots, newSec.roots, 'fileSize.roots', relaxations);
    diffScopeList(oldSec.extensions, newSec.extensions, 'fileSize.extensions', relaxations);
    diffExemptSet(oldSec.exclude, newSec.exclude, 'fileSize.exclude', relaxations);
  }
}

function diffPatternRule(oldRule, newRule, relaxations) {
  const p = `patterns[${oldRule.id}]`;
  if (oldRule.pattern !== newRule.pattern) relaxations.push(`modifying ${p}.pattern`);
  if ((oldRule.flags ?? 'g') !== (newRule.flags ?? 'g')) relaxations.push(`modifying ${p}.flags`);
  if (newRule.stopAtPattern && newRule.stopAtPattern !== oldRule.stopAtPattern) {
    relaxations.push(`modifying ${p}.stopAtPattern`);
  }
  diffBoolExemption(oldRule.skipCommentLines, newRule.skipCommentLines, true, `${p}.skipCommentLines`, relaxations);
  diffBoolExemption(oldRule.codeOnly, newRule.codeOnly, false, `${p}.codeOnly`, relaxations);
  diffScopeList(oldRule.roots, newRule.roots, `${p}.roots`, relaxations);
  diffScopeList(oldRule.extensions, newRule.extensions, `${p}.extensions`, relaxations);
  diffExemptSet(oldRule.exclude, newRule.exclude, `${p}.exclude`, relaxations);
  diffNumericMap(oldRule.budget, newRule.budget, `${p}.budget`, relaxations);
}

function diffPatternsSection(oldPats, newPats, relaxations) {
  if (!Array.isArray(oldPats)) return;
  if (!Array.isArray(newPats)) {
    relaxations.push('removing patterns');
    return;
  }
  const newById = new Map();
  for (const r of newPats) {
    if (isPlainObject(r) && typeof r.id === 'string') newById.set(r.id, r);
  }
  for (const oldRule of oldPats) {
    if (!isPlainObject(oldRule) || typeof oldRule.id !== 'string') continue;
    const matched = newById.get(oldRule.id);
    if (!matched) {
      relaxations.push(`removing pattern "${oldRule.id}"`);
      continue;
    }
    diffPatternRule(oldRule, matched, relaxations);
  }
}

function diffExtraChecks(oldChecks, newChecks, relaxations) {
  const keyOf = c => c.name ?? c.command;
  const oldList = Array.isArray(oldChecks) ? oldChecks : [];
  if (oldList.length === 0) {
    if (Array.isArray(newChecks) && newChecks.length > 0) {
      for (const nc of newChecks) {
        if (!isPlainObject(nc)) relaxations.push('invalid extraCheck');
        else relaxations.push(`adding extraCheck "${keyOf(nc)}"`);
      }
    }
    return;
  }
  if (!Array.isArray(newChecks)) {
    relaxations.push('removing extraChecks');
    return;
  }
  const oldByKey = new Map(oldList.filter(isPlainObject).map(c => [keyOf(c), c]));
  const newByKey = new Map();
  for (const nc of newChecks) {
    if (!isPlainObject(nc)) {
      relaxations.push('invalid extraCheck');
      continue;
    }
    const key = keyOf(nc);
    if (newByKey.has(key)) {
      relaxations.push(`duplicate extraCheck "${key}"`);
      continue;
    }
    newByKey.set(key, nc);
    if (!oldByKey.has(key)) relaxations.push(`adding extraCheck "${key}"`);
  }
  for (const oc of oldList) {
    if (!isPlainObject(oc)) continue;
    const key = keyOf(oc);
    const nc = newByKey.get(key);
    if (!nc) {
      relaxations.push(`removing extraCheck "${key}"`);
      continue;
    }
    if (nc.command !== oc.command) relaxations.push(`modifying extraCheck "${key}" command`);
    diffBoolGuard(oc.onHook, nc.onHook, true, `extraChecks[${key}].onHook`, relaxations);
    diffBoolGuard(oc.onCommit, nc.onCommit, true, `extraChecks[${key}].onCommit`, relaxations);
    diffScopeList(oc.extensions, nc.extensions, `extraChecks[${key}].extensions`, relaxations);
    diffFloorNumber(oc.timeoutSec, nc.timeoutSec, 10, `extraChecks[${key}].timeoutSec`, relaxations);
  }
}

function diffBoundaryRule(oldRule, newRule, relaxations) {
  const p = `boundaries.rules[${oldRule.id}]`;
  diffMode(oldRule.mode, newRule.mode, 'error', `${p}.mode`, relaxations);
  diffRequiredSet(toStrArr(oldRule.from), toStrArr(newRule.from), `${p}.from`, relaxations);
  diffExemptSet(toStrArr(oldRule.fromNot), toStrArr(newRule.fromNot), `${p}.fromNot`, relaxations);
  diffRequiredSet(oldRule.deny, newRule.deny, `${p}.deny`, relaxations);
  diffRequiredSet(oldRule.denyTransitive, newRule.denyTransitive, `${p}.denyTransitive`, relaxations);
  diffRequiredSet(oldRule.denyPaths, newRule.denyPaths, `${p}.denyPaths`, relaxations);
  diffExemptSet(oldRule.allow, newRule.allow, `${p}.allow`, relaxations);
  diffExemptSet(oldRule.allowPaths, newRule.allowPaths, `${p}.allowPaths`, relaxations);
  diffBoolExemption(oldRule.ignoreTypeImports, newRule.ignoreTypeImports, false, `${p}.ignoreTypeImports`, relaxations);
  diffBoolGuard(oldRule.denyExternal, newRule.denyExternal, false, `${p}.denyExternal`, relaxations);
}

function diffEncapsulateList(oldList, newList, relaxations) {
  if (!Array.isArray(oldList) || oldList.length === 0) return;
  if (!Array.isArray(newList)) {
    relaxations.push('removing boundaries.encapsulate');
    return;
  }
  const newById = new Map(newList.filter(isPlainObject).map((e, i) => [e.id ?? `encapsulate-${i}`, e]));
  oldList.forEach((oe, i) => {
    if (!isPlainObject(oe)) return;
    const id = oe.id ?? `encapsulate-${i}`;
    const ne = newById.get(id);
    if (!ne) {
      relaxations.push(`removing boundaries.encapsulate "${id}"`);
      return;
    }
    diffMode(oe.mode, ne.mode, 'error', `boundaries.encapsulate[${id}].mode`, relaxations);
    diffRequiredSet(toStrArr(oe.dirs), toStrArr(ne.dirs), `boundaries.encapsulate[${id}].dirs`, relaxations);
    diffExemptSet(oe.public, ne.public, `boundaries.encapsulate[${id}].public`, relaxations);
    diffBoolExemption(oe.ignoreTypeImports, ne.ignoreTypeImports, false, `boundaries.encapsulate[${id}].ignoreTypeImports`, relaxations);
  });
}

function normalizeBoundariesSection(val) {
  if (typeof val === 'string') {
    return val === 'off'
      ? { mode: 'off' }
      : { mode: val, noCycles: { enabled: true, mode: val, ignoreTypeImports: true, exclude: [] } };
  }
  return normalizeSection(val);
}

function diffBoundariesNoCycles(oldNc, newNc, relaxations, parentMode = 'error') {
  if (oldNc === undefined) return;
  const o = typeof oldNc === 'boolean'
    ? { enabled: oldNc, mode: oldNc ? parentMode : 'off', ignoreTypeImports: true }
    : (isPlainObject(oldNc) ? oldNc : {});
  const n = typeof newNc === 'boolean'
    ? { enabled: newNc, mode: newNc ? parentMode : 'off', ignoreTypeImports: true }
    : (isPlainObject(newNc) ? newNc : { enabled: false, mode: 'off' });
  diffBoolGuard(o.enabled, n.enabled, true, 'boundaries.noCycles.enabled', relaxations);
  if (o.enabled !== false) diffMode(o.mode, n.mode, parentMode, 'boundaries.noCycles.mode', relaxations);
  diffExemptSet(o.exclude, n.exclude, 'boundaries.noCycles.exclude', relaxations);
  diffBoolExemption(o.ignoreTypeImports, n.ignoreTypeImports, true, 'boundaries.noCycles.ignoreTypeImports', relaxations);
}

function isCycleCoveredByOldSccs(cycleStr, oldSccNodeSets) {
  if (typeof cycleStr !== 'string' || oldSccNodeSets.length === 0) return false;
  const parts = cycleStr.split(' -> ');
  if (parts.length < 3 || parts[0] !== parts[parts.length - 1]) return false;
  return oldSccNodeSets.some(nodeSet => parts.every(node => nodeSet.has(node)));
}

function diffBoundariesCycles(oldCycles, newCycles, oldSccs, relaxations) {
  if (newCycles === undefined) return;
  if (!Array.isArray(newCycles)) {
    relaxations.push('invalid boundaries.baseline.cycles');
    return;
  }
  const oSet = new Set(Array.isArray(oldCycles) ? oldCycles : []);
  const oldSccNodeSets = Array.isArray(oldSccs)
    ? oldSccs
        .filter(os => isPlainObject(os) && Array.isArray(os.nodes) && os.nodes.length >= 3)
        .map(os => new Set(os.nodes))
    : [];
  const added = newCycles.filter(item => !oSet.has(item) && !isCycleCoveredByOldSccs(item, oldSccNodeSets));
  if (added.length > 0) {
    relaxations.push(`adding to boundaries.baseline.cycles (${added.slice(0, 2).join(', ')})`);
  }
}

function diffBoundariesSccs(oldSccs, newSccs, relaxations) {
  if (newSccs === undefined) return;
  if (!Array.isArray(newSccs)) {
    relaxations.push('invalid boundaries.baseline.sccs');
    return;
  }
  if (newSccs.length === 0) return;
  const oList = Array.isArray(oldSccs) ? oldSccs : [];
  if (oList.length === 0) {
    relaxations.push('adding boundaries.baseline.sccs');
    return;
  }
  const oldEntries = oList
    .filter(os => isPlainObject(os) && Array.isArray(os.nodes) && typeof os.edges === 'number')
    .map(os => ({ os, nodeSet: new Set(os.nodes) }));
  const validNew = [];
  for (const ns of newSccs) {
    if (!isPlainObject(ns) || !Array.isArray(ns.nodes) || ns.nodes.length < 3 || typeof ns.edges !== 'number') {
      relaxations.push('invalid boundaries.baseline.sccs');
      continue;
    }
    validNew.push(ns);
    if (!oldEntries.some(({ nodeSet }) => ns.nodes.every(n => nodeSet.has(n)))) {
      relaxations.push('expanding/adding boundaries.baseline.sccs');
    }
  }
  for (const { os, nodeSet } of oldEntries) {
    let edgeSum = 0;
    for (const ns of validNew) {
      if (ns.nodes.every(n => nodeSet.has(n))) edgeSum += ns.edges;
    }
    if (edgeSum > os.edges) {
      relaxations.push(`raising boundaries.baseline.sccs edges (${os.edges} -> ${edgeSum})`);
    }
  }
}

function diffBoundariesSection(oldRaw, newRaw, relaxations) {
  const o = normalizeBoundariesSection(oldRaw);
  const n = normalizeBoundariesSection(newRaw);
  if (!o) return;
  if (!n || n.__invalid) {
    if (isSectionActive(o)) relaxations.push('removing boundaries');
    return;
  }
  diffMode(o.mode, n.mode, 'error', 'boundaries.mode', relaxations);
  diffBoundariesNoCycles(o.noCycles, n.noCycles, relaxations, o.mode ?? 'error');
  diffBoolGuard(o.includeTests, n.includeTests, false, 'boundaries.includeTests', relaxations);
  diffBoolExemption(o.ignoreTypeImports, n.ignoreTypeImports, false, 'boundaries.ignoreTypeImports', relaxations);
  diffExemptSet(o.exclude, n.exclude, 'boundaries.exclude', relaxations);
  if (isPlainObject(o.aliases)) {
    const nAliases = isPlainObject(n.aliases) ? n.aliases : {};
    for (const [k, v] of Object.entries(o.aliases)) {
      if (nAliases[k] !== v) relaxations.push(`modifying boundaries.aliases["${k}"]`);
    }
  }
  if (Array.isArray(o.rules)) {
    if (!Array.isArray(n.rules)) {
      relaxations.push('removing boundaries.rules');
    } else {
      const nById = new Map(n.rules.filter(isPlainObject).map(r => [r.id, r]));
      for (const or of o.rules) {
        if (!isPlainObject(or)) continue;
        const nr = nById.get(or.id);
        if (!nr) relaxations.push(`removing boundaries.rules "${or.id}"`);
        else diffBoundaryRule(or, nr, relaxations);
      }
    }
  }
  diffEncapsulateList(o.encapsulate, n.encapsulate, relaxations);
  diffSymbolBaselineMap(o.baseline?.edges, n.baseline?.edges, 'boundaries.baseline.edges', relaxations);
  diffBoundariesCycles(o.baseline?.cycles, n.baseline?.cycles, o.baseline?.sccs, relaxations);
  diffBoundariesSccs(o.baseline?.sccs, n.baseline?.sccs, relaxations);
}

function diffLayoutRule(oldRule, newRule, relaxations) {
  const p = `layout.rules[${oldRule.id}]`;
  diffMode(oldRule.mode, newRule.mode, 'error', `${p}.mode`, relaxations);
  if (oldRule.dir !== newRule.dir) relaxations.push(`modifying ${p}.dir`);
  if (Array.isArray(oldRule.allowSubdirs)) {
    if (newRule.allowSubdirs === undefined) relaxations.push(`removing ${p}.allowSubdirs`);
    else diffExemptSet(oldRule.allowSubdirs, newRule.allowSubdirs, `${p}.allowSubdirs`, relaxations);
  }
  diffRequiredSet(oldRule.denySubdirs, newRule.denySubdirs, `${p}.denySubdirs`, relaxations);
  diffBoolGuard(oldRule.denyRootFiles, newRule.denyRootFiles, false, `${p}.denyRootFiles`, relaxations);
  diffExemptSet(oldRule.allowRootFiles, newRule.allowRootFiles, `${p}.allowRootFiles`, relaxations);
  diffRequiredSet(oldRule.denyExtensions, newRule.denyExtensions, `${p}.denyExtensions`, relaxations);
  if (Array.isArray(oldRule.allowExtensions)) {
    if (newRule.allowExtensions === undefined) relaxations.push(`removing ${p}.allowExtensions`);
    else diffExemptSet(oldRule.allowExtensions, newRule.allowExtensions, `${p}.allowExtensions`, relaxations);
  }
  diffCapNumber(oldRule.maxEntries, newRule.maxEntries, `${p}.maxEntries`, relaxations);
  diffBoolExemption(oldRule.trackedOnly, newRule.trackedOnly, false, `${p}.trackedOnly`, relaxations);
  diffExemptSet(oldRule.exclude, newRule.exclude, `${p}.exclude`, relaxations);
}

function diffLayoutSection(oldRaw, newRaw, relaxations) {
  const o = normalizeSection(oldRaw);
  const n = normalizeSection(newRaw);
  if (!o) return;
  if (!n || n.__invalid) {
    if (isSectionActive(o)) relaxations.push('removing layout');
    return;
  }
  diffMode(o.mode, n.mode, 'error', 'layout.mode', relaxations);
  if (Array.isArray(o.rules)) {
    if (!Array.isArray(n.rules)) {
      relaxations.push('removing layout.rules');
    } else {
      const nById = new Map(n.rules.filter(isPlainObject).map(r => [r.id, r]));
      for (const or of o.rules) {
        if (!isPlainObject(or)) continue;
        const nr = nById.get(or.id);
        if (!nr) relaxations.push(`removing layout.rules "${or.id}"`);
        else diffLayoutRule(or, nr, relaxations);
      }
    }
  }
  diffSymbolBaselineMap(o.baseline, n.baseline, 'layout.baseline', relaxations);
}

function resolveCommitModuleFlags(entry, baseMaxLines) {
  if (!entry || Array.isArray(entry) || !isPlainObject(entry)) {
    return { exemptTooLarge: false, maxLines: baseMaxLines };
  }
  const risk = typeof entry.risk === 'string' ? entry.risk : 'business';
  const defaultModMax = risk === 'ui' ? Math.round(baseMaxLines * 2) : baseMaxLines;
  return {
    exemptTooLarge: entry.exemptTooLarge ?? (risk === 'data' || risk === 'test'),
    maxLines: entry.maxLines !== undefined ? entry.maxLines : defaultModMax,
  };
}

function diffCommitModules(
  oldMods, newMods, relaxations, oldBaseMax = DEFAULT_COMMIT_MAX_LINES, newBaseMax = oldBaseMax
) {
  const oldMap = isPlainObject(oldMods) ? oldMods : {};
  const newMap = isPlainObject(newMods) ? newMods : {};
  if (isPlainObject(newMods)) {
    for (const [name, newEntry] of Object.entries(newMap)) {
      const oldFlags = resolveCommitModuleFlags(oldMap[name], oldBaseMax);
      const newFlags = resolveCommitModuleFlags(newEntry, oldBaseMax);
      diffBoolExemption(
        oldFlags.exemptTooLarge, newFlags.exemptTooLarge, false, `commit.modules.${name}.exemptTooLarge`, relaxations
      );
      diffCapNumber(oldFlags.maxLines, newFlags.maxLines, `commit.modules.${name}.maxLines`, relaxations);
    }
  }
  for (const [name, oldEntry] of Object.entries(oldMap)) {
    if (Object.hasOwn(newMap, name)) continue;
    const oldFlags = resolveCommitModuleFlags(oldEntry, oldBaseMax);
    if (typeof oldFlags.maxLines === 'number' && oldFlags.maxLines < newBaseMax) {
      relaxations.push(`removing stricter commit.modules.${name}.maxLines (${oldFlags.maxLines} -> ${newBaseMax})`);
    }
  }
}

function effectiveParityMode(sec) {
  if (!isPlainObject(sec)) return 'off';
  if (typeof sec.mode === 'string') return sec.mode;
  return Array.isArray(sec.groups) && sec.groups.length > 0 ? 'warn' : 'off';
}

function diffParitySection(oldRaw, newRaw, relaxations) {
  if (oldRaw === undefined) return;
  if (!isPlainObject(oldRaw)) return;
  const oMode = effectiveParityMode(oldRaw);
  const oldGroups = Array.isArray(oldRaw.groups) ? oldRaw.groups : [];
  if (newRaw === undefined || !isPlainObject(newRaw)) {
    if (oMode !== 'off' || oldGroups.length > 0) relaxations.push('removing parity');
    return;
  }
  const nMode = effectiveParityMode(newRaw);
  diffMode(oMode, nMode, 'off', 'parity.mode', relaxations);
  if (oldGroups.length === 0) return;
  if (!Array.isArray(newRaw.groups)) {
    relaxations.push('removing parity.groups');
    return;
  }
  const newById = new Map(
    newRaw.groups
      .filter(g => isPlainObject(g) && typeof g.id === 'string')
      .map(g => [g.id.trim(), g])
  );
  for (const og of oldGroups) {
    if (!isPlainObject(og) || typeof og.id !== 'string') continue;
    const ng = newById.get(og.id.trim());
    if (!ng) {
      relaxations.push(`removing parity.groups "${og.id}"`);
      continue;
    }
    diffRequiredSet(og.files, ng.files, `parity.groups[${og.id}].files`, relaxations);
  }
}

function diffCommitSection(oldRaw, newRaw, relaxations, newHasExtraChecks = false) {
  const o = normalizeSection(oldRaw, 'strict');
  const n = normalizeSection(newRaw, 'strict');
  if (!o) {
    if (n && !n.__invalid && n.runExtraChecks === true && newHasExtraChecks) {
      relaxations.push('enabling commit.runExtraChecks');
    }
    return;
  }
  if (!n || n.__invalid) {
    if (isSectionActive(o, 'strict')) relaxations.push('removing commit');
    return;
  }
  diffMode(o.mode, n.mode, 'strict', 'commit.mode', relaxations);
  diffCapNumber(o.maxFiles, n.maxFiles, 'commit.maxFiles', relaxations, false, DEFAULT_COMMIT_MAX_FILES);
  diffCapNumber(o.maxLines, n.maxLines, 'commit.maxLines', relaxations, false, DEFAULT_COMMIT_MAX_LINES);
  diffBoolGuard(o.requireBody, n.requireBody, true, 'commit.requireBody', relaxations);
  diffBoolGuard(o.blockNoVerify, n.blockNoVerify, true, 'commit.blockNoVerify', relaxations);
  diffBoolGuard(o.blockBulkAddCommit, n.blockBulkAddCommit, true, 'commit.blockBulkAddCommit', relaxations);
  diffBoolGuard(o.runExtraChecks, n.runExtraChecks, false, 'commit.runExtraChecks', relaxations);
  if (o.runExtraChecks !== true && n.runExtraChecks === true && newHasExtraChecks) {
    relaxations.push('enabling commit.runExtraChecks');
  }
  diffBoolGuard(o.requireOpsOnBreaking, n.requireOpsOnBreaking, false, 'commit.requireOpsOnBreaking', relaxations);
  diffBoolGuard(o.hardCutoverReminder, n.hardCutoverReminder, true, 'commit.hardCutoverReminder', relaxations);
  diffBoolGuard(o.testSyncReminder, n.testSyncReminder, true, 'commit.testSyncReminder', relaxations);
  diffExemptSet(o.allowMixedPaths, n.allowMixedPaths, 'commit.allowMixedPaths', relaxations);
  diffExemptSet(o.tooLargeExclude, n.tooLargeExclude, 'commit.tooLargeExclude', relaxations);
  diffRequiredSet(o.opsPaths, n.opsPaths, 'commit.opsPaths', relaxations);
  const oldBaseMax = Number.isInteger(o.maxLines) ? o.maxLines : DEFAULT_COMMIT_MAX_LINES;
  const newBaseMax = Number.isInteger(n.maxLines) ? n.maxLines : DEFAULT_COMMIT_MAX_LINES;
  if (isPlainObject(o.modules) || isPlainObject(n.modules)) {
    diffCommitModules(o.modules, n.modules, relaxations, oldBaseMax, newBaseMax);
  }
}

function normalizeBoyScout(val) {
  if (val === undefined || val === null) return { enabled: true, stepDownLines: 10, stepDownComplexity: 2 };
  if (typeof val === 'boolean') return { enabled: val, stepDownLines: 10, stepDownComplexity: 2 };
  if (typeof val === 'string') return { enabled: val !== 'off', stepDownLines: 10, stepDownComplexity: 2 };
  if (!isPlainObject(val)) return { __invalid: true };
  return {
    enabled: val.enabled !== false && val.mode !== 'off',
    stepDownLines: val.stepDownLines,
    stepDownComplexity: val.stepDownComplexity,
    exclude: val.exclude,
  };
}

function diffBoyScoutSection(oldRaw, newRaw, relaxations) {
  const o = normalizeBoyScout(oldRaw);
  const n = normalizeBoyScout(newRaw);
  if (o.__invalid) return;
  if (n.__invalid) {
    relaxations.push('invalid boyScout');
    return;
  }
  diffBoolGuard(o.enabled, n.enabled, true, 'boyScout.enabled', relaxations);
  diffFloorNumber(o.stepDownLines, n.stepDownLines, 10, 'boyScout.stepDownLines', relaxations);
  diffFloorNumber(o.stepDownComplexity, n.stepDownComplexity, 2, 'boyScout.stepDownComplexity', relaxations);
  diffExemptSet(o.exclude, n.exclude, 'boyScout.exclude', relaxations);
}

function diffGuardBaseline(name, kind, oldBase, newBase, relaxations) {
  if (kind === 'symbols') return diffSymbolBaselineMap(oldBase, newBase, `${name}.baseline`, relaxations);
  if (kind === 'numbers') return diffNumericMap(oldBase, newBase, `${name}.baseline`, relaxations);
  if (kind === 'list') return diffExemptSet(oldBase, newBase, `${name}.baseline`, relaxations);
  if (kind === 'hardcoding') {
    diffNumericMap(oldBase?.files, newBase?.files, `${name}.baseline.files`, relaxations);
    diffNumericMap(oldBase?.spread, newBase?.spread, `${name}.baseline.spread`, relaxations);
    return;
  }
  if (kind === 'docSync') {
    diffNumericMap(oldBase?.paths, newBase?.paths, `${name}.baseline.paths`, relaxations);
    diffNumericMap(oldBase?.scripts, newBase?.scripts, `${name}.baseline.scripts`, relaxations);
    diffNumericMap(oldBase?.handoff, newBase?.handoff, `${name}.baseline.handoff`, relaxations);
    diffNumericMap(oldBase?.bloat, newBase?.bloat, `${name}.baseline.bloat`, relaxations);
  }
}

function diffStandardGuardSection(name, oldRaw, newRaw, spec, relaxations) {
  const o = normalizeSection(oldRaw, spec.trueMode ?? 'error', Boolean(spec.boolEnabled));
  const n = normalizeSection(newRaw, spec.trueMode ?? 'error', Boolean(spec.boolEnabled));
  if (!o) return;
  if (!n || n.__invalid) {
    if (isSectionActive(o, spec.defaultMode ?? 'error', Boolean(spec.boolEnabled))) {
      relaxations.push(`removing ${name}`);
    }
    return;
  }
  if (spec.hasEnabled) diffBoolGuard(o.enabled, n.enabled, true, `${name}.enabled`, relaxations);
  if (spec.hasMode) diffMode(o.mode, n.mode, spec.defaultMode ?? 'error', `${name}.mode`, relaxations);
  for (const [k, defMode] of spec.subModes ?? []) diffMode(o[k], n[k], defMode, `${name}.${k}`, relaxations);
  for (const [k, defVal] of spec.boolGuards ?? []) diffBoolGuard(o[k], n[k], defVal, `${name}.${k}`, relaxations);
  for (const [k, defVal] of spec.boolExemptions ?? []) diffBoolExemption(o[k], n[k], defVal, `${name}.${k}`, relaxations);
  for (const capSpec of spec.caps ?? []) {
    const [k, defVal] = Array.isArray(capSpec) ? capSpec : [capSpec, undefined];
    diffCapNumber(o[k], n[k], `${name}.${k}`, relaxations, spec.zeroDisablesCap === k, defVal);
  }
  for (const k of spec.scopeLists ?? []) diffScopeList(o[k], n[k], `${name}.${k}`, relaxations);
  for (const k of spec.exemptSets ?? []) diffExemptSet(o[k], n[k], `${name}.${k}`, relaxations);
  diffGuardBaseline(name, spec.baseline, o.baseline, n.baseline, relaxations);
  if (name === 'syncIo') {
    const oScope = o.scope ?? 'async';
    const nScope = n.scope ?? 'async';
    if ((SYNC_SCOPE_RANK[nScope] ?? 0) < (SYNC_SCOPE_RANK[oScope] ?? 0)) {
      relaxations.push(`weakening syncIo.scope (${String(oScope)} -> ${String(nScope)})`);
    }
    const oHelperDef = oScope === 'runtime' ? 'error' : 'off';
    const nHelperDef = nScope === 'runtime' ? 'error' : 'off';
    diffMode(o.syncHelperMode ?? oHelperDef, n.syncHelperMode ?? nHelperDef, oHelperDef, 'syncIo.syncHelperMode', relaxations);
  }
}

const GUARD_SPECS = [
  ['deadExports', {
    hasEnabled: true, hasMode: true, defaultMode: 'strict',
    subModes: [['testOnlyMode', 'warn']], scopeLists: ['roots'],
    exemptSets: ['ignore', 'exclude'], baseline: 'symbols',
  }],
  ['thinShim', { hasMode: true, exemptSets: ['exclude', 'ignore'], baseline: 'symbols' }],
  ['placeholder', {
    boolEnabled: true, hasEnabled: true, scopeLists: ['roots'],
    exemptSets: ['exclude'], baseline: 'numbers',
  }],
  ['duplicateCode', {
    hasMode: true, caps: [['minLines', DEFAULT_DUP_MIN_LINES], ['minTokens', DEFAULT_DUP_MIN_TOKENS]],
    exemptSets: ['exclude'], baseline: 'list',
  }],
  ['fragmentation', {
    hasMode: true, caps: [['maxParams', DEFAULT_MAX_PARAMS], ['maxProps', DEFAULT_MAX_PROPS]],
    boolGuards: [['companionWarn', true]], exemptSets: ['exclude'], baseline: 'numbers',
  }],
  ['testIntegrity', {
    boolEnabled: true, hasEnabled: true, scopeLists: ['roots'],
    subModes: [['disabledMode', 'error'], ['tautology', 'error'], ['emptyTest', 'error']],
    boolGuards: [['noAssertWarn', true]], exemptSets: ['exclude'], baseline: 'numbers',
  }],
  ['hardcoding', {
    hasMode: true,
    subModes: [['numericSpread', 'off']],
    caps: [
      ['minEnvFiles', DEFAULT_MIN_ENV_FILES],
      ['minLiteralFiles', DEFAULT_MIN_LITERAL_FILES],
      ['minNumericFiles', DEFAULT_MIN_NUMERIC_FILES],
    ],
    boolGuards: [['userPath', true], ['localhost', true], ['envFallback', true]],
    exemptSets: ['exclude', 'ignore', 'ignoreNumbers'], baseline: 'hardcoding',
  }],
  ['syncIo', { hasMode: true, exemptSets: ['exclude'], baseline: 'numbers' }],
  ['noUndef', {
    hasMode: true, trueMode: 'auto', defaultMode: 'auto',
    boolExemptions: [['baselinePending', false]],
    exemptSets: ['exclude'], baseline: 'numbers',
  }],
  ['docSync', {
    hasMode: true, caps: [['maxAgentDocLines', DEFAULT_MAX_AGENT_DOC_LINES]], zeroDisablesCap: 'maxAgentDocLines',
    scopeLists: ['docs'],
    boolGuards: [['blockHandoff', true], ['checkScripts', true], ['checkPaths', true]],
    exemptSets: ['exclude'], baseline: 'docSync',
  }],
  ['verifySkill', {
    hasEnabled: true, hasMode: true, trueMode: 'warn', defaultMode: 'warn',
    caps: [['staleCommitThreshold', 3]],
  }],
];

function diffDirectiveBudget(oldMap, newMap, relaxations) {
  if (!isPlainObject(newMap)) {
    if (newMap !== undefined) relaxations.push('invalid directiveBudget');
    return;
  }
  const oMap = isPlainObject(oldMap) ? oldMap : {};
  for (const [file, nv] of Object.entries(newMap)) {
    if (!isPlainObject(nv)) {
      relaxations.push(`invalid directiveBudget["${file}"]`);
      continue;
    }
    const ov = oMap[file];
    if (!isPlainObject(ov)) {
      relaxations.push(`adding directiveBudget["${file}"]`);
      continue;
    }
    for (const k of DIRECTIVE_INT_KEYS) {
      if (nv[k] === undefined) continue;
      if (typeof nv[k] !== 'number') {
        relaxations.push(`invalid directiveBudget["${file}"].${k}`);
      } else if (ov[k] === undefined) {
        relaxations.push(`adding directiveBudget["${file}"].${k} (${nv[k]})`);
      } else if (nv[k] > ov[k]) {
        relaxations.push(`raising directiveBudget["${file}"].${k} (${ov[k]} -> ${nv[k]})`);
      }
    }
    diffBoolExemption(ov.ignoreFile, nv.ignoreFile, false, `directiveBudget["${file}"].ignoreFile`, relaxations);
    diffBoolExemption(
      ov.toolSuppressionsFileWide,
      nv.toolSuppressionsFileWide,
      false,
      `directiveBudget["${file}"].toolSuppressionsFileWide`,
      relaxations
    );
    for (const k of Object.keys(nv)) {
      if (!DIRECTIVE_KNOWN_KEYS.has(k) && !deepEqual(ov[k], nv[k])) {
        relaxations.push(`modifying directiveBudget["${file}"].${k}`);
      }
    }
  }
}

export function classifyRatchetConfigEdit(oldRaw, newRaw) {
  if (oldRaw === null || oldRaw === undefined) return { allow: true, relaxations: [] };
  if (typeof newRaw !== 'string') return { allow: false, relaxations: ['destructive or unprojected edit'] };
  if (oldRaw === newRaw) return { allow: true, relaxations: [] };

  let oldCfg;
  let newCfg;
  try {
    oldCfg = JSON.parse(oldRaw);
    newCfg = JSON.parse(newRaw);
  } catch {
    return { allow: false, relaxations: ['invalid JSON syntax'] };
  }
  if (!isPlainObject(oldCfg) || !isPlainObject(newCfg)) {
    return { allow: false, relaxations: ['config root must be a plain object'] };
  }

  const relaxations = [];
  if (typeof oldCfg.version === 'number' && newCfg.version !== oldCfg.version) {
    relaxations.push(`modifying version (${oldCfg.version} -> ${String(newCfg.version)})`);
  }
  if (typeof oldCfg.engineGen === 'number' && (typeof newCfg.engineGen !== 'number' || newCfg.engineGen < oldCfg.engineGen)) {
    relaxations.push(`lowering engineGen (${oldCfg.engineGen} -> ${String(newCfg.engineGen)})`);
  }
  diffBoolGuard(oldCfg.autoUpgrade, newCfg.autoUpgrade, true, 'autoUpgrade', relaxations);
  diffBoolGuard(oldCfg.autoTighten, newCfg.autoTighten, true, 'autoTighten', relaxations);
  diffBoolGuard(oldCfg.nestedButton, newCfg.nestedButton, false, 'nestedButton', relaxations);
  diffBoolGuard(oldCfg.antiGaming?.enabled, newCfg.antiGaming?.enabled, true, 'antiGaming.enabled', relaxations);
  diffBoolGuard(oldCfg.antiGaming?.toolSuppressions, newCfg.antiGaming?.toolSuppressions, true, 'antiGaming.toolSuppressions', relaxations);
  diffBoolGuard(oldCfg.antiGaming?.toolchainConfig, newCfg.antiGaming?.toolchainConfig, true, 'antiGaming.toolchainConfig', relaxations);
  if (newCfg.antiGaming === false) relaxations.push('disabling antiGaming');

  diffTopScopeList(oldCfg.roots, newCfg.roots, 'roots', relaxations);
  diffTopScopeList(oldCfg.extensions, newCfg.extensions, 'extensions', relaxations);
  diffRequiredSet(oldCfg.protectedPaths, newCfg.protectedPaths, 'protectedPaths', relaxations);
  diffExemptSet(oldCfg.ignore, newCfg.ignore, 'ignore', relaxations);

  diffSizeSection(oldCfg.fileSize, newCfg.fileSize, {
    name: 'fileSize', capKey: 'defaultMaxLines', tierKey: 'tierMaxLines', mapKey: 'maxLines', defaultCap: DEFAULT_MAX_LINES,
  }, relaxations, oldCfg);
  diffSizeSection(oldCfg.functionSize, newCfg.functionSize, {
    name: 'functionSize', capKey: 'defaultMaxLines', tierKey: 'tierMaxLines', mapKey: 'maxLines', defaultCap: DEFAULT_MAX_FN_LINES,
  }, relaxations);
  diffSizeSection(oldCfg.complexity, newCfg.complexity, {
    name: 'complexity', capKey: 'defaultMaxScore', tierKey: 'tierMaxScores', mapKey: 'maxScores', defaultCap: DEFAULT_MAX_COMPLEXITY,
  }, relaxations);

  diffPatternsSection(oldCfg.patterns, newCfg.patterns, relaxations);
  diffExtraChecks(oldCfg.extraChecks, newCfg.extraChecks, relaxations);
  if (oldCfg.tauriIpc && !deepEqual(oldCfg.tauriIpc, newCfg.tauriIpc)) {
    relaxations.push('modifying tauriIpc');
  }
  for (const [name, spec] of GUARD_SPECS) {
    const oldVal = name === 'verifySkill' && oldCfg[name] === undefined && newCfg[name] !== undefined
      ? { mode: 'warn', enabled: true }
      : oldCfg[name];
    diffStandardGuardSection(name, oldVal, newCfg[name], spec, relaxations);
  }
  diffBoyScoutSection(oldCfg.boyScout, newCfg.boyScout, relaxations);
  diffParitySection(oldCfg.parity, newCfg.parity, relaxations);
  diffBoundariesSection(oldCfg.boundaries, newCfg.boundaries, relaxations);
  diffLayoutSection(oldCfg.layout, newCfg.layout, relaxations);
  const newHasExtraChecks = Array.isArray(newCfg.extraChecks) && newCfg.extraChecks.length > 0;
  diffCommitSection(oldCfg.commit, newCfg.commit, relaxations, newHasExtraChecks);
  diffDirectiveBudget(oldCfg.directiveBudget, newCfg.directiveBudget, relaxations);

  for (const k of new Set([...Object.keys(oldCfg), ...Object.keys(newCfg)])) {
    if (!KNOWN_TOP_KEYS.has(k) && !deepEqual(oldCfg[k], newCfg[k])) {
      relaxations.push(`modifying unknown key "${k}"`);
    }
  }
  return { allow: relaxations.length === 0, relaxations };
}
