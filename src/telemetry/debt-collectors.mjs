import { resolveLayoutConfig } from '../arch/layout-schema.mjs';
import { resolveBoundariesConfig } from '../arch/boundaries.mjs';
import { resolveDocSyncConfig } from '../guards/doc-sync.mjs';
import { resolveFragmentationConfig } from '../guards/fragmentation.mjs';
import { formatHardcodingSpreadGuidance, resolveHardcodingConfig } from '../guards/hardcoding.mjs';
import { resolveNoUndefConfig } from '../guards/no-undef.mjs';
import { resolveSyncIoConfig } from '../guards/sync-io.mjs';
import { formatTestSkipAction, resolveTestIntegrityConfig } from '../guards/test-integrity.mjs';
import { resolveThinShimConfig } from '../guards/thin-shim.mjs';

function testOnlyAction(testFile, localOnly) {
  return localOnly
    ? `used locally & tested in ${testFile} — verify if public boundary test can replace 'export'`
    : `no prod refs (tested in ${testFile}) — verify if unwired domain API, contract fixture, or obsolete test-only export`;
}

function collectP0DeadExports(config, m, p0Items, p3Items) {
  const baseline = config.deadExports?.baseline ?? {};
  const testOnlyByKey = new Map((m.testOnlyExports ?? []).map(t => [`${t.file}::${t.name}`, t]));
  for (const [file, syms] of Object.entries(baseline)) {
    const detailByName = new Map((m.deadExportDetails?.[file] ?? []).map(d => [d.name, d]));
    const liveSet = new Set(m.currentDeadExports?.[file] ?? []);
    for (const sym of syms) {
      const detail = detailByName.get(sym);
      const testFallback = detail ? null : testOnlyByKey.get(`${file}::${sym}`);
      const present = liveSet.has(sym);
      const localOnly = Boolean((detail ?? testFallback)?.localOnly);
      const testFile = (detail ?? testFallback)?.testFile ?? null;
      const resolvedLine = (detail ?? testFallback)?.line ?? null;
      const target = `${file}${resolvedLine ? `:${resolvedLine}` : ''}::${sym}`;
      if (testFile) {
        p3Items.push({
          tier: 'P3', source: present ? 'frozen' : 'yellow-zone', kind: 'test-only-export',
          file, symbol: sym, line: resolvedLine, testFile, localOnly,
          target, current: 1, baseline: present ? 1 : 0, cap: 0, reducible: 1, stale: !present,
          action: testOnlyAction(testFile, localOnly),
        });
        continue;
      }
      p0Items.push({
        tier: 'P0', source: 'frozen', kind: localOnly ? 'local-only-export' : 'dead-export',
        file, symbol: sym, line: resolvedLine, testFile: null,
        target, current: present ? 1 : 0, baseline: 1, cap: 0, reducible: present ? 1 : 0, stale: !present,
        action: !present
          ? 'already cleaned (auto-tightenable via code-ratchet check)'
          : localOnly
            ? "drop 'export' to keep private"
            : 'delete unused export',
      });
    }
  }
  for (const item of m.localOnlyExports ?? []) {
    if (baseline[item.file]?.includes(item.name)) continue;
    p0Items.push({
      tier: 'P0', source: 'yellow-zone', kind: 'local-only-export',
      file: item.file, symbol: item.name, line: item.line,
      target: `${item.file}:${item.line}::${item.name}`,
      current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
      action: "drop 'export' to keep private",
    });
  }
  for (const item of m.testOnlyExports ?? []) {
    if (baseline[item.file]?.includes(item.name)) continue;
    const localOnly = Boolean(item.localOnly);
    p3Items.push({
      tier: 'P3', source: 'yellow-zone', kind: 'test-only-export',
      file: item.file, symbol: item.name, line: item.line, testFile: item.testFile, localOnly,
      target: `${item.file}:${item.line}::${item.name}`,
      current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
      action: testOnlyAction(item.testFile, localOnly),
    });
  }
}

function collectP0ThinShims(config, m, items) {
  const shimCfg = resolveThinShimConfig(config.thinShim);
  const liveByKey = new Map((m.thinShims ?? []).map(s => [`${s.file}::${s.name}`, s]));
  for (const [file, syms] of Object.entries(shimCfg.baseline ?? {})) {
    for (const sym of syms) {
      const live = liveByKey.get(`${file}::${sym}`);
      items.push({
        tier: 'P0', source: 'frozen', kind: 'thin-shim',
        file, symbol: sym, line: live?.line ?? null, forwardsTo: live?.target ?? null,
        target: `${file}${live?.line ? `:${live.line}` : ''}::${sym}`,
        current: live ? 1 : 0, baseline: 1, cap: 0, reducible: live ? 1 : 0, stale: !live,
        action: live ? `Hard Cutover callers to '${live.target}' and delete shim` : 'already cleaned (auto-tightenable)',
      });
    }
  }
  if (shimCfg.mode !== 'warn') return;
  for (const s of m.thinShims ?? []) {
    if (shimCfg.baseline?.[s.file]?.includes(s.name)) continue;
    items.push({
      tier: 'P0', source: 'yellow-zone', kind: 'thin-shim',
      file: s.file, symbol: s.name, line: s.line, forwardsTo: s.target,
      target: `${s.file}:${s.line}::${s.name}`,
      current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
      action: `Hard Cutover callers to '${s.target}' and delete shim`,
    });
  }
}

function collectP0PlaceholdersAndDuplicates(config, m, items) {
  for (const [file, baseline] of Object.entries(config.placeholder?.baseline ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.placeholderDetails?.[file] ?? [];
    items.push({
      tier: 'P0', source: 'frozen', kind: 'placeholder', file, target: file,
      line: hits[0]?.line ?? null,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`),
      action: 'replace placeholder/stub with real implementation',
    });
  }
  const rawDup = config.duplicateCode;
  const dupMode = typeof rawDup === 'string' ? rawDup : rawDup?.mode ?? 'warn';
  const dupBaseline = typeof rawDup === 'object' && rawDup !== null ? rawDup.baseline ?? [] : [];
  const dupBaseSet = new Set(dupBaseline);
  const liveByKey = new Map((m.duplicatePairs ?? []).map(p => [p.key, p]));

  for (const key of dupBaseline) {
    const live = liveByKey.get(key);
    items.push({
      tier: 'P0', source: 'frozen', kind: 'duplicate-code',
      file: live?.a.file ?? key.split('::')[0], target: key,
      line: live?.a.line ?? null, lines: live?.a.lines ?? null, tokens: live?.a.tokens ?? null,
      current: live ? 1 : 0, baseline: 1, cap: 0, reducible: live ? 1 : 0, stale: !live,
      action: 'extract single shared helper',
    });
  }
  if (dupMode !== 'warn') return;
  for (const pair of m.duplicatePairs ?? []) {
    if (dupBaseSet.has(pair.key)) continue;
    items.push({
      tier: 'P0', source: 'yellow-zone', kind: 'duplicate-code',
      file: pair.a.file, target: pair.key, line: pair.a.line, lines: pair.a.lines, tokens: pair.a.tokens,
      current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
      action: 'extract single shared helper',
    });
  }
}

function collectP0TestIntegrity(config, m, items) {
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  if (!tiCfg.enabled) return;
  for (const [file, baseline] of Object.entries(tiCfg.baseline ?? {})) {
    if (baseline <= 0) continue;
    const hits = (m.testIntegrityDetails?.[file] ?? []).filter(h => h.category === 'disabled');
    items.push({
      tier: 'P0', source: 'frozen', kind: 'test-skip', file, target: file,
      line: hits[0]?.line ?? null,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} ${h.detail}`),
      action: formatTestSkipAction(file),
    });
  }
  if (tiCfg.disabledMode !== 'warn') return;
  for (const [file, hits] of Object.entries(m.testIntegrityDetails ?? {})) {
    const disabled = hits.filter(h => h.category === 'disabled');
    const baseline = tiCfg.baseline?.[file] ?? 0;
    if (disabled.length <= baseline) continue;
    items.push({
      tier: 'P0', source: 'yellow-zone', kind: 'test-skip', file, target: file,
      line: disabled[0]?.line ?? null,
      current: disabled.length, baseline, cap: 0, reducible: disabled.length - baseline, stale: false,
      examples: disabled.slice(0, 3).map(h => `L${h.line} ${h.detail}`),
      action: formatTestSkipAction(file),
    });
  }
}

function collectP1Fragmentation(config, m, items) {
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  const liveByKey = new Map((m.signatureBloat ?? []).map(s => [s.fnKey, s]));
  for (const [fnKey, baseline] of Object.entries(fragCfg.baseline ?? {})) {
    const live = liveByKey.get(fnKey);
    const [file, fnName] = fnKey.split('::');
    const cap = live?.cap ?? fragCfg.maxParams;
    const current = live?.count ?? 0;
    items.push({
      tier: 'P1', source: 'frozen', kind: 'fragmentation-signature',
      ruleId: 'fragmentation', file, symbol: fnName, line: live?.line ?? null,
      target: fnKey, unit: live?.kind ?? 'params',
      current, baseline, cap, reducible: Math.max(0, current - cap), stale: current <= cap,
      action: live?.kind === 'props'
        ? `reduce ${current} props -> <=${cap} (merge split or pass domain object)`
        : `reduce ${current} params -> <=${cap} (merge split or group context struct)`,
    });
  }
  for (const s of m.companionSplits ?? []) {
    items.push({
      tier: 'P1', source: 'yellow-zone', kind: 'companion-split',
      ruleId: 'fragmentation-companion', file: s.file, caller: s.caller,
      target: s.file, current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
      action: `only referenced by '${s.caller}' (${s.lines}L, ${s.fnCount} fn) — merge back if forced split`,
    });
  }
}

function collectP1Hardcoding(config, m, items) {
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  if (hcCfg.mode === 'off') return;
  for (const [file, baseline] of Object.entries(hcCfg.baseline.files ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.hardcodingFileDetails?.[file] ?? [];
    items.push({
      tier: 'P1', source: 'frozen', kind: 'hardcoding-file', ruleId: 'hardcoding',
      file, line: hits[0]?.line ?? null, target: file,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`),
      action: hits.length > 0 ? 'remove hardcoded path/localhost/env-fallback -> 0' : 'already cleaned (auto-tightenable)',
    });
  }
  for (const [key, baseline] of Object.entries(hcCfg.baseline.spread ?? {})) {
    if (baseline <= 0) continue;
    const detail = m.hardcodingSpreadDetails?.[key];
    const current = detail?.count ?? 0;
    items.push({
      tier: 'P1', source: 'frozen', kind: 'hardcoding-spread', ruleId: 'hardcoding-spread',
      file: detail?.firstFile ?? null, line: detail?.firstLine ?? null, files: detail?.files ?? [],
      target: key, current, baseline, cap: 1, reducible: Math.max(0, current - 1), stale: current === 0,
      action: current > 0
        ? `consolidate across ${current} files (${formatHardcodingSpreadGuidance(detail?.kind, hcCfg.configEntry)})`
        : 'already consolidated (auto-tightenable)',
    });
  }
  if (hcCfg.mode !== 'warn') return;
  for (const [file, hits] of Object.entries(m.hardcodingFileDetails ?? {})) {
    const baseline = hcCfg.baseline.files?.[file] ?? 0;
    if (hits.length <= baseline) continue;
    items.push({
      tier: 'P1', source: 'yellow-zone', kind: 'hardcoding-file', ruleId: 'hardcoding',
      file, line: hits[0]?.line ?? null, target: file,
      current: hits.length, baseline, cap: 0, reducible: hits.length - baseline, stale: false,
      examples: hits.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`),
      action: 'remove hardcoded path/localhost/env-fallback -> 0',
    });
  }
  for (const [key, detail] of Object.entries(m.hardcodingSpreadDetails ?? {})) {
    const baseline = hcCfg.baseline.spread?.[key] ?? 0;
    if (detail.count <= baseline) continue;
    items.push({
      tier: 'P1', source: 'yellow-zone', kind: 'hardcoding-spread', ruleId: 'hardcoding-spread',
      file: detail.firstFile, line: detail.firstLine, files: detail.files,
      target: key, current: detail.count, baseline, cap: 1, reducible: Math.max(0, detail.count - 1), stale: false,
      action: `consolidate across ${detail.count} files (${formatHardcodingSpreadGuidance(detail.kind, hcCfg.configEntry)})`,
    });
  }
}

function collectP1SyncIo(config, m, items) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode === 'off') return;
  for (const [file, baseline] of Object.entries(syncCfg.baseline ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.syncIoDetails?.[file] ?? [];
    items.push({
      tier: 'P1', source: 'frozen', kind: 'sync-io', ruleId: 'sync-io',
      file, line: hits[0]?.line ?? null, target: `sync-io · ${file}`,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`),
      action: hits.length > 0 ? 'switch to async fs/promises / child_process or cache outside async path' : 'already cleaned (auto-tightenable)',
    });
  }
  if (syncCfg.mode === 'warn') {
    for (const [file, hits] of Object.entries(m.syncIoDetails ?? {})) {
      const baseline = syncCfg.baseline?.[file] ?? 0;
      if (hits.length <= baseline) continue;
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'sync-io', ruleId: 'sync-io',
        file, line: hits[0]?.line ?? null, target: `sync-io · ${file}`,
        current: hits.length, baseline, cap: 0, reducible: hits.length - baseline, stale: false,
        examples: hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`),
        action: 'switch to async fs/promises / child_process or cache outside async path',
      });
    }
  }
  if (syncCfg.syncHelperMode === 'warn') {
    for (const [file, hits] of Object.entries(m.syncIoHelperHits ?? {})) {
      const baseline = syncCfg.baseline?.[file] ?? 0;
      if (hits.length <= baseline) continue;
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'sync-io-helper', ruleId: 'sync-io-helper',
        file, line: hits[0]?.line ?? null, target: `sync-io-helper · ${file}`,
        current: hits.length, baseline, cap: 0, reducible: hits.length - baseline, stale: false,
        examples: hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`),
        action: 'verify sync helper I/O is never invoked on an async hot path',
      });
    }
  }
}

function collectP1NoUndef(config, m, items) {
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode === 'off') return;
  for (const [file, baseline] of Object.entries(nuCfg.baseline ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.noUndefDetails?.[file] ?? [];
    items.push({
      tier: 'P1', source: 'frozen', kind: 'no-undef', ruleId: 'no-undef',
      file, line: hits[0]?.line ?? null, target: `no-undef · ${file}`,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} ${h.message}`),
      action: hits.length > 0 ? 'import/declare missing identifier or delete dead reference' : 'already cleaned (auto-tightenable)',
    });
  }
  if (nuCfg.mode === 'warn') {
    for (const [file, hits] of Object.entries(m.noUndefDetails ?? {})) {
      const baseline = nuCfg.baseline?.[file] ?? 0;
      if (hits.length <= baseline) continue;
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'no-undef', ruleId: 'no-undef',
        file, line: hits[0]?.line ?? null, target: `no-undef · ${file}`,
        current: hits.length, baseline, cap: 0, reducible: hits.length - baseline, stale: false,
        examples: hits.slice(0, 3).map(h => `L${h.line} ${h.message}`),
        action: 'import/declare missing identifier or delete dead reference',
      });
    }
  }
}

function collectP1DocSync(config, m, items) {
  const docCfg = resolveDocSyncConfig(config.docSync);
  if (docCfg.mode === 'off') return;
  for (const [docRel, baseline] of Object.entries(docCfg.baseline.paths ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.docPathDetails?.[docRel] ?? [];
    items.push({
      tier: 'P1', source: 'frozen', kind: 'doc-sync-path', ruleId: 'doc-sync:path',
      file: docRel, line: hits[0]?.line ?? null, target: `doc-sync:path · ${docRel}`,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} '${h.detail}'`),
      action: hits.length > 0 ? 'update or remove missing repo path refs in doc' : 'already fixed (auto-tightenable)',
    });
  }
  for (const [docRel, baseline] of Object.entries(docCfg.baseline.scripts ?? {})) {
    if (baseline <= 0) continue;
    const hits = m.docScriptDetails?.[docRel] ?? [];
    items.push({
      tier: 'P1', source: 'frozen', kind: 'doc-sync-script', ruleId: 'doc-sync:script',
      file: docRel, line: hits[0]?.line ?? null, target: `doc-sync:script · ${docRel}`,
      current: hits.length, baseline, cap: 0, reducible: hits.length, stale: hits.length === 0,
      examples: hits.slice(0, 3).map(h => `L${h.line} '${h.detail}'`),
      action: hits.length > 0 ? 'update or remove stale npm/pnpm/yarn script refs' : 'already fixed (auto-tightenable)',
    });
  }
  for (const [docRel, baseline] of Object.entries(docCfg.baseline.handoff ?? {})) {
    if (baseline <= 0) continue;
    const live = m.currentDocHandoffs?.[docRel] ?? 0;
    items.push({
      tier: 'P1', source: 'frozen', kind: 'doc-sync-handoff', ruleId: 'doc-sync:handoff',
      file: docRel, line: 1, target: `doc-sync:handoff · ${docRel}`,
      current: live, baseline, cap: 0, reducible: live, stale: live === 0,
      action: live > 0 ? `delete static ${docRel}` : 'already deleted (auto-tightenable)',
    });
  }
  const seenBloat = new Set();
  for (const [docRel, baseline] of Object.entries(docCfg.baseline.bloat ?? {})) {
    if (baseline <= 0) continue;
    seenBloat.add(docRel);
    const live = m.currentDocBloat?.[docRel] ?? 0;
    const cap = docCfg.maxAgentDocLines;
    items.push({
      tier: 'P1', source: 'frozen', kind: 'doc-bloat', ruleId: 'doc-bloat',
      file: docRel, line: 1, target: `doc-bloat · ${docRel}`,
      current: live, baseline, cap, reducible: Math.max(0, live - cap), stale: live === 0,
      action: live > 0
        ? `slim ${docRel} <= ${cap} lines and move procedures into skills/`
        : 'already slimmed (auto-tightenable)',
    });
  }
  for (const item of m.docBloatFiles ?? []) {
    if (seenBloat.has(item.file)) continue;
    items.push({
      tier: 'P1', source: 'yellow-zone', kind: 'doc-bloat', ruleId: 'doc-bloat',
      file: item.file, line: 1, target: `doc-bloat · ${item.file}`,
      current: item.lines, baseline: null, cap: item.cap, reducible: item.lines - item.cap, stale: false,
      action: `slim ${item.file} <= ${item.cap} lines and move procedures into skills/`,
    });
  }
}

function collectP1BoundaryEdges(bCfg, ruleById, m, items) {
  for (const [ruleId, prevEdges] of Object.entries(bCfg.baseline.edges ?? {})) {
    const liveSet = new Set(m.currentBoundaryEdges?.[ruleId] ?? []);
    const detailByKey = new Map((m.boundaryEdgeDetails?.[ruleId] ?? []).map(d => [d.key, d]));
    for (const edgeKey of prevEdges) {
      const live = liveSet.has(edgeKey);
      const detail = detailByKey.get(edgeKey);
      const file = detail?.file ?? edgeKey.split(/\s+(?:->|~~>)\s+/)[0];
      const msg = detail?.message || ruleById.get(ruleId)?.message;
      items.push({
        tier: 'P1', source: 'frozen', kind: 'boundaries-edge', ruleId: `boundaries:${ruleId}`,
        file, line: detail?.line ?? null, target: edgeKey,
        current: live ? 1 : 0, baseline: 1, cap: 0, reducible: live ? 1 : 0, stale: !live,
        action: live ? (msg || `remove forbidden import edge (${edgeKey})`) : 'already cleaned (auto-tightenable)',
      });
    }
  }
  for (const [ruleId, details] of Object.entries(m.boundaryEdgeDetails ?? {})) {
    if ((ruleById.get(ruleId)?.mode ?? bCfg.mode) !== 'warn') continue;
    const baseSet = new Set(bCfg.baseline.edges?.[ruleId] ?? []);
    const seen = new Set();
    for (const d of details) {
      if (baseSet.has(d.key) || seen.has(d.key)) continue;
      seen.add(d.key);
      const msg = d.message || ruleById.get(ruleId)?.message;
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'boundaries-edge', ruleId: `boundaries:${ruleId}`,
        file: d.file, line: d.line, target: d.key, current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
        action: msg || `remove forbidden import edge (${d.key})`,
      });
    }
  }
}

function buildBoundarySccLookup(boundarySccs, cycleDetails) {
  const detailByKey = new Map();
  for (const d of cycleDetails) {
    if (d?.key) detailByKey.set(d.key, d);
  }
  const nodeToSccIndex = new Map();
  const sampledToSccIndex = new Map();
  for (let idx = 0; idx < boundarySccs.length; idx++) {
    const scc = boundarySccs[idx];
    if (!scc || scc.size < 3) continue;
    for (const node of scc.nodes ?? []) nodeToSccIndex.set(node, idx);
    for (const cyc of scc.sampledCycles ?? []) sampledToSccIndex.set(cyc, idx);
  }
  return { detailByKey, nodeToSccIndex, sampledToSccIndex };
}

function resolveCycleSccIndex(cycleKey, boundarySccs, lookup) {
  const detail = lookup.detailByKey.get(cycleKey);
  if (detail && typeof detail.sccIndex === 'number' && boundarySccs[detail.sccIndex]?.size >= 3) {
    return detail.sccIndex;
  }
  const sampledIdx = lookup.sampledToSccIndex.get(cycleKey);
  if (sampledIdx !== undefined) return sampledIdx;
  const nodes = String(cycleKey).split(' -> ').filter(Boolean);
  if (nodes.length < 2) return null;
  const firstIdx = lookup.nodeToSccIndex.get(nodes[0]);
  if (firstIdx === undefined) return null;
  for (let i = 1; i < nodes.length; i++) {
    if (lookup.nodeToSccIndex.get(nodes[i]) !== firstIdx) return null;
  }
  return firstIdx;
}

function buildSccBadge(scc) {
  return {
    size: scc.size,
    internalEdges: scc.internalEdges,
    hub: scc.hubs?.[0]?.node ?? null,
    truncated: Boolean(scc.truncated),
  };
}

function collectP1Boundaries(config, m, items) {
  const bCfg = resolveBoundariesConfig(config.boundaries);
  if (!bCfg.enabled) return [];
  const ruleById = new Map(bCfg.rules.map(r => [r.id, r]));
  collectP1BoundaryEdges(bCfg, ruleById, m, items);

  const boundarySccs = m.boundarySccs ?? [];
  const cycleDetails = m.boundaryCycleDetails ?? [];
  const sccLookup = buildBoundarySccLookup(boundarySccs, cycleDetails);
  const p1CycleCountByScc = new Map();
  const attachLiveScc = (cycle, live) => {
    if (!live) return null;
    const sccIdx = resolveCycleSccIndex(cycle, boundarySccs, sccLookup);
    if (sccIdx === null) return null;
    p1CycleCountByScc.set(sccIdx, (p1CycleCountByScc.get(sccIdx) ?? 0) + 1);
    return buildSccBadge(boundarySccs[sccIdx]);
  };

  const liveCycles = new Set(m.currentBoundaryCycles ?? []);
  const baseCycles = bCfg.baseline.cycles ?? [];
  for (const cycle of baseCycles) {
    const live = liveCycles.has(cycle);
    const scc = attachLiveScc(cycle, live);
    items.push({
      tier: 'P1', source: 'frozen', kind: 'boundaries-cycle', ruleId: 'boundaries:cycle',
      file: cycle.split(' -> ')[0], line: null, target: cycle,
      current: live ? 1 : 0, baseline: 1, cap: 0, reducible: live ? 1 : 0, stale: !live,
      ...(scc ? { scc } : {}),
      action: live ? 'break circular dependency (extract shared contract or invert dependency)' : 'already broken (auto-tightenable)',
    });
  }
  if (bCfg.noCycles.enabled && bCfg.noCycles.mode === 'warn') {
    const baseCycleSet = new Set(baseCycles);
    for (const cycle of m.currentBoundaryCycles ?? []) {
      if (baseCycleSet.has(cycle)) continue;
      const scc = attachLiveScc(cycle, true);
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'boundaries-cycle', ruleId: 'boundaries:cycle',
        file: cycle.split(' -> ')[0], line: null, target: cycle, current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
        ...(scc ? { scc } : {}),
        action: 'break circular dependency (extract shared contract or invert dependency)',
      });
    }
  }

  const p1SccClusters = [];
  for (let idx = 0; idx < boundarySccs.length; idx++) {
    const scc = boundarySccs[idx];
    const p1CycleCount = p1CycleCountByScc.get(idx) ?? 0;
    if (!scc || scc.size < 3 || p1CycleCount < 1) continue;
    p1SccClusters.push({
      size: scc.size,
      internalEdges: scc.internalEdges,
      hubs: (scc.hubs ?? []).slice(0, 3),
      sampledCount: (scc.sampledCycles ?? []).length,
      p1CycleCount,
      truncated: Boolean(scc.truncated),
    });
  }
  return p1SccClusters;
}

function collectP1Layout(config, m, items) {
  const lCfg = resolveLayoutConfig(config.layout);
  if (!lCfg.enabled) return;
  const ruleById = new Map(lCfg.rules.map(r => [r.id, r]));
  for (const [ruleId, prevKeys] of Object.entries(lCfg.baseline ?? {})) {
    const liveSet = new Set(m.currentLayout?.[ruleId] ?? []);
    const detailByKey = new Map((m.layoutDetails?.[ruleId] ?? []).map(d => [d.key, d]));
    for (const key of prevKeys) {
      const live = liveSet.has(key);
      const detail = detailByKey.get(key);
      const target = detail?.target ?? key.replace(/^[^:]+:/, '');
      const msg = detail?.message || ruleById.get(ruleId)?.message;
      items.push({
        tier: 'P1', source: 'frozen', kind: 'layout', ruleId: `layout:${ruleId}`,
        file: target, line: null, target: key,
        current: live ? 1 : 0, baseline: 1, cap: 0, reducible: live ? 1 : 0, stale: !live,
        action: live ? (msg || detail?.detail || `resolve layout violation '${key}'`) : 'already cleaned (auto-tightenable)',
      });
    }
  }
  for (const [ruleId, hits] of Object.entries(m.layoutDetails ?? {})) {
    if ((ruleById.get(ruleId)?.mode ?? lCfg.mode) !== 'warn') continue;
    const baseSet = new Set(lCfg.baseline?.[ruleId] ?? []);
    for (const h of hits) {
      if (baseSet.has(h.key)) continue;
      items.push({
        tier: 'P1', source: 'yellow-zone', kind: 'layout', ruleId: `layout:${ruleId}`,
        file: h.target, line: null, target: h.key, current: 1, baseline: 0, cap: 0, reducible: 1, stale: false,
        action: h.message || h.detail,
      });
    }
  }
}

function collectP1Items(config, m) {
  const byRuleId = new Map((m.patternResults ?? []).map(pr => [pr.rule.id, pr]));
  const items = [];
  const p1SccClusters = collectP1Boundaries(config, m, items);
  collectP1Layout(config, m, items);
  collectP1Hardcoding(config, m, items);
  collectP1Fragmentation(config, m, items);
  collectP1SyncIo(config, m, items);
  collectP1NoUndef(config, m, items);
  collectP1DocSync(config, m, items);
  for (const rule of config.patterns ?? []) {
    const pr = byRuleId.get(rule.id);
    for (const [file, baseline] of Object.entries(rule.budget ?? {})) {
      if (baseline <= 0) continue;
      const current = pr?.counts?.[file] ?? 0;
      const examples = (pr?.details?.[file] ?? []).slice(0, 3).map(({ line, match }) => {
        const preview = match.length > 48 ? `${match.slice(0, 45)}...` : match;
        return `L${line} ${preview}`;
      });
      items.push({
        tier: 'P1', source: 'frozen', kind: 'pattern',
        ruleId: rule.id, description: rule.description ?? rule.id,
        file, line: pr?.details?.[file]?.[0]?.line ?? null, target: `${rule.id} · ${file}`,
        current, baseline, cap: 0, reducible: current, stale: current === 0, examples,
        action: current > 0 ? `eliminate ${current} '${rule.id}' occurrence(s) -> 0` : 'already cleaned (auto-tightenable)',
      });
    }
  }
  const p1Items = items.sort(
    (a, b) =>
      (a.kind === 'pattern' ? 1 : 0) - (b.kind === 'pattern' ? 1 : 0) ||
      b.reducible - a.reducible ||
      a.ruleId.localeCompare(b.ruleId) ||
      (a.file ?? a.target ?? '').localeCompare(b.file ?? b.target ?? '')
  );
  return { p1Items, p1SccClusters };
}

/**
 * Collect P0 and P1 (plus test-only P3) debt entries from config and measurement snapshots.
 */
export function collectP0P1Debt(config, m) {
  const p0Items = [];
  const p3TestOnlyItems = [];
  collectP0DeadExports(config, m, p0Items, p3TestOnlyItems);
  collectP0ThinShims(config, m, p0Items);
  collectP0PlaceholdersAndDuplicates(config, m, p0Items);
  collectP0TestIntegrity(config, m, p0Items);
  const { p1Items, p1SccClusters } = collectP1Items(config, m);
  return { p0Items, p1Items, p3TestOnlyItems, p1SccClusters };
}
