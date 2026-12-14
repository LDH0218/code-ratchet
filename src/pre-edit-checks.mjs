import { parseFileDirectives } from './contracts.mjs';
import { DEFAULT_SOURCE_EXTS } from './core.mjs';
import { scanFunctions, scanNestedButton, scanPattern } from './scanner.mjs';
import { extractNamedExports, isDeadExportExemptPath, isIgnoredByList, resolveDeadExportsConfig } from './dead-exports.mjs';
import { fileMatchesRule } from './evaluate.mjs';
import { evaluatePreEditHardcoding } from './hardcoding.mjs';
import { scanFileLex } from './lexer.mjs';
import {
  JS_TS_EXTS, isInRoots, isSizeExemptPath, isTestFilePath, matchesPathPattern,
  placeholderSizeExcludes, resolvePlaceholderRoots,
} from './rules.mjs';
import { scanPlaceholdersInFile } from './slop.mjs';
import { evaluatePreEditSyncIo } from './sync-io.mjs';
import {
  evaluateTestIntegrityDelta, isTestIntegrityTarget, resolveTestIntegrityConfig, scanTestIntegrityInFile,
} from './test-integrity.mjs';

const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const MARKUP_EXTS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.html']);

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
    if (rule.id === 'long-line') continue;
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
  const { rel, ext, oldContent, projectedContent, oldDirectives, config, inConfigRoots, sizeExclude, denyErrors, askReasons } = params;
  const newDirectives = parseFileDirectives(projectedContent);
  if (newDirectives.ignoreFile) return;

  const newLex = scanFileLex(projectedContent, ext);
  const newStripped = newLex.codeLines;
  const newFns = JS_TS_EXT_SET.has(ext) ? scanFunctions(projectedContent, ext, newDirectives, newStripped) : [];
  let oldCache = null;
  const getOldCtx = () => {
    if (oldCache) return oldCache;
    if (!oldContent) {
      oldCache = { directives: { ignoreFile: false }, stripped: [], lex: { codeLines: [], refCodeLines: [] }, fns: [] };
      return oldCache;
    }
    const directives = oldDirectives ?? parseFileDirectives(oldContent);
    const lex = scanFileLex(oldContent, ext);
    const stripped = lex.codeLines;
    const fns = JS_TS_EXT_SET.has(ext) ? scanFunctions(oldContent, ext, directives, stripped) : [];
    oldCache = { directives, stripped, lex, fns };
    return oldCache;
  };

  const ctx = {
    rel, ext, oldContent, projectedContent, newDirectives, newStripped, newLex, newFns,
    config, inConfigRoots, sizeExclude, getOldCtx, denyErrors, askReasons,
  };
  checkProjectedPlaceholders(ctx);
  checkProjectedTestIntegrity(ctx);
  evaluatePreEditHardcoding(ctx);
  evaluatePreEditSyncIo(ctx);
  checkProjectedPatternsAndMarkup(ctx);
  checkProjectedTestBackdoorExports(ctx);
}
