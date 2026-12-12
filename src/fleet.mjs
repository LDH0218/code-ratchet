import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CONFIG_NAME, listGitChangedRelFiles, runCheck } from './core.mjs';
import { analyzeDebt } from './debt.mjs';
import { scanFunctions } from './scanner.mjs';
import { parseErrorLocation, readKnownRepos, readRepoStats, writeKnownRepos } from './stats.mjs';

const SLOW_SCAN_MS = 3000;

function extractErrorRuleTag(errLine) {
  const m = String(errLine ?? '').match(/^\[([^\]]+)\]/);
  return m ? m[1] : 'other';
}

function readCachedFileLines(repoPath, relFile, fileCache) {
  if (!relFile) return null;
  let lines = fileCache.get(relFile);
  if (lines === undefined) {
    try {
      lines = fs.readFileSync(path.join(repoPath, relFile), 'utf8').split('\n');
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

function summarizeRecentDaily(stats, todayIso) {
  const daily = stats?.daily;
  if (!daily || typeof daily !== 'object') return null;
  const today = todayIso.slice(0, 10);
  const yestDate = new Date(Date.parse(`${today}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  const out = {
    hookPass: 0, hookBlocked: 0, hookBypassed: 0,
    preEditAllow: 0, preEditBlocked: 0, preEditAsked: 0,
    approvals: 0, autoTightens: 0, violations: 0,
  };
  let hasAny = false;
  for (const k of [today, yestDate]) {
    const b = daily[k];
    if (!b) continue;
    hasAny = true;
    for (const field of Object.keys(out)) out[field] += b[field] ?? 0;
  }
  return hasAny ? out : null;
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

function collectStatAnomalies(repoName, repoPath, stats, cfg, anomalies) {
  if (!stats) return;
  const recent = Array.isArray(stats.recent) ? stats.recent : [];
  const bypasses = recent.filter(e => e.kind === 'bypassed');
  if (bypasses.length > 0 || (stats.hookBypassed ?? 0) > 0) {
    anomalies.push({
      kind: 'HOOK_BYPASS_FRICTION',
      severity: 'high',
      repo: repoName,
      path: repoPath,
      count: stats.hookBypassed ?? bypasses.length,
      detail: formatBypassDetail(bypasses[0], stats.hookBypassed),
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

function inspectSingleRepo(repoPath, nowIso, options) {
  const name = path.basename(repoPath);
  const t0 = performance.now();
  const checkRes = runCheck(repoPath, { readOnly: true, skipExtraChecks: options.skipExtraChecks !== false });
  const scanMs = Math.round(performance.now() - t0);
  const stats = readRepoStats(repoPath);
  const debt = analyzeDebt(repoPath);
  const changed = listGitChangedRelFiles(repoPath);
  const dirtyFiles = changed ? changed.size : null;
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(repoPath, CONFIG_NAME), 'utf8'));
  } catch {
    /* ignore */
  }
  const fileCache = new Map();
  const anomalies = [];
  collectCheckAnomalies(name, repoPath, checkRes, dirtyFiles, scanMs, fileCache, anomalies);
  collectStatAnomalies(name, repoPath, stats, cfg, anomalies);
  collectDebtCalibrationSamples(name, repoPath, checkRes, debt, cfg, fileCache, anomalies);

  return {
    name,
    path: repoPath,
    ok: checkRes.ok,
    engineGen: cfg?.engineGen ?? 1,
    scannedFiles: checkRes.scannedFiles,
    ruleCount: checkRes.ruleCount,
    errorCount: checkRes.errors.length,
    tightenHintsCount: checkRes.tightenHints.length,
    dirtyFiles,
    scanMs,
    debt: {
      totalItems: debt.totalItems,
      frozenTotal: debt.frozenTotal,
      yellowZoneTotal: debt.yellowZoneTotal,
      counts: {
        P0: debt.tiers.P0.count, P1: debt.tiers.P1.count,
        P2: debt.tiers.P2.count, P3: debt.tiers.P3.count,
      },
    },
    recent2d: summarizeRecentDaily(stats, nowIso),
    statsSummary: stats ? {
      since: String(stats.since ?? '').slice(0, 10),
      lastRunAt: stats.lastRunAt,
      runs: stats.runs,
      hookPass: stats.hookPass ?? 0,
      hookBlocked: stats.hookBlocked ?? 0,
      hookBypassed: stats.hookBypassed ?? 0,
      preEditAllow: stats.preEditAllow ?? 0,
      preEditBlocked: stats.preEditBlocked ?? 0,
      preEditAsked: stats.preEditAsked ?? 0,
      approvals: stats.approvals ?? 0,
      autoTightens: stats.autoTightens ?? 0,
      baselinesTightened: stats.baselinesTightened ?? 0,
      byRule: stats.byRule ?? {},
    } : null,
    anomalies,
  };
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

  const repos = [];
  const anomalies = [];
  for (const entry of activeEntries) {
    try {
      const rec = inspectSingleRepo(entry.path, nowIso, options);
      repos.push(rec);
      anomalies.push(...rec.anomalies);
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

  return {
    generatedAt: nowIso,
    repoCount: repos.length,
    passCount: repos.filter(r => r.ok).length,
    failCount: repos.filter(r => !r.ok).length,
    anomalyCount: anomalies.length,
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
  if (ev.snippet) {
    for (const sLine of ev.snippet.split('\n')) lines.push(`          | ${sLine}`);
  }
  return lines;
}

/**
 * Render fleet diagnostics and evidence-backed self-audit anomaly signals into terminal-ready lines.
 */
export function formatFleetDiagnosticsReport(fleet) {
  if (!fleet || fleet.repoCount === 0) {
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
    const meta = `[gen=${r.engineGen} · ${r.scannedFiles}f · ${r.scanMs}ms · ${cleanTag}]`;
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
  return lines;
}
