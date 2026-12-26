import { formatFleetScorecardLines } from './fleet-scorecard.mjs';

function formatRecent2dSuffix(r2d) {
  if (!r2d) return '';
  const byp = r2d.hookBypassed ? `/${r2d.hookBypassed}byp` : '';
  const hook = `H=${r2d.hookPass}/${r2d.hookBlocked}${byp}`;
  const pre = `P=${r2d.preEditAllow}/${r2d.preEditBlocked}/${r2d.preEditAsked}`;
  return ` · 48h: ${hook} ${pre}`;
}

function formatArchSuffix(arch) {
  if (!arch) return '';
  const isAlert =
    arch.verdict === 'ARCHITECTURE-FIRST' ||
    (arch.largestSccSize ?? 0) >= 4 ||
    (arch.recastLevel && arch.recastLevel !== 'none');
  if (!isAlert) return '';
  const sccNote = (arch.largestSccSize ?? 0) >= 4 ? `(scc=${arch.largestSccSize}n)` : '';
  const recastNote = arch.recastLevel && arch.recastLevel !== 'none' ? ` recast=${arch.recastLevel}` : '';
  return ` arch=${arch.verdict}${sccNote}${recastNote}`;
}

function formatEvidencePreviewLines(ev) {
  const lines = [];
  if (ev.error) lines.push(`        ${ev.error}`);
  else if (ev.target) {
    const loc = ev.line && !String(ev.target).includes(`:${ev.line}`) ? `:${ev.line}` : '';
    const testNote = ev.testFile ? ` (test: ${ev.testFile})` : '';
    const staleTag = ev.stale ? ' [stale]' : '';
    const detailNote = ev.detail
      ? ` — ${ev.detail}`
      : ev.stale && ev.action ? ` — ${ev.action}` : '';
    lines.push(`        [${ev.tier ?? 'sample'}]${staleTag} ${ev.target}${loc}${testNote}${detailNote}`);
  } else if (ev.samples?.length) lines.push(`        ${ev.samples[0]}${ev.inferredFromBlocked ? ' [prior block]' : ''}`);
  else if (ev.sample) lines.push(`        ${ev.sample}`);
  else if (ev.detail) lines.push(`        ${ev.detail}`);
  if (ev.snippet) {
    for (const sLine of ev.snippet.split('\n')) lines.push(`          | ${sLine}`);
  }
  return lines;
}

function formatSignedDelta(n) {
  const num = Number(n ?? 0);
  return num >= 0 ? `+${num}` : String(num);
}

function formatTrendLine(trend) {
  if (!trend?.previousDate || !trend.delta) return null;
  const d = trend.delta;
  return (
    `  Trend vs ${trend.previousDate}: ` +
    `fail ${formatSignedDelta(d.failCount)} · ` +
    `signals ${formatSignedDelta(d.anomalyCount)} (high ${formatSignedDelta(d.highAnomalies)}) · ` +
    `debt P0 ${formatSignedDelta(d.debtP0)} P1 ${formatSignedDelta(d.debtP1)} P2 ${formatSignedDelta(d.debtP2)} · ` +
    `tightened ${formatSignedDelta(d.baselinesTightened)}`
  );
}

/**
 * Render fleet diagnostics and evidence-backed self-audit anomaly signals into terminal-ready lines.
 */
export function formatFleetDiagnosticsReport(fleet) {
  if (!fleet || (fleet.repoCount === 0 && (fleet.anomalies?.length ?? 0) === 0)) {
    return [
      '[code-ratchet] Fleet Self-Audit: 0 registered repos yet.',
      '  Run check, status, or any hook inside a configured repo to register it automatically.',
    ];
  }
  const summaryHeader =
    `[code-ratchet] Fleet Self-Audit (${fleet.repoCount} repo(s): ` +
    `${fleet.passCount} PASS, ${fleet.failCount} FAIL, ${fleet.anomalyCount} signal(s))`;
  const lines = [summaryHeader];
  const trendLine = formatTrendLine(fleet.trend);
  if (trendLine) lines.push(trendLine);
  for (const r of fleet.repos) {
    const statusTag = r.ok ? 'PASS' : `FAIL(${r.errorCount})`;
    const cleanTag = r.dirtyFiles === 0 ? 'clean' : r.dirtyFiles === null ? 'no-git' : `${r.dirtyFiles} dirty`;
    const r2d = formatRecent2dSuffix(r.recent2d);
    const archTag = formatArchSuffix(r.arch);
    const d = r.debt.counts;
    const timingTag = r.cached ? `cached:${r.cacheReason === 'git-dormant' ? 'dormant' : 'unchanged'}` : `${r.scanMs}ms`;
    const meta = `[gen=${r.engineGen} · ${r.scannedFiles}f · ${timingTag} · ${cleanTag}]`;
    lines.push(`  - ${r.name.padEnd(22)} ${statusTag.padEnd(9)} ${meta} debt(P0=${d.P0},P1=${d.P1},P2=${d.P2},P3=${d.P3})${r2d}${archTag}`);
  }
  lines.push('\n  Tool Self-Diagnosis Signals (for code-ratchet iteration):');
  if (fleet.anomalies.length === 0) {
    lines.push('    All quiet across all monitored repos — zero clean-tree failures or repeated friction signals.');
  } else {
    for (const a of fleet.anomalies) {
      lines.push(`    - [${a.severity.toUpperCase()}] [${a.kind}] ${a.repo}: ${a.detail}`);
      for (const ev of (a.evidence ?? []).slice(0, 3)) {
        lines.push(...formatEvidencePreviewLines(ev));
      }
    }
  }
  lines.push(...formatFleetScorecardLines(fleet.scorecard));
  return lines;
}
