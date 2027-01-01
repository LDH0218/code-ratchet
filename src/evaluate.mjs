import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  SMALL_ZERO_DELTA_MAX_LINES, SMALL_ZERO_DELTA_MAX_RATIO,
  computeStepDownRequirement, getFnTouchEntry, getHeadFnMetric, getHeadRatchetConfig,
  getTouchedFnMapForFile, isBoyScoutExcluded,
} from './guards/boy-scout.mjs';
import { defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile, matchesPathPattern } from './rules.mjs';
import { hasExplicitCodeRatchetHome, isEphemeralTmpRepo, resolveCodeRatchetHomeDir } from './env-paths.mjs';
import { suggestFileSplit, suggestFunctionSplit } from './surgery.mjs';

const TRUSTED_CHECKS_FILENAME = 'trusted-checks.json';
const TRUSTED_CHECKS_VERSION = 1;
const SVG_LONG_LINE_RE = /<svg\b|<path\b|\bd\s*=\s*["']\s*[Mm]\s*[-+.\d]|\bpoints\s*=\s*["']\s*[-+.\d]/;
const SVG_LONG_LINE_FIX =
  'break long SVG <path d="..."> attributes across lines or move static SVG/path data to external .svg / JSON in assets/ or data/';

function resolveRepoRealpath(root) {
  const abs = path.resolve(root);
  try {
    return (fs.realpathSync.native ?? fs.realpathSync)(abs);
  } catch {
    return abs;
  }
}

function hashCheckCommand(command) {
  return crypto.createHash('sha256').update(String(command)).digest('hex');
}

function resolveTrustedChecksPath(homeDir) {
  return path.join(resolveCodeRatchetHomeDir(homeDir), TRUSTED_CHECKS_FILENAME);
}

function readTrustedChecksStore(storePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (parsed?.v === TRUSTED_CHECKS_VERSION && parsed.repos && typeof parsed.repos === 'object') {
      return parsed;
    }
  } catch {
    /* missing or malformed trust store fails closed (untrusted) */
  }
  return { v: TRUSTED_CHECKS_VERSION, repos: {} };
}

export function isExtraCheckTrusted(root, command, options = {}) {
  if (!command) return false;
  const storePath = resolveTrustedChecksPath(options.homeDir);
  const store = readTrustedChecksStore(storePath);
  const repoKey = resolveRepoRealpath(root);
  const cmdHash = hashCheckCommand(command);
  return Boolean(store.repos?.[repoKey]?.[cmdHash]);
}

export function trustExtraCheck(root, command, options = {}) {
  if (!command) return null;
  if (!hasExplicitCodeRatchetHome(options.homeDir) && isEphemeralTmpRepo(root)) return null;
  const storePath = resolveTrustedChecksPath(options.homeDir);
  const store = readTrustedChecksStore(storePath);
  const repoKey = resolveRepoRealpath(root);
  const cmdHash = hashCheckCommand(command);
  if (!store.repos[repoKey] || typeof store.repos[repoKey] !== 'object') {
    store.repos[repoKey] = {};
  }
  store.repos[repoKey][cmdHash] = { command: String(command), trustedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, storePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
  return storePath;
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function relPosix(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

export function fileMatchesRule(rel, rule) {
  if (rule.roots?.length) {
    const inRoot = rule.roots.some(r => {
      const clean = r.replace(/^\.\//, '').replace(/\/$/, '');
      return clean === '' || clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
    });
    if (!inRoot) return false;
  }
  if (rule.extensions?.length && !rule.extensions.includes(path.extname(rel))) return false;
  if (rule.exclude?.length && rule.exclude.some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

function checkLegacyFnStepDown(item, stepCtx) {
  const { root, boyCfg, changedRelSet, scanFunctions, headCache, baseRef = 'HEAD' } = stepCtx;
  if (!boyCfg?.enabled || isBoyScoutExcluded(item.relFile, boyCfg)) return null;
  if (!changedRelSet?.has(item.relFile) || !item.watermark || item.customCap) return null;
  if (!scanFunctions || !headCache) return null;
  const touchedMap = getTouchedFnMapForFile(root, item.relFile, scanFunctions, null, item.fnsInFile, headCache, baseRef);
  if (!touchedMap) return null;
  const entry = getFnTouchEntry(touchedMap, item.fnObj, item.fnName);
  if (!entry?.touched) return null;
  const headCfg = getHeadRatchetConfig(root, headCache, baseRef);
  const headWatermark = item.metricKind === 'complexity'
    ? headCfg?.complexity?.maxScores?.[item.fnKey]
    : headCfg?.functionSize?.maxLines?.[item.fnKey];
  const headMetric = getHeadFnMetric(touchedMap, entry, item.metricKind);
  const refBaseline = headWatermark !== undefined ? headWatermark : (headMetric ?? 0);
  const baselineCap = Math.max(item.watermark, refBaseline);
  const req = computeStepDownRequirement({
    metric: item.metric,
    defaultCap: item.defaultCap,
    baselineCap,
    stepDown: item.stepDown,
    customCap: item.customCap,
    touched: true,
  });
  if (!req) return null;
  const changedLines = entry.changedLines ?? Infinity;
  const bodyLines = entry.oldBodyLines || item.fnObj?.lines || 1;
  const isZeroDelta = item.metric <= baselineCap && (headMetric === null || item.metric <= headMetric);
  const isSmallEdit = changedLines <= SMALL_ZERO_DELTA_MAX_LINES && changedLines < bodyLines * SMALL_ZERO_DELTA_MAX_RATIO;
  return isZeroDelta && isSmallEdit ? { ...req, downgrade: true, changedLines, bodyLines } : req;
}

export function evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints, stepCtx = {}) {
  if (!config.complexity || config.complexity.enabled === false) return;
  const stepDown = stepCtx.boyCfg?.stepDownComplexity ?? 2;
  for (const [fnKey, score] of Object.entries(m.allComplexity ?? {})) {
    const [relFile, fnName] = fnKey.split('::');
    const compDefault = defaultComplexityCapForFile(relFile, config.complexity);
    const watermark = config.complexity.maxScores?.[fnKey];
    const customCap = m.customComplexityCaps?.[fnKey];
    const cap = customCap ?? watermark ?? compDefault;
    if (score > cap) {
      const meta = m.complexityMeta?.[fnKey];
      const nestInfo = meta ? ` (maxNesting=${meta.maxNesting} at L${meta.deepestLine})` : '';
      const advice =
        'flatten nesting with early returns/guard clauses; do NOT split into single-use multi-param helpers ' +
        "(or ask user for '// ratchet-max-complexity: <N>')";
      errors.push(`[complexity] ${fnKey}: score=${score}${nestInfo} > cap ${cap} — ${advice}`);
      continue;
    }
    const fnsInFile = m.fnsByFile?.[relFile];
    const fnObj = (fnsInFile ?? []).find(f => f.name === fnName);
    const req = checkLegacyFnStepDown(
      { relFile, fnName, fnKey, fnObj, metricKind: 'complexity', metric: score, defaultCap: compDefault, watermark, customCap, stepDown, fnsInFile },
      stepCtx
    );
    if (req?.downgrade) {
      (m.boyScoutWarnings ??= []).push(
        `[yellow-zone] [boy-scout:complexity] ${fnKey}: zero-delta small edit (${req.changedLines}L/${req.bodyLines}L changed, ` +
          `score=${score} <= watermark ${watermark}) — deferred step-down; flatten nesting on larger edits`
      );
    } else if (req) {
      errors.push(
        `[boy-scout:complexity] ${fnKey}: modified legacy complex fn (score=${score} > step-down cap ${req.requiredCap}, ` +
          `default ${compDefault}, watermark ${watermark}) — flatten nesting by >=${req.minShrink} pts while editing here`
      );
      continue;
    }
    if (watermark && score < watermark && !customCap) {
      tightenHints.push(`complexity ${fnKey} reduced to ${score} (watermark ${watermark})`);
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

function formatPatternExamples(hits, ruleHints) {
  return (hits ?? [])
    .slice(0, 6)
    .map(({ line, match }) => {
      const hint = ruleHints?.[match];
      const preview = match.length > 48 ? `${match.slice(0, 45)}... (${match.length} chars)` : match;
      return `L${line} ${preview}${hint ? ` (prefer ${hint})` : ''}`;
    })
    .join(', ');
}

function evaluatePatternEntry(root, entry, filterRelSet, errors, tightenHints) {
  const { rule, files, counts, details } = entry;
  const visitedKeys = new Set();
  for (const file of files) {
    const key = relPosix(root, file);
    if (!fileMatchesRule(key, rule)) continue;
    visitedKeys.add(key);
    const current = counts[key] ?? 0;
    const allowed = rule.budget?.[key] ?? 0;
    if (current > allowed) {
      const hasSvgLongLine =
        !rule.message && rule.id === 'long-line' && (details[key] ?? []).some(h => SVG_LONG_LINE_RE.test(h.match));
      const fixSuffix = rule.message ? ` — ${rule.message}` : (hasSvgLongLine ? ` — ${SVG_LONG_LINE_FIX}` : '');
      errors.push(
        `[${rule.id}] ${key}: ${current} > baseline ${allowed}${fixSuffix}\n    examples: ${formatPatternExamples(details[key], rule.hints)}`
      );
    } else if (current < allowed) {
      tightenHints.push(`${rule.id} · ${key} reduced to ${current} (baseline ${allowed})`);
    }
  }
  if (filterRelSet) return;
  for (const [key, allowed] of Object.entries(rule.budget ?? {})) {
    if (allowed > 0 && !visitedKeys.has(key)) {
      tightenHints.push(`${rule.id} · ${key} removed (baseline ${allowed})`);
    }
  }
}

export function evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints) {
  for (const entry of m.patternResults) {
    evaluatePatternEntry(root, entry, filterRelSet, errors, tightenHints);
  }
}

function shouldRunExtraCheck(root, extra, options, changedRelSet, warnings) {
  if (!extra?.command) return false;
  if (options.skipExternalBins || options.skipExtraChecks === true || options.readOnly === true) return false;
  if (options.isHook && !options.isCommitGate && !options.isPreEdit) return false;
  if (options.isHook && extra.onHook === false) return false;
  if (options.isCommitGate && extra.onCommit === false) return false;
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
  if (options.isHook && options.trustExtraChecks !== true) {
    if (!isExtraCheckTrusted(root, extra.command, options)) {
      if (Array.isArray(warnings)) {
        warnings.push(
          `[extra:${extra.name ?? extra.command}] skipped untrusted extraCheck in hook mode — ` +
            'run interactive CLI or trust check to enable'
        );
      }
      return false;
    }
  }
  return true;
}

export function runProjectExtraChecks(root, config, options, changedRelSet, errors, warnings = []) {
  for (const extra of config.extraChecks ?? []) {
    if (!shouldRunExtraCheck(root, extra, options, changedRelSet, warnings)) continue;
    if (options.persistExtraCheckTrust === true) {
      trustExtraCheck(root, extra.command, options);
    }
    try {
      execSync(extra.command, { cwd: root, stdio: 'pipe', timeout: (extra.timeoutSec ?? 10) * 1000 });
    } catch (err) {
      const out = `${err.stdout?.toString?.() ?? ''}\n${err.stderr?.toString?.() ?? ''}`.trim().slice(0, 600);
      errors.push(`[extra:${extra.name ?? extra.command}] failed\n    ${out || err.message}`);
    }
  }
}

function evaluateFunctionSizeBudgets(root, m, config, filterRelSet, errors, tightenHints, stepCtx) {
  if (!config.functionSize || config.functionSize.enabled === false) return;
  const stepDown = stepCtx.boyCfg?.stepDownLines ?? 10;
  for (const [fnKey, lines] of Object.entries(m.allFnLengths)) {
    const [relFile, fnName] = fnKey.split('::');
    const fnDefault = defaultFnCapForFile(relFile, config.functionSize);
    const watermark = config.functionSize.maxLines?.[fnKey];
    const customCap = m.customFnCaps?.[fnKey];
    const cap = customCap ?? watermark ?? fnDefault;
    if (lines > cap) {
      const content = readTextSafe(path.join(root, relFile));
      const fnObj = (m.fnsByFile?.[relFile] ?? []).find(f => f.name === fnName && f.lines === lines);
      const fnHint = content !== null ? suggestFunctionSplit(content, fnObj) : null;
      const advice =
        'split only meaningful sub-steps; do NOT create single-use multi-param helpers — ' +
        "ask user for '// ratchet-max-fn-lines: <N>' if cohesive";
      errors.push(`[function-size] ${fnKey}: ${lines} lines > cap ${cap} lines (${advice})${fnHint ? `\n    ${fnHint}` : ''}`);
      continue;
    }
    const fnsInFile = m.fnsByFile?.[relFile];
    const fnObj = (fnsInFile ?? []).find(f => f.name === fnName && f.lines === lines);
    const req = checkLegacyFnStepDown(
      { relFile, fnName, fnKey, fnObj, metricKind: 'lines', metric: lines, defaultCap: fnDefault, watermark, customCap, stepDown, fnsInFile },
      stepCtx
    );
    if (req?.downgrade) {
      (m.boyScoutWarnings ??= []).push(
        `[yellow-zone] [boy-scout:function-size] ${fnKey}: zero-delta small edit (${req.changedLines}L/${req.bodyLines}L changed, ` +
          `${lines}L <= watermark ${watermark}L) — deferred step-down; extract a phase on larger edits`
      );
    } else if (req) {
      const content = readTextSafe(path.join(root, relFile));
      const fnObj = (m.fnsByFile?.[relFile] ?? []).find(f => f.name === fnName && f.lines === lines);
      const fnHint = content !== null ? suggestFunctionSplit(content, fnObj) : null;
      errors.push(
        `[boy-scout:function-size] ${fnKey}: modified legacy oversized fn (${lines}L > step-down cap ${req.requiredCap}L, ` +
          `default ${fnDefault}L, watermark ${watermark}L) — shrink by >=${req.minShrink}L while editing here${fnHint ? `\n    ${fnHint}` : ''}`
      );
      continue;
    }
    if (watermark && lines < watermark && !customCap) {
      tightenHints.push(`fn ${fnKey} reduced to ${lines} lines (watermark ${watermark})`);
    }
  }
  if (!filterRelSet) {
    for (const [fnKey, prev] of Object.entries(config.functionSize.maxLines ?? {})) {
      if (!(fnKey in m.allFnLengths)) tightenHints.push(`fn ${fnKey} removed (watermark ${prev})`);
    }
  }
}

export function evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints, stepCtx = {}) {
  for (const [file, lines] of Object.entries(m.allLineCounts)) {
    const tierCap = defaultCapForFile(file, config.fileSize);
    const cap = m.customLineCaps?.[file] ?? config.fileSize?.maxLines?.[file] ?? tierCap;
    if (lines > cap) {
      const content = readTextSafe(path.join(root, file));
      const hint = content !== null ? suggestFileSplit(file, content, path.extname(file), m.fnsByFile?.[file], cap) : null;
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
  evaluateFunctionSizeBudgets(root, m, config, filterRelSet, errors, tightenHints, stepCtx);
}
