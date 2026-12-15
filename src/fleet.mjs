import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { CONFIG_NAME, CURRENT_ENGINE_GEN, listGitChangedRelFilesDetailed, resolveContainedPath, runCheck } from './core.mjs';
import { analyzeDebt } from './debt.mjs';
import {
  buildFleetScorecard, collectHealthAnomalies, extractBaselineCountsFromConfig,
  formatFleetScorecardLines, summarizeRecentHealth,
} from './fleet-scorecard.mjs';
import { resolveNoUndefConfig } from './no-undef.mjs';
import { scanFunctions } from './scanner.mjs';
import {
  hasExplicitCodeRatchetHome, parseErrorLocation, readGlobalInternalErrors, readKnownRepos, readRepoStats,
  resolveCodeRatchetHomeDir, writeKnownRepos,
} from './stats.mjs';

const SLOW_SCAN_MS = 5000;
const DORMANT_REPO_DAYS = 7;
const BYPASS_WINDOW_MS = 7 * 86400_000;
const FLEET_CACHE_FILENAME = 'fleet-cache.json';
const FLEET_CACHE_VERSION = 1;
const MAX_HASHED_FILE_BYTES = 512 * 1024;
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

function extractErrorRuleTag(errLine) {
  const text = String(errLine ?? '');
  const m = text.match(/^\[([^\]]+)\]/);
  if (!m) return 'other';
  if (m[1] === 'commit:quality') {
    const inner = text.slice(m[0].length).trimStart().match(/^\[([^\]]+)\]/);
    if (inner) return inner[1];
  }
  return m[1];
}

function readCachedFileLines(repoPath, relFile, fileCache) {
  if (!relFile) return null;
  let lines = fileCache.get(relFile);
  if (lines === undefined) {
    const safePath = resolveContainedPath(repoPath, relFile);
    try {
      lines = safePath ? fs.readFileSync(safePath, 'utf8').split('\n') : null;
    } catch {
      lines = null;
    }
    fileCache.set(relFile, lines);
  }
  return lines;
}

function readCodeSnippet(repoPath, relFile, lineNum, fileCache) {
  if (!relFile || !lineNum || lineNum < 1) return null;
  const lines = readCachedFileLines(repoPath, relFile, fileCache);
  if (!lines || lineNum > lines.length) return null;
  const from = Math.max(1, lineNum - 1);
  const to = Math.min(lines.length, lineNum + 1);
  const out = [];
  for (let ln = from; ln <= to; ln++) {
    const raw = lines[ln - 1];
    const trimmed = raw.length > 130 ? `${raw.slice(0, 127)}...` : raw;
    out.push(`L${ln}: ${trimmed}`);
  }
  return out.join('\n');
}

function resolveSymbolLine(repoPath, relFile, symbol, fileCache) {
  if (!relFile || !symbol) return null;
  const lines = readCachedFileLines(repoPath, relFile, fileCache);
  if (!lines) return null;
  const fn = scanFunctions(lines.join('\n'), path.extname(relFile)).find(f => f.name === symbol);
  return fn?.startLine ?? null;
}

function summarizeRecentDaily(stats, todayIso, health) {
  const daily = stats?.daily;
  if (!daily || typeof daily !== 'object') return null;
  const today = todayIso.slice(0, 10);
  const yestDate = new Date(Date.parse(`${today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  const out = {
    hookPass: 0, hookBlocked: 0, hookBypassed: 0, hookSkipped: 0,
    preEditAllow: 0, preEditBlocked: 0, preEditAsked: 0,
    commitGatePass: 0, commitGateBlocked: 0, seamChecks: 0,
    approvals: 0, autoTightens: 0, violations: 0,
  };
  let hasAny = false;
  for (const k of [today, yestDate]) {
    const b = daily[k];
    if (!b) continue;
    hasAny = true;
    for (const field of Object.keys(out)) out[field] += b[field] ?? 0;
  }
  if (!hasAny) return null;
  return {
    ...out,
    maxHookMs: health.maxHookMs,
    maxPreEditMs: health.maxPreEditMs,
    internalErrors7d: health.internalErrors7d,
    skipReasons2d: health.skipReasons2d,
  };
}

function formatBypassDetail(latest, totalBypassed) {
  if (!latest) return `${totalBypassed} total bypass(es)`;
  const rulesNote = latest.rules?.length ? ` (${latest.rules.join(', ')})` : '';
  const filesNote = latest.files?.length ? ` on [${latest.files.join(', ')}]` : '';
  return `${latest.detail}${rulesNote}${filesNote}`;
}

function collectEventBlockedStats(ev, ruleCounts, ruleSamples, pairCounts, pairSamples) {
  const sampleRecords = [];
  for (const raw of ev.samples ?? []) {
    const rule = extractErrorRuleTag(raw);
    const { file } = parseErrorLocation(raw);
    sampleRecords.push({ rule, file, raw });
  }
  for (const r of ev.rules ?? []) {
    ruleCounts.set(r, (ruleCounts.get(r) ?? 0) + 1);
    if (!ruleSamples.has(r)) {
      const hit = sampleRecords.find(s => s.rule === r)?.raw ?? ev.samples?.[0] ?? null;
      if (hit) ruleSamples.set(r, hit);
    }
  }
  const exactPairs = sampleRecords.filter(s => s.rule !== 'other' && s.file);
  if (exactPairs.length > 0) {
    const seen = new Set();
    for (const s of exactPairs) {
      const key = `${s.rule} @ ${s.file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      if (!pairSamples.has(key)) pairSamples.set(key, s.raw);
    }
    return;
  }
  const rules = ev.rules ?? [];
  const files = ev.files ?? [];
  if (rules.length !== 1 && files.length !== 1) return;
  for (const r of rules) {
    for (const f of files) {
      const key = `${r} @ ${f}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      if (!pairSamples.has(key) && ev.samples?.length) pairSamples.set(key, ev.samples[0]);
    }
  }
}

function collectStatAnomalies(repoName, repoPath, stats, cfg, anomalies, nowMs = Date.now()) {
  if (!stats) return;
  const recent = Array.isArray(stats.recent) ? stats.recent : [];
  const bypasses = recent.filter(e => {
    if (e?.kind !== 'bypassed') return false;
    const ts = Date.parse(e.at);
    return Number.isFinite(ts) && (nowMs - ts) <= BYPASS_WINDOW_MS;
  });
  if (bypasses.length > 0) {
    anomalies.push({
      kind: 'HOOK_BYPASS_FRICTION',
      severity: 'high',
      repo: repoName,
      path: repoPath,
      count: bypasses.length,
      detail: formatBypassDetail(bypasses[0], bypasses.length),
      evidence: bypasses.slice(0, 3).map(e => ({ at: e.at, files: e.files ?? [], samples: e.samples ?? [] })),
    });
  }

  const pairCounts = new Map();
  const ruleCounts = new Map();
  const pairSamples = new Map();
  const ruleSamples = new Map();
  for (const ev of recent) {
    if (ev.kind === 'blocked') {
      collectEventBlockedStats(ev, ruleCounts, ruleSamples, pairCounts, pairSamples);
    }
  }
  const hotPairs = [...pairCounts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  const hotRules = [...ruleCounts.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
  if (hotPairs.length > 0 || hotRules.length > 0) {
    const usePairs = hotPairs.length > 0;
    const sourceList = usePairs ? hotPairs : hotRules;
    const sampleMap = usePairs ? pairSamples : ruleSamples;
    const items = sourceList.slice(0, 4).map(([k, n]) => `${k} (${n}x)`);
    anomalies.push({
      kind: 'REPEATED_RULE_BLOCK',
      severity: 'medium',
      repo: repoName,
      path: repoPath,
      detail: `repeated blocks in recent window: ${items.join(', ')}`,
      evidence: sourceList.slice(0, 4).map(([k, n]) => ({ target: k, count: n, sample: sampleMap.get(k) ?? null })),
    });
  }

  const recentApprovals = recent.filter(e => e.kind === 'approved');
  const recentAsks = recent.filter(e => e.kind === 'asked');
  if (recentApprovals.length > 0 || recentAsks.length > 0) {
    const events = [...recentApprovals, ...recentAsks].slice(0, 4);
    const ignoreSample = Array.isArray(cfg?.deadExports?.ignore) ? cfg.deadExports.ignore.slice(0, 6) : [];
    anomalies.push({
      kind: 'RECENT_EXEMPTION_SIGNAL',
      severity: 'info',
      repo: repoName,
      path: repoPath,
      detail: events.map(e => e.detail).join('; '),
      evidence: events.map(e => ({ at: e.at, kind: e.kind, samples: e.samples ?? [] })),
      ...(ignoreSample.length > 0 ? { deadExportsIgnoreSample: ignoreSample } : {}),
    });
  }
}

function collectCheckAnomalies(repoName, repoPath, checkRes, dirtyFiles, scanMs, fileCache, anomalies) {
  if (!checkRes.ok) {
    const byRule = {};
    for (const err of checkRes.errors) {
      const tag = extractErrorRuleTag(err);
      byRule[tag] = (byRule[tag] ?? 0) + 1;
    }
    const ruleSummary = Object.entries(byRule).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', ');
    const cleanNote = dirtyFiles === 0 ? ' with clean git tree (suspect rule drift/parser regression)' : '';
    const evidence = checkRes.errors.slice(0, 5).map(err => {
      const loc = parseErrorLocation(err);
      const line = loc.line ?? resolveSymbolLine(repoPath, loc.file, loc.symbol, fileCache);
      const snippet = readCodeSnippet(repoPath, loc.file, line, fileCache);
      return { error: String(err).split('\n')[0].slice(0, 200), file: loc.file, line, snippet };
    });
    anomalies.push({
      kind: dirtyFiles === 0 ? 'CLEAN_REPO_RED' : 'DIRTY_REPO_RED',
      severity: dirtyFiles === 0 ? 'high' : 'warn',
      repo: repoName,
      path: repoPath,
      count: checkRes.errors.length,
      byRule,
      detail: `${checkRes.errors.length} error(s) [${ruleSummary}]${cleanNote}`,
      evidence,
    });
  }
  if (scanMs > SLOW_SCAN_MS) {
    anomalies.push({
      kind: 'SLOW_SCAN',
      severity: 'info',
      repo: repoName,
      path: repoPath,
      scanMs,
      detail: `readonly check took ${scanMs}ms across ${checkRes.scannedFiles} files`,
    });
  }
}

function resolveSampleLine(item) {
  if (item.line && item.line > 0) return item.line;
  const ex = Array.isArray(item.examples) ? item.examples[0] : null;
  const m = typeof ex === 'string' ? ex.match(/\bL(\d+)\b/) : null;
  return m ? Number(m[1]) : null;
}

function sampleDebtItemEvidence(repoPath, item, fileCache) {
  const line = resolveSampleLine(item);
  const snippet = readCodeSnippet(repoPath, item.file, line, fileCache);
  return {
    tier: item.tier,
    kind: item.kind,
    ...(item.file ? { file: item.file } : {}),
    target: item.target,
    ...(line ? { line } : {}),
    ...(item.examples?.length ? { examples: item.examples.slice(0, 3) } : {}),
    ...(item.testFile ? { testFile: item.testFile, localOnly: Boolean(item.localOnly) } : {}),
    ...(item.churn ? { churn: `${item.churn.heat} ${item.churn.commits}c/${item.churn.windowDays}d` } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

function collectDebtCalibrationSamples(repoName, repoPath, checkRes, debt, cfg, fileCache, anomalies) {
  const testOnlyItems = debt.tiers.P3.items.filter(i => i.kind === 'test-only-export');
  const deadCount = debt.tiers.P0.count;
  const tightenCount = checkRes.tightenHints.length;
  const manualIgnores = cfg?.deadExports?.ignore ?? [];
  if (testOnlyItems.length < 5 && deadCount < 3 && tightenCount < 5 && manualIgnores.length === 0) return;

  const samples = [
    ...debt.tiers.P0.items.slice(0, 2),
    ...testOnlyItems.slice(0, 3),
    ...debt.tiers.P2.items.slice(0, 2),
  ].map(item => sampleDebtItemEvidence(repoPath, item, fileCache));

  const parts = [];
  if (deadCount > 0) parts.push(`P0=${deadCount}`);
  if (testOnlyItems.length > 0) parts.push(`test-only-review=${testOnlyItems.length}`);
  if (tightenCount >= 5) parts.push(`tightenHints=${tightenCount}`);
  if (manualIgnores.length > 0) parts.push(`manualIgnores=${manualIgnores.length}`);
  anomalies.push({
    kind: 'DEBT_CALIBRATION_SAMPLE',
    severity: 'info',
    repo: repoName,
    path: repoPath,
    detail: `audit samples (${parts.join(', ')})`,
    evidence: samples,
    ...(tightenCount >= 5 ? { tightenHintsSample: checkRes.tightenHints.slice(0, 5) } : {}),
    ...(manualIgnores.length > 0 ? { deadExportsIgnoreSample: manualIgnores.slice(0, 8) } : {}),
  });
}

function readFleetCache(homeDir) {
  const cachePath = path.join(resolveCodeRatchetHomeDir(homeDir), FLEET_CACHE_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed?.v === FLEET_CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      return parsed.entries;
    }
  } catch {
    /* fail-open when cache is missing or corrupt */
  }
  return {};
}

function writeFleetCache(entries, homeDir) {
  const cachePath = path.join(resolveCodeRatchetHomeDir(homeDir), FLEET_CACHE_FILENAME);
  const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ v: FLEET_CACHE_VERSION, entries }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    /* fail-open on read-only home dir */
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup */
    }
  }
}

function computeEngineSignature() {
  let maxMtime = 0;
  try {
    for (const entry of fs.readdirSync(SRC_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
      const mtime = fs.statSync(path.join(SRC_DIR, entry.name)).mtimeMs;
      if (mtime > maxMtime) maxMtime = mtime;
    }
  } catch {
    /* ignore */
  }
  return `gen${CURRENT_ENGINE_GEN}:${Math.round(maxMtime)}`;
}

function runGitQuery(repoPath, args) {
  try {
    return execFileSync('git', ['-C', repoPath, ...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2500,
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

function readConfigStamp(repoPath) {
  try {
    const st = fs.statSync(path.join(repoPath, CONFIG_NAME));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function computeWorktreeHash(repoPath, changedSet) {
  if (!changedSet) return null;
  if (changedSet.size === 0) return '';
  const hash = crypto.createHash('sha1');
  for (const rel of [...changedSet].sort()) {
    hash.update(rel);
    hash.update('\0');
    try {
      const full = resolveContainedPath(repoPath, rel);
      if (!full) {
        hash.update('missing');
        hash.update('\0');
        continue;
      }
      const st = fs.statSync(full);
      if (st.isFile() && st.size <= MAX_HASHED_FILE_BYTES) {
        hash.update(fs.readFileSync(full));
      } else {
        hash.update(`${st.mtimeMs}:${st.size}`);
      }
    } catch {
      hash.update('missing');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function computeRepoGitState(repoPath) {
  const gitRes = listGitChangedRelFilesDetailed(repoPath);
  const cfgStamp = readConfigStamp(repoPath);
  if (gitRes.status === 'error') {
    throw new Error(`git status failed: ${gitRes.error}`);
  }
  if (gitRes.status === 'not-git') {
    return { hasGit: false, headSha: null, lastCommitTs: null, dirtyFiles: null, worktreeHash: null, cfgStamp };
  }
  const changed = gitRes.files;
  const headSha = runGitQuery(repoPath, ['rev-parse', 'HEAD']);
  const tsRaw = runGitQuery(repoPath, ['log', '-1', '--format=%ct']);
  const lastCommitTs = tsRaw && /^\d+$/.test(tsRaw) ? Number(tsRaw) : null;
  const worktreeHash = computeWorktreeHash(repoPath, changed);
  return { hasGit: true, headSha, lastCommitTs, dirtyFiles: changed.size, worktreeHash, cfgStamp };
}

function resolveCacheHitKind(cached, gitState, stats, engineSig, options) {
  if (options.fresh || options.skipExtraChecks === false || !cached?.repo) return null;
  if (!gitState.hasGit || cached.cfgStamp !== gitState.cfgStamp) return null;
  if (cached.headSha !== gitState.headSha || cached.worktreeHash !== gitState.worktreeHash) return null;
  if (cached.engineSig === engineSig) return 'git-unchanged';
  if (!cached.repo.ok || gitState.dirtyFiles !== 0 || !gitState.headSha || !gitState.lastCommitTs) return null;
  const dormantMs = DORMANT_REPO_DAYS * 86400_000;
  const nowMs = Date.now();
  const commitAgeMs = nowMs - gitState.lastCommitTs * 1000;
  const statsAgeMs = stats?.lastRunAt ? nowMs - Date.parse(stats.lastRunAt) : Infinity;
  return commitAgeMs > dormantMs && statsAgeMs > dormantMs ? 'git-dormant' : null;
}

function readRepoConfigSafe(repoPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoPath, CONFIG_NAME), 'utf8'));
  } catch {
    return null;
  }
}

function buildStatsSection(repoName, repoPath, stats, cfg, nowIso) {
  const statAnomalies = [];
  collectStatAnomalies(repoName, repoPath, stats, cfg, statAnomalies, Date.parse(nowIso));
  const health = summarizeRecentHealth(stats, nowIso);
  if (stats) collectHealthAnomalies(repoName, repoPath, health, statAnomalies);
  const statsSummary = stats ? {
    since: String(stats.since ?? '').slice(0, 10),
    lastRunAt: stats.lastRunAt,
    runs: stats.runs,
    hookPass: stats.hookPass ?? 0,
    hookBlocked: stats.hookBlocked ?? 0,
    hookBypassed: stats.hookBypassed ?? 0,
    hookSkipped: stats.hookSkipped ?? 0,
    preEditAllow: stats.preEditAllow ?? 0,
    preEditBlocked: stats.preEditBlocked ?? 0,
    preEditAsked: stats.preEditAsked ?? 0,
    commitGatePass: stats.commitGatePass ?? 0,
    commitGateBlocked: stats.commitGateBlocked ?? 0,
    seamChecks: stats.seamChecks ?? 0,
    lastNoUndefSkippedReason: stats.lastNoUndefSkippedReason ?? null,
    internalErrors: stats.internalErrors ?? 0,
    internalErrors7d: health.internalErrors7d,
    skipReasons: stats.skipReasons ?? {},
    skipReasons2d: health.skipReasons2d,
    maxHookMs: stats.maxHookMs ?? 0,
    maxPreEditMs: stats.maxPreEditMs ?? 0,
    approvals: stats.approvals ?? 0,
    approvalsByRule: stats.approvalsByRule ?? {},
    onboardingApprovals: stats.onboardingApprovals ?? 0,
    onboardingByRule: stats.onboardingByRule ?? {},
    tightenedByRule: stats.tightenedByRule ?? {},
    baselineInitial: stats.baselineInitial ?? {},
    autoTightens: stats.autoTightens ?? 0,
    baselinesTightened: stats.baselinesTightened ?? 0,
    byRule: stats.byRule ?? {},
  } : null;
  const nuCfg = resolveNoUndefConfig(cfg?.noUndef);
  return {
    recent2d: summarizeRecentDaily(stats, nowIso, health),
    statsSummary,
    baselineCounts: extractBaselineCountsFromConfig(cfg),
    noUndefMode: nuCfg.mode,
    statAnomalies,
  };
}

function buildRepoFromCache(cached, repoPath, gitState, cacheReason, nowIso) {
  const name = path.basename(repoPath);
  const stats = readRepoStats(repoPath);
  const cfg = readRepoConfigSafe(repoPath);
  const { recent2d, statsSummary, baselineCounts, noUndefMode, statAnomalies } = buildStatsSection(name, repoPath, stats, cfg, nowIso);
  const noUndefSkippedReason = stats && stats.lastNoUndefSkippedReason !== undefined
    ? stats.lastNoUndefSkippedReason
    : (cached.repo.noUndefSkippedReason ?? null);
  return {
    ...cached.repo,
    dirtyFiles: gitState.dirtyFiles, scanMs: 0, cached: true, cacheReason,
    lastCommitAt: gitState.lastCommitTs ? new Date(gitState.lastCommitTs * 1000).toISOString() : null,
    noUndefSkippedReason, recent2d, statsSummary, baselineCounts, noUndefMode,
    anomalies: [...(cached.scanAnomalies ?? []), ...statAnomalies],
  };
}

function inspectSingleRepo(repoPath, nowIso, options, gitState) {
  const name = path.basename(repoPath);
  const t0 = performance.now();
  const checkRes = runCheck(repoPath, {
    readOnly: true,
    skipExtraChecks: options.skipExtraChecks !== false,
    includeMeasurement: true,
  });
  const scanMs = Math.round(performance.now() - t0);
  const stats = readRepoStats(repoPath);
  const debt = analyzeDebt(repoPath, { measurement: checkRes.measurement });
  const cfg = readRepoConfigSafe(repoPath);
  const fileCache = new Map();
  const scanAnomalies = [];
  collectCheckAnomalies(name, repoPath, checkRes, gitState.dirtyFiles, scanMs, fileCache, scanAnomalies);
  collectDebtCalibrationSamples(name, repoPath, checkRes, debt, cfg, fileCache, scanAnomalies);
  const { recent2d, statsSummary, baselineCounts, noUndefMode, statAnomalies } = buildStatsSection(name, repoPath, stats, cfg, nowIso);
  const lastCommitAt = gitState.lastCommitTs ? new Date(gitState.lastCommitTs * 1000).toISOString() : null;

  const repo = {
    name, path: repoPath, ok: checkRes.ok, engineGen: cfg?.engineGen ?? 1,
    scannedFiles: checkRes.scannedFiles, ruleCount: checkRes.ruleCount, errorCount: checkRes.errors.length,
    tightenHintsCount: checkRes.tightenHints.length, noUndefMode,
    noUndefSkippedReason: checkRes.noUndefSkippedReason ?? null, baselineCounts,
    dirtyFiles: gitState.dirtyFiles, scanMs, cached: false, cacheReason: null, lastCommitAt,
    debt: {
      totalItems: debt.totalItems, frozenTotal: debt.frozenTotal, yellowZoneTotal: debt.yellowZoneTotal,
      counts: { P0: debt.tiers.P0.count, P1: debt.tiers.P1.count, P2: debt.tiers.P2.count, P3: debt.tiers.P3.count },
    },
    recent2d, statsSummary, anomalies: [...scanAnomalies, ...statAnomalies],
  };
  return { repo, scanAnomalies };
}

/**
 * Scan all registered repositories in read-only mode to surface cross-repo health & evidence-backed self-audit signals.
 */
export function collectFleetDiagnostics(options = {}) {
  const nowIso = new Date().toISOString();
  const explicitRepos = Array.isArray(options.repos)
    ? options.repos.map(p => ({ path: path.resolve(p), lastSeenAt: nowIso }))
    : null;
  const rawEntries = explicitRepos ?? readKnownRepos({ homeDir: options.homeDir });
  const activeEntries = [];
  const stalePaths = [];
  for (const entry of rawEntries) {
    if (fs.existsSync(path.join(entry.path, CONFIG_NAME))) activeEntries.push(entry);
    else stalePaths.push(entry.path);
  }
  if (!explicitRepos && stalePaths.length > 0) {
    writeKnownRepos(activeEntries, { homeDir: options.homeDir });
  }

  const canUseCache = Boolean(hasExplicitCodeRatchetHome(options.homeDir) || !explicitRepos);
  const cacheEntries = canUseCache ? readFleetCache(options.homeDir) : {};
  const nextCacheEntries = explicitRepos ? { ...cacheEntries } : {};
  const engineSig = computeEngineSignature();
  let cacheDirty = stalePaths.length > 0;

  const repos = [];
  const anomalies = [];
  for (const entry of activeEntries) {
    try {
      const gitState = computeRepoGitState(entry.path);
      const stats = readRepoStats(entry.path);
      const prevCached = cacheEntries[entry.path];
      const hitKind = canUseCache ? resolveCacheHitKind(prevCached, gitState, stats, engineSig, options) : null;
      if (hitKind) {
        const rec = buildRepoFromCache(prevCached, entry.path, gitState, hitKind, nowIso);
        repos.push(rec);
        anomalies.push(...rec.anomalies);
        nextCacheEntries[entry.path] = prevCached;
        continue;
      }
      const { repo, scanAnomalies } = inspectSingleRepo(entry.path, nowIso, options, gitState);
      repos.push(repo);
      anomalies.push(...repo.anomalies);
      if (gitState.hasGit && canUseCache && options.skipExtraChecks !== false) {
        nextCacheEntries[entry.path] = {
          headSha: gitState.headSha,
          lastCommitTs: gitState.lastCommitTs,
          worktreeHash: gitState.worktreeHash,
          cfgStamp: gitState.cfgStamp,
          engineSig,
          scanAnomalies,
          repo,
        };
        cacheDirty = true;
      }
    } catch (err) {
      anomalies.push({
        kind: 'REPO_SCAN_ERROR',
        severity: 'high',
        repo: path.basename(entry.path),
        path: entry.path,
        detail: err?.message ?? String(err),
      });
    }
  }
  if (canUseCache && cacheDirty) writeFleetCache(nextCacheEntries, options.homeDir);

  const globalInternalErrors = canUseCache
    ? readGlobalInternalErrors({ homeDir: options.homeDir, maxAgeDays: 7, now: nowIso })
    : [];
  if (globalInternalErrors.length > 0) {
    collectHealthAnomalies('global', null, {
      isGlobal: true,
      internalErrors7d: globalInternalErrors.length,
      recentInternalErrors: globalInternalErrors,
    }, anomalies);
  }

  const failCount = repos.filter(r => !r.ok).length;
  const hasScanError = anomalies.some(a => a.kind === 'REPO_SCAN_ERROR');
  return {
    ok: failCount === 0 && !hasScanError,
    generatedAt: nowIso,
    repoCount: repos.length,
    passCount: repos.filter(r => r.ok).length,
    failCount,
    anomalyCount: anomalies.length,
    globalInternalErrors,
    scorecard: buildFleetScorecard(repos),
    repos,
    anomalies,
  };
}

function formatRecent2dSuffix(r2d) {
  if (!r2d) return '';
  const byp = r2d.hookBypassed ? `/${r2d.hookBypassed}byp` : '';
  const hook = `H=${r2d.hookPass}/${r2d.hookBlocked}${byp}`;
  const pre = `P=${r2d.preEditAllow}/${r2d.preEditBlocked}/${r2d.preEditAsked}`;
  return ` · 48h: ${hook} ${pre}`;
}

function formatEvidencePreviewLines(ev) {
  const lines = [];
  if (ev.error) lines.push(`        ${ev.error}`);
  else if (ev.target) {
    const loc = ev.line && !String(ev.target).includes(`:${ev.line}`) ? `:${ev.line}` : '';
    lines.push(`        [${ev.tier ?? 'sample'}] ${ev.target}${loc}${ev.testFile ? ` (test: ${ev.testFile})` : ''}`);
  }
  else if (ev.samples?.length) lines.push(`        ${ev.samples[0]}`);
  else if (ev.sample) lines.push(`        ${ev.sample}`);
  else if (ev.detail) lines.push(`        ${ev.detail}`);
  if (ev.snippet) {
    for (const sLine of ev.snippet.split('\n')) lines.push(`          | ${sLine}`);
  }
  return lines;
}

/**
 * Render fleet diagnostics and evidence-backed self-audit anomaly signals into terminal-ready lines.
 */
export function formatFleetDiagnosticsReport(fleet) {
  if (!fleet || (fleet.repoCount === 0 && (fleet.anomalies?.length ?? 0) === 0)) {
    return [
      '[code-ratchet] Fleet Self-Audit: 0 registered repos yet.',
      '  Run check, status, or any hook inside a configured repo to register it automatically.',
    ];
  }
  const summaryHeader =
    `[code-ratchet] Fleet Self-Audit (${fleet.repoCount} repo(s): ` +
    `${fleet.passCount} PASS, ${fleet.failCount} FAIL, ${fleet.anomalyCount} signal(s))`;
  const lines = [summaryHeader];
  for (const r of fleet.repos) {
    const statusTag = r.ok ? 'PASS' : `FAIL(${r.errorCount})`;
    const cleanTag = r.dirtyFiles === 0 ? 'clean' : r.dirtyFiles === null ? 'no-git' : `${r.dirtyFiles} dirty`;
    const r2d = formatRecent2dSuffix(r.recent2d);
    const d = r.debt.counts;
    const timingTag = r.cached ? `cached:${r.cacheReason === 'git-dormant' ? 'dormant' : 'unchanged'}` : `${r.scanMs}ms`;
    const meta = `[gen=${r.engineGen} · ${r.scannedFiles}f · ${timingTag} · ${cleanTag}]`;
    lines.push(`  - ${r.name.padEnd(22)} ${statusTag.padEnd(9)} ${meta} debt(P0=${d.P0},P1=${d.P1},P2=${d.P2},P3=${d.P3})${r2d}`);
  }
  lines.push('\n  Tool Self-Diagnosis Signals (for code-ratchet iteration):');
  if (fleet.anomalies.length === 0) {
    lines.push('    All quiet across all monitored repos — zero clean-tree failures or repeated friction signals.');
    return lines;
  }
  for (const a of fleet.anomalies) {
    lines.push(`    - [${a.severity.toUpperCase()}] [${a.kind}] ${a.repo}: ${a.detail}`);
    for (const ev of (a.evidence ?? []).slice(0, 3)) {
      lines.push(...formatEvidencePreviewLines(ev));
    }
  }
  lines.push(...formatFleetScorecardLines(fleet.scorecard));
  return lines;
}
