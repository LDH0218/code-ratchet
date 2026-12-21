const DEFAULT_MAX_FOCAL_FILES = 8;

const REVIEW_RUBRIC = [
  {
    id: 'misplaced-drawer',
    lens: 'Wrong-drawer utilities & sparse back-edges',
    prompt:
      'Inspect sparse cross-folder links and high-Ca hubs outside core/primitives: is a shared helper parked in the wrong domain ' +
      '(e.g. generic helper inside telemetry/UI) forcing peer layers into upward or lateral imports?',
  },
  {
    id: 'mixed-layer-dir',
    lens: 'Mixed-role directories & overlapping concepts',
    prompt:
      'Inspect mutual folder pairs (A <-> B) and mixed-role folders: does one directory mix bottom primitives with top orchestrators, ' +
      'or do two sibling folders own the same domain concept under different names?',
  },
  {
    id: 'data-truth-source',
    lens: 'Data lifecycles & runtime truth-source ownership',
    prompt:
      'Inspect non-code data directories and runtime path coupling: are curated inputs, generated artifacts, and mutable state mixed, ' +
      'or are multiple layers reading bare paths instead of one Data Gateway?',
  },
  {
    id: 'mechanical-lock',
    lens: 'Close the loop into deterministic .ratchet.json locks',
    prompt:
      'Every finding MUST cite exact files + edges/paths and end with a concrete Hard Cutover refactor and/or a deterministic .ratchet.json rule ' +
      '(boundaries deny/denyPaths/denyTransitive/noCycles or CLI-only layout). After any split or back-edge cut, add the matching lock so drift cannot grow back. ' +
      'Reject generic maintainability fluff.',
  },
  {
    id: 'recast-vs-patch',
    lens: 'Patch vs. Kernel Recast escalation gate',
    prompt:
      'If multi-axis structural rot (code/data entanglement, pervasive cross-layer coupling, tangled domain monolith) makes incremental patching ' +
      'negative-ROI, STOP before bulk cleanup, cite concrete evidence, and offer the user a choice: ' +
      '(A) incremental .ratchet.json locks + P0-P3 cleanup, or (B) Kernel Recast via `code-ratchet audit --recast`.',
  },
];

function addFocalReason(map, file, reason, weight) {
  if (!file || typeof file !== 'string') return;
  const clean = file.trim();
  if (!clean) return;
  let entry = map.get(clean);
  if (!entry) {
    entry = { file: clean, score: 0, reasons: [] };
    map.set(clean, entry);
  }
  if (!entry.reasons.includes(reason)) {
    entry.reasons.push(reason);
    entry.score += weight;
  }
}

function parseSampleEdgeEndpoints(sample) {
  const idx = String(sample ?? '').indexOf(' -> ');
  if (idx < 0) return [];
  return [sample.slice(0, idx).trim(), sample.slice(idx + 4).trim()].filter(Boolean);
}

function collectFocalFiles(arch, maxFocal = DEFAULT_MAX_FOCAL_FILES) {
  const map = new Map();
  const g = arch.graph ?? {};

  for (const scc of (g.sccs ?? []).slice(0, 2)) {
    if (scc.size < 2) continue;
    const limit = scc.size >= 8 ? 2 : 1;
    const weight = scc.size >= 8 ? 6 : (scc.size >= 4 ? 4 : 2);
    for (const h of (scc.hubs ?? []).slice(0, limit)) {
      const reason = `cycle-scc-hub(${scc.size}n,${scc.internalEdges}e,in=${h.inDeg},out=${h.outDeg})`;
      addFocalReason(map, h.node, reason, weight);
    }
  }
  for (const c of (arch.dataCoupling ?? []).slice(0, 3)) {
    for (const file of (c.files ?? []).slice(0, 2)) {
      addFocalReason(map, file, `data-coupling(${c.dir}/)`, 5);
    }
  }
  for (const link of (g.sparseCrossLinks ?? []).slice(0, 4)) {
    for (const sample of (link.samples ?? []).slice(0, 1)) {
      const [src, dst] = parseSampleEdgeEndpoints(sample);
      addFocalReason(map, src, `sparse-link(${link.from} -> ${link.to})`, 4);
      addFocalReason(map, dst, `sparse-link-target(${link.from} -> ${link.to})`, 3);
    }
  }
  for (const m of (g.mixedRoleDirs ?? []).slice(0, 3)) {
    if (m.orchestrators?.[0]) addFocalReason(map, m.orchestrators[0].file, `mixed-role-dir(${m.folder}:orchestrator)`, 4);
    if (m.stableHubs?.[0]) addFocalReason(map, m.stableHubs[0].file, `mixed-role-dir(${m.folder}:hub)`, 3);
  }
  for (const orch of (g.topFanOut ?? []).slice(0, 2)) {
    addFocalReason(map, orch.file, `top-orchestrator(Ce=${orch.fanOut})`, 3);
  }
  for (const hub of (g.topFanIn ?? []).slice(0, 2)) {
    addFocalReason(map, hub.file, `top-hub(Ca=${hub.fanIn})`, 2);
  }
  for (const h of (arch.churn?.hotspots ?? []).slice(0, 3)) {
    const weight = h.fixCount >= 3 && h.linePct >= 85 ? 5 : 3;
    addFocalReason(map, h.file, `churn-hotspot(${h.touchCount}t/${h.fixCount}f,${h.linePct}%cap)`, weight);
  }
  for (const pair of (g.mutualFolders ?? []).slice(0, 2)) {
    const [src] = parseSampleEdgeEndpoints(pair.samplesAtoB?.[0]);
    const [revSrc] = parseSampleEdgeEndpoints(pair.samplesBtoA?.[0]);
    addFocalReason(map, src, `mutual-folders(${pair.a} <-> ${pair.b})`, 2);
    addFocalReason(map, revSrc, `mutual-folders(${pair.a} <-> ${pair.b})`, 2);
  }

  return [...map.values()]
    .sort((a, b) => b.score - a.score || b.reasons.length - a.reasons.length || a.file.localeCompare(b.file))
    .slice(0, maxFocal)
    .map(({ file, reasons }) => ({ file, reasons }));
}

/**
 * Build a compact, deterministic Architecture X-Ray packet designed for AI architectural review
 * (`code-ratchet audit --brief` / `/ratchet review`). Zero LLM calls, zero Stop Hook overhead.
 */
export function buildArchitectureBrief(arch, options = {}) {
  const maxFocal = options.maxFocalFiles ?? DEFAULT_MAX_FOCAL_FILES;
  const g = arch.graph ?? {};
  return {
    verdict: arch.verdict,
    recastSignal: arch.recastSignal ?? null,
    summary: arch.summary,
    elapsedMs: arch.elapsedMs,
    stats: arch.stats,
    structuralFindings: (arch.findings ?? []).slice(0, 8).map(f => ({
      id: f.id,
      severity: f.severity,
      target: f.target,
      title: f.title,
      evidence: f.evidence,
    })),
    sccs: (g.sccs ?? []).slice(0, 6),
    folderMetrics: (g.folderMetrics ?? []).slice(0, 8),
    mutualFolders: (g.mutualFolders ?? []).slice(0, 6),
    sparseCrossLinks: (g.sparseCrossLinks ?? []).slice(0, 6),
    mixedRoleDirs: (g.mixedRoleDirs ?? []).slice(0, 6),
    dataCoupling: (arch.dataCoupling ?? []).slice(0, 5).map(c => ({
      dir: c.dir,
      totalFiles: c.totalFiles,
      layerCount: c.layerCount,
      byLayer: c.byLayer,
      samples: (c.samples ?? []).slice(0, 3),
    })),
    churnHotspots: (arch.churn?.hotspots ?? []).slice(0, 5),
    focalFiles: collectFocalFiles(arch, maxFocal),
    rubric: REVIEW_RUBRIC,
  };
}

function appendSection(lines, title, items) {
  if (!items || items.length === 0) return;
  lines.push(`\n## ${title}`);
  for (const item of items) lines.push(item);
}

/**
 * Format the compact (<4KB) Architecture X-Ray packet for `/ratchet review` or human inspection.
 */
export function formatArchitectureBrief(arch, options = {}) {
  const brief = buildArchitectureBrief(arch, options);
  const s = brief.stats ?? {};
  const mb = n => `${((n ?? 0) / (1024 * 1024)).toFixed(1)} MiB`;
  const lines = [
    `[code-ratchet] Architecture X-Ray Brief: ${brief.summary} (${brief.elapsedMs}ms)`,
    `  Shape : ${s.totalFiles} files (${s.codeFiles} code, ${s.nonCodeFiles} non-code, ${s.rootLooseFiles} root) · ` +
      `${mb(s.totalBytes)} disk · ${s.codeModules} prod modules · ${s.ioSpreadFiles} IO files · ${s.orphanFiles} orphans`,
  ];

  if (brief.recastSignal && brief.recastSignal.level !== 'none') {
    const sig = brief.recastSignal;
    appendSection(lines, 'Recast Escalation Signal', [
      `- level=${sig.level.toUpperCase()} (score=${sig.score}, axes=${sig.axes.join('+')})`,
      ...sig.triggers.map(t => `- trigger: ${t}`),
      '- choice: Offer the user (A) incremental .ratchet.json locks + P0-P3 cleanup OR (B) full Kernel Recast via `code-ratchet audit --recast`.',
    ]);
  }

  appendSection(
    lines,
    'Structural Findings',
    brief.structuralFindings.map(f => `- [${f.severity.toUpperCase()}] [arch:${f.id}] ${f.title} | ${f.evidence}`)
  );

  appendSection(
    lines,
    'Dependency Cycle Clusters (SCC)',
    brief.sccs.map(c => {
      const fList = c.folders?.length > 0 ? ` across ${c.folders.length} folder(s) [${c.folders.slice(0, 4).join(', ')}]` : '';
      const hubs = (c.hubs ?? []).slice(0, 3).map(h => `${h.node}(in=${h.inDeg},out=${h.outDeg})`).join(', ');
      return `- ${c.size} nodes, ${c.internalEdges} edges${fList} | hubs: ${hubs}`;
    })
  );

  appendSection(
    lines,
    'Folder Instability (Ca / Ce / I)',
    brief.folderMetrics.map(fm => `- ${fm.folder.padEnd(24)} Ca=${String(fm.ca).padEnd(4)} Ce=${String(fm.ce).padEnd(4)} I=${fm.instability}`)
  );

  appendSection(
    lines,
    'Bidirectional Folder Coupling (A <-> B)',
    brief.mutualFolders.map(
      m => `- ${m.a} <-> ${m.b} (${m.ab} / ${m.ba}) | e.g. ${m.samplesAtoB[0] ?? ''} ; ${m.samplesBtoA[0] ?? ''}`
    )
  );

  appendSection(
    lines,
    'Sparse Cross-Drawer Links (<= 2 edges — review for misplaced helpers)',
    brief.sparseCrossLinks.map(
      l => `- ${l.from} -> ${l.to} (${l.count} edge${l.count === 1 ? '' : 's'}${l.reverseCount ? `, reverse=${l.reverseCount}` : ''}) | ${l.samples.join('; ')}`
    )
  );

  appendSection(
    lines,
    'Mixed-Role Directories (stable hubs + high fan-out orchestrators in same folder)',
    brief.mixedRoleDirs.map(m => {
      const hubs = m.stableHubs.map(h => `${h.file}(Ca=${h.ca},I=${h.i})`).join(', ');
      const orchs = m.orchestrators.map(o => `${o.file}(Ce=${o.ce},I=${o.i})`).join(', ');
      return `- ${m.folder}/ mixes hubs [${hubs}] with orchestrators [${orchs}]`;
    })
  );

  appendSection(
    lines,
    'Runtime Data Coupling Hotspots',
    brief.dataCoupling.map(c => {
      const layers = Object.entries(c.byLayer).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l}:${n}`).join(', ');
      return `- ${c.dir}/ <- ${c.totalFiles} files (${c.layerCount} layers: ${layers}) | ${c.samples.slice(0, 2).join('; ')}`;
    })
  );

  appendSection(
    lines,
    'Patch Hotspots / Churn (Recent Repeated Edits)',
    (brief.churnHotspots ?? []).map(
      h => `- ${h.file} (${h.touchCount} commits, ${h.fixCount} fixes, ${h.lineChurn}L churn, ${h.lines}/${h.cap}L = ${h.linePct}%)`
    )
  );

  appendSection(
    lines,
    `Must-Read Focal Files (${brief.focalFiles.length} — read these before judging architecture)`,
    brief.focalFiles.map((f, idx) => `${idx + 1}. ${f.file}  [${f.reasons.join(', ')}]`)
  );

  appendSection(
    lines,
    'AI Architectural Review Rubric (Anti-Fluff Contract)',
    brief.rubric.map((r, idx) => `${idx + 1}. [${r.id}] ${r.lens}: ${r.prompt}`)
  );

  return lines;
}
