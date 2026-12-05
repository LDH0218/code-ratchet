import fs from 'node:fs';
import path from 'node:path';

export const STATS_FILENAME = 'code-ratchet.stats.json';
const STATS_VERSION = 1;
const MAX_RECENT_EVENTS = 8;

export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const match = text.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        if (fs.statSync(resolved).isDirectory()) return resolved;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function createEmptyStats(nowIso) {
  return {
    v: STATS_VERSION,
    since: nowIso,
    lastRunAt: nowIso,
    lastBlockedAt: null,
    runs: { hook: 0, preEdit: 0, cli: 0 },
    hookPass: 0,
    hookBlocked: 0,
    preEditBlocked: 0,
    preEditAsked: 0,
    approvals: 0,
    totalViolationsCaught: 0,
    byRule: {},
    autoTightens: 0,
    baselinesTightened: 0,
    autoUpgrades: 0,
    surgicalHints: 0,
    recent: [],
  };
}

function extractRuleTag(errLine) {
  const match = String(errLine ?? '').match(/^\[([^\]]+)\]/);
  return match ? match[1] : 'other';
}

export function readRepoStats(root) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const statsPath = path.join(gitDir, STATS_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    if (parsed?.v === STATS_VERSION && parsed.runs && typeof parsed.byRule === 'object') {
      return parsed;
    }
  } catch {
    /* fail-open on missing or corrupt stats */
  }
  return null;
}

function appendRecent(stats, entry) {
  stats.recent = [entry, ...(Array.isArray(stats.recent) ? stats.recent : [])].slice(0, MAX_RECENT_EVENTS);
}

function tallyErrorsByRule(stats, errors, countHints) {
  const ruleSet = new Set();
  for (const err of errors) {
    const rule = extractRuleTag(err);
    stats.byRule[rule] = (stats.byRule[rule] ?? 0) + 1;
    ruleSet.add(rule);
    if (countHints && (String(err).includes('surgical split hint:') || String(err).includes('surgical fn hint:'))) {
      stats.surgicalHints = (stats.surgicalHints ?? 0) + 1;
    }
  }
  return [...ruleSet].slice(0, 4).join(', ');
}

function applyOutcome(stats, source, nowIso, event) {
  const errors = Array.isArray(event.errors) ? event.errors : [];
  if (event.blocked) {
    if (source === 'hook') stats.hookBlocked = (stats.hookBlocked ?? 0) + 1;
    else if (source === 'pre-edit') stats.preEditBlocked = (stats.preEditBlocked ?? 0) + 1;
    stats.lastBlockedAt = nowIso;
    stats.totalViolationsCaught = (stats.totalViolationsCaught ?? 0) + errors.length;
    const rulesPreview = tallyErrorsByRule(stats, errors, true);
    appendRecent(stats, {
      at: nowIso,
      source,
      kind: 'blocked',
      detail: `${errors.length} violation(s)${rulesPreview ? `: ${rulesPreview}` : ''}`,
    });
    return;
  }
  if (event.asked) {
    stats.preEditAsked = (stats.preEditAsked ?? 0) + 1;
    const rulesPreview = tallyErrorsByRule(stats, errors, false);
    appendRecent(stats, {
      at: nowIso,
      source,
      kind: 'asked',
      detail: `${errors.length} confirmation(s)${rulesPreview ? `: ${rulesPreview}` : ''}`,
    });
    return;
  }
  if (event.approved) {
    stats.approvals = (stats.approvals ?? 0) + 1;
    appendRecent(stats, {
      at: nowIso,
      source,
      kind: 'approved',
      detail: `approved ${event.approved} baseline change(s)`,
    });
    return;
  }
  if (source === 'hook') stats.hookPass = (stats.hookPass ?? 0) + 1;
  const tightened = Number(event.baselinesTightened ?? 0);
  if (tightened > 0) {
    stats.autoTightens = (stats.autoTightens ?? 0) + 1;
    stats.baselinesTightened = (stats.baselinesTightened ?? 0) + tightened;
    appendRecent(stats, {
      at: nowIso,
      source,
      kind: 'tightened',
      detail: `auto-tightened ${tightened} baseline(s)`,
    });
  }
}

export function recordRunStats(root, event = {}) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const statsPath = path.join(gitDir, STATS_FILENAME);
  const nowIso = new Date().toISOString();
  const stats = readRepoStats(root) ?? createEmptyStats(nowIso);
  const source = event.source === 'cli' ? 'cli' : event.source === 'pre-edit' ? 'pre-edit' : 'hook';
  const runKey = source === 'pre-edit' ? 'preEdit' : source;

  stats.lastRunAt = nowIso;
  stats.runs[runKey] = (stats.runs[runKey] ?? 0) + 1;

  if (event.autoUpgraded) {
    stats.autoUpgrades = (stats.autoUpgrades ?? 0) + 1;
    appendRecent(stats, { at: nowIso, source, kind: 'upgraded', detail: 'auto-upgraded .ratchet.json rules' });
  }
  applyOutcome(stats, source, nowIso, event);

  try {
    const tmp = `${statsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, statsPath);
  } catch {
    /* fail-open on read-only or concurrent stats write */
  }
  return stats;
}

export function formatRepoStatsLines(stats) {
  if (!stats) {
    return ['  Local activity  : no runs recorded yet (tracking starts on next Stop-hook or check run)'];
  }
  const since = String(stats.since ?? '').slice(0, 10) || 'unknown';
  const preBlocked = stats.preEditBlocked ?? 0;
  const preAsked = stats.preEditAsked ?? 0;
  const preNote = preBlocked || preAsked ? ` · ${preBlocked + preAsked} Pre-edit (${preBlocked} blocked, ${preAsked} ask)` : '';
  const hookPart = `${stats.runs.hook ?? 0} Stop-hook (${stats.hookPass ?? 0} pass, ${stats.hookBlocked ?? 0} blocked)`;
  const lines = [
    `[code-ratchet] Local activity (since ${since}):`,
    `  Runs            : ${hookPart}${preNote} · ${stats.runs.cli ?? 0} CLI`,
  ];
  const topRules = Object.entries(stats.byRule ?? {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  lines.push(
    `  Caught          : ${stats.totalViolationsCaught ?? 0} regression(s)${topRules ? ` (${topRules})` : ''}`
  );
  const hintNote = stats.surgicalHints ? ` · ${stats.surgicalHints} surgical hint(s)` : '';
  const approveNote = stats.approvals ? ` · ${stats.approvals} approval(s)` : '';
  const tightStr = `${stats.autoTightens ?? 0} auto-tighten(s) (${stats.baselinesTightened ?? 0} baselines lowered)`;
  lines.push(`  Auto-ratcheted  : ${tightStr} · ${stats.autoUpgrades ?? 0} auto-upgrade(s)${hintNote}${approveNote}`);
  const recent = Array.isArray(stats.recent) ? stats.recent.slice(0, 4) : [];
  if (recent.length > 0) {
    lines.push('  Recent events   :');
    for (const item of recent) {
      const ts = String(item.at ?? '').replace('T', ' ').slice(0, 16);
      lines.push(`    - ${ts} [${item.source}] ${item.kind}: ${item.detail}`);
    }
  }
  return lines;
}
