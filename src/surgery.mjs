import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG_NAME } from './config-io.mjs';
import { classifyRatchetConfigEdit } from './config-diff.mjs';
import { resolveGitDir } from './env-paths.mjs';
import { isBoyScoutExcluded, resolveBoyScoutConfig } from './guards/boy-scout.mjs';
import { parseFileDirectives, parseToolSuppressions } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './guards/doc-sync.mjs';
import { formatDeadExportAndShimWarnings } from './guards/dead-exports.mjs';
import { formatFragmentationWarnings } from './guards/fragmentation.mjs';
import { formatHardcodingWarnings } from './guards/hardcoding.mjs';
import { classifyToolchainConfigEdit, isToolchainConfigFile } from './guards/toolchain-config.mjs';
import { stripCodeByLine } from './lexer.mjs';
import { DEFAULT_COMMIT_MAX_LINES } from './profiles.mjs';
import { isIgnoredRelPath } from './repo-walk.mjs';
import {
  CURRENT_ENGINE_GEN,
  DEFAULT_MAX_COMPLEXITY,
  DEFAULT_MAX_FN_LINES,
  DEFAULT_MAX_LINES,
  DEFAULT_SIZE_EXCLUDES,
  DEFAULT_TIER_MAX_COMPLEXITY,
  DEFAULT_TIER_MAX_FN_LINES,
  DEFAULT_TIER_MAX_LINES,
  defaultComplexityCapForFile,
  isTestFilePath,
} from './rules.mjs';
import { formatDuplicateWarnings } from './guards/slop.mjs';
import { formatTestIntegrityWarnings } from './guards/test-integrity.mjs';

const JS_STOPWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return',
  'function', 'const', 'let', 'var', 'class', 'new', 'try', 'catch', 'finally', 'throw',
  'async', 'await', 'import', 'export', 'from', 'default', 'typeof', 'instanceof', 'in',
  'of', 'true', 'false', 'null', 'undefined', 'this', 'super', 'void', 'delete', 'yield',
  'pub', 'fn', 'mod', 'use', 'impl', 'struct', 'enum', 'match', 'mut', 'ref', 'self',
  'func', 'package', 'defer', 'go', 'chan', 'select', 'def', 'elif', 'except', 'None',
  'True', 'False', 'String', 'Number', 'Boolean', 'Object', 'Array', 'Map', 'Set', 'Promise',
  'Error', 'JSON', 'Math', 'Date', 'RegExp', 'Buffer', 'console', 'process', 'fs', 'path',
]);


function extractDirectives(content, ext = '') {
  const d = parseFileDirectives(content, ext);
  return {
    ignoreFile: d.ignoreFile,
    maxLines: d.maxLines,
    maxFnLines: d.maxFnLines.map(item => item.value),
    maxComplexity: d.maxComplexity.map(item => item.value),
    inlineIgnores: d.inlineIgnores,
    total: d.total,
  };
}

const MAX_DIRECTIVE_FILE_BYTES = 2 * 1024 * 1024;

function readTextWithinLimit(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_DIRECTIVE_FILE_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function measureDirectiveBudget(root, files, relPathFn) {
  const budget = {};
  for (const file of files) {
    const content = readTextWithinLimit(file);
    if (content === null) continue;
    const rel = relPathFn(root, file);
    const ext = path.extname(file);
    const d = extractDirectives(content, ext);
    const sup = parseToolSuppressions(content, ext, { isTest: isTestFilePath(rel) });
    if (d.total > 0 || sup.count > 0) {
      budget[rel] = {
        ignoreFile: d.ignoreFile || undefined,
        maxLines: d.maxLines ?? undefined,
        maxFnCap: d.maxFnLines.length > 0 ? Math.max(...d.maxFnLines) : undefined,
        fnCount: d.maxFnLines.length || undefined,
        maxComplexityCap: d.maxComplexity.length > 0 ? Math.max(...d.maxComplexity) : undefined,
        complexityCount: d.maxComplexity.length || undefined,
        inlineIgnores: d.inlineIgnores || undefined,
        toolSuppressions: sup.count || undefined,
        toolSuppressionsFileWide: sup.fileWide || undefined,
      };
    }
  }
  return budget;
}

const APPROVED_MARKER_NAME = 'code-ratchet-approved.json';
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const APPROVED_BASELINE_SECTIONS = [
  'deadExports', 'thinShim', 'placeholder', 'testIntegrity', 'duplicateCode',
  'fragmentation', 'hardcoding', 'syncIo', 'noUndef', 'docSync', 'boundaries', 'layout',
];
const isPlainObj = val => val !== null && typeof val === 'object' && !Array.isArray(val);
const isAntiGamingOff = cfg => cfg?.antiGaming === false || cfg?.antiGaming?.enabled === false;

function normalizeBaseRef(optionsOrBaseRef) {
  if (typeof optionsOrBaseRef === 'string') return optionsOrBaseRef.trim() || 'HEAD';
  const raw = optionsOrBaseRef?.baseRef;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'HEAD';
}

function readGitRefFile(root, baseRef, rel) {
  if (!baseRef || baseRef.startsWith('-')) return null;
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', 'show', `${baseRef}:${rel}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
  } catch {
    return null;
  }
}

function readGitHeadSha(root) {
  try {
    const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return GIT_SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function hasGitRef(root, baseRef) {
  if (!baseRef || baseRef.startsWith('-') || !fs.existsSync(path.join(root, '.git'))) return false;
  try {
    execFileSync('git', ['rev-parse', '--verify', baseRef], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

function writeFileAtomicPrivate(targetPath, content) {
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, targetPath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}

export function removeApprovedMarker(root) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return;
  try {
    fs.rmSync(path.join(gitDir, APPROVED_MARKER_NAME), { force: true });
  } catch {
    /* ignore non-writable .git dir */
  }
}

export function recordApprovedConfig(root, config) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return;
  const baseHead = readGitHeadSha(root);
  if (!baseHead) return;
  try {
    const payload = JSON.stringify({
      v: 1,
      baseHead,
      approvedRaw: `${JSON.stringify(config, null, 2)}\n`,
      approvedAt: new Date().toISOString(),
    });
    writeFileAtomicPrivate(path.join(gitDir, APPROVED_MARKER_NAME), payload);
  } catch {
    /* ignore non-writable .git dir */
  }
}

export function syncApprovedConfigOnTighten(root, config) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return;
  const markerPath = path.join(gitDir, APPROVED_MARKER_NAME);
  if (!fs.existsSync(markerPath)) return;
  const baseHead = readGitHeadSha(root);
  const headRaw = baseHead ? readGitRefFile(root, 'HEAD', CONFIG_NAME) : null;
  if (!baseHead || headRaw === null) {
    removeApprovedMarker(root);
    return;
  }
  const nextRaw = `${JSON.stringify(config, null, 2)}\n`;
  if (classifyRatchetConfigEdit(headRaw, nextRaw).allow) {
    removeApprovedMarker(root);
    return;
  }
  recordApprovedConfig(root, config);
}

export function syncApprovedConfigOnAutoUpgrade(root, preUpgradeRaw, nextConfig) {
  const baseHead = readGitHeadSha(root);
  const headRaw = baseHead ? readGitRefFile(root, 'HEAD', CONFIG_NAME) : null;
  if (!baseHead || headRaw === null) return;
  const approvedRaw = readApprovedRatchetRaw(root, 'HEAD');
  const effectiveOldRaw = mergeApprovedBaselinesOntoHead(headRaw, approvedRaw);
  // Never launder pre-existing unapproved relaxations (including lowered engineGen or raised baselines).
  if (!classifyRatchetConfigEdit(effectiveOldRaw, preUpgradeRaw).allow) return;
  const nextRaw = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (classifyRatchetConfigEdit(effectiveOldRaw, nextRaw).allow) return;
  recordApprovedConfig(root, nextConfig);
}

const BOOL_ENABLED_BASELINE_SECTIONS = new Set(['placeholder', 'testIntegrity']);
const TRUE_WARN_BASELINE_SECTIONS = new Set(['thinShim', 'duplicateCode']);

function ensurePlainBaselineSection(merged, key) {
  const cur = merged[key];
  if (isPlainObj(cur)) return cur;
  if (cur === true) {
    merged[key] = BOOL_ENABLED_BASELINE_SECTIONS.has(key)
      ? { enabled: true }
      : { mode: TRUE_WARN_BASELINE_SECTIONS.has(key) ? 'warn' : 'error' };
    return merged[key];
  }
  if (typeof cur === 'string' && cur !== 'off') {
    merged[key] = key === 'boundaries' ? { mode: cur, noCycles: true } : { mode: cur };
    return merged[key];
  }
  return null;
}

function copyApprovedBaselines(merged, approvedCfg) {
  if (isPlainObj(approvedCfg.fileSize?.maxLines)) {
    if (isPlainObj(merged.fileSize)) {
      merged.fileSize.maxLines = approvedCfg.fileSize.maxLines;
    } else if (merged.fileSize === undefined) {
      merged.fileSize = {
        tierMaxLines: structuredClone(DEFAULT_TIER_MAX_LINES),
        exclude: [...DEFAULT_SIZE_EXCLUDES],
        ...(Array.isArray(merged.roots) ? { roots: [...merged.roots] } : {}),
        ...(Array.isArray(merged.extensions) ? { extensions: [...merged.extensions] } : {}),
        maxLines: approvedCfg.fileSize.maxLines,
      };
    }
  }
  if (isPlainObj(approvedCfg.functionSize?.maxLines)) {
    if (isPlainObj(merged.functionSize)) {
      merged.functionSize.maxLines = approvedCfg.functionSize.maxLines;
    } else if (merged.functionSize === undefined) {
      merged.functionSize = {
        enabled: true,
        tierMaxLines: structuredClone(DEFAULT_TIER_MAX_FN_LINES),
        maxLines: approvedCfg.functionSize.maxLines,
      };
    }
  }
  if (isPlainObj(merged.complexity) && isPlainObj(approvedCfg.complexity?.maxScores)) {
    merged.complexity.maxScores = approvedCfg.complexity.maxScores;
  }
  if (Array.isArray(merged.patterns) && Array.isArray(approvedCfg.patterns)) {
    const approvedById = new Map(
      approvedCfg.patterns.filter(r => isPlainObj(r) && typeof r.id === 'string').map(r => [r.id, r])
    );
    for (const rule of merged.patterns) {
      if (!isPlainObj(rule) || typeof rule.id !== 'string') continue;
      const hit = approvedById.get(rule.id);
      if (hit && isPlainObj(hit.budget)) rule.budget = hit.budget;
    }
  }
  for (const key of APPROVED_BASELINE_SECTIONS) {
    if (!isPlainObj(approvedCfg[key]) || !Object.hasOwn(approvedCfg[key], 'baseline')) continue;
    const targetSec = ensurePlainBaselineSection(merged, key);
    if (targetSec) targetSec.baseline = approvedCfg[key].baseline;
  }
  if (isPlainObj(approvedCfg.directiveBudget)) merged.directiveBudget = approvedCfg.directiveBudget;
  else delete merged.directiveBudget;
}

function copyOfficialCap(mergedSec, approvedSec, capKey, officialVal, zeroDisables = false) {
  if (!isPlainObj(mergedSec) || !isPlainObj(approvedSec)) return;
  if (approvedSec[capKey] !== officialVal) return;
  const oldVal = mergedSec[capKey];
  if (zeroDisables && oldVal === 0) return;
  if (oldVal === undefined || (typeof oldVal === 'number' && oldVal < officialVal)) {
    mergedSec[capKey] = officialVal;
  }
}

function copyOfficialTierCaps(mergedSec, approvedSec, tierKey, officialTiers) {
  if (!isPlainObj(mergedSec) || !isPlainObj(approvedSec?.[tierKey])) return;
  const target = isPlainObj(mergedSec[tierKey]) ? structuredClone(mergedSec[tierKey]) : {};
  let mutated = false;
  for (const [ext, val] of Object.entries(approvedSec[tierKey])) {
    if (!Object.hasOwn(officialTiers, ext) || val !== officialTiers[ext]) continue;
    const oldVal = target[ext];
    if (oldVal === undefined || (typeof oldVal === 'number' && oldVal < val)) {
      target[ext] = val;
      mutated = true;
    }
  }
  if (mutated) mergedSec[tierKey] = target;
}

function copyApprovedOfficialDefaultCaps(merged, approvedCfg) {
  const oldGen = merged.engineGen ?? 1;
  const newGen = approvedCfg.engineGen ?? 1;
  if (
    !Number.isInteger(oldGen) ||
    !Number.isInteger(newGen) ||
    oldGen >= CURRENT_ENGINE_GEN ||
    newGen !== CURRENT_ENGINE_GEN
  ) {
    return;
  }
  copyOfficialCap(merged.fileSize, approvedCfg.fileSize, 'defaultMaxLines', DEFAULT_MAX_LINES);
  copyOfficialTierCaps(merged.fileSize, approvedCfg.fileSize, 'tierMaxLines', DEFAULT_TIER_MAX_LINES);
  copyOfficialCap(merged.functionSize, approvedCfg.functionSize, 'defaultMaxLines', DEFAULT_MAX_FN_LINES);
  copyOfficialTierCaps(merged.functionSize, approvedCfg.functionSize, 'tierMaxLines', DEFAULT_TIER_MAX_FN_LINES);
  copyOfficialCap(merged.complexity, approvedCfg.complexity, 'defaultMaxScore', DEFAULT_MAX_COMPLEXITY);
  copyOfficialTierCaps(merged.complexity, approvedCfg.complexity, 'tierMaxScores', DEFAULT_TIER_MAX_COMPLEXITY);
  copyOfficialCap(merged.commit, approvedCfg.commit, 'maxLines', DEFAULT_COMMIT_MAX_LINES);
  copyOfficialCap(merged.docSync, approvedCfg.docSync, 'maxAgentDocLines', DEFAULT_MAX_AGENT_DOC_LINES, true);
}

function mergeApprovedBaselinesOntoHead(headRaw, approvedRaw) {
  if (!approvedRaw) return headRaw;
  try {
    const headCfg = JSON.parse(headRaw);
    const approvedCfg = JSON.parse(approvedRaw);
    if (!isPlainObj(headCfg) || !isPlainObj(approvedCfg)) return headRaw;
    const merged = structuredClone(headCfg);
    copyApprovedBaselines(merged, approvedCfg);
    copyApprovedOfficialDefaultCaps(merged, approvedCfg);
    return JSON.stringify(merged);
  } catch {
    return headRaw;
  }
}

function isRatchetConfigUntouchedSince(root, baseHead) {
  if (!GIT_SHA_RE.test(baseHead)) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', baseHead, 'HEAD'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 2000,
    });
    const touched = execFileSync(
      'git',
      ['log', '--format=%H', '-n', '1', `${baseHead}..HEAD`, '--', CONFIG_NAME],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }
    ).trim();
    return touched.length === 0;
  } catch {
    return false;
  }
}

function readApprovedRatchetRaw(root, baseRef) {
  if (baseRef !== 'HEAD') return null;
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const markerPath = path.join(gitDir, APPROVED_MARKER_NAME);
  try {
    const lst = fs.lstatSync(markerPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_DIRECTIVE_FILE_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (data?.v !== 1 || typeof data.approvedRaw !== 'string' || typeof data.baseHead !== 'string') return null;
    const headSha = readGitHeadSha(root);
    if (!headSha) return null;
    if (headSha === data.baseHead) return data.approvedRaw;
    return isRatchetConfigUntouchedSince(root, data.baseHead) ? data.approvedRaw : null;
  } catch {
    return null;
  }
}

function isIgnoredToolchainFixture(rel, ignorePaths) {
  if (!rel.includes('/')) return false;
  return Array.isArray(ignorePaths) && ignorePaths.length > 0 && isIgnoredRelPath(rel, ignorePaths);
}

function listChangedToolchainConfigsFromGit(root, baseRef, ignorePaths) {
  if (!baseRef || baseRef.startsWith('-')) return [];
  try {
    const out = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', '-z', baseRef],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }
    );
    return out
      .split('\0')
      .filter(rel => rel && isToolchainConfigFile(rel) && !isIgnoredToolchainFixture(rel, ignorePaths));
  } catch {
    return [];
  }
}

function parsePlainJsonObject(raw) {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveTrustedRatchetState(root, baseRef, preloadedBaseRaw, opts) {
  const baseRaw = preloadedBaseRaw !== undefined ? preloadedBaseRaw : readGitRefFile(root, baseRef, CONFIG_NAME);
  if (baseRaw === null) {
    return { baseRaw: null, diskExists: false, diskRaw: null, effectiveOldRaw: null, trustedCfg: null, isStale: false };
  }
  const cfgPath = path.join(root, CONFIG_NAME);
  const diskExists = fs.existsSync(cfgPath);
  const diskRaw = diskExists ? readTextWithinLimit(cfgPath) : null;
  const isStale = baseRef === 'HEAD' && diskRaw !== null && diskRaw === baseRaw;
  if (isStale && !opts.readOnly && !opts.isHook) {
    removeApprovedMarker(root);
  }
  const canUseMarker = baseRef === 'HEAD' && diskRaw !== null && !isStale;
  const approvedRaw = canUseMarker ? readApprovedRatchetRaw(root, baseRef) : null;
  const effectiveOldRaw = mergeApprovedBaselinesOntoHead(baseRaw, approvedRaw);
  return {
    baseRaw,
    diskExists,
    diskRaw,
    effectiveOldRaw,
    trustedCfg: parsePlainJsonObject(effectiveOldRaw),
    isStale,
  };
}

function checkRatchetConfigAntiGaming(ratchetState, errors) {
  const { baseRaw, diskExists, diskRaw, effectiveOldRaw, isStale } = ratchetState;
  if (baseRaw === null) return;
  if (diskExists && diskRaw === null) return;
  if (isStale) return;
  const diff = classifyRatchetConfigEdit(effectiveOldRaw, diskRaw);
  if (diff.allow) return;
  const shown = diff.relaxations.slice(0, 3).join('; ');
  const extra = diff.relaxations.length > 3 ? ` (+${diff.relaxations.length - 3} more)` : '';
  errors.push(
    `[anti-gaming] ${CONFIG_NAME}: ${shown}${extra} — revert weakening, run 'code-ratchet approve' for baselines/official default migrations, or review & commit .ratchet.json if intentionally raising policy caps`
  );
}

function resolveAntiGamingFlags(root, baseRef, config) {
  const diskDisabled = isAntiGamingOff(config);
  const diskNoSup = config.antiGaming?.toolSuppressions === false;
  const diskNoTool = config.antiGaming?.toolchainConfig === false;
  if (!diskDisabled && !diskNoSup && !diskNoTool) {
    return { skipAll: false, checkSuppressions: true, checkToolchain: true, tamperedDisable: false, baseRaw: undefined, gitOk: null };
  }
  if (!hasGitRef(root, baseRef)) {
    return { skipAll: diskDisabled, checkSuppressions: !diskNoSup, checkToolchain: !diskNoTool, tamperedDisable: false, baseRaw: undefined, gitOk: false };
  }
  const baseRaw = readGitRefFile(root, baseRef, CONFIG_NAME);
  const baseCfg = parsePlainJsonObject(baseRaw);
  const baseEnabled = baseCfg !== null && !isAntiGamingOff(baseCfg);
  const baseSupOn = baseCfg !== null && baseCfg.antiGaming?.toolSuppressions !== false;
  const baseToolOn = baseCfg !== null && baseCfg.antiGaming?.toolchainConfig !== false;
  const tamperedDisable = (diskDisabled && baseEnabled) || (diskNoSup && baseSupOn) || (diskNoTool && baseToolOn);
  return {
    skipAll: diskDisabled && !tamperedDisable,
    checkSuppressions: !diskNoSup || baseSupOn,
    checkToolchain: !diskNoTool || baseToolOn,
    tamperedDisable,
    baseRaw,
    gitOk: true,
  };
}

function checkToolchainConfigsAntiGaming(root, baseRef, toolchainRels, errors) {
  for (const rel of new Set(toolchainRels)) {
    const oldRaw = readGitRefFile(root, baseRef, rel);
    if (oldRaw === null) continue;
    const fullPath = path.join(root, rel);
    let newRaw = null;
    if (fs.existsSync(fullPath)) {
      newRaw = readTextWithinLimit(fullPath);
      if (newRaw === null) continue;
    }
    const diff = classifyToolchainConfigEdit(rel, oldRaw, newRaw);
    if (diff.allow) continue;
    const shown = diff.relaxations.slice(0, 3).join('; ');
    const extra = diff.relaxations.length > 3 ? ` (+${diff.relaxations.length - 3} more)` : '';
    errors.push(
      `[anti-gaming] ${rel}: ${shown}${extra} — revert weakening of static checker strictness`
    );
  }
}

function evaluateAntiGamingCandidate(cand, root, baseRef, blessedMap, emptyDir, errors) {
  const { rel, ext, cur, curSup } = cand;
  const headRaw = readGitRefFile(root, baseRef, rel);
  const base = headRaw !== null ? extractDirectives(headRaw, ext) : emptyDir;
  const blessed = blessedMap[rel] ?? {};

  const allowedIgnoreFile = Boolean(base.ignoreFile || blessed.ignoreFile);
  if (cur.ignoreFile && !allowedIgnoreFile) {
    const msg = "unauthorized 'ratchet-ignore-file' added";
    errors.push(`[anti-gaming] ${rel}: ${msg} (refactor instead; run 'code-ratchet approve' if user-approved)`);
  }

  const allowedMaxLines = Math.max(base.maxLines ?? 0, blessed.maxLines ?? 0);
  if (cur.maxLines !== null && cur.maxLines > allowedMaxLines) {
    const msg = `unauthorized 'ratchet-max-lines: ${cur.maxLines}' added/raised`;
    errors.push(`[anti-gaming] ${rel}: ${msg} (refactor instead; run 'code-ratchet approve' if user-approved)`);
  }

  const allowedFnCount = Math.max(base.maxFnLines.length, blessed.fnCount ?? 0);
  const allowedFnCap = Math.max(
    base.maxFnLines.length > 0 ? Math.max(...base.maxFnLines) : 0,
    blessed.maxFnCap ?? 0
  );
  const curFnCap = cur.maxFnLines.length > 0 ? Math.max(...cur.maxFnLines) : 0;
  if (cur.maxFnLines.length > allowedFnCount || curFnCap > allowedFnCap) {
    const msg = `unauthorized 'ratchet-max-fn-lines: ${curFnCap}' added/raised`;
    errors.push(`[anti-gaming] ${rel}: ${msg} (split function instead; run 'code-ratchet approve' if user-approved)`);
  }

  const allowedCompCount = Math.max(base.maxComplexity.length, blessed.complexityCount ?? 0);
  const allowedCompCap = Math.max(
    base.maxComplexity.length > 0 ? Math.max(...base.maxComplexity) : 0,
    blessed.maxComplexityCap ?? 0
  );
  const curCompCap = cur.maxComplexity.length > 0 ? Math.max(...cur.maxComplexity) : 0;
  if (cur.maxComplexity.length > allowedCompCount || curCompCap > allowedCompCap) {
    const msg = `unauthorized 'ratchet-max-complexity: ${curCompCap}' added/raised`;
    errors.push(`[anti-gaming] ${rel}: ${msg} (flatten nesting instead; run 'code-ratchet approve' if user-approved)`);
  }

  const allowedInline = Math.max(base.inlineIgnores, blessed.inlineIgnores ?? 0);
  if (cur.inlineIgnores > allowedInline) {
    const msg = `unauthorized 'ratchet-ignore' comment added (${cur.inlineIgnores} > baseline ${allowedInline})`;
    errors.push(`[anti-gaming] ${rel}: ${msg}; fix root cause or run 'code-ratchet approve'`);
  }

  if (curSup.count > 0) {
    const baseSup = headRaw !== null
      ? parseToolSuppressions(headRaw, ext, { isTest: isTestFilePath(rel) })
      : { count: 0, fileWide: false, hits: [] };
    const allowedSup = Math.max(baseSup.count, blessed.toolSuppressions ?? 0);
    const escalatedFileWide = Boolean(curSup.fileWide && !baseSup.fileWide && !blessed.toolSuppressionsFileWide);
    if (curSup.count > allowedSup || escalatedFileWide) {
      const kinds = [...new Set(curSup.hits.map(h => h.kind))].slice(0, 3).join(', ');
      const detail = escalatedFileWide && curSup.count <= allowedSup
        ? `file-wide suppression escalated (${kinds})`
        : `${kinds}; ${curSup.count} > baseline ${allowedSup}`;
      errors.push(
        `[anti-gaming:suppression] ${rel}: unauthorized tool suppression added (${detail}) ` +
          "— fix root cause or run 'code-ratchet approve'"
      );
    }
  }
}

export function checkAntiGaming(root, allFiles, config, changedRelSet, relPathFn, optionsOrBaseRef = {}) {
  const opts = isPlainObj(optionsOrBaseRef) ? optionsOrBaseRef : {};
  const baseRef = normalizeBaseRef(optionsOrBaseRef);
  const flags = resolveAntiGamingFlags(root, baseRef, config);
  if (flags.skipAll) return [];
  const { checkSuppressions, checkToolchain, tamperedDisable, baseRaw, gitOk } = flags;
  const targets = changedRelSet
    ? allFiles.filter(f => changedRelSet.has(relPathFn(root, f)))
    : allFiles;

  const emptyDir = { ignoreFile: false, maxLines: null, maxFnLines: [], maxComplexity: [], inlineIgnores: 0, total: 0 };
  const candidates = [];
  for (const file of targets) {
    const content = readTextWithinLimit(file);
    if (content === null) continue;
    const rel = relPathFn(root, file);
    const ext = path.extname(file);
    const cur = content.includes('ratchet-') ? extractDirectives(content, ext) : emptyDir;
    const curSup = checkSuppressions
      ? parseToolSuppressions(content, ext, { isTest: isTestFilePath(rel) })
      : { count: 0, fileWide: false, hits: [] };
    if (cur.total > 0 || curSup.count > 0) candidates.push({ file, rel, ext, cur, curSup });
  }

  const shouldCheckRatchetCfg =
    Boolean(opts.alwaysCheckConfig) || tamperedDisable || changedRelSet === null || changedRelSet.has(CONFIG_NAME);
  const toolchainFromSet = !checkToolchain
    ? []
    : (changedRelSet === null
        ? null
        : [...changedRelSet].filter(rel => isToolchainConfigFile(rel) && !isIgnoredToolchainFixture(rel, config.ignore)));

  if (candidates.length === 0 && !shouldCheckRatchetCfg && toolchainFromSet !== null && toolchainFromSet.length === 0) {
    return [];
  }
  if (gitOk === false || (gitOk === null && !hasGitRef(root, baseRef))) return [];

  const needRatchetState = candidates.length > 0 || shouldCheckRatchetCfg;
  const ratchetState = needRatchetState ? resolveTrustedRatchetState(root, baseRef, baseRaw, opts) : null;
  const blessedMap = ratchetState?.baseRaw !== null
    ? (ratchetState?.trustedCfg?.directiveBudget ?? {})
    : (config.directiveBudget ?? {});
  const errors = [];
  for (const cand of candidates) {
    evaluateAntiGamingCandidate(cand, root, baseRef, blessedMap, emptyDir, errors);
  }
  if (shouldCheckRatchetCfg && ratchetState) checkRatchetConfigAntiGaming(ratchetState, errors);
  if (checkToolchain) {
    const toolchainRels = toolchainFromSet ?? listChangedToolchainConfigsFromGit(root, baseRef, config.ignore);
    if (toolchainRels.length > 0) checkToolchainConfigsAntiGaming(root, baseRef, toolchainRels, errors);
  }
  return errors;
}

function suggestModuleName(fnNames, ext) {
  const tokenCounts = new Map();
  const genericVerbs = new Set([
    'get', 'set', 'run', 'build', 'create', 'make', 'parse', 'check', 'scan', 'read',
    'write', 'format', 'handle', 'compute', 'resolve', 'detect', 'is', 'has', 'to', 'from',
  ]);
  for (const name of fnNames) {
    const parts = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .split(/[_\W]+/)
      .filter(t => t.length >= 3 && !genericVerbs.has(t));
    for (const part of new Set(parts)) {
      tokenCounts.set(part, (tokenCounts.get(part) ?? 0) + 1);
    }
  }
  const ranked = [...tokenCounts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const stem = ranked.slice(0, 2).map(([t]) => t).join('-') || 'extracted-helpers';
  const sep = ext === '.py' || ext === '.rs' ? stem.replace(/-/g, '_') : stem;
  return `${sep}${ext}`;
}

function buildCallGraphNodes(fns, content, ext) {
  const strippedLines = stripCodeByLine(content, ext);
  const nodes = fns.map(fn => {
    const endLine = fn.startLine + fn.lines - 1;
    const body = strippedLines.slice(fn.startLine - 1, endLine).join('\n');
    return { ...fn, endLine, body, callees: new Set(), callers: new Set() };
  });
  const byName = new Map(nodes.map(n => [n.name, n]));
  for (const node of nodes) {
    for (const m of node.body.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const ident = m[1];
      if (ident !== node.name && !JS_STOPWORDS.has(ident) && byName.has(ident)) {
        node.callees.add(ident);
        byName.get(ident).callers.add(node.name);
      }
    }
  }
  // Exclude ubiquitous low-level micro-utilities (called by >=3 functions and <=15 lines) from gluing unrelated clusters
  const sharedUtils = new Set(nodes.filter(n => n.callers.size >= 3 && n.lines <= 15).map(n => n.name));
  return { nodes, byName, sharedUtils };
}

function scoreClusterCandidate(seed, graph, totalLines, cap) {
  const { nodes, byName, sharedUtils } = graph;
  const cluster = new Set([seed.name]);
  const queue = [seed.name];
  while (queue.length > 0) {
    const cur = byName.get(queue.shift());
    for (const calleeName of cur.callees) {
      if (sharedUtils.has(calleeName) || cluster.has(calleeName)) continue;
      const outsideCallers = [...byName.get(calleeName).callers].filter(c => !cluster.has(c));
      if (outsideCallers.length <= 1) {
        cluster.add(calleeName);
        queue.push(calleeName);
      }
    }
  }
  const members = nodes.filter(n => cluster.has(n.name)).sort((a, b) => a.startLine - b.startLine);
  const clusterLines = members.reduce((sum, m) => sum + m.lines, 0);
  if (clusterLines < 20 || clusterLines > totalLines * 0.75) return null;

  let externalRefs = 0;
  for (const m of members) {
    for (const caller of m.callers) {
      if (!cluster.has(caller)) externalRefs++;
    }
  }
  const excess = Math.max(1, totalLines - cap);
  const score = (clusterLines >= excess ? 25 : 0) + (members.length >= 2 ? 18 : 0) + Math.min(40, clusterLines / 4) - externalRefs * 10;
  return { members, clusterLines, externalRefs, score };
}

const SVG_HINT_PRIMITIVE_RE = /<(?:path|rect|circle|ellipse|polygon|polyline|line|text)\b/g;

function detectInlineSvgHint(text) {
  if (!text || !text.includes('<svg')) return null;
  const matches = text.match(SVG_HINT_PRIMITIVE_RE);
  const count = matches ? matches.length : 0;
  if (count < 12) return null;
  return (
    `svg hint: detected hardcoded inline <svg> (${count} primitives) — ` +
    'move static illustrations to standalone .svg in assets/ or data/, ' +
    'or refactor dynamic SVG into structured data + primitive helpers (SvgFrame/Arrow/Label) + .map()'
  );
}

export function detectFnInlineSvgHint(content, fn) {
  if (!content || !fn || !content.includes('<svg')) return null;
  const lines = content.split('\n');
  const startIdx = Math.max(0, fn.startLine - 1);
  const endIdx = Math.min(lines.length, startIdx + fn.lines);
  return detectInlineSvgHint(lines.slice(startIdx, endIdx).join('\n'));
}

export function suggestFileSplit(relFile, content, ext, fns, cap) {
  const svgHint = detectInlineSvgHint(content);
  if (svgHint) return svgHint;
  if (!fns || fns.length < 2) return null;
  const totalLines = content.split('\n').length;
  const graph = buildCallGraphNodes(fns, content, ext);
  const candidates = [];
  for (const seed of graph.nodes) {
    if (graph.sharedUtils.has(seed.name)) continue;
    const candidate = scoreClusterCandidate(seed, graph, totalLines, cap);
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || b.clusterLines - a.clusterLines);
  const best = candidates[0];
  const names = best.members.map(m => m.name);
  const startL = best.members[0].startLine;
  const endL = best.members[best.members.length - 1].endLine;
  const targetMod = suggestModuleName(names, ext || path.extname(relFile));
  const previewNames = names.length > 4 ? `${names.slice(0, 4).join(', ')} (+${names.length - 4} more)` : names.join(', ');
  const spanInfo = `L${startL}-L${endL}, ~${best.clusterLines} lines, external callers=${best.externalRefs}`;
  return `surgical split hint: extract [${previewNames}] (${spanInfo}) -> ${targetMod}`;
}

export function suggestFunctionSplit(content, fn) {
  if (!fn || fn.lines < 40) return null;
  const fnSvgHint = detectFnInlineSvgHint(content, fn);
  if (fnSvgHint) return fnSvgHint;
  const lines = content.split('\n');
  const startIdx = fn.startLine;
  const endIdx = Math.min(lines.length, fn.startLine + fn.lines - 1);
  const segments = [];
  let segStart = startIdx + 1;
  let segLabel = 'step_1';

  for (let i = startIdx + 1; i < endIdx; i++) {
    const trimmed = lines[i - 1].trim();
    const commentMatch = trimmed.match(/^(?:\/\/|#)\s*(?:\d+[.)]?\s*)?([A-Za-z][\w\s/-]{3,36})/);
    const branchMatch = trimmed.match(/^if\s*\(\s*([A-Za-z_$][\w$.]{2,28})\s*(?:===|==)/);
    if ((commentMatch || branchMatch) && i - segStart >= 18) {
      segments.push({ start: segStart, end: i - 1, len: i - segStart, label: segLabel });
      segStart = i;
      segLabel = (commentMatch?.[1] ?? branchMatch?.[1] ?? 'block').trim().replace(/\W+/g, '_').toLowerCase();
    }
  }
  if (endIdx - segStart >= 18) {
    segments.push({ start: segStart, end: endIdx, len: endIdx - segStart, label: segLabel });
  }
  if (segments.length === 0) return null;
  segments.sort((a, b) => b.len - a.len);
  const top = segments.slice(0, 2).map(s => `L${s.start}-L${s.end} (~${s.len} lines, ${s.label})`).join('; ');
  return `surgical fn hint: extract largest internal phase block(s) at ${top} into focused helper(s)`;
}

function collectFnAndComplexityWarnings(m, config, defaultFnCapForFileFn, changedRelSet, boyCfg, warnings) {
  if (config.functionSize && config.functionSize.enabled !== false) {
    for (const [fnKey, lines] of Object.entries(m.allFnLengths)) {
      const [file] = fnKey.split('::');
      const isWatermarked = Boolean(config.functionSize.maxLines?.[fnKey] || m.customFnCaps?.[fnKey]);
      if (isWatermarked && !changedRelSet?.has(file)) continue;
      const defaultCap = defaultFnCapForFileFn(file, config.functionSize);
      const cap = m.customFnCaps?.[fnKey] ?? config.functionSize.maxLines?.[fnKey] ?? defaultCap;
      if (
        boyCfg.enabled &&
        !isBoyScoutExcluded(file, boyCfg) &&
        config.functionSize.maxLines?.[fnKey] &&
        !m.customFnCaps?.[fnKey] &&
        lines > defaultCap &&
        lines <= cap
      ) {
        const pct = Math.round((lines / cap) * 100);
        warnings.push(
          `[yellow-zone] [boy-scout] fn ${fnKey}: ${lines}L vs default ${defaultCap}L (watermark ${cap}L, ${pct}%) — extract a phase while touching this file`
        );
        continue;
      }
      const threshold = isWatermarked ? Math.max(1, cap - 10) : Math.ceil(cap * 0.9);
      if (lines >= threshold && lines <= cap) {
        const pct = Math.round((lines / cap) * 100);
        warnings.push(`[yellow-zone] fn ${fnKey}: ${lines}/${cap} lines (${pct}%) — approaching function-size ceiling`);
      }
    }
  }
  if (!boyCfg.enabled || !config.complexity || config.complexity.enabled === false) return;
  for (const [fnKey, watermark] of Object.entries(config.complexity.maxScores ?? {})) {
    const [file] = fnKey.split('::');
    if (!changedRelSet?.has(file) || isBoyScoutExcluded(file, boyCfg) || m.customComplexityCaps?.[fnKey]) continue;
    const score = m.allComplexity?.[fnKey];
    const defaultComp = defaultComplexityCapForFile(file, config.complexity);
    if (score && score > defaultComp && score <= watermark) {
      warnings.push(
        `[yellow-zone] [boy-scout] complexity ${fnKey}: score=${score} vs default ${defaultComp} ` +
          `(watermark ${watermark}) — flatten nesting while touching this file`
      );
    }
  }
}

export function computeYellowZoneWarnings(m, config, defaultCapForFileFn, defaultFnCapForFileFn, changedRelSet, options = {}) {
  const warnings = [];
  const boyCfg = resolveBoyScoutConfig(config.boyScout);
  if (!options.skipFileSize) {
    for (const [file, lines] of Object.entries(m.allLineCounts)) {
      const isWatermarked = Boolean(config.fileSize?.maxLines?.[file] || m.customLineCaps?.[file]);
      if (isWatermarked && !changedRelSet?.has(file)) continue;
      const cap = m.customLineCaps?.[file] ?? config.fileSize?.maxLines?.[file] ?? defaultCapForFileFn(file, config.fileSize);
      const threshold = isWatermarked ? Math.max(1, cap - 15) : Math.ceil(cap * 0.9);
      if (lines >= threshold && lines <= cap) {
        const pct = Math.round((lines / cap) * 100);
        const density = m.fileLineDensity?.[file];
        const isCompact = density && (density.blankPct < 6 || density.avgLineLen >= 68);
        const hint = isCompact
          ? `high density (${density.blankPct}% blank, avg ${density.avgLineLen} cols) — split cohesive module via 'refactor:' (cross-file move offset avoids commit:too-large) instead of compacting lines`
          : 'extract new logic before hitting cap';
        warnings.push(`[yellow-zone] ${file}: ${lines}/${cap} lines (${pct}%) — ${hint}`);
      }
    }
  }
  collectFnAndComplexityWarnings(m, config, defaultFnCapForFileFn, changedRelSet, boyCfg, warnings);
  warnings.push(
    ...formatDeadExportAndShimWarnings(m, config),
    ...formatDuplicateWarnings(m, config),
    ...formatTestIntegrityWarnings(m, config),
    ...formatFragmentationWarnings(m, config),
    ...formatHardcodingWarnings(m, config)
  );
  return warnings;
}
