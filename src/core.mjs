import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { DEFAULT_MAX_COMPLEXITY, measureFunctionComplexity } from './complexity.mjs';
import { CONFIG_NAME, LOCK_NAME, readValidatedConfig, withConfigLock, writeConfigAtomic } from './config-io.mjs';
import {
  getFnComplexityCap, getFnDirectiveCap, isLineIgnoredByDirective,
  makeContractError, parseFileDirectives, parseRatchetConfig, reconcileBudgets,
} from './contracts.mjs';
import { evaluateDeadExportsAndShims, measureDeadExportsAndShims } from './dead-exports.mjs';
import { maybeAutoEvolveRepoWithDeps, maybeAutoTightenAfterPassWithDeps, upgradeConfigWithDeps } from './evolve.mjs';
import { stripCodeByLine } from './lexer.mjs';
import { detectProjectProfileWithDeps } from './profiles.mjs';
import { evaluateSlopAndDuplicates, measureSlopAndDuplicates } from './slop.mjs';
import { checkTauriIpcWithHelpers } from './tauri-ipc.mjs';
import {
  checkAntiGaming, computeYellowZoneWarnings, measureDirectiveBudget, suggestFileSplit, suggestFunctionSplit,
} from './surgery.mjs';

export {
  CONFIG_NAME, DEFAULT_MAX_COMPLEXITY, LOCK_NAME, measureFunctionComplexity,
  parseFileDirectives, parseRatchetConfig, reconcileBudgets, withConfigLock, writeConfigAtomic,
};

export const CURRENT_ENGINE_GEN = 5;
export const DEFAULT_MAX_LINES = 800;
export const DEFAULT_MAX_FN_LINES = 160;
export const DEFAULT_MAX_LINE_CHARS = 160;

// Tiered file-size caps by responsibility: tight on UI, moderate on scripts, generous on backend engines
export const DEFAULT_TIER_MAX_LINES = {
  '.tsx': 450, '.jsx': 450, '.vue': 450, '.svelte': 450,
  '.ts': 600, '.js': 600, '.mjs': 600, '.cjs': 600, '.css': 600, '.scss': 600,
  '.rs': 900, '.go': 900, '.py': 900, '.java': 900, '.kt': 900, '.kts': 900, '.scala': 900, '.cs': 900,
  '.c': 900, '.cc': 900, '.cpp': 900, '.cxx': 900, '.h': 900, '.hpp': 900,
  '.rb': 900, '.php': 900, '.swift': 900, '.dart': 900, '.ex': 900, '.exs': 900, '.zig': 900,
};

// Tests, pure DTO/contract/schema definitions, migrations, and generated code are exempt from line/function caps
export const DEFAULT_SIZE_EXCLUDES = [
  '_tests.rs', 'tests.rs', '_test.rs', '_test.go', '_test.py', '/test_', '.test.', '.spec.',
  'Test.java', 'Test.kt', '/tests/', '/Tests/', '/__tests__/',
  'dto.rs', 'dto.ts', 'dto.py', 'dto.go', 'contracts.ts', 'schema.ts', 'schema.rs', 'types.ts',
  '.d.ts', '.gen.', '.pb.', '_generated.', '/generated/', '/migrations/',
];

export const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj',
  '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'venv', '.venv', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', 'vendor', '.build', '.gradle', '.mvn',
  '.dart_tool', 'cmake-build-debug', 'cmake-build-release', 'Pods',
]);

export const DEFAULT_SOURCE_EXTS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.vue', '.svelte',
  '.rs', '.go', '.py',
  '.java', '.kt', '.kts', '.scala',
  '.cs',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
  '.rb', '.php', '.swift', '.dart', '.ex', '.exs', '.zig',
  '.css', '.scss',
];

const MARKUP_EXTS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.html']);
const BRACE_FN_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.rs', '.go', '.java', '.kt', '.cs', '.c', '.cc', '.cpp', '.cxx', '.swift', '.dart', '.php',
]);

export function isSizeExemptPath(rel, excludeList = DEFAULT_SIZE_EXCLUDES) {
  const normalized = `/${rel}`;
  return excludeList.some(ex => (ex.startsWith('/') ? normalized.includes(ex) : rel.includes(ex)));
}

export function defaultCapForFile(rel, fileSizeCfg = {}) {
  const ext = path.extname(rel);
  const tiers = fileSizeCfg.tierMaxLines ?? DEFAULT_TIER_MAX_LINES;
  if (tiers && typeof tiers[ext] === 'number') return tiers[ext];
  return fileSizeCfg.defaultMaxLines ?? DEFAULT_MAX_LINES;
}

function detectBraceFnName(trimmed) {
  let m =
    trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/) ||
    trimmed.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/) ||
    trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/) ||
    trimmed.match(/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
  if (m) return m[1];
  m = trimmed.match(
    /^(?:(?:public|private|protected|internal|static|final|override|virtual|async|suspend|inline)\s+)+(?:[\w<>[\]?,.\s]+?\s+)?([A-Za-z_]\w*)\s*\(/
  );
  if (m && !['if', 'for', 'while', 'switch', 'catch', 'match'].includes(m[1])) return m[1];
  return null;
}

export function scanFunctions(content, ext, precomputedDirectives, precomputedStripped) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const lines = content.split('\n');
  const rustTestStop = ext === '.rs' ? /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/ : null;

  if (ext === '.py') {
    const fns = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;
      if (
        isLineIgnoredByDirective(directives, lineNum, 'function-size') ||
        isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
      ) {
        continue;
      }
      const m = line.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
      if (!m) continue;
      const indent = m[1].length;
      const name = m[2];
      const customCap = getFnDirectiveCap(directives, lineNum);
      let lastCodeLine = i;
      for (let j = i + 1; j < lines.length; j++) {
        const sub = lines[j];
        const trimmed = sub.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const subIndent = sub.match(/^(\s*)/)[1].length;
        if (subIndent <= indent) break;
        lastCodeLine = j;
      }
      fns.push({ name, startLine: lineNum, lines: lastCodeLine - i + 1, customCap });
    }
    return fns;
  }

  if (!BRACE_FN_EXTS.has(ext)) return [];

  const stripped = precomputedStripped ?? stripCodeByLine(content);
  const fns = [];
  let braceDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (rustTestStop && rustTestStop.test(raw)) break;
    const cleaned = stripped[i] ?? '';
    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    const lineNum = i + 1;
    const candidateName = braceDepth <= 1 ? detectBraceFnName(trimmed) : null;

    if (
      candidateName &&
      !isLineIgnoredByDirective(directives, lineNum, 'function-size') &&
      !isLineIgnoredByDirective(directives, lineNum - 1, 'function-size')
    ) {
      let openLine = -1;
      let sigDepth = braceDepth;
      for (let k = i; k < Math.min(lines.length, i + 7); k++) {
        const seg = stripped[k] ?? '';
        if (seg.includes('{')) {
          openLine = k;
          break;
        }
        if (seg.trimEnd().endsWith(';')) break;
      }
      if (openLine !== -1) {
        let depth = sigDepth;
        let endLine = openLine;
        for (let k = openLine; k < lines.length; k++) {
          if (rustTestStop && k > openLine && rustTestStop.test(lines[k])) break;
          const seg = stripped[k] ?? '';
          for (const ch of seg) {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
          }
          if (depth <= sigDepth) {
            endLine = k;
            break;
          }
        }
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

  for (const r of roots) {
    const abs = path.resolve(root, r);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isFile()) out.push(abs);
    else visit(abs);
  }
  return [...new Set(out)].sort();
}

function fileMatchesRule(rel, rule) {
  if (rule.roots?.length) {
    const inRoot = rule.roots.some(r => {
      const clean = r.replace(/\/$/, '');
      return clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
    });
    if (!inRoot) return false;
  }
  if (rule.extensions?.length) {
    if (!rule.extensions.includes(path.extname(rel))) return false;
  }
  if (rule.exclude?.length) {
    if (rule.exclude.some(ex => rel.includes(ex))) return false;
  }
  return true;
}

export function scanPattern(content, rule, precomputedDirectives) {
  const directives = precomputedDirectives ?? parseFileDirectives(content);
  if (directives.ignoreFile) return [];
  const re = new RegExp(rule.pattern, rule.flags ?? 'g');
  const stopRe = rule.stopAtPattern ? new RegExp(rule.stopAtPattern) : null;
  const hits = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (stopRe && stopRe.test(line)) break;
    if (isLineIgnoredByDirective(directives, i + 1, rule.id)) {
      continue;
    }
    if (rule.skipCommentLines !== false && /^\s*(\/\/|#|\/\*|\*|--\s)/.test(line)) {
      continue;
    }
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) {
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
    walkSourceFiles, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES,
    DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS, MARKUP_EXTS,
  });
}

function measureSizeAndFunctions(root, config, rawSizeFiles, lexCache) {
  const currentMaxLines = {};
  const allLineCounts = {};
  const customLineCaps = {};
  const fnEnabled = config.functionSize?.enabled !== false;
  const fnDefaultCap = config.functionSize?.defaultMaxLines ?? DEFAULT_MAX_FN_LINES;
  const complexityEnabled = Boolean(config.complexity && config.complexity.enabled !== false);
  const compDefaultCap = config.complexity?.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY;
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
      const strippedLines = stripCodeByLine(content);
      const fns = scanFunctions(content, ext, directives, strippedLines);
      lexCache?.set(key, { content, directives, strippedLines, strippedText: strippedLines.join('\n'), fns });
      fnsByFile[key] = fns;
      for (const fn of fns) {
        const fnKey = `${key}::${fn.name}`;
        if (fnEnabled) {
          const prev = allFnLengths[fnKey] ?? 0;
          if (fn.lines > prev) {
            allFnLengths[fnKey] = fn.lines;
            if (fn.customCap) customFnCaps[fnKey] = fn.customCap;
          }
          const effFnCap = fn.customCap ?? fnDefaultCap;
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
          const effCompCap = compCapOverride ?? compDefaultCap;
          if (comp.score > effCompCap) {
            currentMaxComplexity[fnKey] = Math.max(currentMaxComplexity[fnKey] ?? 0, comp.score);
          }
        }
      }
    }
  }

  return {
    fnsByFile,
    allLineCounts,
    customLineCaps,
    currentMaxLines,
    allFnLengths,
    customFnCaps,
    currentMaxFnLines,
    allComplexity,
    complexityMeta,
    customComplexityCaps,
    currentMaxComplexity,
  };
}

function readCachedContent(file, key, lexCache) {
  const existing = lexCache.get(key);
  if (existing) return existing.content;
  const content = fs.readFileSync(file, 'utf8');
  lexCache.set(key, { content });
  return content;
}

function measurePatternRules(root, config, allFiles, allRoots, allExts, ignore, filterRelSet, lexCache) {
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
      const hits = scanPattern(content, rule, lexCache.get(key)?.directives);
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

  const patternResults = measurePatternRules(root, config, allFiles, allRoots, allExts, ignore, filterRelSet, lexCache);

  const deadMetrics = measureDeadExportsAndShims(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, filterRelSet, deadExportFilterSet, lexCache, ...measureOpts,
  });
  const slopMetrics = measureSlopAndDuplicates(root, config, {
    walkSourceFiles, relPath, isSizeExemptPath, scanFunctions, filterRelSet,
    changedFilterSet: deadExportFilterSet, lexCache, ...measureOpts,
  });

  return {
    sizeFiles: rawSizeFiles,
    allScannedFiles: allFiles,
    ...sizeMetrics,
    ...deadMetrics,
    ...slopMetrics,
    nestedIssues,
    patternResults,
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
    if (config.duplicateCode && typeof config.duplicateCode === 'object') {
      config.duplicateCode.baseline = m.currentDuplicatePairs;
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
    throw makeContractError(
      'INVALID_ARGUMENT',
      'options must be an object (use updateConfig() instead of boolean allowRaise)'
    );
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

function evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints) {
  if (!config.complexity || config.complexity.enabled === false) return;
  const compDefault = config.complexity.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY;
  for (const [fnKey, score] of Object.entries(m.allComplexity ?? {})) {
    const cap = m.customComplexityCaps?.[fnKey] ?? config.complexity.maxScores?.[fnKey] ?? compDefault;
    if (score > cap) {
      const meta = m.complexityMeta?.[fnKey];
      const nestInfo = meta ? ` (maxNesting=${meta.maxNesting} at L${meta.deepestLine})` : '';
      const advice =
        'flatten nesting with early returns/guard clauses; do NOT split into single-use multi-param helpers ' +
        "(or ask user for '// ratchet-max-complexity: <N>')";
      errors.push(`[complexity] ${fnKey}: score=${score}${nestInfo} > cap ${cap} — ${advice}`);
    } else if (config.complexity.maxScores?.[fnKey] && score < config.complexity.maxScores[fnKey] && !m.customComplexityCaps?.[fnKey]) {
      tightenHints.push(`complexity ${fnKey} reduced to ${score} (watermark ${config.complexity.maxScores[fnKey]})`);
    }
  }
  if (!filterRelSet) {
    for (const [fnKey, prev] of Object.entries(config.complexity.maxScores ?? {})) {
      if (!(fnKey in (m.allComplexity ?? {}))) {
        tightenHints.push(`complexity ${fnKey} removed (watermark ${prev})`);
      }
    }
  }
}

function evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints) {
  for (const { rule, files, counts, details } of m.patternResults) {
    const visitedKeys = new Set();
    for (const file of files) {
      const key = relPath(root, file);
      if (!fileMatchesRule(key, rule)) continue;
      visitedKeys.add(key);
      const current = counts[key] ?? 0;
      const allowed = rule.budget?.[key] ?? 0;
      if (current > allowed) {
        const examples = (details[key] ?? [])
          .slice(0, 6)
          .map(({ line, match }) => {
            const hint = rule.hints?.[match];
            const preview = match.length > 48 ? `${match.slice(0, 45)}... (${match.length} chars)` : match;
            return `L${line} ${preview}${hint ? ` (prefer ${hint})` : ''}`;
          })
          .join(', ');
        errors.push(`[${rule.id}] ${key}: ${current} > baseline ${allowed}\n    examples: ${examples}`);
      } else if (current < allowed) {
        tightenHints.push(`${rule.id} · ${key} reduced to ${current} (baseline ${allowed})`);
      }
    }
    if (!filterRelSet) {
      for (const [key, allowed] of Object.entries(rule.budget ?? {})) {
        if (allowed > 0 && !visitedKeys.has(key)) {
          tightenHints.push(`${rule.id} · ${key} removed (baseline ${allowed})`);
        }
      }
    }
  }
}

function shouldRunExtraCheck(extra, options, changedRelSet) {
  if (!extra?.command) return false;
  if (options.isHook && extra.onHook === false) return false;
  if (changedRelSet && extra.extensions?.length) {
    const extSet = new Set(extra.extensions);
    let matched = false;
    for (const rel of changedRelSet) {
      if (extSet.has(path.extname(rel))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function runProjectExtraChecks(root, config, options, changedRelSet, errors) {
  if (options.skipExtraChecks) return;
  for (const extra of config.extraChecks ?? []) {
    if (!shouldRunExtraCheck(extra, options, changedRelSet)) continue;
    try {
      execSync(extra.command, { cwd: root, stdio: 'pipe', timeout: (extra.timeoutSec ?? 10) * 1000 });
    } catch (err) {
      const out = `${err.stdout?.toString?.() ?? ''}\n${err.stderr?.toString?.() ?? ''}`.trim().slice(0, 600);
      errors.push(`[extra:${extra.name ?? extra.command}] failed\n    ${out || err.message}`);
    }
  }
}

function evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints) {
  for (const [file, lines] of Object.entries(m.allLineCounts)) {
    const tierCap = defaultCapForFile(file, config.fileSize);
    const cap = m.customLineCaps?.[file] ?? config.fileSize?.maxLines?.[file] ?? tierCap;
    if (lines > cap) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      const hint = suggestFileSplit(file, content, path.extname(file), m.fnsByFile?.[file], cap);
      const advice =
        'extract only cohesive modules with narrow interfaces; do NOT create fragment helpers/part2 files — ' +
        "ask user for '// ratchet-max-lines: <N>' if genuinely cohesive";
      errors.push(`[file-size] ${file}: ${lines} lines > cap ${cap} lines (${advice})${hint ? `\n    ${hint}` : ''}`);
    } else if (config.fileSize?.maxLines?.[file] && lines < config.fileSize.maxLines[file] && !m.customLineCaps?.[file]) {
      tightenHints.push(`${file} reduced to ${lines} lines (watermark ${config.fileSize.maxLines[file]})`);
    }
  }
  if (!filterRelSet) {
    for (const [file, prev] of Object.entries(config.fileSize?.maxLines ?? {})) {
      if (!(file in m.allLineCounts)) tightenHints.push(`${file} removed or exempt (watermark ${prev})`);
    }
  }

  if (config.functionSize && config.functionSize.enabled !== false) {
    const fnDefault = config.functionSize.defaultMaxLines ?? DEFAULT_MAX_FN_LINES;
    for (const [fnKey, lines] of Object.entries(m.allFnLengths)) {
      const cap = m.customFnCaps?.[fnKey] ?? config.functionSize.maxLines?.[fnKey] ?? fnDefault;
      if (lines > cap) {
        const [relFile, fnName] = fnKey.split('::');
        const content = fs.readFileSync(path.join(root, relFile), 'utf8');
        const fnObj = (m.fnsByFile?.[relFile] ?? []).find(f => f.name === fnName && f.lines === lines);
        const fnHint = suggestFunctionSplit(content, fnObj);
        const advice =
          'split only meaningful sub-steps; do NOT create single-use multi-param helpers — ' +
          "ask user for '// ratchet-max-fn-lines: <N>' if cohesive";
        errors.push(`[function-size] ${fnKey}: ${lines} lines > cap ${cap} lines (${advice})${fnHint ? `\n    ${fnHint}` : ''}`);
      } else if (config.functionSize.maxLines?.[fnKey] && lines < config.functionSize.maxLines[fnKey] && !m.customFnCaps?.[fnKey]) {
        tightenHints.push(`fn ${fnKey} reduced to ${lines} lines (watermark ${config.functionSize.maxLines[fnKey]})`);
      }
    }
    if (!filterRelSet) {
      for (const [fnKey, prev] of Object.entries(config.functionSize.maxLines ?? {})) {
        if (!(fnKey in m.allFnLengths)) tightenHints.push(`fn ${fnKey} removed (watermark ${prev})`);
      }
    }
  }
}

export function runCheck(root, options = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return {
      enabled: false,
      skipped: true,
      ok: true,
      defaultMaxLines: DEFAULT_MAX_LINES,
      scannedFiles: 0,
      ruleCount: 0,
      ipcCount: 0,
      oversizedFiles: 0,
      errors: [],
      tightenHints: [],
      activeRules: [],
      summary: 'no .ratchet.json',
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

  // 1 & 2. Tiered file & function line-count watermarks
  evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints);

  // 2b. Cognitive complexity watermarks
  evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints);

  // 3. Anti-pattern ratchets
  evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints);

  // 4. Interactive nested-button check
  for (const issue of m.nestedIssues) {
    errors.push(`[nested-button] ${issue.file}:${issue.line} ${issue.message}`);
  }

  // 5. Anti-gaming guard (blocks unauthorized new escape hatches vs HEAD) & yellow-zone warnings
  const changedRelSet =
    filterRelSet ?? (precomputedChanged !== undefined ? precomputedChanged : listGitChangedRelFiles(root));
  if (options.antiGaming !== false) {
    errors.push(...checkAntiGaming(root, m.allScannedFiles, config, changedRelSet, relPath));
  }
  // 5b. Dead exports, thin forwarding shims, placeholders & duplicate code
  evaluateDeadExportsAndShims(m, config, deadExportFilterSet, errors, tightenHints);
  evaluateSlopAndDuplicates(m, config, deadExportFilterSet, errors, tightenHints);
  const warnings = computeYellowZoneWarnings(m, config, defaultCapForFile, DEFAULT_MAX_FN_LINES, changedRelSet);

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
