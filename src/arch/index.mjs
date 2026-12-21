import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { readValidatedConfig } from '../config-io.mjs';
import { CONFIG_NAME } from '../config-io.mjs';
import { analyzeChurnHotspots } from './churn.mjs';
import { analyzeGraphHealth, GOD_MODULE_FANOUT_THRESHOLD } from './graph-health.mjs';
import { assessRecastReadiness } from './recast.mjs';
import { analyzeTopology } from './topology.mjs';
export { buildArchitectureBrief, formatArchitectureBrief } from './brief.mjs';
export { analyzeChurnHotspots } from './churn.mjs';
export { analyzeImpact, formatImpactReport, lookupPreEditImpactBrief } from './impact.mjs';
export { formatMineReport, mineBugHistory } from './mine.mjs';
export {
  assessRecastReadiness,
  buildRecastDossier,
  formatRecastReport,
  loadRecastPlaybook,
} from './recast.mjs';

const SEVERITY_RANK = { high: 0, medium: 1, info: 2 };

function appendCycleSccFinding(graph, findings) {
  const sccs = graph.sccs ?? [];
  if (sccs.length === 0) return;
  const largest = sccs[0];
  const totalNodes = sccs.reduce((s, c) => s + c.size, 0);
  const folderCount = Math.max(largest.folders?.length ?? 0, 1);
  let severity = 'info';
  if (largest.size >= 8 || (largest.size >= 6 && (largest.folders?.length ?? 0) >= 3)) {
    severity = 'high';
  } else if (largest.size >= 4 || sccs.length >= 3 || totalNodes >= 8) {
    severity = 'medium';
  }
  const target = largest.hubs[0]?.node ?? largest.nodes[0];
  const topHubs = largest.hubs.slice(0, 3).map(h => `${h.node}(in=${h.inDeg},out=${h.outDeg})`).join(', ');
  findings.push({
    id: 'cycle-scc',
    severity,
    category: 'dependency-graph',
    target,
    title:
      `${sccs.length} strongly connected cycle cluster(s) ` +
      `(${totalNodes} modules; largest: ${largest.size} nodes, ${largest.internalEdges} edges across ${folderCount} folder(s))`,
    evidence: `top hubs: ${topHubs}`,
    fix:
      `Decouple top SCC hub(s) (starting at ${target}) ` +
      'to shatter the cycle cluster before patching individual 2-node edges',
    meta: { count: sccs.length, totalNodes, largestSize: largest.size, topSccs: sccs.slice(0, 5) },
  });
}

function appendGraphFindings(graph, findings) {
  appendCycleSccFinding(graph, findings);
  const ioLayers = Object.entries(graph.ioSpread.byLayer).filter(([l]) => l !== '<root>').sort((a, b) => b[1] - a[1]);
  const nonScriptIo = ioLayers.filter(([l]) => !['scripts', 'tools', 'ops', 'bin', 'cmd'].includes(l));
  if (nonScriptIo.length >= 2 && graph.ioSpread.totalFiles >= 10) {
    findings.push({
      id: 'io-spread', severity: 'medium', category: 'dependency-graph', target: nonScriptIo.map(([l]) => l).join(', '),
      title: `Filesystem/process IO spread across ${ioLayers.length} layers (${graph.ioSpread.totalFiles} prod files)`,
      evidence: `layers=[${ioLayers.map(([l, n]) => `${l}:${n}`).join(', ')}]`,
      fix: `Keep direct fs/child_process imports inside a dedicated infra/store layer and enforce boundaries.rules[].denyTransitive: ["node:fs"]`,
      meta: graph.ioSpread,
    });
  }
  if (graph.godModules.length > 0) {
    const top = graph.godModules[0];
    findings.push({
      id: 'god-module', severity: 'info', category: 'dependency-graph', target: top.file,
      title: `${graph.godModules.length} high fan-out orchestrator(s) (>= ${GOD_MODULE_FANOUT_THRESHOLD} deps; highest: ${top.file} with ${top.fanOut})`,
      evidence: graph.godModules.slice(0, 4).map(m => `${m.file}(Ce=${m.fanOut})`).join(', '),
      fix: `Review whether top orchestrators mix domain policy with IO/UI wiring before splitting`,
      meta: { godModules: graph.godModules },
    });
  }
  if (graph.orphans.length > 0) {
    findings.push({
      id: 'orphan-files', severity: graph.orphans.length >= 10 ? 'medium' : 'info',
      category: 'dependency-graph', target: graph.orphans[0],
      title: `${graph.orphans.length} potential orphan prod file(s) with 0 internal importers`,
      evidence: graph.orphans.slice(0, 5).join(', '),
      fix: `Verify whether unreferenced modules are dead legacy files ready for Hard Cutover deletion`,
      meta: { count: graph.orphans.length, samples: graph.orphans.slice(0, 15) },
    });
  }
}

function computeVerdict(findings) {
  const highCount = findings.filter(f => f.severity === 'high').length;
  const medCount = findings.filter(f => f.severity === 'medium').length;
  if (highCount > 0) return 'ARCHITECTURE-FIRST';
  if (medCount > 0) return 'BALANCED';
  return 'CLEAN-SKELETON';
}

/**
 * Run a full read-only architectural topology + 5-language dependency-graph audit.
 * Works on any repository (with or without .ratchet.json). Active CLI only — never called from Stop Hook.
 */
export function analyzeArchitecture(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const t0 = performance.now();
  let config = options.config ?? null;
  if (!config) {
    const cfgPath = path.join(resolvedRoot, CONFIG_NAME);
    if (fs.existsSync(cfgPath)) {
      try { config = readValidatedConfig(cfgPath); } catch { config = null; }
    }
  }
  const topology = analyzeTopology(resolvedRoot, { config, lexCache: options.lexCache ?? null });
  const graph = analyzeGraphHealth(resolvedRoot, { config, lexCache: options.lexCache ?? null });
  const churn = options.skipChurn ? null : analyzeChurnHotspots(resolvedRoot, { config, ...options.churnOptions });
  const findings = [...topology.findings];
  appendGraphFindings(graph, findings);
  findings.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.id.localeCompare(b.id));

  const verdict = computeVerdict(findings);
  const recastSignal = assessRecastReadiness({
    findings,
    nonCodeDirs: topology.nonCodeDirs,
    dataCoupling: topology.dataCoupling,
    graph,
  });
  const highCount = findings.filter(f => f.severity === 'high').length;
  const mediumCount = findings.filter(f => f.severity === 'medium').length;
  const infoCount = findings.filter(f => f.severity === 'info').length;
  const elapsedMs = Math.round(performance.now() - t0);

  return {
    root: resolvedRoot,
    elapsedMs,
    verdict,
    recastSignal,
    counts: { high: highCount, medium: mediumCount, info: infoCount, total: findings.length },
    summary: `${verdict} (high=${highCount}, medium=${mediumCount}, info=${infoCount}; files=${topology.stats.totalFiles}, code=${topology.stats.codeFiles})`,
    stats: {
      ...topology.stats,
      codeModules: graph.scannedModules,
      ioSpreadFiles: graph.ioSpread.totalFiles,
      orphanFiles: graph.orphans.length,
      cycleSccCount: graph.sccs?.length ?? 0,
      largestSccSize: graph.sccs?.[0]?.size ?? 0,
    },
    findings,
    nonCodeDirs: topology.nonCodeDirs,
    dataCoupling: topology.dataCoupling,
    flatDirs: topology.flatDirs,
    graph,
    churn,
  };
}

/**
 * Compact [arch-triage] block displayed at the top of status --debt / check --debt.
 */
export function formatArchTriageLines(arch, options = {}) {
  if (!arch) return [];
  if (arch.verdict === 'CLEAN-SKELETON') {
    return [`[arch-triage] CLEAN-SKELETON (0 structural warnings · ${arch.elapsedMs}ms) — safe to focus on P0-P3 code debt.`];
  }
  const lines = [];
  if (arch.verdict === 'ARCHITECTURE-FIRST') {
    lines.push(
      `[arch-triage] ARCHITECTURE-FIRST (${arch.counts.high} high, ${arch.counts.medium} medium structural issue(s) · ${arch.elapsedMs}ms) — ` +
        'resolve structural data/directory boundaries BEFORE bulk P0-P3 code cleanup!'
    );
    if (arch.recastSignal?.recommended) {
      const sig = arch.recastSignal;
      lines.push(
        `  [recast-candidate] Multi-axis structural rot (score=${sig.score}, axes=${sig.axes.join('+')}) — ` +
          "offer user choice: incremental .ratchet.json patch OR 'code-ratchet audit --recast' (Kernel Recast 5-stage rebuild)."
      );
    }
  } else {
    lines.push(
      `[arch-triage] BALANCED (${arch.counts.medium} medium, ${arch.counts.info} info structural note(s) · ${arch.elapsedMs}ms)`
    );
  }
  const limit = options.verbose ? arch.findings.length : 5;
  for (const f of arch.findings.slice(0, limit)) {
    const tag = f.severity.toUpperCase();
    lines.push(`  [${tag}] [arch:${f.id}] ${f.title}`);
    lines.push(`      evidence: ${f.evidence}`);
    lines.push(`      FIX: ${f.fix}`);
  }
  if (arch.findings.length > limit) {
    lines.push(`  ... and ${arch.findings.length - limit} more structural item(s) (run 'code-ratchet audit' or pass --verbose)`);
  }
  return lines;
}

/**
 * Full human-readable report for `code-ratchet audit [dir]`.
 */
export function formatArchitectureReport(arch, options = {}) {
  const s = arch.stats;
  const mb = n => `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  const sccNote = s.cycleSccCount > 0 ? ` · ${s.cycleSccCount} cycle SCC(s) (largest=${s.largestSccSize}n)` : '';
  const lines = [
    `[code-ratchet] Architecture & Topology Audit: ${arch.summary} (${arch.elapsedMs}ms)`,
    `  Workspace : ${s.totalFiles} files (${s.codeFiles} code, ${s.nonCodeFiles} non-code, ${s.rootLooseFiles} loose at root) · ${mb(s.totalBytes)} disk`,
    `  Git       : ${s.trackedFiles} tracked (${mb(s.trackedBytes)}) · git objects ${mb(s.gitPackBytes)}${s.historyBloatRatio > 0 ? ` (${s.historyBloatRatio}x checkout)` : ''}`,
    `  Code Graph: ${s.codeModules} prod modules · ${s.ioSpreadFiles} fs/process IO files · ${s.orphanFiles} potential orphans${sccNote}`,
  ];

  lines.push('');
  lines.push(...formatArchTriageLines(arch, { verbose: Boolean(options.verbose) }));

  if (arch.nonCodeDirs.length > 0) {
    lines.push('\n  ── Non-Code / Data Directories ──');
    for (const d of arch.nonCodeDirs.slice(0, options.verbose ? 20 : 6)) {
      const exts = d.topExts.slice(0, 4).map(([e, n]) => `${e}:${n}`).join(', ');
      lines.push(`    - ${d.dir}/ : ${d.files} files (${d.sharePct}%), tracked=${d.tracked}/${d.files}, ${mb(d.bytes)}, subdirs=${d.subdirs.length} [${exts}]`);
    }
  }
  if (arch.dataCoupling.length > 0) {
    lines.push('\n  ── Code -> Data Runtime Path Coupling ──');
    for (const c of arch.dataCoupling.slice(0, options.verbose ? 20 : 6)) {
      const layers = Object.entries(c.byLayer).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}:${n}`).join(', ');
      lines.push(`    - ${c.dir}/ <- ${c.totalFiles} prod file(s) across ${c.layerCount} layer(s) [${layers}]`);
      if (options.verbose) {
        for (const sample of c.samples) lines.push(`        ${sample}`);
      }
    }
  }
  if ((arch.graph.sccs?.length ?? 0) > 0) {
    lines.push('\n  ── Dependency Cycle Clusters (SCC) ──');
    for (const c of arch.graph.sccs.slice(0, options.verbose ? 15 : 6)) {
      const fList = c.folders?.length > 0 ? ` across ${c.folders.length} folder(s) [${c.folders.slice(0, 4).join(', ')}]` : '';
      const hubs = (c.hubs ?? []).slice(0, 3).map(h => `${h.node}(in=${h.inDeg},out=${h.outDeg})`).join(', ');
      lines.push(`    - ${c.size} nodes, ${c.internalEdges} edges${fList} | hubs: ${hubs}`);
    }
  }
  if (arch.graph.folderMetrics.length > 0) {
    lines.push('\n  ── Folder Coupling & Instability (Ca / Ce / I) ──');
    for (const fm of arch.graph.folderMetrics.slice(0, options.verbose ? 15 : 6)) {
      lines.push(`    - ${fm.folder.padEnd(28)} Ca=${String(fm.ca).padEnd(4)} Ce=${String(fm.ce).padEnd(4)} I=${fm.instability}`);
    }
  }
  if ((arch.churn?.hotspots?.length ?? 0) > 0) {
    lines.push(`\n  ── Patch Hotspots / Churn (last ${arch.churn.windowDays}d) ──`);
    for (const h of arch.churn.hotspots.slice(0, options.verbose ? 10 : 5)) {
      lines.push(
        `    - ${h.file} : ${h.touchCount} commits (${h.fixCount} fix), ${h.lineChurn}L churn, ${h.lines}/${h.cap}L (${h.linePct}%)`
      );
    }
  }
  if (arch.graph.topFanIn.length > 0) {
    const hubs = arch.graph.topFanIn.slice(0, 4).map(h => `${h.file} (Ca=${h.fanIn})`).join(', ');
    lines.push(`  Top Hubs  : ${hubs}`);
  }
  return lines;
}
