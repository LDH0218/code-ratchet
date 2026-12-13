import { computeStepDownRequirement, findEditedLegacyFns, getFnTouchEntry, resolveBoyScoutConfig } from './boy-scout.mjs';
import { getFnComplexityCap, parseFileDirectives } from './contracts.mjs';
import { DEFAULT_SOURCE_EXTS, measureFunctionComplexity, relPath, walkSourceFiles } from './core.mjs';
import { scanFunctions, scanNestedButton, scanPattern } from './scanner.mjs';
import {
  extractNamedExports, isDeadExportExemptPath, isIgnoredByList, isThinShimExemptPath, resolveDeadExportsConfig,
} from './dead-exports.mjs';
import { fileMatchesRule } from './evaluate.mjs';
import { isFragmentationExempt, resolveFragmentationConfig, scanFileSignatureBloat } from './fragmentation.mjs';
import { evaluatePreEditHardcoding } from './hardcoding.mjs';
import { stripCodeByLine } from './lexer.mjs';
import {
  JS_TS_EXTS, defaultComplexityCapForFile, defaultFnCapForFile, isInRoots, isSizeExemptPath,
  isTestFilePath, matchesPathPattern, placeholderSizeExcludes, resolvePlaceholderRoots,
} from './rules.mjs';
import { scanPlaceholdersInFile } from './slop.mjs';
import { suggestFunctionSplit } from './surgery.mjs';
import {
  evaluateTestIntegrityDelta, isTestIntegrityTarget, resolveTestIntegrityConfig, scanTestIntegrityInFile,
} from './test-integrity.mjs';
import { resolveThinShimConfig, scanThinShims } from './thin-shim.mjs';

const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const MARKUP_EXTS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.html']);

function maxByFnName(fns, getVal) {
  const map = new Map();
  for (const fn of fns) {
    const val = getVal(fn);
    if (val > (map.get(fn.name) ?? 0)) map.set(fn.name, val);
  }
  return map;
}

function checkProjectedSingleFnSize(fn, state) {
  const { rel, projectedContent, config, boyCfg, getSnap, denyErrors } = state;
  const fnKey = `${rel}::${fn.name}`;
  const fnDefault = defaultFnCapForFile(rel, config.functionSize);
  const watermark = config.functionSize?.maxLines?.[fnKey];
  const cap = fn.customCap ?? watermark ?? fnDefault;
  if (fn.lines > cap) {
    const snap = getSnap();
    const prev = snap.oldFnMax.get(fn.name) ?? 0;
    if (fn.lines <= prev) return;
    const hint = suggestFunctionSplit(projectedContent, fn);
    const delta = prev > 0 ? `+${fn.lines - prev}` : `${fn.lines}`;
    denyErrors.push(
      `[pre-edit:function-size] ${fnKey}: projected ${fn.lines} lines > cap ${cap} (${delta} lines) — ` +
        `extract cohesive sub-steps before writing${hint ? `\n    ${hint}` : ''}`
    );
    return;
  }
  if (!boyCfg.enabled || !watermark || fn.customCap || !state.oldContent) return;
  const snap = getSnap();
  const req = computeStepDownRequirement({
    metric: fn.lines, defaultCap: fnDefault, baselineCap: watermark,
    stepDown: boyCfg.stepDownLines, customCap: fn.customCap,
    touched: Boolean(getFnTouchEntry(snap.editedFns, fn)?.touched),
  });
  if (!req) return;
  const hint = suggestFunctionSplit(projectedContent, fn);
  denyErrors.push(
    `[pre-edit:boy-scout] ${fnKey}: edited inside legacy oversized fn (${fn.lines}L > step-down cap ${req.requiredCap}L, ` +
      `default ${fnDefault}L, watermark ${watermark}L) — shrink by >=${req.minShrink}L while editing here${hint ? `\n    ${hint}` : ''}`
  );
}

function checkProjectedSingleComplexity(fn, state) {
  const { rel, ext, newDirectives, newStripped, config, boyCfg, getSnap, denyErrors } = state;
  const fnKey = `${rel}::${fn.name}`;
  const compDefault = defaultComplexityCapForFile(rel, config.complexity);
  const customCap = getFnComplexityCap(newDirectives, fn.startLine);
  const watermark = config.complexity.maxScores?.[fnKey];
  const cap = customCap ?? watermark ?? compDefault;
  const comp = measureFunctionComplexity(newStripped, fn, ext);
  if (comp.score > cap) {
    const snap = getSnap();
    if (comp.score <= (snap.oldCompMax.get(fn.name) ?? 0)) return;
    denyErrors.push(
      `[pre-edit:complexity] ${fnKey}: projected score=${comp.score} (maxNesting=${comp.maxNesting} at L${comp.deepestLine}) > cap ${cap} — ` +
        'flatten nesting with early returns/guard clauses before writing'
    );
    return;
  }
  if (!boyCfg.enabled || !watermark || customCap || !state.oldContent) return;
  const snap = getSnap();
  const req = computeStepDownRequirement({
    metric: comp.score, defaultCap: compDefault, baselineCap: watermark,
    stepDown: boyCfg.stepDownComplexity, customCap,
    touched: Boolean(getFnTouchEntry(snap.editedFns, fn)?.touched),
  });
  if (!req) return;
  denyErrors.push(
    `[pre-edit:boy-scout] complexity ${fnKey}: edited inside legacy complex fn (score=${comp.score} > step-down cap ${req.requiredCap}, ` +
      `default ${compDefault}, watermark ${watermark}) — flatten nesting by >=${req.minShrink} pts while editing here`
  );
}

function checkProjectedFnAndComplexity(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newStripped, newFns, config, getOldCtx, denyErrors } = ctx;
  const fnEnabled = config.functionSize?.enabled !== false;
  const compEnabled = Boolean(config.complexity && config.complexity.enabled !== false);
  if ((!fnEnabled && !compEnabled) || newFns.length === 0) return;

  const boyCfg = resolveBoyScoutConfig(config.boyScout);
  let snapCache = null;
  const getSnap = () => {
    if (snapCache) return snapCache;
    const old = getOldCtx();
    snapCache = {
      oldFnMax: maxByFnName(old.fns, fn => fn.lines),
      oldCompMax: compEnabled ? maxByFnName(old.fns, fn => measureFunctionComplexity(old.stripped, fn, ext).score) : new Map(),
      editedFns: boyCfg.enabled && oldContent ? findEditedLegacyFns(oldContent, old.fns, projectedContent, newFns) : null,
    };
    return snapCache;
  };
  const state = { rel, ext, oldContent, projectedContent, newDirectives, newStripped, config, boyCfg, getSnap, denyErrors };
  for (const fn of newFns) {
    if (fnEnabled) checkProjectedSingleFnSize(fn, state);
    if (compEnabled) checkProjectedSingleComplexity(fn, state);
  }
}

function checkProjectedFragmentation(ctx) {
  const { rel, ext, newDirectives, newStripped, newFns, config, sizeExclude, getOldCtx, denyErrors } = ctx;
  const fragCfg = resolveFragmentationConfig(config.fragmentation);
  if (fragCfg.mode !== 'error' || isFragmentationExempt(rel, sizeExclude, fragCfg.exclude)) return;
  const newSigs = scanFileSignatureBloat(rel, ext, newFns, newDirectives, newStripped, fragCfg);
  if (newSigs.length === 0) return;

  const old = getOldCtx();
  const oldSigMax = new Map();
  for (const s of scanFileSignatureBloat(rel, ext, old.fns, old.directives, old.stripped, fragCfg)) {
    oldSigMax.set(s.fnKey, Math.max(oldSigMax.get(s.fnKey) ?? 0, s.count));
  }
  for (const item of newSigs) {
    const allowed = Math.max(fragCfg.baseline[item.fnKey] ?? item.cap, oldSigMax.get(item.fnKey) ?? 0);
    if (item.count <= allowed) continue;
    const detail = item.kind === 'props'
      ? `destructures ${item.count} props > cap ${allowed} — pass a domain object or merge into cohesive parent`
      : `takes ${item.count} params > cap ${allowed} — group into a cohesive context/options object instead`;
    denyErrors.push(`[pre-edit:fragmentation] ${rel}:${item.line} '${item.name}' ${detail}`);
  }
}

function formatPatternPreview(hits, rule) {
  return hits
    .slice(0, 4)
    .map(({ line, match }) => {
      const hint = rule.hints?.[match];
      const text = match.length > 44 ? `${match.slice(0, 41)}...` : match;
      return `L${line} ${text}${hint ? ` (prefer ${hint})` : ''}`;
    })
    .join(', ');
}

function checkProjectedPatternsAndMarkup(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newStripped, config, inConfigRoots, getOldCtx, denyErrors } = ctx;
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const inDefaultScope = inConfigRoots && (configExts.length === 0 || configExts.includes(ext));

  for (const rule of config.patterns ?? []) {
    if (!rule.roots && !inConfigRoots) continue;
    const allowedExts = rule.extensions?.length ? rule.extensions : configExts;
    if (allowedExts.length > 0 && !allowedExts.includes(ext)) continue;
    if (!fileMatchesRule(rel, rule)) continue;
    const hits = scanPattern(projectedContent, rule, newDirectives, newStripped, ext);
    if (hits.length === 0) continue;

    const oldCount = oldContent
      ? scanPattern(oldContent, rule, getOldCtx().directives, getOldCtx().stripped, ext).length
      : 0;
    const allowed = Math.max(rule.budget?.[rel] ?? 0, oldCount);
    if (hits.length > allowed) {
      denyErrors.push(`[pre-edit:${rule.id}] ${rel}: projected ${hits.length} > allowed ${allowed} (${formatPatternPreview(hits, rule)})`);
    }
  }

  if (!config.nestedButton || !inDefaultScope || !MARKUP_EXTS.has(ext)) return;
  const issues = scanNestedButton(projectedContent, newDirectives);
  if (issues.length === 0) return;
  const oldIssues = oldContent ? scanNestedButton(oldContent, getOldCtx().directives).length : 0;
  if (issues.length > oldIssues) {
    denyErrors.push(`[pre-edit:nested-button] ${rel}:${issues[0].line} ${issues[0].message}`);
  }
}

function checkProjectedThinShim(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newStripped, config, inConfigRoots, sizeExclude, getOldCtx, denyErrors } = ctx;
  const shimCfg = resolveThinShimConfig(config.thinShim);
  if (!inConfigRoots || shimCfg.mode !== 'error' || !JS_TS_EXT_SET.has(ext)) return;
  if (isThinShimExemptPath(rel, sizeExclude, isSizeExemptPath, shimCfg.exclude)) return;

  const newShims = scanThinShims(projectedContent, newDirectives, newStripped).filter(
    s => !isIgnoredByList(rel, s.name, shimCfg.ignore)
  );
  if (newShims.length === 0) return;

  const allowedSet = new Set(shimCfg.baseline?.[rel] ?? []);
  if (oldContent) {
    const old = getOldCtx();
    for (const s of scanThinShims(oldContent, old.directives, old.stripped)) allowedSet.add(s.name);
  }
  for (const s of newShims) {
    if (allowedSet.has(s.name)) continue;
    denyErrors.push(
      `[pre-edit:thin-shim] ${rel}:${s.line} '${s.name}' forwards directly to imported '${s.target}' — ` +
        `Hard Cutover callers to '${s.target}' instead of adding a forwarding shim`
    );
  }
}

function checkProjectedPlaceholders(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newFns, config, sizeExclude, getOldCtx, denyErrors } = ctx;
  if (config.placeholder?.enabled === false || !isInRoots(rel, resolvePlaceholderRoots(config))) return;
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  if (configExts.length > 0 && !configExts.includes(ext)) return;
  const phExcludes = placeholderSizeExcludes(sizeExclude);
  if (isSizeExemptPath(rel, phExcludes) || (config.placeholder?.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) {
    return;
  }

  const hits = scanPlaceholdersInFile(projectedContent, ext, newFns, newDirectives);
  if (hits.length === 0) return;
  const oldCount = oldContent ? scanPlaceholdersInFile(oldContent, ext, getOldCtx().fns, getOldCtx().directives).length : 0;
  const allowed = Math.max(config.placeholder?.baseline?.[rel] ?? 0, oldCount);
  if (hits.length > allowed) {
    const preview = hits.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`).join('; ');
    denyErrors.push(
      `[pre-edit:placeholder] ${rel}: ${hits.length} > allowed ${allowed} (${preview}) — ` +
        'write real implementation instead of lazy omissions or TODO stubs'
    );
  }
}

function checkProjectedTestIntegrity(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, config, getOldCtx, denyErrors, askReasons } = ctx;
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  if (!isTestIntegrityTarget(rel, ext, config, tiCfg)) return;
  const isTestFile = isTestFilePath(rel);
  const { hits } = scanTestIntegrityInFile(projectedContent, ext, newDirectives, null, { config: tiCfg, isTestFile });
  if (hits.length === 0) return;
  const oldHits = oldContent
    ? scanTestIntegrityInFile(oldContent, ext, getOldCtx().directives, null, { config: tiCfg, isTestFile }).hits
    : [];
  evaluateTestIntegrityDelta({
    hits, oldHits, baselineCount: tiCfg.baseline?.[rel] ?? 0, tiCfg, rel, denyErrors, askReasons,
  });
}

function checkProjectedTestBackdoorExports(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newStripped, config, inConfigRoots, sizeExclude, getOldCtx, denyErrors } = ctx;
  const deadCfg = resolveDeadExportsConfig(config.deadExports);
  if (!inConfigRoots || !deadCfg.enabled || deadCfg.testOnlyMode === 'off' || !JS_TS_EXT_SET.has(ext) || isTestFilePath(rel)) return;
  if (isDeadExportExemptPath(rel, sizeExclude, isSizeExemptPath, deadCfg.exclude)) return;

  const backdoorExps = extractNamedExports(projectedContent, newDirectives, newStripped).filter(
    e => /ForTests?$/.test(e.name) && !isIgnoredByList(rel, e.name, deadCfg.ignore)
  );
  if (backdoorExps.length === 0) return;

  const allowedSet = new Set(deadCfg.baseline?.[rel] ?? []);
  if (oldContent) {
    const old = getOldCtx();
    for (const e of extractNamedExports(oldContent, old.directives, old.stripped)) allowedSet.add(e.name);
  }
  for (const exp of backdoorExps) {
    if (allowedSet.has(exp.name)) continue;
    denyErrors.push(
      `[pre-edit:dead-exports] ${rel}:${exp.line} '${exp.name}' exports a test-only backdoor (*ForTest(s)) from production code — ` +
        'test via public boundary or inject dependencies instead of exporting test helpers'
    );
  }
}

export function checkProjectedFileGuardrails(params) {
  const { root, rel, ext, oldContent, projectedContent, oldDirectives, config, inSizeScope, inConfigRoots, sizeExclude, denyErrors, askReasons } = params;
  const newDirectives = parseFileDirectives(projectedContent);
  if (newDirectives.ignoreFile) return;

  const newStripped = stripCodeByLine(projectedContent, ext);
  const newFns = scanFunctions(projectedContent, ext, newDirectives, newStripped);
  let oldCache = null;
  const getOldCtx = () => {
    if (oldCache) return oldCache;
    if (!oldContent) {
      oldCache = { directives: { ignoreFile: false }, stripped: [], fns: [] };
      return oldCache;
    }
    const directives = oldDirectives ?? parseFileDirectives(oldContent);
    const stripped = stripCodeByLine(oldContent, ext);
    const fns = scanFunctions(oldContent, ext, directives, stripped);
    oldCache = { directives, stripped, fns };
    return oldCache;
  };

  const ctx = {
    root, rel, ext, oldContent, projectedContent, newDirectives, newStripped, newFns,
    config, inConfigRoots, sizeExclude, getOldCtx, denyErrors, askReasons, walkSourceFiles, relPath,
  };
  if (inSizeScope) {
    checkProjectedFnAndComplexity(ctx);
    checkProjectedFragmentation(ctx);
  }
  checkProjectedPlaceholders(ctx);
  checkProjectedTestIntegrity(ctx);
  evaluatePreEditHardcoding(ctx);
  checkProjectedPatternsAndMarkup(ctx);
  checkProjectedThinShim(ctx);
  checkProjectedTestBackdoorExports(ctx);
}
