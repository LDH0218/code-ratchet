import fs from 'node:fs';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { scanFileLex, stripCodeByLine } from '../lexer.mjs';
import { hasPyvenvMarker, isPythonEnvDirName } from '../repo-walk.mjs';
import { JS_TS_EXTS, isTestFileContent, isTestFilePath, matchesPathPattern } from '../rules.mjs';
import { isThinShimIndexOrConfig, resolveThinShimConfig, scanThinShims } from './thin-shim.mjs';
import {
  computeDeadExportsCacheSig,
  loadDeadExportsGraphCache,
  saveDeadExportsGraphCache,
} from './dead-exports-cache.mjs';
import { partitionCorpusFiles, resolveJsTsCandidatesByGraph } from './dead-exports-graph.mjs';
import {
  POLYGLOT_EXTRA_SYMBOL_EXTS,
  extractPolyglotNamedExports,
  extractRustFormatIdentRefs,
  isPolyglotDeadExportExemptPath,
  isPolyglotThinShimExemptPath,
  scanPolyglotThinShims,
} from '../languages/symbols.mjs';

const POLYGLOT_EXTRA_SET = new Set(POLYGLOT_EXTRA_SYMBOL_EXTS);
const SYMBOL_TARGET_EXTS = [...JS_TS_EXTS, ...POLYGLOT_EXTRA_SYMBOL_EXTS];
const JS_REF_CORPUS_EXTS = new Set([...JS_TS_EXTS, '.vue', '.svelte', '.astro', '.mdx']);
const REF_CORPUS_EXTS = new Set([...JS_REF_CORPUS_EXTS, ...POLYGLOT_EXTRA_SYMBOL_EXTS]);

const DEFAULT_FRAMEWORK_ENTRY_STEMS = new Set([
  'index', 'page', 'layout', 'route', 'loading', 'error', 'not-found',
  'template', 'middleware', 'proxy', 'instrumentation', 'global-error', 'global-not-found',
  'default', 'forbidden', 'unauthorized', 'mdx-components',
  'sitemap', 'robots', 'manifest', 'opengraph-image', 'twitter-image', 'icon', 'apple-icon',
]);

const BUILTIN_DEAD_EXCLUDES = [
  '.test.', '.spec.', '/tests/', '/Tests/', '/test/', '/__tests__/', '/e2e/',
  '.stories.', '.story.', '.d.ts', '.d.mts', '.d.cts', '.gen.', '.pb.',
  '_generated.', '/generated*/', '/migrations/', '/components/ui/',
  '/contracts/', '/schemas/', '/dto/',
];

const CORPUS_IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'venv', '.venv', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor', '.build', '.gradle', '.mvn',
  '.dart_tool', 'cmake-build-debug', 'cmake-build-release', 'Pods',
]);

const DIRECT_EXPORT_RE =
  /^export\s+(?:declare\s+)?(?:(?:async|abstract|const)\s+)*(?:function\s*\*?|const|let|var|class|type|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/;
const DESTRUCTURED_EXPORT_RE = /^export\s+(?:declare\s+)?(?:const|let|var)\s*(\{[^}]*\}|\[[^\]]*\])\s*=/;
const NAMESPACE_REEXPORT_RE = /^export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\b/;
const EXPORT_LIST_START_RE = /^export\s+(?:type\s+)?\{/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const SYM_BOUNDARY_PRE = '(?<![A-Za-z0-9_$])';
const SYM_BOUNDARY_POST = '(?![A-Za-z0-9_$])';

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasPathStem(rel, stems) {
  const base = path.basename(rel);
  const stem = base.slice(0, base.length - path.extname(base).length).toLowerCase();
  return stems.has(stem);
}

export function isDeadExportExemptPath(rel, sizeExcludes, isSizeExemptPathFn, extraExclude = []) {
  if (isSizeExemptPathFn(rel, sizeExcludes) || isTestFilePath(rel)) return true;
  if (BUILTIN_DEAD_EXCLUDES.some(ex => matchesPathPattern(rel, ex))) return true;
  if (extraExclude.some(ex => matchesPathPattern(rel, ex))) return true;
  const ext = path.extname(rel).toLowerCase();
  if (POLYGLOT_EXTRA_SET.has(ext)) return isPolyglotDeadExportExemptPath(rel, ext);
  if (rel.startsWith('bin/') || rel.includes('/bin/')) return true;
  if (/\.config\.[^.]+$/i.test(path.basename(rel))) return true;
  return hasPathStem(rel, DEFAULT_FRAMEWORK_ENTRY_STEMS);
}

function isThinShimExemptPath(rel, sizeExcludes, isSizeExemptPathFn, extraExclude = []) {
  if (isSizeExemptPathFn(rel, sizeExcludes) || isTestFilePath(rel)) return true;
  if (BUILTIN_DEAD_EXCLUDES.some(ex => matchesPathPattern(rel, ex))) return true;
  if (extraExclude.some(ex => matchesPathPattern(rel, ex))) return true;
  const ext = path.extname(rel).toLowerCase();
  if (POLYGLOT_EXTRA_SET.has(ext)) return isPolyglotThinShimExemptPath(rel, ext);
  return isThinShimIndexOrConfig(rel);
}

export function isIgnoredByList(rel, name, ignoreList = []) {
  if (!ignoreList?.length) return false;
  const scoped = `${rel}::${name}`;
  for (const entry of ignoreList) {
    if (entry === name || entry === scoped) return true;
    if ((entry.includes('/') || entry.includes('.') || entry.includes('*')) && matchesPathPattern(rel, entry)) {
      return true;
    }
  }
  return false;
}

function updateBraceDepth(line, depth) {
  let d = depth;
  for (const ch of line) {
    if (ch === '{') d++;
    else if (ch === '}') d = Math.max(0, d - 1);
  }
  return d;
}

function parseDestructuredBindings(pattern) {
  const names = [];
  for (const part of pattern.slice(1, -1).split(',')) {
    const seg = part.trim().replace(/^\.\.\./, '').split('=')[0].trim();
    if (!seg) continue;
    const colonIdx = seg.indexOf(':');
    const target = colonIdx !== -1 ? seg.slice(colonIdx + 1).trim() : seg;
    if (IDENT_RE.test(target)) names.push(target);
  }
  return names;
}

function collectExportListChunk(strippedLines, startIdx) {
  let endIdx = startIdx;
  let inside = '';
  const lineOffsets = [];
  let isReexport = false;
  for (let k = startIdx; k < strippedLines.length; k++) {
    const seg = strippedLines[k] ?? '';
    const sliceStart = k === startIdx ? seg.indexOf('{') + 1 : 0;
    const closePos = seg.indexOf('}', sliceStart);
    const chunk = closePos !== -1 ? seg.slice(sliceStart, closePos) : seg.slice(sliceStart);
    lineOffsets.push({ start: inside.length, line: k + 1 });
    inside += `${chunk}\n`;
    endIdx = k;
    if (closePos !== -1) {
      isReexport = /\bfrom\b/.test(seg.slice(closePos + 1));
      break;
    }
  }
  return { inside, lineOffsets, endIdx, isReexport };
}

function findOffsetLine(lineOffsets, symOffset, fallbackLine) {
  let lineNum = fallbackLine;
  for (const lo of lineOffsets) {
    if (lo.start <= symOffset) lineNum = lo.line;
    else break;
  }
  return lineNum;
}

function parseExportListEntries(strippedLines, startIdx, directives) {
  const entries = [];
  const startLineNum = startIdx + 1;
  const headerIgnored =
    isLineIgnoredByDirective(directives, startLineNum, 'dead-exports') ||
    isLineIgnoredByDirective(directives, startLineNum - 1, 'dead-exports');

  const { inside, lineOffsets, endIdx, isReexport } = collectExportListChunk(strippedLines, startIdx);
  const headerTypeOnly = /^export\s+type\s*\{/.test(strippedLines[startIdx]?.trim() ?? '');
  let offset = 0;
  for (const rawPart of inside.split(',')) {
    const partStart = inside.indexOf(rawPart, offset);
    offset = partStart + rawPart.length + 1;
    const cleaned = rawPart.trim();
    const m = cleaned.match(/^(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
    if (!m) continue;
    const exportedName = m[2] ?? m[1];
    if (exportedName === 'default') continue;
    const lineNum = findOffsetLine(lineOffsets, partStart + rawPart.indexOf(cleaned), startLineNum);
    const ignored =
      headerIgnored ||
      isLineIgnoredByDirective(directives, lineNum, 'dead-exports') ||
      isLineIgnoredByDirective(directives, lineNum - 1, 'dead-exports');
    const isTypeOnly = !isReexport && (headerTypeOnly || /^type\s+/.test(cleaned));
    if (!ignored) {
      entries.push({ name: exportedName, localName: m[1], line: lineNum, fromList: true, isReexport, isTypeOnly });
    }
  }
  return { entries, endIdx };
}

function recordExportEntry(map, entry) {
  if (!entry.name || entry.name === 'default') return;
  const prev = map.get(entry.name);
  if (prev) {
    prev.declCount += 1;
    prev.isTypeOnly = Boolean(prev.isTypeOnly && entry.isTypeOnly);
    return;
  }
  map.set(entry.name, {
    name: entry.name,
    localName: entry.localName ?? entry.name,
    line: entry.line,
    declCount: 1,
    fromList: Boolean(entry.fromList),
    isReexport: Boolean(entry.isReexport),
    isTypeOnly: Boolean(entry.isTypeOnly),
  });
}

function extractDirectExportOnLine(trimmed, lineNum, ignored, byName) {
  if (ignored) return;
  const mDirect = trimmed.match(DIRECT_EXPORT_RE) || trimmed.match(NAMESPACE_REEXPORT_RE);
  if (mDirect) {
    const isTypeOnly = /^export\s+(?:declare\s+)?(?:type|interface)\b/.test(trimmed);
    recordExportEntry(byName, { name: mDirect[1], line: lineNum, isTypeOnly });
    return;
  }
  const mDestruct = trimmed.match(DESTRUCTURED_EXPORT_RE);
  if (!mDestruct) return;
  for (const name of parseDestructuredBindings(mDestruct[1])) {
    recordExportEntry(byName, { name, line: lineNum });
  }
}

export function extractNamedExports(content, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const strippedLines = precomputedStripped ?? stripCodeByLine(content);
  const byName = new Map();
  let braceDepth = 0;

  for (let i = 0; i < strippedLines.length; i++) {
    const cleaned = strippedLines[i] ?? '';
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const isTopLevel = braceDepth === 0 || cleaned.startsWith('export');
    if (isTopLevel && trimmed.startsWith('export') && !/^export\s+default\b/.test(trimmed)) {
      if (EXPORT_LIST_START_RE.test(trimmed)) {
        const { entries, endIdx } = parseExportListEntries(strippedLines, i, directives);
        for (const entry of entries) recordExportEntry(byName, entry);
        for (let k = i; k <= endIdx; k++) braceDepth = updateBraceDepth(strippedLines[k] ?? '', braceDepth);
        i = endIdx;
        continue;
      }
      const lineNum = i + 1;
      const ignored =
        isLineIgnoredByDirective(directives, lineNum, 'dead-exports') ||
        isLineIgnoredByDirective(directives, lineNum - 1, 'dead-exports');
      extractDirectExportOnLine(trimmed, lineNum, ignored, byName);
    }
    braceDepth = updateBraceDepth(cleaned, braceDepth);
  }
  return [...byName.values()];
}

function isUsedLocallyInFile(exp, strippedText) {
  const target = exp.fromList && !exp.isReexport ? exp.localName : exp.name;
  const matches = strippedText.match(new RegExp(`${SYM_BOUNDARY_PRE}${escapeRegExp(target)}${SYM_BOUNDARY_POST}`, 'g'));
  const count = matches ? matches.length : 0;
  const baselineHits = exp.fromList && !exp.isReexport ? exp.declCount + 1 : exp.declCount;
  return count > baselineHits;
}

export function resolveDeadExportsConfig(rawDead) {
  if (!rawDead) {
    return { enabled: false, mode: 'strict', testOnlyMode: 'warn', exclude: [], ignore: [], baseline: {}, roots: null };
  }
  return {
    enabled: rawDead.enabled !== false,
    mode: rawDead.mode ?? 'strict',
    testOnlyMode: rawDead.testOnlyMode ?? 'warn',
    exclude: rawDead.exclude ?? [],
    ignore: rawDead.ignore ?? [],
    baseline: rawDead.baseline ?? {},
    roots: rawDead.roots ?? null,
  };
}

function walkReferenceCorpus(root, extraRoots, ignorePaths, relPathFn, corpusExts = REF_CORPUS_EXTS) {
  const out = [];
  const corpusIgnore = (ignorePaths ?? []).filter(p => !/^(?:scripts|tests?|__tests__|e2e)\/?$/.test(p));
  const isIgnored = rel =>
    corpusIgnore.some(prefix => {
      if (prefix.includes('*')) return matchesPathPattern(rel, prefix);
      const clean = prefix.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
      return rel === clean || rel.startsWith(`${clean}/`);
    });

  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (hasPyvenvMarker(entries)) return;
    for (const entry of entries) {
      const isDir = entry.isDirectory();
      if (CORPUS_IGNORED_DIRS.has(entry.name) || (isDir && isPythonEnvDirName(entry.name))) continue;
      const full = path.join(dir, entry.name);
      const rel = relPathFn(root, full);
      if (isIgnored(rel)) continue;
      if (isDir) visit(full);
      else if (entry.isFile() && corpusExts.has(path.extname(entry.name))) out.push(full);
    }
  }

  visit(root);
  for (const r of extraRoots ?? []) {
    const abs = path.resolve(root, r);
    if (!fs.existsSync(abs)) continue;
    if (isIgnored(relPathFn(root, abs))) continue;
    if (fs.statSync(abs).isFile() && corpusExts.has(path.extname(abs))) out.push(abs);
  }
  return [...new Set(out)].sort();
}

function markExternalHit(sym, rel, candidateByName, unresolved, testRefByKey = null) {
  const owners = candidateByName.get(sym);
  if (!owners) return false;
  if (testRefByKey) {
    for (const ownerRel of owners) {
      if (ownerRel === rel) continue;
      const key = `${ownerRel}::${sym}`;
      if (!testRefByKey.has(key)) testRefByKey.set(key, rel);
    }
    return false;
  }
  for (const ownerRel of owners) {
    if (ownerRel !== rel) owners.delete(ownerRel);
  }
  if (owners.size > 0) return false;
  candidateByName.delete(sym);
  unresolved.delete(sym);
  return true;
}

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function buildCandidateSymbolRegex(names) {
  return new RegExp(`${SYM_BOUNDARY_PRE}(?:${[...names].map(escapeRegExp).join('|')})${SYM_BOUNDARY_POST}`, 'g');
}

function resolveCandidateRefsFast(candidateByName, corpusFiles, root, relPathFn, lexCache, testRefByKey = null) {
  const unresolved = new Set(candidateByName.keys());
  if (unresolved.size === 0) return;
  let combinedRe = buildCandidateSymbolRegex(unresolved);

  for (const file of corpusFiles) {
    if (unresolved.size === 0) break;
    const rel = relPathFn(root, file);
    const cached = lexCache.get(rel);
    const raw = cached?.content ?? readFileOrNull(file);
    if (raw === null) continue;
    combinedRe.lastIndex = 0;
    if (!combinedRe.test(raw)) continue;

    const strippedText = getRefStrippedText(file, rel, cached, raw);
    combinedRe.lastIndex = 0;
    let removedAny = false;
    for (const m of strippedText.matchAll(combinedRe)) {
      if (markExternalHit(m[0], rel, candidateByName, unresolved, testRefByKey)) removedAny = true;
    }
    if (removedAny && unresolved.size > 0) {
      combinedRe = buildCandidateSymbolRegex(unresolved);
    }
  }
}

function resolveCandidateRefsFull(candidateByName, corpusFiles, root, relPathFn, lexCache, testRefByKey = null) {
  const unresolved = new Set(candidateByName.keys());
  for (const file of corpusFiles) {
    if (unresolved.size === 0) break;
    const rel = relPathFn(root, file);
    const cached = lexCache.get(rel);
    const strippedText = getRefStrippedText(file, rel, cached);
    const tokens = strippedText.match(/[A-Za-z_$][\w$]*/g);
    if (!tokens) continue;
    const seenInFile = new Set();
    for (let i = 0; i < tokens.length; i++) {
      const sym = tokens[i];
      if (!unresolved.has(sym) || seenInFile.has(sym)) continue;
      seenInFile.add(sym);
      markExternalHit(sym, rel, candidateByName, unresolved, testRefByKey);
    }
  }
}

function buildRefText(lex, ext) {
  const base = lex.refCodeLines.join('\n');
  if (ext !== '.rs') return base;
  const fmt = extractRustFormatIdentRefs(lex);
  return fmt.length > 0 ? `${base}\n${fmt.join(' ')}` : base;
}

function getRefStrippedText(file, rel, cached, rawContent = null) {
  const ext = path.extname(rel).toLowerCase();
  const content = rawContent ?? cached?.content ?? readFileOrNull(file) ?? '';
  if (cached?.refText !== undefined) {
    if (ext === '.rs' && !cached.rsFmtMerged) {
      cached.rsFmtMerged = true;
      if (content.includes('{') && content.includes('"')) {
        cached.lex ??= scanFileLex(content, ext);
        const fmt = extractRustFormatIdentRefs(cached.lex);
        if (fmt.length > 0) cached.refText = `${cached.refText}\n${fmt.join(' ')}`;
      }
    }
    return cached.refText;
  }
  let refText;
  if (!content.includes('${') && (ext !== '.rs' || !content.includes('{')) && cached?.strippedText !== undefined) {
    refText = cached.strippedText;
  } else {
    const lex = cached?.lex ?? scanFileLex(content, ext);
    refText = buildRefText(lex, ext);
    if (cached && !cached.lex) {
      cached.lex = lex;
      cached.strippedLines ??= lex.codeLines;
      cached.strippedText ??= lex.codeLines.join('\n');
      cached.codeWithStringsLines ??= lex.codeWithStringsLines;
    }
  }
  if (cached) { cached.refText = refText; cached.rsFmtMerged = true; }
  return refText;
}

function getFileLexEntry(file, rel, lexCache) {
  const ext = path.extname(rel), extLower = ext.toLowerCase();
  let entry = lexCache.get(rel);
  if (entry) {
    entry.directives ??= parseFileDirectives(entry.content, ext);
    if (!entry.lex) {
      const lex = scanFileLex(entry.content, ext);
      entry.lex = lex;
      entry.strippedLines ??= lex.codeLines;
      entry.strippedText ??= lex.codeLines.join('\n');
      entry.refText ??= buildRefText(lex, extLower);
      entry.rsFmtMerged = true;
      entry.codeWithStringsLines ??= lex.codeWithStringsLines;
    } else {
      entry.refText = getRefStrippedText(file, rel, entry, entry.content);
    }
    return entry;
  }
  const content = readFileOrNull(file) ?? '', lex = scanFileLex(content, ext);
  entry = {
    content, directives: parseFileDirectives(content, ext), lex,
    strippedLines: lex.codeLines, strippedText: lex.codeLines.join('\n'),
    refText: buildRefText(lex, extLower), rsFmtMerged: true, codeWithStringsLines: lex.codeWithStringsLines,
  };
  lexCache.set(rel, entry);
  return entry;
}

function collectExportCandidates(targetFiles, root, deadCfg, relPathFn, cache) {
  const exportsByFile = new Map();
  const candidateByName = new Map();
  for (const file of targetFiles) {
    const rel = relPathFn(root, file);
    const entry = getFileLexEntry(file, rel, cache);
    const ext = path.extname(rel).toLowerCase();
    if (isTestFileContent(entry.content, ext)) continue;
    const rawFound = POLYGLOT_EXTRA_SET.has(ext)
      ? extractPolyglotNamedExports(entry.content, ext, entry.directives, entry.strippedLines, entry.lex)
      : extractNamedExports(entry.content, entry.directives, entry.strippedLines);
    const found = rawFound.filter(exp => !isIgnoredByList(rel, exp.name, deadCfg.ignore));
    if (found.length === 0) continue;
    exportsByFile.set(rel, found);
    for (const exp of found) {
      let owners = candidateByName.get(exp.name);
      if (!owners) {
        owners = new Set();
        candidateByName.set(exp.name, owners);
      }
      owners.add(rel);
    }
  }
  return { exportsByFile, candidateByName };
}

function classifyDeadExports(exportsByFile, candidateByName, deadCfg, cache, testRefByKey) {
  const currentDeadExports = {};
  const deadExportDetails = {};
  const localOnlyExports = [];
  const testOnlyExports = [];
  for (const [rel, found] of exportsByFile) {
    const entry = cache.get(rel);
    const strippedText = entry.refText ?? entry.strippedText;
    const hardDead = [];
    for (const exp of found) {
      if (!candidateByName.get(exp.name)?.has(rel)) continue;
      const testFile = testRefByKey.get(`${rel}::${exp.name}`) ?? null;
      const localOnly = isUsedLocallyInFile(exp, strippedText);
      if ((exp.implicitExport || exp.isTypeOnly) && localOnly) continue;
      if (testFile) {
        if (deadCfg.testOnlyMode === 'error') {
          hardDead.push({ name: exp.name, line: exp.line, localOnly, testFile });
        } else if (deadCfg.testOnlyMode !== 'off') {
          testOnlyExports.push({ file: rel, name: exp.name, line: exp.line, testFile, localOnly });
        }
        continue;
      }
      if (localOnly && deadCfg.mode !== 'strict') {
        localOnlyExports.push({ file: rel, name: exp.name, line: exp.line });
      } else {
        hardDead.push({ name: exp.name, line: exp.line, localOnly });
      }
    }
    if (hardDead.length > 0) {
      currentDeadExports[rel] = hardDead.map(d => d.name).sort();
      deadExportDetails[rel] = hardDead;
    }
  }
  return { currentDeadExports, deadExportDetails, localOnlyExports, testOnlyExports };
}

function resolveCandidatePass(candidateByName, files, root, relPath, cache, testRefByKey = null) {
  if (candidateByName.size === 0 || files.length === 0) return;
  if (candidateByName.size <= 60) {
    resolveCandidateRefsFast(candidateByName, files, root, relPath, cache, testRefByKey);
  } else {
    resolveCandidateRefsFull(candidateByName, files, root, relPath, cache, testRefByKey);
  }
}

function scanDeadExportTargets(root, deadCfg, options, cache) {
  const { walkSourceFiles, relPath, isSizeExemptPath, deadExportFilterSet, allRoots, ignore, sizeExclude, symbolExts, corpusExts } = options;
  const targetFiles = walkSourceFiles(root, deadCfg.roots ?? allRoots, symbolExts, ignore, deadExportFilterSet).filter(
    file => !isDeadExportExemptPath(relPath(root, file), sizeExclude, isSizeExemptPath, deadCfg.exclude)
  );
  const { exportsByFile, candidateByName } = collectExportCandidates(targetFiles, root, deadCfg, relPath, cache);
  if (candidateByName.size === 0) {
    return { currentDeadExports: {}, deadExportDetails: {}, localOnlyExports: [], testOnlyExports: [] };
  }
  const corpusFiles = walkReferenceCorpus(root, allRoots, ignore, relPath, corpusExts);
  const corpusRels = corpusFiles.map(f => relPath(root, f));
  const corpusRelSet = new Set(corpusRels);
  const sig = computeDeadExportsCacheSig(options.aliases, options.graphPrecision, { root, corpusRels });
  const sharedStore = options.deadExportsCache?.get(root);
  const ownsStore = !sharedStore || sharedStore.sig !== sig;
  const graphCache = ownsStore
    ? loadDeadExportsGraphCache(root, sig, { homeDir: options.homeDir, readOnly: options.readOnly })
    : sharedStore;
  if (ownsStore && options.deadExportsCache) options.deadExportsCache.set(root, graphCache);
  const statCache = options.statCache ?? new Map();
  const testRefByKey = new Map();
  const { prodCorpus, testCorpus } = partitionCorpusFiles(
    corpusFiles, root, relPath, cache, deadCfg.testOnlyMode, graphCache, statCache
  );
  const activeTestMap = deadCfg.testOnlyMode === 'off' ? null : testRefByKey;
  const runTokenPass = cands => {
    resolveCandidatePass(cands, prodCorpus, root, relPath, cache);
    if (activeTestMap) resolveCandidatePass(cands, testCorpus, root, relPath, cache, activeTestMap);
  };
  if (options.graphPrecision) {
    resolveJsTsCandidatesByGraph(candidateByName, prodCorpus, testCorpus, {
      root, relPathFn: relPath, lexCache: cache, getEntry: getFileLexEntry,
      aliases: options.aliases, testRefByKey: activeTestMap, resolvePolyglot: runTokenPass,
      graphCache, statCache,
    });
  } else {
    runTokenPass(candidateByName);
  }
  saveDeadExportsGraphCache(graphCache, corpusRelSet);
  return classifyDeadExports(exportsByFile, candidateByName, deadCfg, cache, testRefByKey);
}

export function measureDeadExportsAndShims(root, config, options) {
  const cache = options.lexCache ?? new Map();
  const allRoots = config.roots ?? ['.'], ignore = config.ignore ?? [], sizeExclude = config.fileSize?.exclude ?? [];
  const deadCfg = resolveDeadExportsConfig(config.deadExports), shimCfg = resolveThinShimConfig(config.thinShim);
  const polyglotSymbols = config.engineGen === undefined || config.engineGen >= 20;
  const graphPrecision = config.engineGen === undefined || config.engineGen >= 21;
  const symbolExts = polyglotSymbols ? SYMBOL_TARGET_EXTS : JS_TS_EXTS;
  const corpusExts = polyglotSymbols ? REF_CORPUS_EXTS : JS_REF_CORPUS_EXTS;

  const deadRes = deadCfg.enabled
    ? scanDeadExportTargets(root, deadCfg, {
      ...options, allRoots, ignore, sizeExclude, symbolExts, corpusExts,
      graphPrecision, aliases: config.boundaries?.aliases,
    }, cache)
    : { currentDeadExports: {}, deadExportDetails: {}, localOnlyExports: [], testOnlyExports: [] };

  const thinShims = [];
  const currentThinShims = {};
  const skipShim = shimCfg.mode === 'off' || (options.skipWarnings && shimCfg.mode === 'warn');
  if (!skipShim) {
    const shimFilter = options.filterRelSet ?? options.deadExportFilterSet;
    const shimFiles = options.walkSourceFiles(root, allRoots, symbolExts, ignore, shimFilter).filter(
      file => !isThinShimExemptPath(options.relPath(root, file), sizeExclude, options.isSizeExemptPath, shimCfg.exclude)
    );
    for (const file of shimFiles) {
      const rel = options.relPath(root, file);
      const entry = getFileLexEntry(file, rel, cache);
      const ext = path.extname(rel).toLowerCase();
      const rawFound = POLYGLOT_EXTRA_SET.has(ext)
        ? scanPolyglotThinShims(entry.content, ext, entry.directives, entry.strippedLines, entry.lex)
        : scanThinShims(entry.content, entry.directives, entry.strippedLines);
      const found = rawFound.filter(s => !isIgnoredByList(rel, s.name, shimCfg.ignore));
      if (found.length > 0) {
        currentThinShims[rel] = [...new Set(found.map(s => s.name))].sort();
        for (const s of found) thinShims.push({ file: rel, ...s });
      }
    }
  }

  return { ...deadRes, thinShims, currentThinShims };
}

const LOCAL_ONLY_FIX_BY_EXT = {
  '.rs': "drop 'pub' to keep it private",
  '.go': 'unexport (rename to lowercase) to keep it private',
  '.py': "remove from '__all__' or prefix with '_' to keep it private",
};
const localOnlyFixForFile = file => LOCAL_ONLY_FIX_BY_EXT[path.extname(file).toLowerCase()] ?? "drop 'export' to keep it private";

function evaluateDeadExportBudget(m, deadCfg, deadExportFilterSet, errors, tightenHints) {
  const baseline = deadCfg.baseline;
  for (const [file, details] of Object.entries(m.deadExportDetails ?? {})) {
    const allowed = new Set(baseline[file] ?? []);
    for (const { name, line, localOnly, testFile } of details) {
      if (allowed.has(name)) continue;
      let fix = 'has 0 references anywhere — FIX: delete this dead export instead of leaving unused code';
      if (testFile) {
        fix = `has 0 non-test references (only referenced in ${testFile}) — ` +
          'FIX: remove dead compatibility export + obsolete test, or move helper into tests';
      } else if (localOnly) {
        fix = `has 0 external references (used only locally) — FIX: ${localOnlyFixForFile(file)}`;
      }
      errors.push(`[dead-exports] ${file}:${line} '${name}' ${fix}`);
    }
  }
  for (const [file, prevList] of Object.entries(baseline)) {
    if (deadExportFilterSet && !deadExportFilterSet.has(file)) continue;
    const curSet = new Set(m.currentDeadExports?.[file] ?? []);
    for (const sym of prevList) {
      if (!curSet.has(sym)) tightenHints.push(`dead-exports ${file}::${sym} cleaned`);
    }
  }
}

export function evaluateDeadExportsAndShims(m, config, deadExportFilterSet, errors, tightenHints) {
  const deadCfg = resolveDeadExportsConfig(config.deadExports);
  if (deadCfg.enabled) evaluateDeadExportBudget(m, deadCfg, deadExportFilterSet, errors, tightenHints);

  const shimCfg = resolveThinShimConfig(config.thinShim);
  if (shimCfg.mode !== 'error') return;
  const baseline = shimCfg.baseline;
  for (const s of m.thinShims ?? []) {
    const allowed = baseline[s.file];
    if (allowed && allowed.includes(s.name)) continue;
    errors.push(
      `[thin-shim] ${s.file}:${s.line} '${s.name}' forwards directly to imported '${s.target}' — ` +
        `FIX: Hard Cutover by migrating callers to '${s.target}' and deleting this forwarding shim`
    );
  }
  for (const [file, prevList] of Object.entries(baseline)) {
    if (deadExportFilterSet && !deadExportFilterSet.has(file)) continue;
    const curSet = new Set(m.currentThinShims?.[file] ?? []);
    for (const sym of prevList) {
      if (!curSet.has(sym)) tightenHints.push(`thin-shim ${file}::${sym} cleaned`);
    }
  }
}

const TEST_ONLY_WARN_INLINE_CAP = 5;

function appendTestOnlyExportWarnings(m, deadBaseline, warnings) {
  const items = (m.testOnlyExports ?? []).filter(item => !deadBaseline[item.file]?.includes(item.name));
  if (items.length === 0) return;
  if (items.length <= TEST_ONLY_WARN_INLINE_CAP) {
    for (const item of items) {
      const fix = item.localOnly
        ? `(used locally & tested in ${item.testFile}) — FIX: prefer testing via public boundary and drop 'export', or keep if intentional`
        : `(referenced only in ${item.testFile}) — FIX: verify if obsolete test-only export to remove, or unwired production API`;
      warnings.push(`[yellow-zone] [test-only-export] ${item.file}:${item.line} '${item.name}' has 0 non-test references ${fix}`);
    }
    return;
  }
  const noProd = items.filter(i => !i.localOnly);
  const internalCount = items.length - noProd.length;
  const samples = [...noProd, ...items.filter(i => i.localOnly)].slice(0, 3).map(i => `${i.file}::${i.name}`).join(', ');
  warnings.push(
    `[yellow-zone] [test-only-export] ${items.length} export(s) have 0 non-test references (${noProd.length} no-prod-ref, ` +
      `${internalCount} internal-tested; e.g. ${samples}) — run 'code-ratchet status --debt' to review P3`
  );
}

export function formatDeadExportAndShimWarnings(m, config) {
  const warnings = [];
  for (const item of m.localOnlyExports ?? []) {
    warnings.push(
      `[yellow-zone] [dead-exports] ${item.file}:${item.line} '${item.name}' has 0 external references ` +
        `(used only locally) — FIX: ${localOnlyFixForFile(item.file)}`
    );
  }
  appendTestOnlyExportWarnings(m, config.deadExports?.baseline ?? {}, warnings);
  const shimCfg = resolveThinShimConfig(config.thinShim);
  if (shimCfg.mode === 'warn') {
    const baseline = shimCfg.baseline;
    for (const s of m.thinShims ?? []) {
      if (baseline[s.file]?.includes(s.name)) continue;
      warnings.push(
        `[yellow-zone] [thin-shim] ${s.file}:${s.line} '${s.name}' forwards directly to imported '${s.target}' — ` +
          `FIX: confirm whether to Hard Cutover (migrate callers to '${s.target}' and delete this shim)`
      );
    }
  }
  return warnings;
}
