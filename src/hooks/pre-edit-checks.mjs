import { evaluatePreEditBoundaries } from '../arch/boundaries.mjs';
import { measureFunctionComplexity } from '../guards/complexity.mjs';
import { getFnComplexityCap, parseFileDirectives, parseToolSuppressions } from '../contracts.mjs';
import { scanFunctions, scanNestedButton, scanPattern } from '../scanner.mjs';
import { extractNamedExports, isDeadExportExemptPath, isIgnoredByList, resolveDeadExportsConfig } from '../guards/dead-exports.mjs';
import { evaluatePreEditDocSync } from '../guards/doc-sync.mjs';
import { fileMatchesRule } from '../evaluate.mjs';
import { evaluatePreEditSignatureBloat, resolveFragmentationConfig } from '../guards/fragmentation.mjs';
import { evaluateAddedTextHardcoding, evaluatePreEditHardcoding } from '../guards/hardcoding.mjs';
import { getDefaultSourceExts, getMarkupExts } from '../languages/registry.mjs';
import { scanFileLex } from '../lexer.mjs';
import {
  JS_TS_EXTS, defaultComplexityCapForFile, defaultFnCapForFile, isInRoots, isSizeExemptPath,
  isTestFilePath, matchesPathPattern, placeholderSizeExcludes, resolvePlaceholderRoots,
} from '../rules.mjs';
import { scanPlaceholdersInFile } from '../guards/slop.mjs';
import { detectFnInlineSvgHint } from '../surgery.mjs';
import { evaluatePreEditSyncIo } from '../guards/sync-io.mjs';
import {
  evaluateTestIntegrityDelta, isTestIntegrityTarget, resolveTestIntegrityConfig, scanTestIntegrityInFile,
} from '../guards/test-integrity.mjs';

const DEFAULT_SOURCE_EXTS = getDefaultSourceExts();
const JS_TS_EXT_SET = new Set(JS_TS_EXTS);
const MARKUP_EXTS = new Set(getMarkupExts());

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
      const msgSuffix = rule.message ? ` — ${rule.message}` : '';
      denyErrors.push(
        `[pre-edit:${rule.id}] ${rel}: projected ${hits.length} > allowed ${allowed} (${formatPatternPreview(hits, rule)})${msgSuffix}`
      );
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
  const {
    rel, ext, oldContent, projectedContent, newDirectives, newLex, newFns, config, sizeExclude, getOldCtx, denyErrors,
  } = ctx;
  if (config.placeholder?.enabled === false || !isInRoots(rel, resolvePlaceholderRoots(config))) return;
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  if (configExts.length > 0 && !configExts.includes(ext)) return;
  const phExcludes = placeholderSizeExcludes(sizeExclude);
  if (isSizeExemptPath(rel, phExcludes) || (config.placeholder?.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) {
    return;
  }

  const isTest = isTestFilePath(rel);
  const hits = scanPlaceholdersInFile(projectedContent, ext, newFns, newDirectives, newLex, isTest);
  if (hits.length === 0) return;
  const old = oldContent ? getOldCtx() : null;
  const oldCount = old ? scanPlaceholdersInFile(oldContent, ext, old.fns, old.directives, old.lex, isTest).length : 0;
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
  const { rel, ext, oldContent, projectedContent, newDirectives, newLex, config, getOldCtx, denyErrors, askReasons } = ctx;
  const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
  if (!isTestIntegrityTarget(rel, ext, config, tiCfg)) return;
  const isTestFile = isTestFilePath(rel);
  const { hits } = scanTestIntegrityInFile(projectedContent, ext, newDirectives, newLex, { config: tiCfg, isTestFile });
  if (hits.length === 0) return;
  const old = oldContent ? getOldCtx() : null;
  const oldHits = old
    ? scanTestIntegrityInFile(oldContent, ext, old.directives, old.lex, { config: tiCfg, isTestFile }).hits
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

function groupFnsByName(fns) {
  const map = new Map();
  for (const fn of fns) {
    let list = map.get(fn.name);
    if (!list) {
      list = [];
      map.set(fn.name, list);
    }
    list.push(fn);
  }
  return map;
}

function matchOldFnForEntry(fn, occIdx, newList, oldList) {
  if (!oldList || oldList.length === 0) return null;
  if (oldList.length === newList.length) return oldList[occIdx];
  const exact = oldList.find(o => o.lines === fn.lines);
  if (exact) return exact;
  return occIdx < oldList.length ? oldList[occIdx] : null;
}

function formatPreEditFnSizeError(fnKey, fn, allowed, projectedContent) {
  const svgHint = detectFnInlineSvgHint(projectedContent, fn);
  return (
    `[pre-edit:function-size] ${fnKey}: ${fn.lines} lines > allowed ${allowed} lines ` +
    "(split cohesive sub-steps or ask user for '// ratchet-max-fn-lines: <N>')" +
    (svgHint ? `\n    ${svgHint}` : '')
  );
}

function checkProjectedFnSizeAndComplexity(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newStripped, newFns, config, inSizeScope, getOldCtx, denyErrors } = ctx;
  if (!inSizeScope || newFns.length === 0) return;
  const checkFnSize = config.functionSize?.enabled !== false;
  const checkComp = Boolean(config.complexity && config.complexity.enabled !== false);
  if (!checkFnSize && !checkComp) return;

  const fnDefault = checkFnSize ? defaultFnCapForFile(rel, config.functionSize) : 0;
  const compDefault = checkComp ? defaultComplexityCapForFile(rel, config.complexity) : 0;
  const newByName = groupFnsByName(newFns);
  let oldByName = null;
  const getOldByName = () => {
    if (oldByName !== null) return oldByName;
    oldByName = oldContent ? groupFnsByName(getOldCtx().fns) : new Map();
    return oldByName;
  };
  const occSeen = new Map();

  for (const fn of newFns) {
    const occIdx = occSeen.get(fn.name) ?? 0;
    occSeen.set(fn.name, occIdx + 1);
    const fnKey = `${rel}::${fn.name}`;
    const newList = newByName.get(fn.name) ?? [fn];

    if (checkFnSize) {
      const watermark = config.functionSize?.maxLines?.[fnKey];
      const baseCap = fn.customCap ?? watermark ?? fnDefault;
      if (fn.lines > baseCap) {
        const oldFn = matchOldFnForEntry(fn, occIdx, newList, getOldByName().get(fn.name));
        const allowed = Math.max(baseCap, oldFn?.lines ?? 0);
        if (fn.lines > allowed) {
          denyErrors.push(formatPreEditFnSizeError(fnKey, fn, allowed, projectedContent));
        }
      }
    }

    if (checkComp) {
      const comp = measureFunctionComplexity(newStripped, fn, ext);
      const watermark = config.complexity.maxScores?.[fnKey];
      const customCap = getFnComplexityCap(newDirectives, fn.startLine);
      const baseCap = customCap ?? watermark ?? compDefault;
      if (comp.score > baseCap) {
        const oldFn = matchOldFnForEntry(fn, occIdx, newList, getOldByName().get(fn.name));
        const oldScore = oldFn ? measureFunctionComplexity(getOldCtx().stripped, oldFn, ext).score : 0;
        const allowed = Math.max(baseCap, oldScore);
        if (comp.score > allowed) {
          denyErrors.push(
            `[pre-edit:complexity] ${fnKey}: score=${comp.score} (maxNesting=${comp.maxNesting} at L${comp.deepestLine}) ` +
              `> allowed ${allowed} — flatten nesting with early returns/guard clauses`
          );
        }
      }
    }
  }
}

function pushAntiGamingDirectiveAsk(target, addedDirs, oldDirectives, askReasons, highRiskAskReasons) {
  const addedIgnoreFile = Boolean(!oldDirectives.ignoreFile && addedDirs?.ignoreFile);
  const detail = addedIgnoreFile
    ? `[pre-edit:anti-gaming] ${target.rel}: adding 'ratchet-ignore-file' exemption directive — ` +
      "ask human to approve or run 'code-ratchet approve' instead of bypassing whole-file guardrails"
    : `[pre-edit:anti-gaming] ${target.rel}: adding ${addedDirs.total} 'ratchet-*' exemption directive(s) — ` +
      "confirm human approval (and run 'code-ratchet approve' after)";
  if (addedIgnoreFile) highRiskAskReasons.push(detail);
  else askReasons.push(detail);
}

function pushToolSuppressionAsk(target, delta, kinds, isFileWide, askReasons, highRiskAskReasons) {
  const preview = kinds.slice(0, 3).join(', ');
  const detail =
    `[pre-edit:anti-gaming] ${target.rel}: adding ${delta} tool suppression(s) (${preview}) — ` +
    "fix the underlying type/lint issue or confirm human approval (then run 'code-ratchet approve')";
  if (isFileWide) highRiskAskReasons.push(detail);
  else askReasons.push(detail);
}

function checkAddedToolSuppressions(target, addedLines, config, state) {
  if (config.antiGaming?.enabled === false || config.antiGaming?.toolSuppressions === false) return;
  const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const inConfigRoots = target.inConfigRoots ?? isInRoots(target.rel, config.roots ?? ['.']);
  if (!inConfigRoots || (configExts.length > 0 && !configExts.includes(target.ext))) return;
  const { oldContent, projectedContent, askReasons, highRiskAskReasons } = state;
  const opts = { isTest: isTestFilePath(target.rel) };
  if (typeof projectedContent === 'string') {
    const newSup = parseToolSuppressions(projectedContent, target.ext, opts);
    if (newSup.count === 0) return;
    const oldSup = oldContent ? parseToolSuppressions(oldContent, target.ext, opts) : { count: 0, fileWide: false, hits: [] };
    const isFileWide = !oldSup.fileWide && newSup.fileWide;
    if (newSup.count > oldSup.count || isFileWide) {
      const kinds = [...new Set(newSup.hits.map(h => h.kind))];
      const delta = Math.max(1, newSup.count - oldSup.count);
      pushToolSuppressionAsk(target, delta, kinds, isFileWide, askReasons, highRiskAskReasons);
    }
    return;
  }
  if (addedLines.length > 0) {
    const addedSup = parseToolSuppressions(addedLines.join('\n'), target.ext, opts);
    if (addedSup.count > 0) {
      const kinds = [...new Set(addedSup.hits.map(h => h.kind))];
      pushToolSuppressionAsk(target, addedSup.count, kinds, addedSup.fileWide, askReasons, highRiskAskReasons);
    }
  }
}

function countInlineTokens(inlineMap) {
  const counts = new Map();
  if (!(inlineMap instanceof Map)) return counts;
  for (const val of inlineMap.values()) {
    if (val === 'all') {
      counts.set('__all__', (counts.get('__all__') ?? 0) + 1);
    } else if (val instanceof Set) {
      for (const ruleId of val) counts.set(ruleId, (counts.get(ruleId) ?? 0) + 1);
    }
  }
  return counts;
}

function computeAddedDirectiveDelta(oldDirs, newDirs) {
  const addedIgnoreFile = Boolean(!oldDirs?.ignoreFile && newDirs?.ignoreFile);
  const oldMaxLines = oldDirs?.maxLines ?? 0;
  const addedMaxLines = newDirs?.maxLines != null && newDirs.maxLines > oldMaxLines ? 1 : 0;
  const oldFn = oldDirs?.maxFnLines ?? [];
  const newFn = newDirs?.maxFnLines ?? [];
  const oldFnMax = oldFn.length > 0 ? Math.max(...oldFn.map(x => x.value)) : 0;
  const newFnMax = newFn.length > 0 ? Math.max(...newFn.map(x => x.value)) : 0;
  const addedFn = newFn.length > oldFn.length ? newFn.length - oldFn.length : (newFnMax > oldFnMax ? 1 : 0);
  const oldComp = oldDirs?.maxComplexity ?? [];
  const newComp = newDirs?.maxComplexity ?? [];
  const oldCompMax = oldComp.length > 0 ? Math.max(...oldComp.map(x => x.value)) : 0;
  const newCompMax = newComp.length > 0 ? Math.max(...newComp.map(x => x.value)) : 0;
  const addedComp = newComp.length > oldComp.length ? newComp.length - oldComp.length : (newCompMax > oldCompMax ? 1 : 0);
  const oldInlineCount = oldDirs?.inlineIgnores ?? 0;
  const newInlineCount = newDirs?.inlineIgnores ?? 0;
  let addedInline = Math.max(0, newInlineCount - oldInlineCount);
  if (addedInline === 0 && newInlineCount > 0) {
    const oldTokens = countInlineTokens(oldDirs?.inlineIgnoresByLine);
    const newTokens = countInlineTokens(newDirs?.inlineIgnoresByLine);
    for (const [tok, cnt] of newTokens) {
      if (cnt > (oldTokens.get(tok) ?? 0)) {
        addedInline += cnt - (oldTokens.get(tok) ?? 0);
      }
    }
  }
  return {
    ignoreFile: addedIgnoreFile,
    total: (addedIgnoreFile ? 1 : 0) + addedMaxLines + addedFn + addedComp + addedInline,
  };
}

function retainAllowedCapEntries(oldEntries, newEntries) {
  const pool = new Map();
  const exactSet = new Set();
  for (const e of oldEntries ?? []) {
    pool.set(e.value, (pool.get(e.value) ?? 0) + 1);
    exactSet.add(`${e.line}:${e.value}`);
  }
  const kept = [];
  const unmatched = [];
  for (const e of newEntries ?? []) {
    const exactKey = `${e.line}:${e.value}`;
    if (exactSet.has(exactKey) && (pool.get(e.value) ?? 0) > 0) {
      exactSet.delete(exactKey);
      pool.set(e.value, pool.get(e.value) - 1);
      kept.push(e);
    } else {
      unmatched.push(e);
    }
  }
  for (const e of unmatched) {
    if ((pool.get(e.value) ?? 0) > 0) {
      pool.set(e.value, pool.get(e.value) - 1);
      kept.push(e);
    }
  }
  const byLine = new Map();
  for (const e of kept) {
    byLine.set(e.line, Math.max(byLine.get(e.line) ?? 0, e.value));
  }
  return { list: kept, byLine };
}

function retainAllowedInlineIgnores(oldMap, newMap) {
  const pool = countInlineTokens(oldMap);
  const kept = new Map();
  if (!(newMap instanceof Map)) return { byLine: kept, count: 0 };
  const take = tok => {
    const rem = pool.get(tok) ?? 0;
    if (rem <= 0) return false;
    pool.set(tok, rem - 1);
    return true;
  };
  const addKept = (line, tok) => {
    if (tok === '__all__') {
      kept.set(line, 'all');
      return;
    }
    const cur = kept.get(line);
    if (cur === 'all') return;
    const set = cur instanceof Set ? cur : new Set();
    set.add(tok);
    kept.set(line, set);
  };
  const deferred = [];
  for (const [line, val] of newMap) {
    const oldVal = oldMap instanceof Map ? oldMap.get(line) : undefined;
    const tokens = val === 'all' ? ['__all__'] : (val instanceof Set ? [...val] : []);
    for (const tok of tokens) {
      const exactMatch = (tok === '__all__' && oldVal === 'all') || (oldVal instanceof Set && oldVal.has(tok));
      if (exactMatch && take(tok)) addKept(line, tok);
      else deferred.push([line, tok]);
    }
  }
  for (const [line, tok] of deferred) {
    if (take(tok)) addKept(line, tok);
  }
  let count = 0;
  for (const val of kept.values()) count += val === 'all' ? 1 : val.size;
  return { byLine: kept, count };
}

function sanitizeProjectedDirectives(oldDirectives, parsedNewDirectives) {
  const ignoreFile = Boolean(oldDirectives?.ignoreFile && parsedNewDirectives.ignoreFile);
  const maxLines = oldDirectives?.maxLines != null && parsedNewDirectives.maxLines != null
    ? Math.min(oldDirectives.maxLines, parsedNewDirectives.maxLines)
    : null;
  const fnCaps = retainAllowedCapEntries(oldDirectives?.maxFnLines, parsedNewDirectives.maxFnLines);
  const compCaps = retainAllowedCapEntries(oldDirectives?.maxComplexity, parsedNewDirectives.maxComplexity);
  const inline = retainAllowedInlineIgnores(oldDirectives?.inlineIgnoresByLine, parsedNewDirectives.inlineIgnoresByLine);
  return {
    ignoreFile,
    maxLines,
    maxFnLines: fnCaps.list,
    maxFnCapByLine: fnCaps.byLine,
    maxComplexity: compCaps.list,
    maxComplexityByLine: compCaps.byLine,
    inlineIgnoresByLine: inline.byLine,
    inlineIgnores: inline.count,
    total: (ignoreFile ? 1 : 0) + (maxLines !== null ? 1 : 0) + fnCaps.list.length + compCaps.list.length + inline.count,
  };
}

export function checkAddedTextHygiene(target, addedLines, config, state) {
  const { denyErrors, askReasons, highRiskAskReasons, oldDirectives, projectedDirectives, projectedIgnoreFile, projectedContent } = state;
  const { rel, ext, sizeExclude, checkPlaceholders } = target;
  if (addedLines.length > 0) {
    const addedText = addedLines.join('\n');
    const configExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
    const inPlaceholderScope =
      checkPlaceholders &&
      config.placeholder?.enabled !== false &&
      isInRoots(rel, resolvePlaceholderRoots(config)) &&
      (configExts.length === 0 || configExts.includes(ext)) &&
      !isSizeExemptPath(rel, placeholderSizeExcludes(sizeExclude)) &&
      !(config.placeholder?.exclude ?? []).some(ex => matchesPathPattern(rel, ex));

    if (inPlaceholderScope) {
      const hits = scanPlaceholdersInFile(addedText, ext, scanFunctions(addedText, ext), undefined, undefined, isTestFilePath(rel));
      if (hits.length > 0) {
        const preview = hits.slice(0, 3).map(h => `[${h.kind}] ${h.detail}`).join('; ');
        denyErrors.push(
          `[pre-edit:placeholder] ${rel}: ${hits.length} placeholder/stub in new code (${preview}) — ` +
            'write real implementation instead of lazy omissions or TODO stubs'
        );
      }
    }

    if (checkPlaceholders) {
      const tiCfg = resolveTestIntegrityConfig(config.testIntegrity);
      if (isTestIntegrityTarget(rel, ext, config, tiCfg)) {
        const { hits } = scanTestIntegrityInFile(addedText, ext, null, null, {
          config: { ...tiCfg, emptyTest: 'off', noAssertWarn: false },
          isTestFile: isTestFilePath(rel) || ext === '.rs',
        });
        if (hits.length > 0) {
          evaluateTestIntegrityDelta({
            hits, oldHits: [], baselineCount: 0, tiCfg, rel, denyErrors, askReasons,
          });
        }
      }
      evaluateAddedTextHardcoding({ rel, ext, addedText, config, denyErrors });
    }
  }
  if (config.antiGaming?.enabled !== false) {
    if (typeof projectedContent === 'string') {
      const projDirs = projectedDirectives ?? parseFileDirectives(projectedContent, ext);
      const delta = computeAddedDirectiveDelta(oldDirectives, projDirs);
      if (delta.total > 0) {
        pushAntiGamingDirectiveAsk(target, delta, oldDirectives, askReasons, highRiskAskReasons);
      }
    } else if (addedLines.length > 0) {
      const addedText = addedLines.join('\n');
      if (addedText.includes('ratchet-')) {
        const addedDirs = parseFileDirectives(addedText, ext);
        if (addedDirs.total > 0) {
          pushAntiGamingDirectiveAsk(target, addedDirs, oldDirectives, askReasons, highRiskAskReasons);
        }
      }
    } else if (!oldDirectives.ignoreFile && projectedIgnoreFile) {
      pushAntiGamingDirectiveAsk(target, { ignoreFile: true, total: 1 }, oldDirectives, askReasons, highRiskAskReasons);
    }
  }
  checkAddedToolSuppressions(target, addedLines, config, state);
}

export function checkProjectedFileGuardrails(params) {
  const {
    root, rel, ext, oldContent, projectedContent, oldDirectives, projectedDirectives, config, inConfigRoots, inSizeScope,
    sizeExclude, denyErrors, askReasons,
  } = params;
  if (ext.toLowerCase() === '.md') {
    evaluatePreEditDocSync({ rel, ext, oldContent, config, denyErrors });
    return;
  }
  const parsedNewDirectives = projectedDirectives ?? parseFileDirectives(projectedContent, ext);
  if (parsedNewDirectives.ignoreFile && oldDirectives?.ignoreFile) return;
  // Never let unapproved directives added in this edit weaken hard deny checks
  const newDirectives = config.antiGaming?.enabled === false
    ? (parsedNewDirectives.ignoreFile ? { ...parsedNewDirectives, ignoreFile: false } : parsedNewDirectives)
    : sanitizeProjectedDirectives(oldDirectives, parsedNewDirectives);

  const newLex = scanFileLex(projectedContent, ext);
  const newStripped = newLex.codeLines;
  const sizeScope = inSizeScope ?? inConfigRoots;
  const needFns = JS_TS_EXT_SET.has(ext) ||
    (sizeScope && (
      config.functionSize?.enabled !== false ||
      (config.complexity && config.complexity.enabled !== false) ||
      resolveFragmentationConfig(config.fragmentation).mode === 'error'
    ));
  const newFns = needFns ? scanFunctions(projectedContent, ext, newDirectives, newStripped) : [];
  let oldCache = null;
  const getOldCtx = () => {
    if (oldCache) return oldCache;
    if (!oldContent) {
      oldCache = {
        directives: { ignoreFile: false },
        stripped: [],
        lex: { codeLines: [], refCodeLines: [], commentLines: [], codeWithStringsLines: [] },
        fns: [],
      };
      return oldCache;
    }
    const directives = oldDirectives ?? parseFileDirectives(oldContent, ext);
    const lex = scanFileLex(oldContent, ext);
    const stripped = lex.codeLines;
    const fns = needFns ? scanFunctions(oldContent, ext, directives, stripped) : [];
    oldCache = { directives, stripped, lex, fns };
    return oldCache;
  };

  const ctx = {
    root, rel, ext, oldContent, projectedContent, newDirectives, newStripped, newLex,
    newCodeWithStringsLines: newLex.codeWithStringsLines, newFns, config,
    inConfigRoots, inSizeScope: sizeScope, sizeExclude, getOldCtx, denyErrors, askReasons,
  };
  checkProjectedFnSizeAndComplexity(ctx);
  evaluatePreEditSignatureBloat(ctx);
  checkProjectedPlaceholders(ctx);
  checkProjectedTestIntegrity(ctx);
  evaluatePreEditHardcoding(ctx);
  evaluatePreEditSyncIo(ctx);
  evaluatePreEditBoundaries(ctx);
  checkProjectedPatternsAndMarkup(ctx);
  checkProjectedTestBackdoorExports(ctx);
}
