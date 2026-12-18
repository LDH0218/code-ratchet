import { matchesPathPattern } from '../rules.mjs';

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function normalizeParityPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function matchesParityEntry(normRel, entry) {
  const normEntry = normalizeParityPath(entry);
  if (!normRel || !normEntry) return false;
  if (!normEntry.includes('*')) return normRel === normEntry;
  return matchesPathPattern(normRel, normEntry);
}

function normalizeGroup(rawGroup) {
  if (!isPlainObject(rawGroup)) return null;
  const id = typeof rawGroup.id === 'string' ? rawGroup.id.trim() : '';
  if (!id || !Array.isArray(rawGroup.files)) return null;
  const files = [];
  const seen = new Set();
  for (const item of rawGroup.files) {
    const norm = normalizeParityPath(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    files.push(norm);
  }
  if (files.length < 2) return null;
  const reason = typeof rawGroup.reason === 'string' ? rawGroup.reason.trim() : '';
  return { id, files, reason };
}

export function resolveParityConfig(rawParity) {
  if (rawParity === undefined || rawParity === null || rawParity === false || rawParity === 'off') {
    return { mode: 'off', groups: [] };
  }
  if (typeof rawParity === 'string') {
    const mode = rawParity === 'warn' || rawParity === 'error' ? rawParity : 'off';
    return { mode, groups: [] };
  }
  if (!isPlainObject(rawParity)) {
    return { mode: 'off', groups: [] };
  }
  const groups = [];
  if (Array.isArray(rawParity.groups)) {
    for (const rawGroup of rawParity.groups) {
      const normalized = normalizeGroup(rawGroup);
      if (normalized) groups.push(normalized);
    }
  }
  let mode;
  if (rawParity.mode === 'off' || rawParity.mode === 'warn' || rawParity.mode === 'error') {
    mode = rawParity.mode;
  } else {
    mode = groups.length > 0 ? 'warn' : 'off';
  }
  return { mode, groups };
}

export function findMatchingParityGroups(relFiles, parityCfg) {
  const cfg = resolveParityConfig(parityCfg);
  if (cfg.mode === 'off' || cfg.groups.length === 0 || !relFiles) return [];

  const normFiles = [];
  const seenFiles = new Set();
  for (const f of relFiles) {
    const norm = normalizeParityPath(f);
    if (!norm || seenFiles.has(norm)) continue;
    seenFiles.add(norm);
    normFiles.push(norm);
  }
  if (normFiles.length === 0) return [];

  const matched = [];
  for (const group of cfg.groups) {
    const touchedSet = new Set();
    const untouched = [];
    for (const entry of group.files) {
      let entryMatched = false;
      for (const rel of normFiles) {
        if (matchesParityEntry(rel, entry)) {
          touchedSet.add(rel);
          entryMatched = true;
        }
      }
      if (!entryMatched) untouched.push(entry);
    }
    if (touchedSet.size > 0) {
      matched.push({
        id: group.id,
        reason: group.reason,
        files: [...group.files],
        touched: [...touchedSet],
        untouched,
      });
    }
  }
  return matched;
}

function formatPreviewList(items, limit) {
  const shown = items.slice(0, limit).join(', ');
  return items.length > limit ? `${shown} +${items.length - limit}` : shown;
}

export function collectParityReminder(stagedRelSet, config, _root = null) {
  const parityCfg = resolveParityConfig(config?.parity);
  if (parityCfg.mode === 'off' || !stagedRelSet) return null;
  const matched = findMatchingParityGroups(stagedRelSet, parityCfg);
  const partialGroups = matched.filter(g => g.touched.length > 0 && g.untouched.length > 0);
  if (partialGroups.length === 0) return null;

  const ids = partialGroups.map(g => g.id).join(',');
  const touchedAll = [...new Set(partialGroups.flatMap(g => g.touched))];
  const untouchedAll = [...new Set(partialGroups.flatMap(g => g.untouched))];
  const reasons = [...new Set(partialGroups.map(g => g.reason).filter(Boolean))];
  const touchedPreview = formatPreviewList(touchedAll, 3);
  const untouchedPreview = formatPreviewList(untouchedAll, 4);
  const reasonSuffix = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';

  return {
    kind: 'parity',
    mode: parityCfg.mode,
    groups: partialGroups,
    message:
      `[code-ratchet] [parity:${ids}] Staged ${touchedPreview}; ` +
      `verify untouched sibling(s): ${untouchedPreview}${reasonSuffix}`,
  };
}

/** Enforce hard-blocking parity errors when parity.mode === 'error'. */
export function evaluateParityHardGate(stagedEntries, rawParity) {
  const parityCfg = resolveParityConfig(rawParity);
  if (parityCfg.mode !== 'error' || !Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  const stagedRelSet = new Set(stagedEntries.map(s => (typeof s === 'string' ? s : s?.file)).filter(Boolean));
  const rem = collectParityReminder(stagedRelSet, { parity: parityCfg });
  if (!rem) return null;
  const ids = rem.groups.map(g => g.id).join(',');
  const touchedPreview = formatPreviewList([...new Set(rem.groups.flatMap(g => g.touched))], 3);
  const untouchedPreview = formatPreviewList([...new Set(rem.groups.flatMap(g => g.untouched))], 4);
  const reasons = [...new Set(rem.groups.map(g => g.reason).filter(Boolean))];
  const reasonSuffix = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';
  return (
    `[commit:parity] Staged ${touchedPreview}; missing required parity sibling(s) [${ids}]: ` +
    `${untouchedPreview}${reasonSuffix} — FIX: update & stage untouched sibling(s) together`
  );
}
