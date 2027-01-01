import { formatArchTriageLines } from '../arch/index.mjs';
import { formatVerifySkillLines } from '../guards/verify-skill.mjs';

const DEBT_TIER_ORDER = ['P0', 'P1', 'P2', 'P3'];

function formatChurnTag(churn) {
  if (!churn) return '';
  if (churn.heat === 'COLD') return ` [COLD ${churn.commits}c/${churn.windowDays}d · keep exempt?]`;
  return ` [${churn.heat} ${churn.commits}c/${churn.windowDays}d]`;
}

function formatDebtItemLine(item) {
  const tag = item.source === 'yellow-zone' ? '[yellow-zone] ' : '';
  if (item.tier === 'P0') {
    const extra = item.kind === 'placeholder' ? ` (${item.current}/${item.baseline})` : '';
    return `    - ${tag}[${item.kind}] ${item.target}${extra} — ${item.action}`;
  }
  if (item.kind === 'test-only-export') {
    const subTag = item.localOnly ? '[internal-tested] ' : '[no-prod-ref] ';
    return `    - ${tag}[${item.kind}] ${subTag}${item.target} — ${item.action}`;
  }
  if (item.tier === 'P1') {
    if (item.kind === 'boundaries-edge' || item.kind === 'boundaries-cycle' || item.kind === 'layout') {
      const loc = item.line ? ` (L${item.line})` : '';
      const sccTag = item.kind === 'boundaries-cycle' && item.scc?.size >= 3
        ? ` [SCC ${item.scc.size}n${item.scc.hub ? ` · hub ${item.scc.hub}` : ''}]`
        : '';
      return `    - ${tag}[${item.ruleId}] ${item.target}${loc} — ${item.action}${sccTag}`;
    }
    if (item.kind === 'hardcoding-spread') {
      const peers = item.files?.length ? ` (${item.files.slice(0, 3).join(', ')})` : '';
      return `    - ${tag}[hardcoding-spread] ${item.target}: ${item.current} files (baseline ${item.baseline} -> 1)${peers} — ${item.action}`;
    }
    if (item.kind === 'hardcoding-file') {
      const ex = item.examples?.length ? ` (${item.examples.join(', ')})` : '';
      return `    - ${tag}[hardcoding] ${item.file}: ${item.current} (baseline ${item.baseline} -> 0)${ex}`;
    }
    if (item.kind === 'companion-split') {
      return `    - ${tag}[companion-split] ${item.file} — ${item.action}`;
    }
    if (item.kind === 'fragmentation-signature') {
      return `    - [fragmentation] ${item.target}: ${item.current} ${item.unit} > cap ${item.cap} — ${item.action}`;
    }
    const ex = item.examples?.length ? ` (${item.examples.join(', ')})` : '';
    return `    - [${item.ruleId}] ${item.file}: ${item.current} (baseline ${item.baseline} -> 0)${ex}`;
  }
  const churnTag = formatChurnTag(item.churn);
  if (item.source === 'yellow-zone') {
    return `    - ${tag}[${item.kind}] ${item.target}: ${item.current}/${item.cap} ${item.unit} (${item.pct}%)${churnTag}`;
  }
  const metric = item.kind === 'complexity'
    ? `score=${item.current} > cap ${item.cap} (-${item.reducible} pts)`
    : `${item.current}L > cap ${item.cap}L (-${item.reducible}L)`;
  return `    - [${item.kind}] ${item.target}: ${metric}${churnTag}`;
}

function appendCappedItemLines(items, limit, label, lines) {
  for (const item of items.slice(0, limit)) {
    lines.push(formatDebtItemLine(item));
    if (item.hint) lines.push(`        ${item.hint}`);
  }
  if (items.length > limit) {
    lines.push(`    ... and ${items.length - limit} more ${label} item(s) omitted (pass --verbose or --out <file>)`);
  }
}

function appendP1SccClusterBanners(clusters, lines) {
  for (const c of clusters ?? []) {
    const capNote = c.truncated ? `, capped at ${c.sampledCount} sampled cycles — more hidden!` : '';
    const detail = `${c.size} nodes, ${c.internalEdges} internal edges${capNote}`;
    lines.push(`    ⚠ [boundaries:scc-cluster] ${c.p1CycleCount} P1 cycle(s) tangled in 1 SCC (${detail})`);
    if (c.hubs?.length > 0) {
      const hubStr = c.hubs.map(h => `${h.node}(in=${h.inDeg},out=${h.outDeg})`).join(', ');
      lines.push(`        hubs: ${hubStr}`);
    }
    lines.push('        strategy: Decouple top hub(s) first to shatter the SCC instead of patching individual 2-node edges');
  }
}

function appendP3TierLines(tier, limit, lines) {
  const fileItems = tier.items.filter(i => i.kind !== 'test-only-export');
  const testOnlyItems = tier.items.filter(i => i.kind === 'test-only-export');
  if (fileItems.length === 0 || testOnlyItems.length === 0) {
    appendCappedItemLines(tier.items, limit, tier.id, lines);
    return;
  }
  appendCappedItemLines(fileItems, limit, 'P3 file', lines);
  const testOnlyLimit = Number.isFinite(limit) ? Math.min(limit, 5) : Infinity;
  const { testOnlyNoProdRef = 0, testOnlyInternal = 0 } = tier.expectedReduction ?? {};
  lines.push(`    [test-only-export review subqueue: ${testOnlyItems.length} (${testOnlyNoProdRef} no-prod-ref · ${testOnlyInternal} internal-tested)]`);
  appendCappedItemLines(testOnlyItems, testOnlyLimit, 'test-only-export', lines);
}

/**
 * Render an ROI-tiered debt report into terminal-ready lines.
 */
export function formatDebtReport(report, options = {}) {
  if (!report?.enabled) return ['[code-ratchet] Debt report: disabled (no .ratchet.json)'];
  const lines = [];
  if (report.arch) {
    lines.push(...formatArchTriageLines(report.arch, options));
  }
  if (report.verifySkill) {
    lines.push(...formatVerifySkillLines(report.verifySkill));
  }
  lines.push(
    `[code-ratchet] ROI Debt Report (P0 highest -> P3 review): ${report.summary} [frozen=${report.frozenTotal}, yellow-zone=${report.yellowZoneTotal}]`
  );
  if (report.totalItems === 0) {
    lines.push('  All clear! Zero frozen baselines or yellow-zone items remain.');
    return lines;
  }
  for (const id of DEBT_TIER_ORDER) {
    const t = report.tiers[id];
    lines.push(`  ${t.id} [${t.roiLabel} | ${t.effortLabel}] : ${t.count} item(s) | expected: ${t.expectedReduction.summary}`);
  }
  const limit = options.verbose ? Infinity : (options.limitPerTier ?? 10);
  for (const id of DEBT_TIER_ORDER) {
    const t = report.tiers[id];
    if (t.count === 0) continue;
    lines.push(`\n  ── ${t.id} (${t.count}) · ${t.roiLabel} · ${t.effortLabel} ──`);
    if (id === 'P1' && (t.sccClusters?.length ?? 0) > 0) appendP1SccClusterBanners(t.sccClusters, lines);
    if (id === 'P3') appendP3TierLines(t, limit, lines);
    else appendCappedItemLines(t.items, limit, t.id, lines);
  }
  return lines;
}
