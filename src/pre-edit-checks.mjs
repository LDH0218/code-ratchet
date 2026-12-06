import { getFnComplexityCap, parseFileDirectives } from './contracts.mjs';
import { DEFAULT_SOURCE_EXTS, measureFunctionComplexity, scanFunctions, scanNestedButton, scanPattern } from './core.mjs';
import { isIgnoredByList, isThinShimExemptPath } from './dead-exports.mjs';
import { fileMatchesRule } from './evaluate.mjs';
import { isFragmentationExempt, resolveFragmentationConfig, scanFileSignatureBloat } from './fragmentation.mjs';
import { stripCodeByLine } from './lexer.mjs';
import {
  JS_TS_EXTS, defaultComplexityCapForFile, defaultFnCapForFile, isSizeExemptPath, matchesPathPattern,
} from './rules.mjs';
import { scanPlaceholdersInFile } from './slop.mjs';
import { suggestFunctionSplit } from './surgery.mjs';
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

function checkProjectedFnAndComplexity(ctx) {
  const { rel, ext, projectedContent, newDirectives, newStripped, newFns, config, getOldCtx, denyErrors } = ctx;
  const fnEnabled = config.functionSize?.enabled !== false;
  const compEnabled = Boolean(config.complexity && config.complexity.enabled !== false);
  if ((!fnEnabled && !compEnabled) || newFns.length === 0) return;

  let oldFnMax = null;
  let oldCompMax = null;
  const ensureOld = () => {
    if (oldFnMax) return;
    const old = getOldCtx();
    oldFnMax = maxByFnName(old.fns, fn => fn.lines);
    oldCompMax = compEnabled
      ? maxByFnName(old.fns, fn => measureFunctionComplexity(old.stripped, fn, ext).score)
      : new Map();
  };

  for (const fn of newFns) {
    const fnKey = `${rel}::${fn.name}`;
    if (fnEnabled) {
      const cap = fn.customCap ?? config.functionSize?.maxLines?.[fnKey] ?? defaultFnCapForFile(rel, config.functionSize);
      if (fn.lines > cap) {
        ensureOld();
        const prev = oldFnMax.get(fn.name) ?? 0;
        if (fn.lines > prev) {
          const hint = suggestFunctionSplit(projectedContent, fn);
          const delta = prev > 0 ? `+${fn.lines - prev}` : `${fn.lines}`;
          denyErrors.push(
            `[pre-edit:function-size] ${fnKey}: projected ${fn.lines} lines > cap ${cap} (${delta} lines) — ` +
              `extract cohesive sub-steps before writing${hint ? `\n    ${hint}` : ''}`
          );
        }
      }
    }
    if (compEnabled) {
      const cap =
        getFnComplexityCap(newDirectives, fn.startLine) ??
        config.complexity.maxScores?.[fnKey] ??
        defaultComplexityCapForFile(rel, config.complexity);
      const comp = measureFunctionComplexity(newStripped, fn, ext);
      if (comp.score > cap) {
        ensureOld();
        if (comp.score > (oldCompMax.get(fn.name) ?? 0)) {
          denyErrors.push(
            `[pre-edit:complexity] ${fnKey}: projected score=${comp.score} (maxNesting=${comp.maxNesting} at L${comp.deepestLine}) > cap ${cap} — ` +
              'flatten nesting with early returns/guard clauses before writing'
          );
        }
      }
    }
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
    if (!rule.roots && !rule.extensions && !inDefaultScope) continue;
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
  const { rel, ext, oldContent, projectedContent, newDirectives, newFns, config, inConfigRoots, sizeExclude, getOldCtx, denyErrors } = ctx;
  if (config.placeholder?.enabled === false || !inConfigRoots) return;
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  if (configExts.length > 0 && !configExts.includes(ext)) return;
  if (isSizeExemptPath(rel, sizeExclude) || (config.placeholder?.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) {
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

export function checkProjectedFileGuardrails(params) {
  const { rel, ext, oldContent, projectedContent, oldDirectives, config, inSizeScope, inConfigRoots, sizeExclude, denyErrors } = params;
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
    rel, ext, oldContent, projectedContent, newDirectives, newStripped, newFns,
    config, inConfigRoots, sizeExclude, getOldCtx, denyErrors,
  };
  if (inSizeScope) {
    checkProjectedFnAndComplexity(ctx);
    checkProjectedFragmentation(ctx);
  }
  checkProjectedPlaceholders(ctx);
  checkProjectedPatternsAndMarkup(ctx);
  checkProjectedThinShim(ctx);
}
