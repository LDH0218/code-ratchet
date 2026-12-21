import { findMatchingParityGroups, resolveParityConfig } from '../parity-groups.mjs';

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
