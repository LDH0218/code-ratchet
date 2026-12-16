import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeContractError } from '../contracts.mjs';
import { buildArchitectureBrief } from './brief.mjs';

const PLAYBOOK_ABS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../skills/ratchet/recast-playbook.md'
);
const DATA_LIFECYCLE_IDS = new Set(['tracked-untracked-mix', 'data-mixing', 'data-dominance', 'scratch-dir']);
const SCRIPT_IO_LAYERS = new Set(['scripts', 'tools', 'ops', 'bin', 'cmd', '<root>']);

function scoreDataSwampAxis(findings, axes, triggers) {
  const highData = findings.filter(f => f.severity === 'high' && DATA_LIFECYCLE_IDS.has(f.id));
  if (highData.length === 0) return 0;
  axes.push('data-swamp');
  if (highData.length >= 2) {
    const ids = [...new Set(highData.map(f => f.id))].join(', ');
    triggers.push(`${highData.length} high-severity data-lifecycle findings (${ids})`);
    return 3;
  }
  triggers.push(highData[0].title);
  return 2;
}

function scoreCrossLayerDataAxis(dataCoupling, axes, triggers) {
  const multiLayer = (dataCoupling ?? []).filter(c => c.layerCount >= 2 && c.totalFiles >= 3);
  if (multiLayer.length === 0) return 0;
  axes.push('cross-layer-data');
  const maxLayers = Math.max(...multiLayer.map(c => c.layerCount));
  const totalFiles = multiLayer.reduce((sum, c) => sum + c.totalFiles, 0);
  const dirs = multiLayer.slice(0, 3).map(c => `${c.dir}/`).join(', ');
  triggers.push(`${totalFiles} prod files across ${maxLayers} layers directly reference ${dirs}`);
  return maxLayers >= 3 || totalFiles >= 15 ? 3 : 2;
}

function scoreTopologyTangleAxis(graph, axes, triggers) {
  const mutualCount = (graph?.mutualFolders ?? []).length;
  const mixedCount = (graph?.mixedRoleDirs ?? []).length;
  let folderPts = 0;
  if (mutualCount >= 4) {
    folderPts = 3;
    triggers.push(`${mutualCount} bidirectional folder pairs (A <-> B) and ${mixedCount} mixed-role dir(s)`);
  } else if (mutualCount >= 2 || (mutualCount >= 1 && mixedCount >= 2)) {
    folderPts = 2;
    triggers.push(`${mutualCount} bidirectional folder pair(s) and ${mixedCount} mixed-role dir(s)`);
  }

  const largestScc = graph?.sccs?.[0];
  let sccPts = 0;
  if (largestScc && largestScc.size >= 15) {
    sccPts = 3;
    const hub = largestScc.hubs?.[0]?.node ?? largestScc.nodes?.[0];
    triggers.push(`mega strongly connected cycle (${largestScc.size} nodes, ${largestScc.internalEdges} edges; hub: ${hub})`);
  } else if (largestScc && (largestScc.size >= 8 || (largestScc.size >= 6 && (largestScc.folders?.length ?? 0) >= 3))) {
    sccPts = 2;
    const hub = largestScc.hubs?.[0]?.node ?? largestScc.nodes?.[0];
    const folderCount = largestScc.folders?.length ?? 0;
    triggers.push(
      `strongly connected cycle cluster (${largestScc.size} nodes, ${largestScc.internalEdges} edges across ${folderCount} folders; hub: ${hub})`
    );
  }

  const pts = Math.max(folderPts, sccPts);
  if (pts > 0) axes.push('topology-tangle');
  return pts;
}

function scorePervasiveEntropyAxis(findings, graph, axes, triggers) {
  const ioEntries = Object.entries(graph?.ioSpread?.byLayer ?? {}).filter(([layer]) => !SCRIPT_IO_LAYERS.has(layer));
  let pts = 0;
  if (ioEntries.length >= 3 && (graph?.ioSpread?.totalFiles ?? 0) >= 15) {
    pts++;
    triggers.push(`IO spread across ${ioEntries.length} non-script layers (${graph.ioSpread.totalFiles} files)`);
  }
  if (findings.some(f => f.id === 'flat-dir' && f.severity !== 'info')) {
    pts++;
    triggers.push('overloaded flat code directory (>= 45 direct files or root bloat)');
  }
  if (findings.some(f => f.id === 'orphan-files' && f.severity !== 'info')) {
    pts++;
    triggers.push('>= 10 unreferenced orphan prod files');
  }
  if (findings.some(f => f.id === 'git-bloat' || f.id === 'large-tracked-blob')) {
    pts++;
    triggers.push('repository history bloat or oversized tracked binary blobs');
  }
  if (pts === 0) return 0;
  axes.push('pervasive-entropy');
  return Math.min(pts, 2);
}

/**
 * Deterministically score whether structural rot spans multiple orthogonal axes
 * enough to warrant offering the user a Kernel Recast choice alongside incremental patching.
 */
export function assessRecastReadiness(arch) {
  const findings = arch?.findings ?? [];
  const graph = arch?.graph ?? {};
  const axes = [];
  const triggers = [];

  const score =
    scoreDataSwampAxis(findings, axes, triggers) +
    scoreCrossLayerDataAxis(arch?.dataCoupling, axes, triggers) +
    scoreTopologyTangleAxis(graph, axes, triggers) +
    scorePervasiveEntropyAxis(findings, graph, axes, triggers);

  const axisCount = axes.length;
  let level = 'none';
  if (score >= 5 && axisCount >= 2) level = 'recommended';
  else if (score >= 3 && axisCount >= 2) level = 'consider';

  return {
    level,
    recommended: level === 'recommended',
    score,
    axisCount,
    axes,
    triggers,
  };
}

/**
 * Lazy-load the single-source Kernel Recast playbook bundled inside skills/ratchet/.
 */
export function loadRecastPlaybook() {
  if (!fs.existsSync(PLAYBOOK_ABS_PATH)) {
    throw makeContractError('INTERNAL_ERROR', `Missing bundled Kernel Recast playbook: ${PLAYBOOK_ABS_PATH}`);
  }
  return {
    path: PLAYBOOK_ABS_PATH,
    content: fs.readFileSync(PLAYBOOK_ABS_PATH, 'utf8'),
  };
}

function collectPathologies(arch) {
  const list = [];
  for (const f of (arch.findings ?? []).filter(item => item.severity !== 'info').slice(0, 8)) {
    list.push({
      kind: `arch:${f.id}`,
      severity: f.severity,
      target: f.target,
      summary: `${f.title} (${f.evidence})`,
    });
  }
  for (const s of (arch.graph?.sccs ?? []).filter(c => c.size >= 4).slice(0, 3)) {
    const hub = s.hubs?.[0]?.node ?? s.nodes?.[0];
    const folders = Math.max(s.folders?.length ?? 0, 1);
    list.push({
      kind: 'graph:cycle-scc',
      severity: s.size >= 8 ? 'high' : 'medium',
      target: hub,
      summary: `${s.size}-node strongly connected cycle (${s.internalEdges} edges across ${folders} folder(s); top hub ${hub})`,
    });
  }
  for (const pair of (arch.graph?.mutualFolders ?? []).slice(0, 4)) {
    list.push({
      kind: 'graph:mutual-folders',
      severity: 'medium',
      target: `${pair.a} <-> ${pair.b}`,
      summary: `Bidirectional coupling (${pair.ab} / ${pair.ba} edges)`,
    });
  }
  for (const mix of (arch.graph?.mixedRoleDirs ?? []).slice(0, 3)) {
    list.push({
      kind: 'graph:mixed-role-dir',
      severity: 'medium',
      target: `${mix.folder}/`,
      summary: `Mixes ${mix.stableHubs.length} stable hub(s) with ${mix.orchestrators.length} high fan-out orchestrator(s)`,
    });
  }
  return list;
}

function collectHardAssetCandidates(arch) {
  const mutualSet = new Set();
  for (const pair of arch.graph?.mutualFolders ?? []) {
    mutualSet.add(pair.a);
    mutualSet.add(pair.b);
  }
  return (arch.graph?.folderMetrics ?? [])
    .filter(fm => fm.ca >= 2 && fm.instability <= 0.35 && !mutualSet.has(fm.folder))
    .slice(0, 6)
    .map(fm => ({
      folder: fm.folder,
      ca: fm.ca,
      ce: fm.ce,
      instability: fm.instability,
      reason: `stable low-instability foundation (Ca=${fm.ca}, Ce=${fm.ce}, I=${fm.instability})`,
    }));
}

/**
 * Build a read-only Kernel Recast Dossier combining measured repository pathologies,
 * external data-domain split candidates, stable hard-asset candidates, focal files,
 * and the single-source 5-stage Kernel Recast playbook.
 */
export function buildRecastDossier(arch, options = {}) {
  const recastSignal = arch.recastSignal ?? assessRecastReadiness(arch);
  const brief = buildArchitectureBrief(arch, options);
  const includePlaybook = options.includePlaybook !== false;
  const loaded = includePlaybook ? loadRecastPlaybook() : null;

  return {
    verdict: arch.verdict,
    summary: arch.summary,
    elapsedMs: arch.elapsedMs,
    stats: arch.stats,
    recastSignal,
    pathologies: collectPathologies(arch),
    dataDomains: (arch.nonCodeDirs ?? []).slice(0, 6).map(d => ({
      dir: d.dir,
      files: d.files,
      sharePct: d.sharePct,
      tracked: d.tracked,
      untracked: d.untracked,
      bytes: d.bytes,
      subdirs: d.subdirs.slice(0, 8),
      mixedSubdirs: d.mixedSubdirs.slice(0, 6),
      categories: d.categories,
    })),
    hardAssetCandidates: collectHardAssetCandidates(arch),
    focalFiles: brief.focalFiles,
    playbookPath: loaded?.path ?? PLAYBOOK_ABS_PATH,
    ...(loaded ? { playbook: loaded.content } : {}),
  };
}

function appendBulletSection(lines, heading, items) {
  if (!items || items.length === 0) return;
  lines.push(`\n## ${heading}`);
  for (const item of items) lines.push(item);
}

/**
 * Format the Kernel Recast Dossier + bundled playbook for CLI and AI slash-command execution.
 */
export function formatRecastReport(dossier) {
  const sig = dossier.recastSignal ?? { level: 'none', recommended: false, score: 0, axes: [], triggers: [] };
  const s = dossier.stats ?? {};
  const mb = n => `${((n ?? 0) / (1024 * 1024)).toFixed(1)} MiB`;
  const axesLabel = sig.axes.length > 0 ? sig.axes.join('+') : 'none';
  const lines = [
    `[code-ratchet] Kernel Recast Dossier: ${dossier.verdict} · recast=${sig.level.toUpperCase()} (score=${sig.score}, axes=${axesLabel})`,
    `  Workspace : ${s.totalFiles} files (${s.codeFiles} code, ${s.nonCodeFiles} non-code) · ${mb(s.totalBytes)} · ${s.codeModules} prod modules`,
  ];

  if (sig.recommended) {
    lines.push(
      '  Gate      : Multi-axis structural rot detected. Confirm with the user whether to proceed with ' +
        'Kernel Recast (Stage 1: 5-Nail Lock-In + Frontend Track: Inherit Existing UI vs. Full Rebuild) or patch incrementally.'
    );
  } else if (sig.level === 'consider') {
    lines.push(
      '  Gate      : Moderate multi-axis friction detected. Weigh incremental .ratchet.json locks ' +
        'against Kernel Recast (with explicit Frontend Track: Inherit Existing UI vs. Full Rebuild) before rewriting.'
    );
  } else {
    lines.push(
      `  Gate      : Deterministic rot score is low (${sig.score}). Prefer incremental .ratchet.json boundaries ` +
        'unless semantic domain entanglement justifies a full rebuild.'
    );
  }

  appendBulletSection(
    lines,
    'Recast Escalation Triggers',
    sig.triggers.map(t => `- ${t}`)
  );
  appendBulletSection(
    lines,
    'Measured Structural Pathologies',
    dossier.pathologies.map(p => `- [${p.severity.toUpperCase()}] [${p.kind}] ${p.target}: ${p.summary}`)
  );
  appendBulletSection(
    lines,
    'External Data-Domain Split Candidates (for 4-Domain Isolation)',
    dossier.dataDomains.map(d => {
      const cats = Object.entries(d.categories ?? {}).map(([k, n]) => `${k}:${n}`).join(', ');
      return `- ${d.dir}/ (${d.files} files = ${d.sharePct}%, tracked=${d.tracked}/${d.files}, ${mb(d.bytes)}) [${cats}]`;
    })
  );
  appendBulletSection(
    lines,
    'Candidate Stable Hard Assets (Evaluate for Salvage)',
    dossier.hardAssetCandidates.map(h => `- ${h.folder} — ${h.reason}`)
  );
  appendBulletSection(
    lines,
    `Must-Read Focal Files (${dossier.focalFiles.length} — inspect before Stage 1 Pathology Triage)`,
    dossier.focalFiles.map((f, idx) => `${idx + 1}. ${f.file}  [${f.reasons.join(', ')}]`)
  );

  if (dossier.playbook) {
    lines.push('\n---');
    lines.push(dossier.playbook.trimEnd());
  }
  return lines;
}
