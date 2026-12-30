import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { CONFIG_NAME, CURRENT_ENGINE_GEN, listGitChangedRelFilesDetailed, resolveContainedPath, runCheck } from '../core.mjs';
import { analyzeDebt } from './debt.mjs';
import { RADAR_WINDOW_DAYS, RADAR_WINDOW_MS, collectHealthAnomalies, summarizeRecentHealth } from './fleet-health.mjs';
import {
  buildFleetScorecard, collectPrecisionAnomalies,
  extractBaselineCountsFromConfig, extractPatternBaselineCountsFromConfig,
} from './fleet-scorecard.mjs';
import { resolveNoUndefConfig } from '../guards/no-undef.mjs';
import { hasExplicitCodeRatchetHome, resolveCodeRatchetHomeDir } from '../env-paths.mjs';
import { scanFunctions } from '../scanner.mjs';
import {
  readGlobalInternalErrors, readKnownRepos, readRepoStats,
  writeKnownRepos,
} from './stats.mjs';
import { extractRuleTags, parseErrorLocation } from './stats-outcomes.mjs';

const SLOW_SCAN_MS = 5000;
const DORMANT_REPO_DAYS = 7;
const FLEET_CACHE_FILENAME = 'fleet-cache.json';
const FLEET_CACHE_VERSION = 3;
const FLEET_HISTORY_FILENAME = 'fleet-history.json';
const FLEET_HISTORY_VERSION = 1;
const MAX_FLEET_HISTORY_DAYS = 14;
const MAX_HASHED_FILE_BYTES = 512 * 1024;
const BYPASS_CORRELATION_WINDOW_MS = 15 * 60_000;
const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function extractErrorRuleTag(errLine) {
  const tags = extractRuleTags(errLine);
  return tags[1] ?? tags[0];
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
  const todayMs = Date.parse(`${todayIso.slice(0, 10)}T00:00:00Z`);
  const windowDays = Array.from({ length: RADAR_WINDOW_DAYS }, (_, i) =>
    new Date(todayMs - i * 86400_000).toISOString().slice(0, 10)
  );
  const out = {
    hookPass: 0, hookBlocked: 0, hookBypassed: 0, hookSkipped: 0,
    preEditAllow: 0, preEditBlocked: 0, preEditAsked: 0,
    commitGatePass: 0, commitGateBlocked: 0,
    docSyncReminders: 0, docSyncRefReminders: 0, parityReminders: 0,
    approvals: 0, autoTightens: 0, violations: 0,
  };
  let hasAny = false;
  for (const k of windowDays) {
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
    maxShellCommitMs: health.maxShellCommitMs,
    internalErrors2d: health.internalErrors2d,
    skipReasons2d: health.skipReasons2d,
    byRule: health.byRule2d,
    bypassedByRule: health.bypassedByRule2d,
    approvalsByRule: health.approvalsByRule2d,
  };
}

function formatBypassDetail(latest, totalBypassed, relatedRules = null) {
  if (!latest) return `${totalBypassed} total bypass(es)`;
  const preferRelated = Boolean(latest.inferredRules && relatedRules?.length);
  const rulesNote = preferRelated
    ? ` (related: ${relatedRules.join(', ')})`
    : latest.rules?.length
      ? ` (${latest.rules.join(', ')})`
      : relatedRules?.length
        ? ` (related: ${relatedRules.join(', ')})`
        : '';
  const filesNote = latest.files?.length ? ` on [${latest.files.join(', ')}]` : '';
  return `${latest.detail}${rulesNote}${filesNote}`;
}

function selectBypassMatches(ev, blockedEvents, bypassTs, files) {
  const fileSet = new Set(files);
  const evRules = new Set(Array.isArray(ev.rules) ? ev.rules : []);
  const inWindow = blockedEvents.filter(b => {
    const bTs = Date.parse(b?.at);
    return Number.isFinite(bTs) && bTs <= bypassTs && (bypassTs - bTs) <= BYPASS_CORRELATION_WINDOW_MS &&
      Array.isArray(b.samples) && b.samples.length > 0;
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const fileHit = fileSet.size > 0
    ? inWindow.filter(b => Array.isArray(b.files) && b.files.some(f => fileSet.has(f))) : [];
  const ruleHit = evRules.size > 0
    ? inWindow.filter(b => (!ev.source || !b.source || b.source === ev.source) &&
        Array.isArray(b.rules) && b.rules.some(r => evRules.has(r))) : [];
  const ruleTs = ruleHit.length > 0 ? Date.parse(ruleHit[0].at) : -Infinity;
  const fileTs = fileHit.length > 0 ? Date.parse(fileHit[0].at) : -Infinity;
  return ruleTs >= fileTs && ruleHit.length > 0 ? ruleHit : fileHit;
}

function correlateBypassEvidence(ev, blockedEvents) {
  const files = Array.isArray(ev.files) ? ev.files : [];
  if (Array.isArray(ev.samples) && ev.samples.length > 0) return { at: ev.at, files, samples: ev.samples };
  const bypassTs = Date.parse(ev.at);
  if ((files.length === 0 && !(ev.rules?.length > 0)) || !Number.isFinite(bypassTs)) {
    return { at: ev.at, files, samples: [] };
  }
  const matched = selectBypassMatches(ev, blockedEvents, bypassTs, files);
  const samples = [], seenSamples = new Set(), relatedRules = [], seenRules = new Set();
  for (const b of matched) {
    for (const r of b.rules ?? []) { if (!seenRules.has(r)) { seenRules.add(r); relatedRules.push(r); } }
    for (const s of b.samples) {
      if (!seenSamples.has(s)) { seenSamples.add(s); samples.push(s); }
      if (samples.length >= 3) break;
    }
    if (samples.length >= 3) break;
  }
  if (samples.length === 0) return { at: ev.at, files, samples: [] };
  return {
    at: ev.at, files, samples, inferredFromBlocked: true,
    ...(relatedRules.length > 0 ? { relatedRules } : {}),
  };
}

function collectEventBlockedStats(ev, acc) {
  const { ruleCounts, ruleSamples, pairCounts, pairSamples, commitQuality } = acc;
  const sampleRecords = [];
  for (const raw of ev.samples ?? []) {
    const rule = extractErrorRuleTag(raw);
    const { file } = parseErrorLocation(raw);
    sampleRecords.push({ rule, file, raw });
    if (raw.startsWith('[commit:quality]')) {
      if (rule === 'commit:quality') commitQuality.hasUnwrapped = true;
      else commitQuality.wrappedRules.add(rule);
    }
  }
  const rules = ev.rules ?? [];
  const pickRuleSample = rule =>
    sampleRecords.find(s => s.rule === rule || s.raw.startsWith(`[${rule}]`))?.raw ??
    (rules.length === 1 ? (ev.samples?.[0] ?? null) : null);
  for (const r of rules) {
    ruleCounts.set(r, (ruleCounts.get(r) ?? 0) + 1);
    if (!ruleSamples.has(r)) {
      const hit = pickRuleSample(r);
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
  const files = ev.files ?? [];
  if (rules.length !== 1 && files.length !== 1) return;
  for (const r of rules) {
    const sample = pickRuleSample(r);
    for (const f of files) {
      const key = `${r} @ ${f}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      if (!pairSamples.has(key) && sample) pairSamples.set(key, sample);
    }
  }
}

function isInRadarWindow(entry, nowMs) {
  const ts = Date.parse(entry?.at);
  return Number.isFinite(ts) && (nowMs - ts) <= RADAR_WINDOW_MS;
}

function shouldHideWrappedCommitQuality(commitQuality, surfacedRules) {
  if (commitQuality.hasUnwrapped) return false;
  for (const inner of commitQuality.wrappedRules) {
    if (surfacedRules.has(inner)) return true;
  }
  return false;
}

function buildRepeatedRuleEntries(acc, byRule2d, askedByRule2d) {
  const { pairCounts, ruleCounts, pairSamples, ruleSamples, commitQuality } = acc;
  for (const [rule, count] of Object.entries(byRule2d ?? {})) {
    if (typeof count !== 'number') continue;
    const askedCount = typeof askedByRule2d?.[rule] === 'number' ? askedByRule2d[rule] : 0;
    const blockedCount = count - askedCount;
    if (blockedCount > (ruleCounts.get(rule) ?? 0)) ruleCounts.set(rule, blockedCount);
  }
  const hotPairs = [...pairCounts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  const hotRules = [...ruleCounts.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
  const pairSumByRule = new Map();
  for (const [k, n] of hotPairs) {
    const r = k.split(' @ ')[0];
    pairSumByRule.set(r, (pairSumByRule.get(r) ?? 0) + n);
  }
  let extraHotRules = hotRules.filter(([r, n]) => !pairSumByRule.has(r) || (n - pairSumByRule.get(r)) >= 3);
  const surfacedInnerRules = new Set([
    ...pairSumByRule.keys(),
    ...extraHotRules.map(([r]) => r),
  ].filter(r => r !== 'commit:quality'));
  if (shouldHideWrappedCommitQuality(commitQuality, surfacedInnerRules)) {
    extraHotRules = extraHotRules.filter(([r]) => r !== 'commit:quality');
  }
  return [
    ...hotPairs.map(([k, n]) => ({ target: k, count: n, sample: pairSamples.get(k) ?? null })),
    ...extraHotRules.map(([k, n]) => ({ target: k, count: n, sample: ruleSamples.get(k) ?? null })),
  ].sort((a, b) => b.count - a.count || a.target.localeCompare(b.target));
}

function summarizeExemptionDetails(events) {
  const counts = new Map();
  for (const e of events) {
    const key = String(e.detail ?? '').trim();
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([text, n]) => (n > 1 ? `${n}x ${text}` : text)).join('; ');
}

function collectStatAnomalies(repoName, repoPath, stats, cfg, anomalies, opts = {}) {
  const { nowMs = Date.now(), byRule2d = null, askedByRule2d = null } = opts;
  if (!stats) return;
  const recent = (Array.isArray(stats.recent) ? stats.recent : []).filter(e => isInRadarWindow(e, nowMs));
  const recentBlocked = recent.filter(e => e?.kind === 'blocked');
  const bypasses = recent.filter(e => e?.kind === 'bypassed');
  if (bypasses.length > 0) {
    const evidence = bypasses.slice(0, 3).map(e => correlateBypassEvidence(e, recentBlocked));
    anomalies.push({
      kind: 'HOOK_BYPASS_FRICTION',
      severity: 'high',
      repo: repoName,
      path: repoPath,
      count: bypasses.length,
      detail: formatBypassDetail(bypasses[0], bypasses.length, evidence[0]?.relatedRules),
      evidence,
    });
  }

  const blockAcc = {
    pairCounts: new Map(),
    ruleCounts: new Map(),
    pairSamples: new Map(),
    ruleSamples: new Map(),
    commitQuality: { hasUnwrapped: false, wrappedRules: new Set() },
  };
  for (const ev of recent) {
    if (ev.kind === 'blocked') {
      collectEventBlockedStats(ev, blockAcc);
    }
  }
  const combined = buildRepeatedRuleEntries(blockAcc, byRule2d, askedByRule2d);
  if (combined.length > 0) {
    const shown = combined.slice(0, 6);
    const items = shown.map(e => `${e.target} (${e.count}x)`);
    anomalies.push({
      kind: 'REPEATED_RULE_BLOCK',
      severity: 'medium',
      repo: repoName,
      path: repoPath,
      detail: `repeated blocks in recent window: ${items.join(', ')}`,
      evidence: shown,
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
      detail: summarizeExemptionDetails(events),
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
    ...(item.stale ? { stale: true, current: item.current ?? 0, ...(item.action ? { action: item.action } : {}) } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

function collectDebtCalibrationSamples(repoName, repoPath, checkRes, debt, cfg, fileCache, anomalies) {
  const testOnlyItems = debt.tiers.P3.items.filter(i => i.kind === 'test-only-export');
  const deadCount = debt.tiers.P0.count;
  const tightenCount = checkRes.tightenHints.length;
  const manualIgnores = cfg?.deadExports?.ignore ?? [];
  if (testOnlyItems.length < 5 && deadCount < 3 && tightenCount < 5 && manualIgnores.length === 0) return;

  const p0Ordered = [
    ...debt.tiers.P0.items.filter(i => !i.stale),
    ...debt.tiers.P0.items.filter(i => i.stale),
  ];
  const samples = [
    ...p0Ordered.slice(0, 2),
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

function summarizeRepoArch(arch) {
  if (!arch) return null;
  return {
    verdict: arch.verdict,
    highCount: arch.counts?.high ?? 0,
    mediumCount: arch.counts?.medium ?? 0,
    cycleSccCount: arch.stats?.cycleSccCount ?? 0,
    largestSccSize: arch.stats?.largestSccSize ?? 0,
    recastLevel: arch.recastSignal?.level ?? 'none',
    recastScore: arch.recastSignal?.score ?? 0,
    topSccHub: arch.graph?.sccs?.[0]?.hubs?.[0]?.node ?? null,
  };
}

function collectArchAnomalies(repoName, repoPath, arch, anomalies) {
  if (!arch) return;
  const largestSccSize = arch.stats?.largestSccSize ?? 0;
  const recastLevel = arch.recastSignal?.level ?? 'none';
  const shouldAlert =
    arch.verdict === 'ARCHITECTURE-FIRST' ||
    largestSccSize >= 4 ||
    recastLevel !== 'none';
  if (!shouldAlert) return;

  const severity = recastLevel === 'recommended' || largestSccSize >= 8 ? 'high' : 'medium';
  const highCount = arch.counts?.high ?? 0;
  const mediumCount = arch.counts?.medium ?? 0;
  const topHub = arch.graph?.sccs?.[0]?.hubs?.[0]?.node ?? null;
  const countsPart = highCount > 0
    ? ` (${highCount} high, ${mediumCount} medium)`
    : mediumCount > 0 ? ` (${mediumCount} medium)` : '';
  const sccPart = largestSccSize > 0
    ? `, scc=${arch.stats?.cycleSccCount ?? 1} (largest=${largestSccSize}n${topHub ? `, hub=${topHub}` : ''})`
    : '';
  const recastPart = recastLevel !== 'none'
    ? `, recast=${recastLevel}(score=${arch.recastSignal?.score ?? 0})`
    : '';

  const findings = Array.isArray(arch.findings) ? arch.findings : [];
  const prioritized = findings.filter(f => f.severity === 'high' || f.id === 'cycle-scc');
  const selected = (prioritized.length > 0 ? prioritized : findings.filter(f => f.severity === 'medium')).slice(0, 3);
  const evidence = selected.map(f => ({
    target: f.target ?? f.id,
    detail: f.evidence ? `${f.title} (${f.evidence})` : f.title,
  }));

  anomalies.push({
    kind: 'ARCH_STRUCTURAL_ALERT',
    severity,
    repo: repoName,
    path: repoPath,
    verdict: arch.verdict,
    largestSccSize,
    recastLevel,
    detail: `${arch.verdict}${countsPart}${sccPart}${recastPart}`,
    evidence,
  });
}

function collectCapCeilingAnomalies(repoName, repoPath, debt, cfg, scannedModules, anomalies) {
  const yzFiles = (debt.tiers?.P3?.items ?? []).filter(i => i.kind === 'yellow-zone-file' && !i.isStylesheet);
  const yzFns = (debt.tiers?.P2?.items ?? []).filter(i => i.kind === 'yellow-zone-function');
  const denom = Math.max(scannedModules || debt.arch?.stats?.codeModules || 0, yzFiles.length, 1);
  const fileRatio = yzFiles.length / denom;
  const filePressure = (yzFiles.length >= 8 && fileRatio >= 0.08) || yzFiles.length >= 15;
  const fnPressure = yzFns.length >= 15;
  if (!filePressure && !fnPressure) return;

  const severity = yzFiles.length >= 15 || (yzFiles.length >= 8 && fileRatio >= 0.12) ? 'medium' : 'info';
  const parts = [];
  if (filePressure) {
    const pct = Math.round(fileRatio * 100);
    const capNote = cfg?.fileSize?.defaultMaxLines ? ` (defaultMaxLines=${cfg.fileSize.defaultMaxLines})` : '';
    parts.push(`${yzFiles.length}/${denom} prod files (${pct}%) sit at >=90% of fileSize cap${capNote}`);
  }
  if (fnPressure) {
    const fnCapNote = cfg?.functionSize?.defaultMaxLines ? ` (defaultMaxLines=${cfg.functionSize.defaultMaxLines})` : '';
    parts.push(`${yzFns.length} functions sit at >=90% of functionSize cap${fnCapNote}`);
  }
  const sampleItems = filePressure && fnPressure
    ? [...yzFiles.slice(0, 3), ...yzFns.slice(0, 2)]
    : (filePressure ? yzFiles : yzFns).slice(0, 5);
  const evidence = sampleItems.map(i => ({
    tier: i.tier,
    target: `${i.target} (${i.current}/${i.cap}, ${i.pct}%)`,
    file: i.file,
    line: i.line ?? null,
  }));

  const defaultMaxLines = filePressure
    ? (cfg?.fileSize?.defaultMaxLines ?? null)
    : (cfg?.functionSize?.defaultMaxLines ?? null);

  anomalies.push({
    kind: 'CAP_CEILING_PRESSURE',
    severity,
    repo: repoName,
    path: repoPath,
    yellowZoneFiles: yzFiles.length,
    yellowZoneFns: yzFns.length,
    fileRatio: Number(fileRatio.toFixed(3)),
    defaultMaxLines,
    detail: `${parts.join('; ')} — cap may be too tight and forcing artificial splitting`,
    evidence,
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

function readFleetHistory(homeDir) {
  const histPath = path.join(resolveCodeRatchetHomeDir(homeDir), FLEET_HISTORY_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(histPath, 'utf8'));
    if (parsed?.v === FLEET_HISTORY_VERSION && parsed.days && typeof parsed.days === 'object') {
      return parsed.days;
    }
  } catch {
    /* fail-open when history is missing or corrupt */
  }
  return {};
}

function writeFleetHistory(days, homeDir) {
  const histPath = path.join(resolveCodeRatchetHomeDir(homeDir), FLEET_HISTORY_FILENAME);
  const tmp = `${histPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(histPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify({ v: FLEET_HISTORY_VERSION, days }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, histPath);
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

function buildDailyFleetSnapshot(nowIso, repos, anomalies, scorecard) {
  const anomaliesBySeverity = { high: 0, medium: 0, warn: 0, info: 0 };
  const anomaliesByKind = {};
  for (const a of anomalies) {
    const sev = a?.severity ?? 'info';
    anomaliesBySeverity[sev] = (anomaliesBySeverity[sev] ?? 0) + 1;
    const kind = a?.kind ?? 'UNKNOWN';
    anomaliesByKind[kind] = (anomaliesByKind[kind] ?? 0) + 1;
  }
  const debt = { P0: 0, P1: 0, P2: 0, P3: 0, total: 0 };
  for (const r of repos) {
    const c = r?.debt?.counts ?? {};
    debt.P0 += c.P0 ?? 0;
    debt.P1 += c.P1 ?? 0;
    debt.P2 += c.P2 ?? 0;
    debt.P3 += c.P3 ?? 0;
    debt.total += r?.debt?.totalItems ?? 0;
  }
  const failCount = repos.filter(r => !r.ok).length;
  return {
    date: nowIso.slice(0, 10),
    updatedAt: nowIso,
    repoCount: repos.length,
    passCount: repos.length - failCount,
    failCount,
    anomalyCount: anomalies.length,
    anomaliesBySeverity,
    anomaliesByKind,
    debt,
    totals: {
      totalBlocked: scorecard?.totals?.totalBlocked ?? 0,
      baselinesTightened: scorecard?.totals?.baselinesTightened ?? 0,
      docSyncReminders48h: scorecard?.totals?.docSyncReminders48h ?? 0,
      docSyncRefReminders48h: scorecard?.totals?.docSyncRefReminders48h ?? 0,
    },
  };
}

function recordAndDiffFleetTrend(nowIso, repos, anomalies, scorecard, homeDir) {
  const todayKey = nowIso.slice(0, 10);
  const existing = readFleetHistory(homeDir);
  const todaySnap = buildDailyFleetSnapshot(nowIso, repos, anomalies, scorecard);
  const prevKey = Object.keys(existing).filter(k => k < todayKey).sort().pop() ?? null;
  const prev = prevKey ? existing[prevKey] : null;
  const merged = { ...existing, [todayKey]: todaySnap };
  const keptKeys = Object.keys(merged).sort().slice(-MAX_FLEET_HISTORY_DAYS);
  const pruned = Object.fromEntries(keptKeys.map(k => [k, merged[k]]));
  writeFleetHistory(pruned, homeDir);
  if (!prev) return { previousDate: null, historyDays: keptKeys.length, delta: null };
  return {
    previousDate: prev.date ?? prevKey,
    historyDays: keptKeys.length,
    delta: {
      repoCount: todaySnap.repoCount - (prev.repoCount ?? 0),
      passCount: todaySnap.passCount - (prev.passCount ?? 0),
      failCount: todaySnap.failCount - (prev.failCount ?? 0),
      anomalyCount: todaySnap.anomalyCount - (prev.anomalyCount ?? 0),
      highAnomalies: todaySnap.anomaliesBySeverity.high - (prev.anomaliesBySeverity?.high ?? 0),
      debtP0: todaySnap.debt.P0 - (prev.debt?.P0 ?? 0),
      debtP1: todaySnap.debt.P1 - (prev.debt?.P1 ?? 0),
      debtP2: todaySnap.debt.P2 - (prev.debt?.P2 ?? 0),
      debtP3: todaySnap.debt.P3 - (prev.debt?.P3 ?? 0),
      totalBlocked: todaySnap.totals.totalBlocked - (prev.totals?.totalBlocked ?? 0),
      baselinesTightened: todaySnap.totals.baselinesTightened - (prev.totals?.baselinesTightened ?? 0),
    },
  };
}

function scanMjsMaxMtime(dir) {
  let maxMtime = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) maxMtime = Math.max(maxMtime, scanMjsMaxMtime(full));
      else if (entry.isFile() && entry.name.endsWith('.mjs')) maxMtime = Math.max(maxMtime, fs.statSync(full).mtimeMs);
    }
  } catch { /* ignore */ }
  return maxMtime;
}

function computeEngineSignature() {
  return `gen${CURRENT_ENGINE_GEN}:${Math.round(scanMjsMaxMtime(SRC_DIR))}`;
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
  const health = summarizeRecentHealth(stats, nowIso);
  collectStatAnomalies(repoName, repoPath, stats, cfg, statAnomalies, {
    nowMs: Date.parse(nowIso),
    byRule2d: health.byRule2d,
    askedByRule2d: health.askedByRule2d,
  });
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
    docSyncReminders: stats.docSyncReminders ?? 0,
    docSyncRefReminders: stats.docSyncRefReminders ?? 0,
    lastNoUndefSkippedReason: stats.lastNoUndefSkippedReason ?? null,
    internalErrors: stats.internalErrors ?? 0,
    internalErrors2d: health.internalErrors2d,
    skipReasons: stats.skipReasons ?? {},
    skipReasons2d: health.skipReasons2d,
    maxHookMs: stats.maxHookMs ?? 0,
    maxPreEditMs: stats.maxPreEditMs ?? 0,
    maxShellCommitMs: stats.maxShellCommitMs ?? 0,
    approvals: stats.approvals ?? 0,
    approvalsByRule: stats.approvalsByRule ?? {},
    onboardingApprovals: stats.onboardingApprovals ?? 0,
    onboardingByRule: stats.onboardingByRule ?? {},
    tightenedByRule: stats.tightenedByRule ?? {},
    baselineInitial: stats.baselineInitial ?? {},
    autoTightens: stats.autoTightens ?? 0,
    baselinesTightened: stats.baselinesTightened ?? 0,
    byRule: stats.byRule ?? {},
    bypassedByRule: stats.bypassedByRule ?? {},
    ruleEpisodes: stats.ruleEpisodes ?? {},
    reminderOutcomes: stats.reminderOutcomes ?? null,
    preEditAskOutcomes: stats.preEditAskOutcomes ?? null,
  } : null;
  const nuCfg = resolveNoUndefConfig(cfg?.noUndef);
  const patternIds = Array.isArray(cfg?.patterns)
    ? [...new Set(cfg.patterns.map(p => (typeof p?.id === 'string' ? p.id.trim() : '')).filter(Boolean))]
    : [];
  const layoutRuleIds = Array.isArray(cfg?.layout?.rules)
    ? [...new Set(cfg.layout.rules.map(r => (typeof r?.id === 'string' ? r.id.trim() : '')).filter(Boolean))]
    : [];
  return {
    recent2d: summarizeRecentDaily(stats, nowIso, health),
    statsSummary,
    baselineCounts: extractBaselineCountsFromConfig(cfg),
    patternIds,
    patternBaselines: extractPatternBaselineCountsFromConfig(cfg),
    layoutRuleIds,
    noUndefMode: nuCfg.mode,
    statAnomalies,
  };
}

function buildRepoFromCache(cached, repoPath, gitState, cacheReason, nowIso) {
  const name = path.basename(repoPath);
  const stats = readRepoStats(repoPath);
  const cfg = readRepoConfigSafe(repoPath);
  const {
    recent2d, statsSummary, baselineCounts, patternIds, patternBaselines, layoutRuleIds, noUndefMode, statAnomalies,
  } = buildStatsSection(name, repoPath, stats, cfg, nowIso);
  const noUndefSkippedReason = stats && stats.lastNoUndefSkippedReason !== undefined
    ? stats.lastNoUndefSkippedReason
    : (cached.repo.noUndefSkippedReason ?? null);
  return {
    ...cached.repo,
    dirtyFiles: gitState.dirtyFiles, scanMs: 0, cached: true, cacheReason,
    lastCommitAt: gitState.lastCommitTs ? new Date(gitState.lastCommitTs * 1000).toISOString() : null,
    noUndefSkippedReason, recent2d, statsSummary, baselineCounts, patternIds, patternBaselines, layoutRuleIds, noUndefMode,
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
  collectArchAnomalies(name, repoPath, debt.arch, scanAnomalies);
  collectCapCeilingAnomalies(name, repoPath, debt, cfg, checkRes.scannedFiles, scanAnomalies);
  const {
    recent2d, statsSummary, baselineCounts, patternIds, patternBaselines, layoutRuleIds, noUndefMode, statAnomalies,
  } = buildStatsSection(name, repoPath, stats, cfg, nowIso);
  const lastCommitAt = gitState.lastCommitTs ? new Date(gitState.lastCommitTs * 1000).toISOString() : null;
  const yellowZoneFiles = debt.tiers.P3.items.filter(i => i.kind === 'yellow-zone-file' && !i.isStylesheet).length;
  const yellowZoneFns = debt.tiers.P2.items.filter(i => i.kind === 'yellow-zone-function').length;

  const repo = {
    name, path: repoPath, ok: checkRes.ok, engineGen: cfg?.engineGen ?? 1,
    scannedFiles: checkRes.scannedFiles, ruleCount: checkRes.ruleCount, errorCount: checkRes.errors.length,
    tightenHintsCount: checkRes.tightenHints.length, noUndefMode,
    noUndefSkippedReason: checkRes.noUndefSkippedReason ?? null, baselineCounts,
    patternIds, patternBaselines, layoutRuleIds,
    dirtyFiles: gitState.dirtyFiles, scanMs, cached: false, cacheReason: null, lastCommitAt,
    arch: summarizeRepoArch(debt.arch),
    debt: {
      totalItems: debt.totalItems, frozenTotal: debt.frozenTotal, yellowZoneTotal: debt.yellowZoneTotal,
      yellowZoneFiles, yellowZoneFns,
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
  const nowIso = typeof options.now === 'string' ? options.now : new Date().toISOString();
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
    ? readGlobalInternalErrors({ homeDir: options.homeDir, maxAgeDays: RADAR_WINDOW_DAYS, now: nowIso })
    : [];
  if (globalInternalErrors.length > 0) {
    collectHealthAnomalies('global', null, {
      isGlobal: true,
      internalErrors2d: globalInternalErrors.length,
      recentInternalErrors: globalInternalErrors,
    }, anomalies);
  }

  const scorecard = buildFleetScorecard(repos);
  collectPrecisionAnomalies(repos, scorecard, anomalies);
  const shouldRecordHistory = canUseCache && (!explicitRepos || options.recordHistory === true);
  const trend = shouldRecordHistory
    ? recordAndDiffFleetTrend(nowIso, repos, anomalies, scorecard, options.homeDir)
    : null;

  const failCount = repos.filter(r => !r.ok).length;
  const hasScanError = anomalies.some(a => a.kind === 'REPO_SCAN_ERROR');
  return {
    ok: failCount === 0 && !hasScanError,
    generatedAt: nowIso,
    windowDays: RADAR_WINDOW_DAYS,
    repoCount: repos.length,
    passCount: repos.filter(r => r.ok).length,
    failCount,
    anomalyCount: anomalies.length,
    globalInternalErrors,
    scorecard,
    trend,
    repos,
    anomalies,
  };
}
