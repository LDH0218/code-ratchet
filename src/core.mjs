import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { resolveBoyScoutConfig } from './boy-scout.mjs';
import { DEFAULT_MAX_COMPLEXITY, measureFunctionComplexity } from './complexity.mjs';
import { CONFIG_NAME, LOCK_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import {
  getFnComplexityCap, getFnDirectiveCap, isLineIgnoredByDirective,
  makeContractError, parseFileDirectives, parseRatchetConfig,
} from './contracts.mjs';
import { evaluateDeadExportsAndShims, measureDeadExportsAndShims } from './dead-exports.mjs';
import {
  evaluateComplexityBudgets, evaluatePatternBudgets, evaluateSizeBudgets, fileMatchesRule, runProjectExtraChecks,
} from './evaluate.mjs';
import { maybeAutoEvolveRepoWithDeps, maybeAutoTightenAfterPassWithDeps, upgradeConfigWithDeps } from './evolve.mjs';
import { evaluateFragmentation, measureFragmentation } from './fragmentation.mjs';
import { stripCodeByLine } from './lexer.mjs';
import { detectProjectProfileWithDeps } from './profiles.mjs';
import { reconcileBudgets } from './reconcile.mjs';
import {
  DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES, JS_TS_EXTS,
  defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile,
  isSizeExemptPath, matchesPathPattern,
} from './rules.mjs';
import { evaluateSlopAndDuplicates, measureSlopAndDuplicates } from './slop.mjs';
import { checkTauriIpcWithHelpers } from './tauri-ipc.mjs';
import { checkAntiGaming, computeYellowZoneWarnings, measureDirectiveBudget } from './surgery.mjs';
import { evaluateTestIntegrity, measureTestIntegrity } from './test-integrity.mjs';

export {
  CONFIG_NAME, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_LINES, DEFAULT_SIZE_EXCLUDES,
  LOCK_NAME, defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile, isSizeExemptPath,
  matchesPathPattern, measureFunctionComplexity, parseFileDirectives, parseRatchetConfig,
  reconcileBudgets, withConfigLock, writeConfigAtomic,
};

export const CURRENT_ENGINE_GEN = 12;
export const DEFAULT_MAX_LINE_CHARS = 160;

export const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'venv', '.venv', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor',
]);

export const DEFAULT_SOURCE_EXTS = [
  ...JS_TS_EXTS, '.vue', '.svelte', '.rs', '.go', '.py', '.css', '.scss',
];

const MARKUP_EXTS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.html']);
const BRACE_FN_EXTS = new Set([...JS_TS_EXTS, '.rs', '.go']);

const CODE_ONLY_PATTERN_IDS = new Set([
  'ts-explicit-any', 'ts-empty-catch', 'rust-unwrap', 'rust-silent-discard', 'go-panic', 'python-bare-except',
]);
const RUST_FN_RE = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/;
const GO_FN_RE = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;
const JS_FN_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const JS_ARROW_RE = new RegExp(
  '^(?:export\\s+)?const\\s+([A-Za-z_$][\\w$]*)(?:\\s*:\\s*[A-Za-z_$][\\w$.<>\\[\\]|&\\s,]*)?\\s*=\\s*' +
    '(?:async\\s*)?(?:<[^>\\n]+>\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)(?:\\s*:\\s*(?:(?!=>)[^\\n{])+)?\\s*=>'
);
function detectBraceFnName(trimmed, ext) {
  const m = ext === '.rs' ? trimmed.match(RUST_FN_RE) : ext === '.go' ? trimmed.match(GO_FN_RE) : trimmed.match(JS_FN_RE) || trimmed.match(JS_ARROW_RE);
  return m ? m[1] : null;
}

function countParens(str) {
  let delta = 0;
  for (const ch of str) {
    if (ch === '(') delta++;
    else if (ch === ')') delta--;
  }
  return delta;
}

function scanPythonFunctions(lines, stripped, directives) {
  const fns = [];
  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (
      isLineIgnoredByDirective(directives, lineNum, 'function-size') ||
      isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      continue;
    }
    const cleanHead = stripped[i] ?? '';
    const m = cleanHead.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[2];
    const customCap = getFnDirectiveCap(directives, lineNum);
    let bodyStart = i + 1;
    let sigDepth = countParens(cleanHead);
    while (sigDepth > 0 && bodyStart < lines.length && bodyStart - i <= 25) {
      sigDepth += countParens(stripped[bodyStart] ?? '');
      bodyStart++;
    }
    let lastCodeLine = bodyStart - 1;
    for (let j = bodyStart; j < lines.length; j++) {
      const sub = stripped[j] ?? '';
      if (!sub.trim()) continue;
      const subIndent = sub.match(/^(\s*)/)[1].length;
      if (subIndent <= indent) break;
      lastCodeLine = j;
    }
    fns.push({ name, startLine: lineNum, lines: lastCodeLine - i + 1, customCap });
  }
  return fns;
}

function findBraceFnEndLine(lines, stripped, startIdx, sigDepth, rustTestStop) {
  let openLine = -1;
  for (let k = startIdx; k < Math.min(lines.length, startIdx + 20); k++) {
    const seg = stripped[k] ?? '';
    if (seg.includes('{')) {
      openLine = k;
      break;
    }
    if (seg.trimEnd().endsWith(';')) return -1;
  }
  if (openLine === -1) return -1;
  let depth = sigDepth;
  for (let k = openLine; k < lines.length; k++) {
    if (rustTestStop && k > openLine && rustTestStop.test(lines[k])) return openLine;
    for (const ch of stripped[k] ?? '') {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    if (depth <= sigDepth) return k;
  }
  return openLine;
}

export function scanFunctions(content, ext, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const lines = content.split('\n');
  const rustTestStop = ext === '.rs' ? /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/ : null;

  const stripped = precomputedStripped ?? stripCodeByLine(content, ext);

  if (ext === '.py') return scanPythonFunctions(lines, stripped, directives);

  if (!BRACE_FN_EXTS.has(ext)) return [];

  const fns = [];
  let braceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    if (rustTestStop && rustTestStop.test(lines[i])) break;
    const cleaned = stripped[i] ?? '';
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const candidateName = braceDepth <= 1 ? detectBraceFnName(trimmed, ext) : null;

    if (
      candidateName &&
      !isLineIgnoredByDirective(directives, lineNum, 'function-size') &&
      !isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      const endLine = findBraceFnEndLine(lines, stripped, i, braceDepth, rustTestStop);
      if (endLine !== -1) {
        const customCap = getFnDirectiveCap(directives, lineNum);
        fns.push({
          name: candidateName,
          startLine: lineNum,
          lines: endLine - i + 1,
          customCap,
        });
      }
    }

    for (const ch of cleaned) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return fns;
}

export function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function relPath(root, full) {
  return toPosix(path.relative(root, full));
}

export function listGitChangedRelFiles(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    const out = execSync('git status --porcelain -uall', {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString('utf8');
    const changed = new Set();
    for (const raw of out.split('\n')) {
      if (raw.length < 4) continue;
      let filePart = raw.slice(3).trim();
      const arrowIdx = filePart.indexOf(' -> ');
      if (arrowIdx !== -1) filePart = filePart.slice(arrowIdx + 4).trim();
      if (filePart.startsWith('"') && filePart.endsWith('"')) {
        filePart = filePart.slice(1, -1);
      }
      if (filePart) changed.add(toPosix(filePart));
    }
    return changed;
  } catch {
    return null;
  }
}

function isIgnoredRelPath(rel, ignorePaths) {
  return ignorePaths.some(prefix => {
    if (prefix.includes('*')) return matchesPathPattern(rel, prefix);
    const clean = prefix.replace(/\/$/, '');
    return rel === clean || rel.startsWith(`${clean}/`);
  });
}

function isRelInRoots(rel, roots) {
  return roots.some(r => {
    const clean = toPosix(r).replace(/\/$/, '');
    return clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
  });
}

function resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet) {
  const out = [];
  for (const rel of filterRelSet) {
    if (!isRelInRoots(rel, roots) || isIgnoredRelPath(rel, ignorePaths)) continue;
    if (extSet.size > 0 && !extSet.has(path.extname(rel))) continue;
    const abs = path.resolve(root, rel);
    try {
      if (fs.statSync(abs).isFile()) out.push(abs);
    } catch {
      /* deleted or unreadable file */
    }
  }
  return out.sort();
}

export function walkSourceFiles(root, roots, exts, ignorePaths = [], filterRelSet = null) {
  const extSet = new Set(exts);
  if (filterRelSet) return resolveFilteredFiles(root, roots, extSet, ignorePaths, filterRelSet);
  const out = [];

  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (isIgnoredRelPath(relPath(root, full), ignorePaths)) continue;
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && (extSet.size === 0 || extSet.has(path.extname(entry.name)))) out.push(full);
    }
  }

  const seenRoots = new Set();
  for (const r of roots) {
    const abs = path.resolve(root, r);
    if (!fs.existsSync(abs)) continue;
    let real = abs;
    try {
      real = (fs.realpathSync.native ?? fs.realpathSync)(abs);
    } catch {
      /* fallback to abs */
    }
    if (seenRoots.has(real)) continue;
    seenRoots.add(real);
    if (fs.statSync(abs).isFile()) out.push(abs);
    else visit(abs);
  }
  return [...new Set(out)].sort();
}

export function scanPattern(content, rule, precomputedDirectives, precomputedStripped, ext = '') {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const re = new RegExp(rule.pattern, rule.flags ?? 'g');
  const stopRe = rule.stopAtPattern ? new RegExp(rule.stopAtPattern) : null;
  const hits = [];
  const lines = content.split('\n');
  let stripped = precomputedStripped ?? null;
  const skipProse = rule.id === 'long-line';
  const codeOnly = Boolean(rule.codeOnly || CODE_ONLY_PATTERN_IDS.has(rule.id));
  if (codeOnly) stripped ??= stripCodeByLine(content, ext);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (stopRe && stopRe.test(rawLine)) break;
    if (isLineIgnoredByDirective(directives, i + 1, rule.id)) continue;
    if (rule.skipCommentLines !== false && /^\s*(\/\/|#|\/\*|\*|--\s)/.test(rawLine)) continue;
    const scanTarget = codeOnly ? (stripped[i] ?? '') : rawLine;
    re.lastIndex = 0;
    for (const m of scanTarget.matchAll(re)) {
      if (skipProse && !/[A-Za-z0-9_$]/.test((stripped ??= stripCodeByLine(content, ext))[i] ?? '')) continue;
      hits.push({ line: i + 1, match: m[0] });
    }
  }
  return hits;
}

export function scanNestedButton(content, precomputedDirectives) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const issues = [];
  const lines = content.split('\n');
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\/\//.test(line) || isLineIgnoredByDirective(directives, i + 1, 'nested-button')) continue;
    const opens = [...line.matchAll(/<button(?=\s|>|$)/g)].length;
    const closes = [...line.matchAll(/<\/button>/g)].length;
    const nestedRole =
      (depth > 0 && /role=["']button["']/.test(line)) ||
      (opens > 0 && /<button[^>]*>.*role=["']button["']/.test(line));
    if (depth > 0 && opens > 0) {
      issues.push({ line: i + 1, message: 'Nested <button> element detected' });
    }
    if (opens > 1 && closes === 0) {
      issues.push({ line: i + 1, message: 'Unclosed nested <button> on single line' });
    }
    if (nestedRole) {
      issues.push({ line: i + 1, message: 'Nested role="button" inside <button> detected' });
    }
    depth = Math.max(0, depth + opens - closes);
  }
  return issues;
}

export function checkTauriIpc(root, cfg) {
  return checkTauriIpcWithHelpers(root, cfg, walkSourceFiles, relPath);
}

export function detectProjectProfile(root) {
  return detectProjectProfileWithDeps(root, {
    walkSourceFiles, relPath, isSizeExemptPath, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES,
    DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS, MARKUP_EXTS,
  });
}

function measureSizeAndFunctions(root, config, rawSizeFiles, lexCache) {
  const currentMaxLines = {};
  const allLineCounts = {};
  const customLineCaps = {};
  const fnEnabled = config.functionSize?.enabled !== false;
  const complexityEnabled = Boolean(config.complexity && config.complexity.enabled !== false);
  const allFnLengths = {};
  const currentMaxFnLines = {};
  const customFnCaps = {};
  const allComplexity = {};
  const complexityMeta = {};
  const customComplexityCaps = {};
  const currentMaxComplexity = {};
  const fnsByFile = {};

  for (const file of rawSizeFiles) {
    const key = relPath(root, file);
    const content = fs.readFileSync(file, 'utf8');
    const directives = parseFileDirectives(content);
    if (directives.ignoreFile) continue;
    if (directives.maxLines) customLineCaps[key] = directives.maxLines;
    const lines = content.split('\n').length;
    allLineCounts[key] = lines;
    const effDefault = directives.maxLines ?? defaultCapForFile(key, config.fileSize);
    if (lines > effDefault) currentMaxLines[key] = lines;

    if (fnEnabled || complexityEnabled) {
      const ext = path.extname(key);
      const strippedLines = stripCodeByLine(content, ext);
      const fns = scanFunctions(content, ext, directives, strippedLines);
      lexCache?.set(key, { content, directives, strippedLines, strippedText: strippedLines.join('\n'), fns });
      fnsByFile[key] = fns;
      const fileFnCap = defaultFnCapForFile(key, config.functionSize);
      const fileCompCap = defaultComplexityCapForFile(key, config.complexity);
      for (const fn of fns) {
        const fnKey = `${key}::${fn.name}`;
        if (fnEnabled) {
          const prev = allFnLengths[fnKey] ?? 0;
          if (fn.lines > prev) {
            allFnLengths[fnKey] = fn.lines;
            if (fn.customCap) customFnCaps[fnKey] = fn.customCap;
          }
          const effFnCap = fn.customCap ?? fileFnCap;
          if (fn.lines > effFnCap) {
            currentMaxFnLines[fnKey] = Math.max(currentMaxFnLines[fnKey] ?? 0, fn.lines);
          }
        }
        if (complexityEnabled && strippedLines) {
          const comp = measureFunctionComplexity(strippedLines, fn, ext);
          const compCapOverride = getFnComplexityCap(directives, fn.startLine);
          if (comp.score >= (allComplexity[fnKey] ?? 0)) {
            allComplexity[fnKey] = comp.score;
            complexityMeta[fnKey] = comp;
            if (compCapOverride) customComplexityCaps[fnKey] = compCapOverride;
          }
          const effCompCap = compCapOverride ?? fileCompCap;
          if (comp.score > effCompCap) {
            currentMaxComplexity[fnKey] = Math.max(currentMaxComplexity[fnKey] ?? 0, comp.score);
          }
        }
      }
    }
  }

  return {
    fnsByFile, allLineCounts, customLineCaps, currentMaxLines,
    allFnLengths, customFnCaps, currentMaxFnLines,
    allComplexity, complexityMeta, customComplexityCaps, currentMaxComplexity,
  };
}

function readCachedContent(file, key, lexCache) {
  const existing = lexCache.get(key);
  if (existing) return existing.content;
  const content = fs.readFileSync(file, 'utf8');
  lexCache.set(key, { content });
  return content;
}

function measurePatternRules(root, config, ctx) {
  const { allFiles, allRoots, allExts, ignore, filterRelSet, lexCache } = ctx;
  const patternResults = [];
  for (const rule of config.patterns ?? []) {
    const ruleFiles = !rule.roots && !rule.extensions
      ? allFiles
      : walkSourceFiles(root, rule.roots ?? allRoots, rule.extensions ?? allExts, ignore, filterRelSet);
    const counts = {};
    const details = {};
    for (const file of ruleFiles) {
      const key = relPath(root, file);
      if (!fileMatchesRule(key, rule)) continue;
      const content = readCachedContent(file, key, lexCache);
      const cached = lexCache.get(key);
      const hits = scanPattern(content, rule, cached?.directives, cached?.strippedLines, path.extname(key));
      if (hits.length > 0) {
        counts[key] = hits.length;
        details[key] = hits;
      }
    }
    patternResults.push({ rule, files: ruleFiles, counts, details });
  }
  return patternResults;
}

export function measureConfig(root, config, filterRelSet = null, deadExportFilterSet = filterRelSet, measureOpts = {}) {
  const ignore = config.ignore ?? [];
  const fileSizeRoots = config.fileSize?.roots ?? config.roots ?? ['.'];
  const fileSizeExts = config.fileSize?.extensions ?? config.extensions ?? DEFAULT_SOURCE_EXTS;
  const fileSizeExclude = config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES;

  const rawSizeFiles = walkSourceFiles(root, fileSizeRoots, fileSizeExts, ignore, filterRelSet).filter(
    file => !isSizeExemptPath(relPath(root, file), fileSizeExclude)
  );

  const lexCache = new Map();
  const sizeMetrics = measureSizeAndFunctions(root, config, rawSizeFiles, lexCache);

  const allRoots = config.roots ?? ['.'];
  const allExts = config.extensions ?? DEFAULT_SOURCE_EXTS;
  const allFiles = walkSourceFiles(root, allRoots, allExts, ignore, filterRelSet);

  const nestedIssues = [];
  if (config.nestedButton) {
    for (const file of allFiles) {
      if (!MARKUP_EXTS.has(path.extname(file))) continue;
      const key = relPath(root, file);
      const content = readCachedContent(file, key, lexCache);
      const directives = lexCache.get(key)?.directives ?? parseFileDirectives(content);
      if (directives.ignoreFile) continue;
      for (const issue of scanNestedButton(content, directives)) {
        nestedIssues.push({ file: key, ...issue });
      }
    }
  }

  const patternResults = measurePatternRules(root, config, { allFiles, allRoots, allExts, ignore, filterRelSet, lexCache });

  const deadMetrics = measureDeadExportsAndShims(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, filterRelSet, deadExportFilterSet, lexCache, ...measureOpts,
  });
  const slopMetrics = measureSlopAndDuplicates(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, scanFunctions, filterRelSet,
    changedFilterSet: deadExportFilterSet, lexCache, ...measureOpts,
  });
  const testIntegrityMetrics = measureTestIntegrity(root, config, {
    walkSourceFiles, relPath, filterRelSet, changedFilterSet: deadExportFilterSet, lexCache,
  });
  const fragMetrics = measureFragmentation(root, config, rawSizeFiles, {
    walkSourceFiles, relPath, fnsByFile: sizeMetrics.fnsByFile, allLineCounts: sizeMetrics.allLineCounts, lexCache, ...measureOpts,
  });

  return {
    sizeFiles: rawSizeFiles, allScannedFiles: allFiles,
    ...sizeMetrics, ...deadMetrics, ...slopMetrics, ...testIntegrityMetrics, ...fragMetrics, nestedIssues, patternResults,
  };
}

export function initConfig(root) {
  return withConfigLock(root, () => {
    const { stackTags, config } = detectProjectProfile(root);
    const m = measureConfig(root, config);
    config.fileSize.maxLines = m.currentMaxLines;
    config.functionSize.maxLines = m.currentMaxFnLines;
    if (config.complexity) config.complexity.maxScores = m.currentMaxComplexity;
    if (config.deadExports) config.deadExports.baseline = m.currentDeadExports;
    if (config.thinShim && typeof config.thinShim === 'object') config.thinShim.baseline = m.currentThinShims;
    if (config.placeholder) config.placeholder.baseline = m.currentPlaceholders;
    if (config.testIntegrity && typeof config.testIntegrity === 'object') {
      config.testIntegrity.baseline = m.currentTestSkips;
    }
    if (config.duplicateCode && typeof config.duplicateCode === 'object') {
      config.duplicateCode.baseline = m.currentDuplicatePairs;
    }
    if (config.fragmentation && typeof config.fragmentation === 'object') {
      config.fragmentation.baseline = m.currentSignatureBloat;
    }
    for (let i = 0; i < config.patterns.length; i++) {
      config.patterns[i].budget = m.patternResults[i].counts;
    }
    const dirBudget = measureDirectiveBudget(root, m.allScannedFiles, relPath);
    if (Object.keys(dirBudget).length > 0) config.directiveBudget = dirBudget;
    const outPath = path.join(root, CONFIG_NAME);
    writeConfigAtomic(outPath, config);
    return { outPath, stackTags, config };
  });
}

function applyReconcileForProject(root, policy, options = {}) {
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw makeContractError('INVALID_ARGUMENT', 'options must be an object (use updateConfig() instead of boolean allowRaise)');
  }
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    throw makeContractError('NOT_FOUND', `${CONFIG_NAME} not found; run 'code-ratchet' first`);
  }
  const dryRun = Boolean(options.dryRun);
  const execute = () => {
    const config = readValidatedConfig(cfgPath);
    const m = measureConfig(root, config);
    const dirBudget = policy.mode === 'update' ? measureDirectiveBudget(root, m.allScannedFiles, relPath) : undefined;
    const { config: nextConfig, changes } = reconcileBudgets(config, m, policy, dirBudget);
    if (!dryRun) writeConfigAtomic(cfgPath, nextConfig);
    return { cfgPath, config: nextConfig, dryRun, changes };
  };
  return dryRun ? execute() : withConfigLock(root, execute);
}

export function tightenConfig(root, options = {}) {
  return applyReconcileForProject(root, { mode: 'tighten' }, options);
}

export function updateConfig(root, options = {}) {
  return applyReconcileForProject(root, { mode: 'update' }, options);
}

export { updateConfig as approveConfig };

export function runCheck(root, options = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return {
      enabled: false, skipped: true, ok: true, defaultMaxLines: DEFAULT_MAX_LINES,
      scannedFiles: 0, ruleCount: 0, ipcCount: 0, oversizedFiles: 0,
      errors: [], tightenHints: [], activeRules: [], summary: 'no .ratchet.json',
    };
  }
  const config = readValidatedConfig(cfgPath);
  const precomputedChanged = options.changedRelSet !== undefined ? options.changedRelSet : undefined;
  const filterRelSet = options.changedOnly
    ? (precomputedChanged !== undefined ? precomputedChanged : listGitChangedRelFiles(root))
    : null;
  const deadExportFilterSet = filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : null);
  const m = measureConfig(root, config, filterRelSet, deadExportFilterSet, {
    skipWarnings: Boolean(options.skipWarnings),
    readOnly: Boolean(options.readOnly),
  });
  const errors = [];
  const tightenHints = [];

  const changedRelSet =
    filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : listGitChangedRelFiles(root));
  const stepCtx = {
    root, boyCfg: resolveBoyScoutConfig(config.boyScout), changedRelSet, scanFunctions, headCache: new Map(),
  };

  // 1 & 2. Tiered file & function line-count watermarks
  evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints, stepCtx);

  // 2b. Cognitive complexity watermarks
  evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints, stepCtx);

  // 3. Anti-pattern ratchets
  evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints);

  // 4. Interactive nested-button check
  for (const issue of m.nestedIssues) {
    errors.push(`[nested-button] ${issue.file}:${issue.line} ${issue.message}`);
  }

  // 5. Anti-gaming guard (blocks unauthorized new escape hatches vs HEAD) & yellow-zone warnings
  if (options.antiGaming !== false) {
    errors.push(...checkAntiGaming(root, m.allScannedFiles, config, changedRelSet, relPath));
  }
  // 5b. Dead exports, thin forwarding shims, placeholders, duplicates & anti-fragmentation
  evaluateDeadExportsAndShims(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateSlopAndDuplicates(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateTestIntegrity(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateFragmentation(m, config, filterRelSet, errors, tightenHints);
  const warnings = computeYellowZoneWarnings(m, config, defaultCapForFile, defaultFnCapForFile, changedRelSet);

  // 6. Optional Tauri bidirectional IPC sync
  let ipcCount = 0;
  if (config.tauriIpc) {
    const ipc = checkTauriIpc(root, config.tauriIpc);
    ipcCount = ipc.count;
    errors.push(...ipc.errors);
  }

  // 7. Optional custom fast project checks
  runProjectExtraChecks(root, config, options, changedRelSet, errors);

  const defaultMaxLines = config.fileSize?.defaultMaxLines || DEFAULT_MAX_LINES;
  const summary = `files=${m.sizeFiles.length}, rules=${(config.patterns ?? []).length}${ipcCount ? `, ipc=${ipcCount}` : ''}`;
  return {
    enabled: true, skipped: false, ok: errors.length === 0, defaultMaxLines,
    scannedFiles: m.sizeFiles.length, ruleCount: (config.patterns ?? []).length, ipcCount,
    oversizedFiles: Object.keys(config.fileSize?.maxLines ?? {}).length,
    errors, warnings, tightenHints, activeRules: (config.patterns ?? []).map(r => r.id), summary,
  };
}

function evolveDeps() {
  return {
    CURRENT_ENGINE_GEN, DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY,
    detectProjectProfile, measureConfig, checkTauriIpc, relPath,
  };
}

export function upgradeConfig(root, options = {}) {
  return upgradeConfigWithDeps(root, options, evolveDeps());
}

export function maybeAutoEvolveRepo(dir) {
  return maybeAutoEvolveRepoWithDeps(dir, evolveDeps());
}

export function maybeAutoTightenAfterPass(dir, res, evolveState) {
  return maybeAutoTightenAfterPassWithDeps(dir, res, evolveState, tightenConfig);
}
