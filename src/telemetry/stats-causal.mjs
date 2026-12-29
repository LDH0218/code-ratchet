import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bumpDailyBucket, extractRuleTags, parseErrorLocation } from './stats-outcomes.mjs';

const CAUSAL_PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_EPISODES = 32;
const MAX_PENDING_REMINDERS = 12;
const MAX_PENDING_ASKS = 12;
const MAX_FINGERPRINT_BYTES = 512 * 1024;
const REMINDER_KINDS = ['docSync', 'parity', 'surgicalHint'];

function createEmptyReminderOutcomes() {
  return {
    docSync: { sent: 0, adopted: 0, ignored: 0 },
    parity: { sent: 0, adopted: 0, ignored: 0 },
    surgicalHint: { sent: 0, adopted: 0, ignored: 0 },
  };
}

export function createEmptyCausalStats() {
  return {
    bypassedByRule: {},
    ruleEpisodes: {},
    reminderOutcomes: createEmptyReminderOutcomes(),
    preEditAskOutcomes: { allowed: 0, denied: 0, byRule: {} },
    pendingCausal: { blockedEpisodes: {}, reminders: [], asks: [] },
  };
}

function ensureCausalStatsFields(stats) {
  if (!stats.bypassedByRule || typeof stats.bypassedByRule !== 'object') stats.bypassedByRule = {};
  if (!stats.ruleEpisodes || typeof stats.ruleEpisodes !== 'object') stats.ruleEpisodes = {};
  if (!stats.reminderOutcomes || typeof stats.reminderOutcomes !== 'object') {
    stats.reminderOutcomes = createEmptyReminderOutcomes();
  }
  for (const k of REMINDER_KINDS) {
    const cur = stats.reminderOutcomes[k];
    stats.reminderOutcomes[k] = cur && typeof cur === 'object'
      ? { sent: Number(cur.sent ?? 0), adopted: Number(cur.adopted ?? 0), ignored: Number(cur.ignored ?? 0) }
      : { sent: 0, adopted: 0, ignored: 0 };
  }
  if (!stats.preEditAskOutcomes || typeof stats.preEditAskOutcomes !== 'object') {
    stats.preEditAskOutcomes = { allowed: 0, denied: 0, byRule: {} };
  }
  stats.preEditAskOutcomes.allowed = Number(stats.preEditAskOutcomes.allowed ?? 0);
  stats.preEditAskOutcomes.denied = Number(stats.preEditAskOutcomes.denied ?? 0);
  if (!stats.preEditAskOutcomes.byRule || typeof stats.preEditAskOutcomes.byRule !== 'object') {
    stats.preEditAskOutcomes.byRule = {};
  }
  if (!stats.pendingCausal || typeof stats.pendingCausal !== 'object') {
    stats.pendingCausal = { blockedEpisodes: {}, reminders: [], asks: [] };
  }
  if (!stats.pendingCausal.blockedEpisodes || typeof stats.pendingCausal.blockedEpisodes !== 'object') {
    stats.pendingCausal.blockedEpisodes = {};
  }
  if (!Array.isArray(stats.pendingCausal.reminders)) stats.pendingCausal.reminders = [];
  if (!Array.isArray(stats.pendingCausal.asks)) stats.pendingCausal.asks = [];
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

function readSmallFileSafe(root, rel) {
  if (!root || !rel || typeof rel !== 'string') return null;
  const full = path.isAbsolute(rel) ? rel : path.join(root, rel);
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > MAX_FINGERPRINT_BYTES) return null;
    return fs.readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

function snapshotFileState(root, rel) {
  const text = readSmallFileSafe(root, rel);
  if (text === null) return { exists: false, hash: null, lines: 0 };
  return { exists: true, hash: sha1Short(text), lines: text.split('\n').length };
}

function isExpired(iso, nowMs) {
  const ts = Date.parse(iso);
  return !Number.isFinite(ts) || (nowMs - ts) > CAUSAL_PENDING_TTL_MS;
}

function bumpDailyRuleCounter(stats, nowIso, mapField, rule) {
  const day = String(nowIso ?? '').slice(0, 10);
  if (!day || !rule) return;
  if (!stats.daily || typeof stats.daily !== 'object') stats.daily = {};
  if (!stats.daily[day] || typeof stats.daily[day] !== 'object') stats.daily[day] = {};
  const bucket = stats.daily[day];
  if (!bucket[mapField] || typeof bucket[mapField] !== 'object') bucket[mapField] = {};
  bucket[mapField][rule] = (bucket[mapField][rule] ?? 0) + 1;
}

function ensureRuleEpisode(stats, rule) {
  const cur = stats.ruleEpisodes[rule];
  if (cur && typeof cur === 'object') {
    cur.resolved = Number(cur.resolved ?? 0);
    cur.totalBlocks = Number(cur.totalBlocks ?? 0);
    cur.bypassed = Number(cur.bypassed ?? 0);
    return cur;
  }
  const fresh = { resolved: 0, totalBlocks: 0, bypassed: 0 };
  stats.ruleEpisodes[rule] = fresh;
  return fresh;
}

function recordAskOutcome(stats, nowIso, ask, decision) {
  const field = decision === 'allowed' ? 'allowed' : 'denied';
  stats.preEditAskOutcomes[field] += 1;
  bumpDailyBucket(stats, nowIso, field === 'allowed' ? 'preEditAskAllowed' : 'preEditAskDenied');
  const rules = Array.isArray(ask.rules) && ask.rules.length > 0 ? ask.rules : ['other'];
  for (const rule of rules) {
    const entry = stats.preEditAskOutcomes.byRule[rule] ?? { allowed: 0, denied: 0 };
    entry[field] = Number(entry[field] ?? 0) + 1;
    stats.preEditAskOutcomes.byRule[rule] = entry;
  }
}

function evaluatePendingAskOnDisk(root, ask) {
  const text = readSmallFileSafe(root, ask.file);
  if (text === null) return ask.beforeExists ? 'allowed' : 'denied';
  const curHash = sha1Short(text);
  if (ask.projectedHash && curHash === ask.projectedHash) return 'allowed';
  if (ask.beforeHash && curHash === ask.beforeHash) return 'denied';
  const needles = Array.isArray(ask.addedNeedles) ? ask.addedNeedles.filter(Boolean) : [];
  if (needles.length > 0) return needles.some(n => text.includes(n)) ? 'allowed' : 'denied';
  return ask.beforeHash ? 'allowed' : 'denied';
}

function settlePendingAsks(root, stats, nowIso, nowMs) {
  const pending = stats.pendingCausal.asks;
  if (pending.length === 0) return;
  for (const ask of pending) {
    if (isExpired(ask.at, nowMs)) continue;
    const verdict = evaluatePendingAskOnDisk(root, ask);
    recordAskOutcome(stats, nowIso, ask, verdict);
  }
  stats.pendingCausal.asks = [];
}

function enqueuePendingAsks(root, stats, nowIso, askMeta) {
  if (!Array.isArray(askMeta) || askMeta.length === 0) return;
  for (const item of askMeta) {
    if (!item?.file) continue;
    const before = typeof item.beforeHash === 'string'
      ? { exists: Boolean(item.beforeExists), hash: item.beforeHash }
      : snapshotFileState(root, item.file);
    stats.pendingCausal.asks.push({
      at: nowIso,
      file: item.file,
      rules: Array.isArray(item.rules) && item.rules.length > 0 ? [...new Set(item.rules)] : ['other'],
      beforeExists: Boolean(before.exists),
      beforeHash: before.hash,
      projectedHash: typeof item.projectedHash === 'string' ? item.projectedHash : null,
      addedNeedles: Array.isArray(item.addedNeedles) ? item.addedNeedles.slice(0, 4) : [],
    });
  }
  if (stats.pendingCausal.asks.length > MAX_PENDING_ASKS) {
    stats.pendingCausal.asks = stats.pendingCausal.asks.slice(-MAX_PENDING_ASKS);
  }
}

function bumpReminderOutcome(stats, nowIso, kind, outcome) {
  const bucket = stats.reminderOutcomes[kind];
  if (!bucket) return;
  bucket[outcome] = Number(bucket[outcome] ?? 0) + 1;
  const suffix = outcome === 'adopted' ? 'Adopted' : 'Ignored';
  bumpDailyBucket(stats, nowIso, `${kind}${suffix}`);
}

function hasAnyTargetChanged(root, reminder, touchedSet) {
  for (const rel of reminder.targetFiles ?? []) {
    if (touchedSet.has(rel)) return true;
    const prev = reminder.snapshots?.[rel];
    const cur = snapshotFileState(root, rel);
    if (!prev) {
      if (cur.exists) return true;
      continue;
    }
    if (cur.exists !== prev.exists || cur.hash !== prev.hash) return true;
  }
  return false;
}

function isSurgicalHintAdopted(root, reminder, touchedSet, activeErrorFiles) {
  const rel = reminder.targetFiles?.[0];
  if (!rel) return false;
  const prev = reminder.snapshots?.[rel];
  const cur = snapshotFileState(root, rel);
  if (!prev) return false;
  if (cur.exists === prev.exists && cur.hash === prev.hash) return false;
  if (cur.lines < prev.lines) return true;
  return !activeErrorFiles.has(rel) && touchedSet.has(rel);
}

function settlePendingReminders(ctx) {
  const { root, stats, source, nowIso, nowMs, event, errorFiles } = ctx;
  const pending = stats.pendingCausal.reminders;
  if (pending.length === 0) return;
  const touchedSet = new Set(Array.isArray(event.touchedFiles) ? event.touchedFiles : []);
  const isCommitPass = !event.blocked && !event.skipped && !event.bypassed && (
    source === 'commit-gate' || (source === 'pre-edit' && event.durationKind === 'shell-commit')
  );
  const isCleanPass = !event.blocked && !event.skipped && !event.bypassed && (source === 'hook' || isCommitPass);
  const remaining = [];

  for (const rem of pending) {
    if (isExpired(rem.at, nowMs)) {
      bumpReminderOutcome(stats, nowIso, rem.kind, 'ignored');
      continue;
    }
    if (rem.kind === 'surgicalHint') {
      if (isSurgicalHintAdopted(root, rem, touchedSet, errorFiles)) {
        bumpReminderOutcome(stats, nowIso, 'surgicalHint', 'adopted');
      } else if (event.bypassed || event.approved || isCleanPass) {
        bumpReminderOutcome(stats, nowIso, 'surgicalHint', 'ignored');
      } else {
        remaining.push(rem);
      }
      continue;
    }
    if (hasAnyTargetChanged(root, rem, touchedSet)) {
      bumpReminderOutcome(stats, nowIso, rem.kind, 'adopted');
      continue;
    }
    const retriggeredSame = (rem.kind === 'docSync' && Boolean(event.docSyncReminder)) ||
      (rem.kind === 'parity' && Boolean(event.parityReminder));
    if (isCommitPass && !retriggeredSame) {
      bumpReminderOutcome(stats, nowIso, rem.kind, 'ignored');
      continue;
    }
    remaining.push(rem);
  }
  stats.pendingCausal.reminders = remaining;
}

function enqueueReminder(root, stats, nowIso, kind, targetFiles) {
  const cleanTargets = [...new Set((targetFiles ?? []).filter(f => typeof f === 'string' && f))].slice(0, 8);
  stats.reminderOutcomes[kind].sent += 1;
  if (cleanTargets.length === 0) return;
  const snapshots = {};
  for (const rel of cleanTargets) snapshots[rel] = snapshotFileState(root, rel);
  stats.pendingCausal.reminders.push({ kind, at: nowIso, targetFiles: cleanTargets, snapshots });
  if (stats.pendingCausal.reminders.length > MAX_PENDING_REMINDERS) {
    stats.pendingCausal.reminders = stats.pendingCausal.reminders.slice(-MAX_PENDING_REMINDERS);
  }
}

function extractSurgicalHintFiles(errors) {
  const files = new Set();
  for (const err of errors) {
    const text = String(err ?? '');
    if (!text.includes('surgical split hint:') && !text.includes('surgical fn hint:')) continue;
    const { file } = parseErrorLocation(text);
    if (file) files.add(file);
  }
  return [...files];
}

function isCommitScopeRule(rule) {
  return rule.startsWith('commit:') || rule === 'commit-gate';
}

function resolveEpisode(stats, rule, episodes) {
  const ep = episodes[rule];
  if (!ep) return;
  const rec = ensureRuleEpisode(stats, rule);
  rec.resolved += 1;
  rec.totalBlocks += Math.max(1, Number(ep.count ?? 1));
  delete episodes[rule];
}

function pruneExpiredEpisodes(episodes, nowMs) {
  for (const [rule, ep] of Object.entries(episodes)) {
    if (!ep || isExpired(ep.lastAt, nowMs)) delete episodes[rule];
  }
}

function trimEpisodesCap(episodes) {
  const entries = Object.entries(episodes);
  if (entries.length <= MAX_PENDING_EPISODES) return;
  entries.sort((a, b) => Date.parse(b[1]?.lastAt ?? '') - Date.parse(a[1]?.lastAt ?? ''));
  for (const [rule] of entries.slice(MAX_PENDING_EPISODES)) delete episodes[rule];
}

function inferBypassRulesFromPending(episodes, files) {
  const fileSet = new Set(Array.isArray(files) ? files : []);
  const hookEps = Object.entries(episodes).filter(([, ep]) =>
    Array.isArray(ep.sources) ? ep.sources.includes('hook') : true
  );
  if (fileSet.size > 0) {
    const byFile = hookEps.filter(([, ep]) => (ep.files ?? []).some(f => fileSet.has(f)));
    if (byFile.length > 0) return byFile.map(([rule]) => rule);
    return hookEps
      .filter(([, ep]) => !Array.isArray(ep.files) || ep.files.length === 0)
      .map(([rule]) => rule);
  }
  return hookEps.map(([rule]) => rule);
}

function recordBypassedEpisodes(stats, episodes, nowIso, event, errors) {
  const explicitRules = errors.length > 0 ? [...new Set(errors.flatMap(extractRuleTags))] : [];
  const rules = explicitRules.length > 0 ? explicitRules : inferBypassRulesFromPending(episodes, event.files);
  for (const rule of rules) {
    stats.bypassedByRule[rule] = (stats.bypassedByRule[rule] ?? 0) + 1;
    bumpDailyRuleCounter(stats, nowIso, 'bypassedByRule', rule);
    const rec = ensureRuleEpisode(stats, rule);
    rec.bypassed += 1;
    delete episodes[rule];
  }
  return { inferredBypassRules: explicitRules.length === 0 ? rules : [] };
}

function recordBlockedEpisodes(ctx, episodes) {
  const { stats, source, nowIso, event, errors, errorFiles } = ctx;
  const activeRules = new Set(errors.flatMap(extractRuleTags));
  const isShellCommit = source === 'pre-edit' && event.durationKind === 'shell-commit';
  const canResolveSameSource = source === 'hook' || source === 'commit-gate' || isShellCommit;
  if (canResolveSameSource) {
    for (const [rule, ep] of Object.entries(episodes)) {
      if (!activeRules.has(rule) && Array.isArray(ep.sources) && ep.sources.includes(source)) {
        resolveEpisode(stats, rule, episodes);
      }
    }
  }
  const files = [...errorFiles].slice(0, 6);
  for (const rule of activeRules) {
    const prev = episodes[rule];
    if (prev) {
      prev.count = Number(prev.count ?? 0) + 1;
      prev.lastAt = nowIso;
      prev.files = [...new Set([...(prev.files ?? []), ...files])].slice(0, 6);
      prev.sources = [...new Set([...(prev.sources ?? []), source])];
    } else {
      episodes[rule] = { count: 1, firstAt: nowIso, lastAt: nowIso, files, sources: [source] };
    }
  }
  trimEpisodesCap(episodes);
}

function shouldResolveEpisodeOnPass(rule, ep, source, isShellCommit, touchedSet) {
  const epSources = Array.isArray(ep.sources) ? ep.sources : [];
  const epFiles = Array.isArray(ep.files) ? ep.files : [];
  const fileMatch = touchedSet.size === 0 || epFiles.length === 0 || epFiles.some(f => touchedSet.has(f));
  if (source === 'hook') return epSources.includes('hook') || (epSources.includes('pre-edit') && fileMatch);
  if (source === 'commit-gate' || isShellCommit) return epSources.includes('commit-gate') || isCommitScopeRule(rule);
  if (source === 'pre-edit') return epSources.includes('pre-edit') && !isCommitScopeRule(rule) && fileMatch;
  return false;
}

function settlePassedEpisodes(stats, episodes, source, event) {
  const touchedSet = new Set(Array.isArray(event.touchedFiles) ? event.touchedFiles : []);
  const isShellCommit = source === 'pre-edit' && event.durationKind === 'shell-commit';
  for (const [rule, ep] of Object.entries(episodes)) {
    if (shouldResolveEpisodeOnPass(rule, ep, source, isShellCommit, touchedSet)) {
      resolveEpisode(stats, rule, episodes);
    }
  }
}

function updateBlockedEpisodes(ctx) {
  const { stats, source, nowIso, nowMs, event, errors } = ctx;
  const episodes = stats.pendingCausal.blockedEpisodes;
  pruneExpiredEpisodes(episodes, nowMs);
  if (event.bypassed) return recordBypassedEpisodes(stats, episodes, nowIso, event, errors);
  if (event.blocked) {
    recordBlockedEpisodes(ctx, episodes);
    return { inferredBypassRules: [] };
  }
  if (event.skipped || event.asked || event.approved || event.onboarded) {
    return { inferredBypassRules: [] };
  }
  settlePassedEpisodes(stats, episodes, source, event);
  return { inferredBypassRules: [] };
}

/**
 * Update causal telemetry state (rule retry/bypass episodes, reminder adoption, pre-edit ask resolution).
 */
export function applyCausalTelemetry({ root, stats, source, nowIso, event }) {
  ensureCausalStatsFields(stats);
  const nowMs = Date.parse(nowIso);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const errors = Array.isArray(event.errors) ? event.errors : [];
  const errorFiles = new Set();
  for (const err of errors) {
    const { file } = parseErrorLocation(err);
    if (file) errorFiles.add(file);
  }

  const ctx = { root, stats, source, nowIso, nowMs: safeNowMs, event, errors, errorFiles };
  settlePendingAsks(root, stats, nowIso, safeNowMs);
  settlePendingReminders(ctx);
  const { inferredBypassRules } = updateBlockedEpisodes(ctx);

  if (event.asked && Array.isArray(event.askMeta) && event.askMeta.length > 0) {
    enqueuePendingAsks(root, stats, nowIso, event.askMeta);
  }
  if (event.docSyncReminder) {
    enqueueReminder(root, stats, nowIso, 'docSync', event.docSyncTargets ?? []);
  }
  if (event.parityReminder) {
    enqueueReminder(root, stats, nowIso, 'parity', event.parityTargets ?? []);
  }
  if (event.blocked && errors.length > 0) {
    for (const file of extractSurgicalHintFiles(errors)) {
      enqueueReminder(root, stats, nowIso, 'surgicalHint', [file]);
    }
  }
  return { inferredBypassRules };
}

/**
 * Compute normalized causal effectiveness rates from a repo or merged stats object.
 */
export function summarizeCausalTelemetry(stats) {
  const bypassedByRule = { ...(stats?.bypassedByRule ?? {}) };
  const avgRetriesToResolveByRule = {};
  for (const [rule, ep] of Object.entries(stats?.ruleEpisodes ?? {})) {
    const resolved = Number(ep?.resolved ?? 0);
    const totalBlocks = Number(ep?.totalBlocks ?? 0);
    if (resolved > 0 && totalBlocks > 0) {
      avgRetriesToResolveByRule[rule] = Math.round((totalBlocks / resolved) * 100) / 100;
    }
  }

  const reminderAdoption = {};
  for (const kind of REMINDER_KINDS) {
    const cur = stats?.reminderOutcomes?.[kind] ?? {};
    const sent = Number(cur.sent ?? 0);
    const adopted = Number(cur.adopted ?? 0);
    const ignored = Number(cur.ignored ?? 0);
    const settled = adopted + ignored;
    reminderAdoption[kind] = {
      sent,
      adopted,
      ignored,
      adoptionPct: settled > 0 ? Math.round((adopted / settled) * 100) : null,
    };
  }

  const ask = stats?.preEditAskOutcomes ?? {};
  const allowed = Number(ask.allowed ?? 0);
  const denied = Number(ask.denied ?? 0);
  const settledAsks = allowed + denied;
  const byRule = {};
  for (const [rule, entry] of Object.entries(ask.byRule ?? {})) {
    const a = Number(entry?.allowed ?? 0);
    const d = Number(entry?.denied ?? 0);
    const t = a + d;
    byRule[rule] = { allowed: a, denied: d, allowPct: t > 0 ? Math.round((a / t) * 100) : null };
  }
  const preEditAskResolution = {
    asked: Number(stats?.preEditAsked ?? 0),
    allowed,
    denied,
    allowPct: settledAsks > 0 ? Math.round((allowed / settledAsks) * 100) : null,
    byRule,
  };

  return { bypassedByRule, avgRetriesToResolveByRule, reminderAdoption, preEditAskResolution };
}

export function buildAskMetaItem({ root, absPath, oldContent, projectedContent, addedLines, reasons }) {
  const rel = path.isAbsolute(absPath) ? path.relative(root, absPath).split(path.sep).join('/') : absPath;
  const rules = [...new Set((reasons ?? []).flatMap(extractRuleTags))];
  const needles = (Array.isArray(addedLines) ? addedLines : [])
    .map(l => String(l ?? '').trim())
    .filter(l => l.length >= 6 && /(?:ratchet-|eslint-disable|@ts-|noqa|allow\(|#\[allow|skip\(|only\()/i.test(l))
    .slice(0, 4);
  return {
    file: rel,
    rules: rules.length > 0 ? rules : ['other'],
    beforeExists: oldContent !== null && oldContent !== undefined,
    beforeHash: oldContent !== null && oldContent !== undefined ? sha1Short(oldContent) : null,
    projectedHash: typeof projectedContent === 'string' ? sha1Short(projectedContent) : null,
    addedNeedles: needles,
  };
}
