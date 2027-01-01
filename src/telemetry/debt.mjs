import fs from 'node:fs';
import path from 'node:path';
import { analyzeArchitecture } from '../arch/index.mjs';
import { churnHeatRank, getFileChurnMeta, measureGitChurn } from './churn.mjs';
import { readValidatedConfig } from '../config-io.mjs';
import { CONFIG_NAME, measureConfig, resolveContainedPath } from '../core.mjs';
import { collectP0P1Debt } from './debt-collectors.mjs';
import { analyzeVerifySkillHealth } from '../guards/verify-skill.mjs';
import { getStylesheetExts } from '../languages/registry.mjs';
import { defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile } from '../rules.mjs';
import { suggestFileSplit, suggestFunctionSplit } from '../surgery.mjs';

const STYLESHEET_EXTS = new Set(getStylesheetExts());

const DEBT_TIER_META = {
  P0: {
    id: 'P0', roi: 'highest', roiLabel: 'Highest ROI',
    title: 'Dead exports, local-only exports, 1-line shims, placeholders, skipped tests & duplicates',
    complexity: 'low', risk: 'zero', effortLabel: 'low complexity · zero risk',
  },
  P1: {
    id: 'P1', roi: 'high', roiLabel: 'High ROI',
    title: 'Architecture boundaries/cycles, hardcoding/config drift, syncIo, noUndef, anti-fragmentation & pattern debt',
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
  const safePath = resolveContainedPath(root, rel);
  if (!safePath) {
    cache.set(rel, null);
    return null;
  }
  try {
    const text = fs.readFileSync(safePath, 'utf8');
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
  const { p0Items, p1Items, p3TestOnlyItems, p1SccClusters } = collectP0P1Debt(config, m);
  const sortedP0Items = sortP0Items(p0Items);
  const p2Items = collectP2Items(resolvedRoot, config, m, ctx);
  p3TestOnlyItems.sort((a, b) => (a.localOnly ? 1 : 0) - (b.localOnly ? 1 : 0) || a.target.localeCompare(b.target));
  const p3Items = [...collectP3Items(resolvedRoot, config, m, ctx), ...p3TestOnlyItems];
  const tiers = {
    P0: buildTierRecord('P0', sortedP0Items, summarizeP0(sortedP0Items)),
    P1: {
      ...buildTierRecord('P1', p1Items, summarizeP1(p1Items)),
      ...(p1SccClusters.length > 0 ? { sccClusters: p1SccClusters } : {}),
    },
    P2: buildTierRecord('P2', p2Items, summarizeP2(p2Items)),
    P3: buildTierRecord('P3', p3Items, summarizeP3(p3Items)),
  };
  const allItems = [...sortedP0Items, ...p1Items, ...p2Items, ...p3Items];
  const arch = options.skipArch ? null : analyzeArchitecture(resolvedRoot, { config, lexCache: m.lexCache ?? null });
  const verifySkill = options.skipVerifySkill ? null : analyzeVerifySkillHealth(resolvedRoot, { config });
  return {
    enabled: true, root: resolvedRoot, totalItems: allItems.length,
    frozenTotal: allItems.filter(i => i.source === 'frozen').length,
    yellowZoneTotal: allItems.filter(i => i.source === 'yellow-zone').length,
    staleCount: allItems.filter(i => i.stale).length,
    churn: { available: churn.available, windowDays: churn.windowDays },
    ...(arch ? { arch } : {}),
    ...(verifySkill ? { verifySkill } : {}),
    summary: `total=${allItems.length} (P0=${sortedP0Items.length}, P1=${p1Items.length}, P2=${p2Items.length}, P3=${p3Items.length})`,
    tiers,
  };
}
