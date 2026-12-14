import fs from 'node:fs';
import path from 'node:path';
import { churnHeatRank, getFileChurnMeta, measureGitChurn } from './churn.mjs';
import { readValidatedConfig } from './config-io.mjs';
import { CONFIG_NAME, measureConfig } from './core.mjs';
import { resolveFragmentationConfig } from './fragmentation.mjs';
import { resolveHardcodingConfig, formatHardcodingSpreadGuidance } from './hardcoding.mjs';
import { resolveNoUndefConfig } from './no-undef.mjs';
import { defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile } from './rules.mjs';
import { suggestFileSplit, suggestFunctionSplit } from './surgery.mjs';
import { resolveSyncIoConfig } from './sync-io.mjs';
import { formatTestSkipAction, resolveTestIntegrityConfig } from './test-integrity.mjs';
import { resolveThinShimConfig } from './thin-shim.mjs';

const STYLESHEET_EXTS = new Set(['.css', '.scss', '.sass', '.less']);

const DEBT_TIER_META = {
  P0: {
    id: 'P0', roi: 'highest', roiLabel: 'Highest ROI',
    title: 'Dead exports, local-only exports, 1-line shims, placeholders, skipped tests & duplicates',
    complexity: 'low', risk: 'zero', effortLabel: 'low complexity · zero risk',
  },
  P1: {
    id: 'P1', roi: 'high', roiLabel: 'High ROI',
    title: 'Hardcoding/config drift, anti-fragmentation (prop/param bloat) & pattern debt (silent-discard, empty-catch, ...)',
    complexity: 'low-medium', risk: 'low', effortLabel: 'low-medium complexity · local cleanup',
  },
  P2: {
    id: 'P2', roi: 'medium', roiLabel: 'Medium ROI',
    title: 'High-complexity (>40 logic / >65 JSX) & oversized functions (>180L / >300L JSX), ranked by 30d git churn',
    complexity: 'medium-high', risk: 'medium', effortLabel: 'medium-high complexity · prioritize HOT churn',
  },
  P3: {
    id: 'P3', roi: 'low', roiLabel: 'Low ROI / Review',
    title: 'Oversized modules (HOT churn first; keep COLD cohesive files exempt), stylesheets & test-only exports',
    complexity: 'high', risk: 'medium-high', effortLabel: 'high complexity · review, split HOT or approve',
  },
};

function readFileCached(root, rel, cache) {
  if (cache.has(rel)) return cache.get(rel);
  try {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    cache.set(rel, text);
    return text;
  } catch {
    cache.set(rel, null);
    return null;
  }
}

function findFnObj(fns, fnName, targetLines) {
  if (!Array.isArray(fns) || fns.length === 0) return null;
  return fns.find(f => f.name === fnName && f.lines === targetLines) ?? fns.find(f => f.name === fnName) ?? null;
}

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
        action: localOnly ? "drop 'export' to keep private" : 'delete unused export',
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
      line: live?.a.line ?? null,
      lines: live?.a.lines ?? null, tokens: live?.a.tokens ?? null,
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

function collectP1SyncIoAndNoUndef(config, m, items) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode !== 'off') {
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
  }
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode !== 'off') {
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
  }
}

function collectP1Items(config, m) {
  const byRuleId = new Map((m.patternResults ?? []).map(pr => [pr.rule.id, pr]));
  const items = [];
  collectP1Hardcoding(config, m, items);
  collectP1Fragmentation(config, m, items);
  collectP1SyncIoAndNoUndef(config, m, items);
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
  return items.sort(
    (a, b) =>
      (a.kind === 'pattern' ? 1 : 0) - (b.kind === 'pattern' ? 1 : 0) ||
      b.reducible - a.reducible ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.file.localeCompare(b.file)
  );
}

function appendColdChurnAdvice(hint, churn) {
  if (churn?.heat !== 'COLD') return hint;
  const note = `[COLD ${churn.commits} commits/${churn.windowDays}d] stable file — avoid splitting just to clear watermarks; prefer keeping exempt`;
  return hint ? `${note} | ${hint}` : note;
}

function collectP2Complexity(root, config, m, ctx, items) {
  const { fileCache, churn } = ctx;
  for (const [fnKey, baseline] of Object.entries(config.complexity?.maxScores ?? {})) {
    const [file, fnName] = fnKey.split('::');
    const compCap = defaultComplexityCapForFile(file, config.complexity);
    const current = m.allComplexity?.[fnKey] ?? 0;
    const meta = m.complexityMeta?.[fnKey] ?? null;
    const fnObj = findFnObj(m.fnsByFile?.[file], fnName, m.allFnLengths?.[fnKey]);
    const content = fnObj && fnObj.lines >= 40 ? readFileCached(root, file, fileCache) : null;
    const fnHint = content ? suggestFunctionSplit(content, fnObj) : null;
    const nestNote = meta ? `maxNesting=${meta.maxNesting} at L${meta.deepestLine}` : null;
    const fileChurn = getFileChurnMeta(churn, file);
    const baseHint = fnHint ?? (nestNote ? `flatten nesting (${nestNote}) with early returns/guard clauses` : null);
    items.push({
      tier: 'P2', source: 'frozen', kind: 'complexity', unit: 'score',
      file, symbol: fnName, line: fnObj?.startLine ?? null, target: fnKey,
      current, baseline, cap: compCap, reducible: Math.max(0, current - compCap), stale: current <= compCap,
      maxNesting: meta?.maxNesting ?? null, deepestLine: meta?.deepestLine ?? null,
      churn: fileChurn, hint: appendColdChurnAdvice(baseHint, fileChurn),
    });
  }
}

function collectP2FunctionSizes(root, config, m, ctx, items) {
  const { fileCache, churn } = ctx;
  const frozenFns = config.functionSize?.maxLines ?? {};
  for (const [fnKey, baseline] of Object.entries(frozenFns)) {
    const [file, fnName] = fnKey.split('::');
    const fnCap = defaultFnCapForFile(file, config.functionSize);
    const current = m.allFnLengths?.[fnKey] ?? 0;
    const fnObj = findFnObj(m.fnsByFile?.[file], fnName, current);
    const content = current > fnCap ? readFileCached(root, file, fileCache) : null;
    const fileChurn = getFileChurnMeta(churn, file);
    items.push({
      tier: 'P2', source: 'frozen', kind: 'function-size', unit: 'lines',
      file, symbol: fnName, line: fnObj?.startLine ?? null, target: fnKey,
      current, baseline, cap: fnCap, reducible: Math.max(0, current - fnCap), stale: current <= fnCap,
      churn: fileChurn, hint: appendColdChurnAdvice(content && fnObj ? suggestFunctionSplit(content, fnObj) : null, fileChurn),
    });
  }
  if (config.functionSize?.enabled === false) return;
  for (const [fnKey, lines] of Object.entries(m.allFnLengths ?? {})) {
    const [file, fnName] = fnKey.split('::');
    const fnCap = defaultFnCapForFile(file, config.functionSize);
    if (fnKey in frozenFns || m.customFnCaps?.[fnKey] || lines < Math.ceil(fnCap * 0.9) || lines > fnCap) continue;
    const fnObj = findFnObj(m.fnsByFile?.[file], fnName, lines);
    const content = readFileCached(root, file, fileCache);
    items.push({
      tier: 'P2', source: 'yellow-zone', kind: 'yellow-zone-function', unit: 'lines',
      file, symbol: fnName, line: fnObj?.startLine ?? null, target: fnKey,
      current: lines, baseline: null, cap: fnCap, pct: Math.round((lines / fnCap) * 100),
      reducible: 0, stale: false, churn: getFileChurnMeta(churn, file),
      hint: content && fnObj ? suggestFunctionSplit(content, fnObj) : null,
    });
  }
}

function collectP2Items(root, config, m, ctx) {
  const items = [];
  collectP2Complexity(root, config, m, ctx, items);
  collectP2FunctionSizes(root, config, m, ctx, items);
  return items.sort(
    (a, b) =>
      (a.source === 'frozen' ? 0 : 1) - (b.source === 'frozen' ? 0 : 1) ||
      churnHeatRank(a.churn?.heat) - churnHeatRank(b.churn?.heat) ||
      (b.churn?.commits ?? 0) - (a.churn?.commits ?? 0) ||
      b.reducible - a.reducible ||
      b.current - a.current
  );
}

function buildP3Hint(root, ctx) {
  const { file, ext, isStylesheet, stale, cap, fnsByFile, fileCache, fileChurn } = ctx;
  if (isStylesheet) {
    return 'high-cohesion stylesheet — do not fragment; prefer ratchet-max-lines + code-ratchet approve';
  }
  if (stale) return null;
  const content = readFileCached(root, file, fileCache);
  const splitHint = content ? suggestFileSplit(file, content, ext, fnsByFile?.[file], cap) : null;
  return appendColdChurnAdvice(splitHint, fileChurn);
}

function collectP3Items(root, config, m, ctx) {
  const { fileCache, churn } = ctx;
  const items = [];
  const frozenFiles = config.fileSize?.maxLines ?? {};
  for (const [file, baseline] of Object.entries(frozenFiles)) {
    const cap = defaultCapForFile(file, config.fileSize);
    const current = m.allLineCounts?.[file] ?? 0;
    const ext = path.extname(file).toLowerCase();
    const isStylesheet = STYLESHEET_EXTS.has(ext);
    const stale = current <= cap;
    const fileChurn = getFileChurnMeta(churn, file);
    items.push({
      tier: 'P3', source: 'frozen', kind: isStylesheet ? 'stylesheet-size' : 'file-size',
      isStylesheet, unit: 'lines', file, target: file,
      current, baseline, cap, reducible: Math.max(0, current - cap), stale, churn: fileChurn,
      hint: buildP3Hint(root, { file, ext, isStylesheet, stale, cap, fnsByFile: m.fnsByFile, fileCache, fileChurn }),
    });
  }
  for (const [file, lines] of Object.entries(m.allLineCounts ?? {})) {
    if (file in frozenFiles || m.customLineCaps?.[file]) continue;
    const cap = defaultCapForFile(file, config.fileSize);
    if (lines < Math.ceil(cap * 0.9) || lines > cap) continue;
    const ext = path.extname(file).toLowerCase();
    const isStylesheet = STYLESHEET_EXTS.has(ext);
    const fileChurn = getFileChurnMeta(churn, file);
    items.push({
      tier: 'P3', source: 'yellow-zone', kind: 'yellow-zone-file',
      isStylesheet, unit: 'lines', file, target: file,
      current: lines, baseline: null, cap, pct: Math.round((lines / cap) * 100),
      reducible: 0, stale: false, churn: fileChurn,
      hint: buildP3Hint(root, { file, ext, isStylesheet, stale: false, cap, fnsByFile: m.fnsByFile, fileCache, fileChurn }),
    });
  }
  return items.sort(
    (a, b) =>
      (a.source === 'frozen' ? 0 : 1) - (b.source === 'frozen' ? 0 : 1) ||
      (a.isStylesheet ? 1 : 0) - (b.isStylesheet ? 1 : 0) ||
      churnHeatRank(a.churn?.heat) - churnHeatRank(b.churn?.heat) ||
      (b.churn?.commits ?? 0) - (a.churn?.commits ?? 0) ||
      b.reducible - a.reducible ||
      b.current - a.current
  );
}

const P0_KIND_RANK = {
  'dead-export': 0,
  'thin-shim': 1,
  placeholder: 2,
  'test-skip': 3,
  'duplicate-code': 4,
  'local-only-export': 5,
};

function sortP0Items(items) {
  return [...items].sort((a, b) => {
    const rankDiff = (P0_KIND_RANK[a.kind] ?? 99) - (P0_KIND_RANK[b.kind] ?? 99);
    if (rankDiff !== 0) return rankDiff;
    return (a.source === 'frozen' ? 0 : 1) - (b.source === 'frozen' ? 0 : 1) || a.target.localeCompare(b.target);
  });
}

function summarizeP0(items) {
  const counts = {
    deadExports: 0, localOnlyExports: 0,
    thinShims: 0, placeholders: 0, testSkips: 0, duplicatePairs: 0,
  };
  for (const item of items) {
    if (item.kind === 'dead-export') counts.deadExports += item.reducible;
    else if (item.kind === 'local-only-export') counts.localOnlyExports += item.reducible;
    else if (item.kind === 'thin-shim') counts.thinShims += item.reducible;
    else if (item.kind === 'placeholder') counts.placeholders += item.reducible;
    else if (item.kind === 'test-skip') counts.testSkips += item.reducible;
    else if (item.kind === 'duplicate-code') counts.duplicatePairs += item.reducible;
  }
  const parts = [
    counts.deadExports && `${counts.deadExports} dead export(s)`,
    counts.localOnlyExports && `${counts.localOnlyExports} local-only export(s)`,
    counts.thinShims && `${counts.thinShims} thin shim(s)`,
    counts.placeholders && `${counts.placeholders} placeholder hit(s)`,
    counts.testSkips && `${counts.testSkips} skipped test(s)`,
    counts.duplicatePairs && `${counts.duplicatePairs} duplicate pair(s)`,
  ].filter(Boolean);
  return { summary: parts.length > 0 ? `remove ${parts.join(', ')} -> 0` : 'none', ...counts };
}

function summarizeP1(items) {
  const byRule = {};
  let totalHits = 0;
  for (const item of items) {
    totalHits += item.reducible;
    byRule[item.ruleId] = (byRule[item.ruleId] ?? 0) + item.reducible;
  }
  const breakdown = Object.entries(byRule)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `${id}: ${n}`)
    .join(', ');
  return {
    summary: totalHits > 0 ? `-${totalHits} cleanup item(s) across ${items.length} target(s) -> 0 (${breakdown})` : 'none',
    totalHits, byRule,
  };
}

function summarizeP2(items) {
  let complexityScoreReduction = 0;
  let complexityFns = 0;
  let fnLineReduction = 0;
  let oversizedFns = 0;
  let yellowZoneFns = 0;
  for (const item of items) {
    if (item.kind === 'complexity') { complexityScoreReduction += item.reducible; complexityFns++; }
    else if (item.kind === 'function-size') { fnLineReduction += item.reducible; oversizedFns++; }
    else if (item.kind === 'yellow-zone-function') yellowZoneFns++;
  }
  const parts = [
    complexityFns && `-${complexityScoreReduction} complexity pts (${complexityFns} fn)`,
    oversizedFns && `-${fnLineReduction} fn lines (${oversizedFns} fn)`,
    yellowZoneFns && `${yellowZoneFns} approaching cap`,
  ].filter(Boolean);
  return {
    summary: parts.length > 0 ? `${parts.join('; ')} -> below default caps` : 'none',
    complexityScoreReduction, complexityFns, fnLineReduction, oversizedFns, yellowZoneFns,
  };
}

function summarizeP3(items) {
  let codeLineReduction = 0;
  let codeFiles = 0;
  let stylesheetLineReduction = 0;
  let stylesheetFiles = 0;
  let yellowZoneFiles = 0;
  let testOnlyExports = 0;
  let testOnlyNoProdRef = 0;
  let testOnlyInternal = 0;
  for (const item of items) {
    if (item.kind === 'file-size') { codeLineReduction += item.reducible; codeFiles++; }
    else if (item.kind === 'stylesheet-size') { stylesheetLineReduction += item.reducible; stylesheetFiles++; }
    else if (item.kind === 'yellow-zone-file') yellowZoneFiles++;
    else if (item.kind === 'test-only-export') {
      testOnlyExports += item.reducible;
      if (item.localOnly) testOnlyInternal += item.reducible;
      else testOnlyNoProdRef += item.reducible;
    }
  }
  const parts = [
    codeFiles && `-${codeLineReduction} lines across ${codeFiles} code file(s)`,
    stylesheetFiles && `${stylesheetFiles} stylesheet(s) for review/approve (${stylesheetLineReduction}L over cap)`,
    yellowZoneFiles && `${yellowZoneFiles} approaching cap`,
    testOnlyExports && `${testOnlyExports} test-only export(s) for review (${testOnlyNoProdRef} no-prod-ref, ${testOnlyInternal} internal-tested)`,
  ].filter(Boolean);
  return {
    summary: parts.length > 0 ? parts.join('; ') : 'none',
    codeLineReduction, codeFiles, stylesheetLineReduction, stylesheetFiles, yellowZoneFiles,
    testOnlyExports, testOnlyNoProdRef, testOnlyInternal,
  };
}

function buildTierRecord(id, items, expectedReduction) {
  return {
    ...DEBT_TIER_META[id],
    count: items.length,
    frozenCount: items.filter(i => i.source === 'frozen').length,
    yellowZoneCount: items.filter(i => i.source === 'yellow-zone').length,
    expectedReduction,
    items,
  };
}

export function analyzeDebt(root, options = {}) {
  const resolvedRoot = path.resolve(root);
  const cfgPath = path.join(resolvedRoot, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return {
      enabled: false, root: resolvedRoot, totalItems: 0, frozenTotal: 0, yellowZoneTotal: 0, staleCount: 0,
      summary: 'no .ratchet.json',
      tiers: {
        P0: buildTierRecord('P0', [], summarizeP0([])), P1: buildTierRecord('P1', [], summarizeP1([])),
        P2: buildTierRecord('P2', [], summarizeP2([])), P3: buildTierRecord('P3', [], summarizeP3([])),
      },
    };
  }
  const config = options.config ?? readValidatedConfig(cfgPath);
  const m = options.measurement ?? measureConfig(resolvedRoot, config, null, null, { skipWarnings: false, readOnly: true });
  const churn = options.churn ?? measureGitChurn(resolvedRoot);
  const ctx = { fileCache: new Map(), churn };
  const p0Items = [];
  const p3TestOnlyItems = [];
  collectP0DeadExports(config, m, p0Items, p3TestOnlyItems);
  collectP0ThinShims(config, m, p0Items);
  collectP0PlaceholdersAndDuplicates(config, m, p0Items);
  collectP0TestIntegrity(config, m, p0Items);
  const sortedP0Items = sortP0Items(p0Items);
  const p1Items = collectP1Items(config, m);
  const p2Items = collectP2Items(resolvedRoot, config, m, ctx);
  p3TestOnlyItems.sort((a, b) => (a.localOnly ? 1 : 0) - (b.localOnly ? 1 : 0) || a.target.localeCompare(b.target));
  const p3Items = [...collectP3Items(resolvedRoot, config, m, ctx), ...p3TestOnlyItems];
  const tiers = {
    P0: buildTierRecord('P0', sortedP0Items, summarizeP0(sortedP0Items)),
    P1: buildTierRecord('P1', p1Items, summarizeP1(p1Items)),
    P2: buildTierRecord('P2', p2Items, summarizeP2(p2Items)),
    P3: buildTierRecord('P3', p3Items, summarizeP3(p3Items)),
  };
  const allItems = [...sortedP0Items, ...p1Items, ...p2Items, ...p3Items];
  return {
    enabled: true, root: resolvedRoot, totalItems: allItems.length,
    frozenTotal: allItems.filter(i => i.source === 'frozen').length,
    yellowZoneTotal: allItems.filter(i => i.source === 'yellow-zone').length,
    staleCount: allItems.filter(i => i.stale).length,
    churn: { available: churn.available, windowDays: churn.windowDays },
    summary: `total=${allItems.length} (P0=${sortedP0Items.length}, P1=${p1Items.length}, P2=${p2Items.length}, P3=${p3Items.length})`,
    tiers,
  };
}
