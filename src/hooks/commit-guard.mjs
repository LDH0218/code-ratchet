import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig } from '../config-io.mjs';
import { analyzeChurnHotspots } from '../arch/churn.mjs';
import { collectDocSyncReminder } from '../guards/doc-sync.mjs';
import { collectHardCutoverReminder } from '../guards/hard-cutover.mjs';
import { collectParityReminder, evaluateParityHardGate } from '../guards/parity.mjs';
import { collectTestSyncReminder } from '../guards/test-sync.mjs';
import { collectVerifySkillReminder } from '../guards/verify-skill.mjs';
import { collectUnlinkedImportTargets, isNonInteractiveEnv } from './hook-proto.mjs';
import { resolveGitDir } from '../env-paths.mjs';
import { matchesPathPattern } from '../rules.mjs';
import { parseGitTransactions } from './commit-shell.mjs';
import { hasSessionReminderKey, recordSessionReminderKey } from './sessions.mjs';
import { recordRunStats } from '../telemetry/stats.mjs';
import {
  expandChainedMoves,
  getHeadCommitFiles,
  getHeadCommitMessage,
  getStagedFilesInfo,
  getWorkingTreeEntries,
  toPosix,
} from './commit-git.mjs';
import { evaluateCommitIsolation } from './commit-policy.mjs';
import {
  buildCommitPlan,
  evaluateBulkRenameIsolation,
  findOpsTriggeredPaths,
  formatCommitPlanText,
  formatCommitTooLargeError,
  inferWorkingTreeStatus,
  resolveCommitConfig,
  resolveEffectiveCommitMaxLines,
  summarizeCommitSize,
} from './commit-plan.mjs';

const VALID_COMMIT_TYPES = new Set([
  'feat', 'fix', 'harden', 'refactor', 'perf', 'test', 'docs', 'chore', 'build', 'ci',
]);

const BANNED_SUBJECT_RE =
  /^(?:wip|fix(?:\s+bugs?)?|update(?:\s+files?)?|cleanup|clean\s+up|misc|changes?|stuff|tmp|temp|test|\.+)$/i;
const ALWAYS_BYPASS_MSG_RE = /^(?:Revert\s+"|fixup!\s+|squash!\s+|amend!\s+)/;
const MAX_COMMIT_MSG_BYTES = 65536;
const COMMIT_CHURN_TIMEOUT_MS = 2000;
const OPS_LINE_RE = /^\s*OPS:\s*\S+/mi;
const FILE_SIZE_YELLOW_RE = /^\[yellow-zone\]\s+(?!fn\s|\[[^\]]+\]\s)(.+?):\s+\d+\/\d+\s+lines\s+\(\d+%\)/;

function realpathSafe(target) {
  if (!target) return null;
  try { return (fs.realpathSync.native ?? fs.realpathSync)(target); } catch { return null; }
}

function isWithinRealDir(realTarget, realBase) {
  if (!realTarget || !realBase) return false;
  const rel = path.relative(realBase, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasGitStateMarker(root, name) {
  const gitDir = root ? resolveGitDir(root) : null;
  return Boolean(gitDir && fs.existsSync(path.join(gitDir, name)));
}

function hasManagedCommitMsgHook(root) {
  const gitDir = root ? resolveGitDir(root) : null;
  if (!gitDir) return false;
  try {
    return fs.readFileSync(path.join(gitDir, 'hooks', 'commit-msg'), 'utf8').includes('commit-gate commit-msg');
  } catch {
    return false;
  }
}

function isGitInMergeOrRebase(root) {
  return hasGitStateMarker(root, 'MERGE_HEAD') || hasGitStateMarker(root, 'REBASE_HEAD') || hasGitStateMarker(root, 'CHERRY_PICK_HEAD');
}

function isBypassCommitMessage(text, root) {
  return ALWAYS_BYPASS_MSG_RE.test(text) || (/^Merge\s+/.test(text) && hasGitStateMarker(root, 'MERGE_HEAD'));
}

function readSafeCommitMsgFile(root, targetDir, rawMsgFile) {
  if (!rawMsgFile || rawMsgFile === '-') return { status: 'skip', text: null, isExternal: false };
  const candidate = path.resolve(targetDir, rawMsgFile);
  let lst;
  try { lst = fs.lstatSync(candidate); } catch { return { status: 'missing', text: null, isExternal: false }; }
  const realTarget = realpathSafe(candidate);
  if (!realTarget) return { status: 'blocked', text: null, isExternal: true };
  let st = lst;
  if (lst.isSymbolicLink()) {
    try { st = fs.statSync(realTarget); } catch { return { status: 'blocked', text: null, isExternal: true }; }
  }
  if (!st.isFile() || st.size > MAX_COMMIT_MSG_BYTES) return { status: 'blocked', text: null, isExternal: true };
  const realRoot = realpathSafe(root);
  const realGitDir = realpathSafe(resolveGitDir(root));
  const inRepo = isWithinRealDir(realTarget, realRoot) || isWithinRealDir(realTarget, realGitDir);
  if (!inRepo && !isWithinRealDir(realTarget, realpathSafe(os.tmpdir()))) {
    return { status: 'blocked', text: null, isExternal: true };
  }
  try {
    return { status: 'ok', text: fs.readFileSync(realTarget, 'utf8'), isExternal: !inRepo };
  } catch {
    return { status: 'missing', text: null, isExternal: !inRepo };
  }
}

function parseCommitHeader(header) {
  const m = String(header ?? '').match(/^([a-z]+)(?:\(([a-z0-9._/-]+)\))?(!)?:\s+(.+)$/);
  if (!m) return null;
  return { type: m[1], scope: m[2] ?? null, isBreaking: Boolean(m[3]), subject: m[4] };
}

function extractHeaderMetaFromMessage(rawMessage) {
  if (rawMessage === null || rawMessage === undefined) return null;
  const text = String(rawMessage).replace(/\r\n/g, '\n');
  const firstLine = (text.split('\n').find(l => !l.trim().startsWith('#')) ?? '').trim();
  return parseCommitHeader(firstLine);
}

function validateCommitMessage(rawMessage, stagedEntries, commitCfg, root = null, options = {}) {
  const errors = [];
  const text = String(rawMessage ?? '').replace(/\r\n/g, '\n');
  const cleanLines = text.split('\n').filter(l => !l.trim().startsWith('#'));
  const header = (cleanLines[0] ?? '').trim();

  if (!header) {
    return ['[commit:msg] Empty commit message — FIX: use `<type>(<scope>): <subject>` or `<type>: <subject>` with Why/Changes/Verified body'];
  }
  if (isBypassCommitMessage(header, root)) return [];

  const parsed = parseCommitHeader(header);
  if (!parsed || !VALID_COMMIT_TYPES.has(parsed.type)) {
    const shown = options.redactHeader ? '<external message file>' : header;
    errors.push(
      `[commit:msg] Header '${shown}' must follow '<type>(<scope>): <subject>' or '<type>: <subject>' ` +
      `(types: ${[...VALID_COMMIT_TYPES].join(', ')})`
    );
    return errors;
  }

  const { type, scope, subject } = parsed;
  if (BANNED_SUBJECT_RE.test(subject.trim()) || subject.trim().length < 6) {
    const shownSubj = options.redactHeader ? '<redacted>' : subject.trim();
    errors.push(
      `[commit:msg] Vague commit subject '${shownSubj}'` +
      ' — FIX: state the concrete behavior or boundary changed'
    );
  }

  if (!isGitInMergeOrRebase(root) && stagedEntries.length > 0) {
    const isolation = evaluateCommitIsolation(stagedEntries);
    if (!isolation.ok) errors.push(...isolation.errors);
    const sizeSummary = summarizeCommitSize(stagedEntries, commitCfg, root, { headerMeta: parsed });
    const effectiveMaxLines = resolveEffectiveCommitMaxLines(stagedEntries, commitCfg, root);
    const tooLargeErr = formatCommitTooLargeError(sizeSummary, commitCfg, effectiveMaxLines);
    if (tooLargeErr) errors.push(tooLargeErr);
    errors.push(...evaluateBulkRenameIsolation(sizeSummary, commitCfg, parsed));
  }

  const nonTrivialLines = stagedEntries.reduce((sum, e) => sum + (e.total ?? 0), 0);
  const needsBody = commitCfg.requireBody && (
    parsed.isBreaking || (type !== 'docs' && (stagedEntries.length > 1 || nonTrivialLines > 15))
  );
  const bodyText = cleanLines.slice(1).join('\n').trim();
  if (needsBody && bodyText.length < 12) {
    errors.push(
      '[commit:msg] Missing structured body for non-trivial commit' +
      ' — FIX: add `Why:`, `Changes:`, and `Verified:` lines explaining motivation and checks run'
    );
  }

  const opsHits = findOpsTriggeredPaths(stagedEntries, commitCfg);
  const needsOps = opsHits.length > 0 || (commitCfg.requireOpsOnBreaking && parsed.isBreaking);
  if (needsOps && !OPS_LINE_RE.test(bodyText)) {
    const reason = opsHits.length > 0
      ? `Staged ops-sensitive path(s) [${opsHits.slice(0, 3).join(', ')}] require`
      : `Breaking commit '(${scope ?? type}!)' requires`;
    errors.push(
      `[commit:ops] ${reason} an 'OPS:' line in commit body — FIX: add 'OPS: <pre-deploy action>' or 'OPS: none'`
    );
  }

  return errors;
}

function evaluateStagedCommit(root, commitCfg, options = {}) {
  const staged = options.stagedEntries ?? getStagedFilesInfo(root);
  if (staged.length === 0) return { ok: true, errors: [], warnings: [], stagedCount: 0 };

  const errors = [];
  const warnings = [];
  const inVcsOp = isGitInMergeOrRebase(root);
  if (!inVcsOp) {
    const isolation = evaluateCommitIsolation(staged);
    if (!isolation.ok) errors.push(...isolation.errors);

    const hdr = options.headerMeta ?? null;
    const sizeSummary = summarizeCommitSize(staged, commitCfg, root, { headerMeta: hdr });
    const effectiveMaxLines = resolveEffectiveCommitMaxLines(staged, commitCfg, root);
    const tooLargeErr = formatCommitTooLargeError(sizeSummary, commitCfg, effectiveMaxLines);
    const canDeferRefactorMove =
      Boolean(tooLargeErr) &&
      hdr === null &&
      Boolean(options.deferCutoverToCommitMsg) &&
      sizeSummary.fileCount <= commitCfg.maxFiles &&
      sizeSummary.totalLines - sizeSummary.movedLines <= effectiveMaxLines;
    if (tooLargeErr && !canDeferRefactorMove) errors.push(tooLargeErr);
    errors.push(...evaluateBulkRenameIsolation(sizeSummary, commitCfg, hdr));
    const parityErr = evaluateParityHardGate(staged, options.parity);
    if (parityErr) errors.push(parityErr);
  }

  if (typeof options.runCheckFn === 'function') {
    const relSet = new Set(staged.map(s => s.file));
    const deadExportFilterSet = collectUnlinkedImportTargets(root, relSet);
    const isCommitGate = Boolean(options.isCommitGate);
    const chk = options.runCheckFn(root, {
      changedOnly: true,
      changedRelSet: relSet,
      deadExportFilterSet,
      isHook: true,
      isCommitGate,
      isPreEdit: Boolean(options.isPreEdit),
      skipExternalBins: Boolean(options.skipExternalBins),
      skipWarnings: true,
      skipExtraChecks: Boolean(options.skipExtraChecks),
      homeDir: options.homeDir,
      trustExtraChecks: options.trustExtraChecks,
      deadExportsCache: options.deadExportsCache,
      statCache: options.statCache,
    });
    if (chk && !chk.ok && Array.isArray(chk.errors)) {
      for (const err of chk.errors.slice(0, 8)) {
        errors.push(`[commit:quality] ${err}`);
      }
    }
    if (isCommitGate && Array.isArray(chk?.warnings)) {
      for (const w of chk.warnings) {
        if (FILE_SIZE_YELLOW_RE.test(w)) warnings.push(w);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, stagedCount: staged.length };
}

function findRepoRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, CONFIG_NAME)) && fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function toStagedFromWt(wtEntry) {
  return {
    file: wtEntry.file,
    ...(wtEntry.oldFile ? { oldFile: wtEntry.oldFile } : {}),
    status: inferWorkingTreeStatus(wtEntry),
    ...(typeof wtEntry.add === 'number' ? { add: wtEntry.add } : {}),
    ...(typeof wtEntry.del === 'number' ? { del: wtEntry.del } : {}),
    total: wtEntry.lines,
    fromWorkingTree: true,
  };
}

function resolvePathspecRel(root, dir, rawSpec) {
  const clean = rawSpec === ':/' || rawSpec === '/' ? '.' : rawSpec;
  return toPosix(path.relative(root, path.resolve(dir, clean))).replace(/\/+$/, '');
}

function matchesGitPathspec(filePath, relSpec) {
  if (relSpec === '' || relSpec === '.') return true;
  if (relSpec.startsWith('..')) return false;
  if (filePath === relSpec || filePath.startsWith(`${relSpec}/`)) return true;
  if (/[*?]/.test(relSpec)) return matchesPathPattern(filePath, relSpec);
  return false;
}

function applyChainedReset(root, merged, op) {
  const rel = resolvePathspecRel(root, op.dir, op.target);
  if (rel === '' || rel === '.') {
    merged.clear();
    return true;
  }
  for (const fileKey of [...merged.keys()]) {
    if (matchesGitPathspec(fileKey, rel)) merged.delete(fileKey);
  }
  return false;
}

function applyChainedAdd(root, merged, remainingWt, op) {
  const rel = resolvePathspecRel(root, op.dir, op.target);
  if (rel === '' || rel === '.') {
    return { wholeAdd: !op.trackedOnly, wholeUpdate: Boolean(op.trackedOnly) };
  }
  for (const wtEntry of remainingWt) {
    if (op.trackedOnly && wtEntry.isUntracked) continue;
    if (matchesGitPathspec(wtEntry.file, rel)) merged.set(wtEntry.file, toStagedFromWt(wtEntry));
  }
  return { wholeAdd: false, wholeUpdate: false };
}

function applyChainedIndexOps(root, merged, remainingWt, chainedOps) {
  let isWholeTreeAdd = false;
  let isWholeTreeUpdate = false;
  for (const op of chainedOps ?? []) {
    if (op.kind === 'mv') {
      const existingByFile = new Map([...remainingWt.map(e => [e.file, e]), ...merged.entries()]);
      for (const mvEntry of expandChainedMoves(root, [op], existingByFile)) {
        if (mvEntry.oldFile) merged.delete(mvEntry.oldFile);
        merged.set(mvEntry.file, mvEntry);
      }
    } else if (op.kind === 'reset') {
      if (applyChainedReset(root, merged, op)) {
        isWholeTreeAdd = false;
        isWholeTreeUpdate = false;
      }
    } else if (op.kind === 'add') {
      const res = applyChainedAdd(root, merged, remainingWt, op);
      if (res.wholeAdd) isWholeTreeAdd = true;
      if (res.wholeUpdate) isWholeTreeUpdate = true;
    }
  }
  return { isWholeTreeAdd, isWholeTreeUpdate };
}

function applyCommitPathspecs(root, merged, remainingWt, tx) {
  if (!Array.isArray(tx.pathspecs) || tx.pathspecs.length === 0) return merged;
  const specs = tx.pathspecs.map(s => resolvePathspecRel(root, tx.targetDir, s));
  const targetMap = tx.includeMode ? merged : new Map();
  for (const rel of specs) {
    if (!tx.includeMode) {
      for (const [fileKey, entry] of merged) {
        if (matchesGitPathspec(fileKey, rel)) targetMap.set(fileKey, entry);
      }
    }
    for (const wtEntry of remainingWt) {
      if (wtEntry.isUntracked && !merged.has(wtEntry.file)) continue;
      if (matchesGitPathspec(wtEntry.file, rel)) {
        targetMap.set(wtEntry.file, toStagedFromWt(wtEntry));
      }
    }
  }
  return targetMap;
}

function resolveTxStagedEntries(root, baseStaged, remainingWt, tx, lastCommittedEntries = null) {
  const merged = new Map(baseStaged.map(s => [s.file, s]));
  const chainFlags = applyChainedIndexOps(root, merged, remainingWt, tx.chainedOps);
  const isWholeTreeAdd = tx.bulkAdd || chainFlags.isWholeTreeAdd;
  const isWholeTreeUpdate = tx.updateTrackedAdd || chainFlags.isWholeTreeUpdate;

  if (isWholeTreeAdd || isWholeTreeUpdate || tx.commitAll) {
    for (const wtEntry of remainingWt) {
      if ((isWholeTreeAdd || !wtEntry.isUntracked) && !merged.has(wtEntry.file)) {
        merged.set(wtEntry.file, toStagedFromWt(wtEntry));
      }
    }
  }

  const finalMap = applyCommitPathspecs(root, merged, remainingWt, tx);
  if (tx.isAmend) {
    const priorEntries = lastCommittedEntries ?? getHeadCommitFiles(root);
    for (const h of priorEntries) {
      if (!finalMap.has(h.file)) finalMap.set(h.file, h);
    }
  }
  const remainingPending =
    Array.isArray(tx.pathspecs) && tx.pathspecs.length > 0 && !tx.includeMode
      ? [...merged.values()].filter(e => !finalMap.has(e.file))
      : [];
  return { entries: [...finalMap.values()], remainingPending, isWholeTreeAdd, isWholeTreeUpdate };
}

function evaluateSingleTx(tx, state) {
  const {
    root, commitCfg, wtEntries, pendingStaged, committedInChain, lastCommittedEntries, lastCommittedMessage, deps,
  } = state;
  const reasons = [];

  if (tx.noVerify && commitCfg.blockNoVerify) {
    reasons.push(
      '[commit:anti-bypass] `--no-verify` / `-n` / `core.hooksPath` override is blocked by code-ratchet strict commit policy' +
      ' — FIX: resolve checks instead of bypassing'
    );
  }

  const remainingWt = wtEntries.filter(e => !committedInChain.has(e.file));
  const baseStaged = tx.sawReset ? [] : pendingStaged;
  const { entries: stagedEntries, remainingPending, isWholeTreeAdd, isWholeTreeUpdate } = resolveTxStagedEntries(
    root, baseStaged, remainingWt, tx, lastCommittedEntries
  );

  if ((isWholeTreeAdd || tx.commitAll || isWholeTreeUpdate) && commitCfg.blockBulkAddCommit) {
    const scopeWt = isWholeTreeAdd ? remainingWt : remainingWt.filter(e => !e.isUntracked);
    const plan = buildCommitPlan(root, commitCfg, { entries: scopeWt });
    const cappedCount = plan.batches.reduce((sum, b) => sum + (b.cappedFiles ?? 0), 0);
    const hasOversizedBatch = plan.batches.some(b => b.warnings.some(w => w.includes('> cap ')));
    if (plan.batches.length > 1 || cappedCount > commitCfg.maxFiles || hasOversizedBatch) {
      const preview = formatCommitPlanText(plan).slice(0, 12).join('\n');
      reasons.push(
        "[commit:bulk-add] Bulk 'git add -A/.' or 'git commit -a' is blocked across isolated or oversized changes" +
        ` — FIX: stage one clean batch at a time:\n${preview}`
      );
    }
  }

  let msgText = tx.message;
  let redactHeader = false;
  let msgFileDeferred = false;
  if (!msgText && tx.msgFile) {
    const msgRes = readSafeCommitMsgFile(root, tx.targetDir, tx.msgFile);
    if (msgRes.status === 'blocked') {
      reasons.push('[commit:msg] Refusing to read commit message file outside repo/.git/tmp or non-regular/oversized file');
    } else if (msgRes.status === 'ok') {
      msgText = msgRes.text;
      redactHeader = msgRes.isExternal;
    } else if (msgRes.status === 'missing' || msgRes.status === 'skip') {
      msgFileDeferred = true;
    }
  }
  if (tx.isAmend && msgText === null && !tx.msgFile) {
    msgText = lastCommittedMessage ?? getHeadCommitMessage(root);
  }
  const headerMeta = msgText !== null ? extractHeaderMetaFromMessage(msgText) : null;
  const deferCutoverToCommitMsg =
    msgText === null && (!tx.msgFile || msgFileDeferred) && hasManagedCommitMsgHook(root);

  const txWarnings = [];
  if (stagedEntries.length > 0) {
    const purity = evaluateStagedCommit(root, commitCfg, {
      stagedEntries,
      headerMeta,
      rawMessage: msgText,
      deferCutoverToCommitMsg,
      parity: state.parity,
      runCheckFn: deps.runCheckFn,
      skipExtraChecks: !commitCfg.runExtraChecks,
      skipExternalBins: true,
      isPreEdit: true,
      homeDir: deps.homeDir,
      deadExportsCache: state.requestCache?.deadExportsCache,
      statCache: state.requestCache?.statCache,
    });
    reasons.push(...purity.errors);
    txWarnings.push(...purity.warnings);
  }

  if (msgText !== null && !isBypassCommitMessage(msgText.trim(), root)) {
    for (const msgErr of validateCommitMessage(msgText, stagedEntries, commitCfg, root, { redactHeader, warnings: txWarnings })) {
      if (!reasons.includes(msgErr)) reasons.push(msgErr);
    }
  }

  for (const s of stagedEntries) committedInChain.add(s.file);
  const isBypass = Boolean(msgText !== null && isBypassCommitMessage(msgText.trim(), root));
  return {
    reasons,
    warnings: txWarnings,
    stagedFiles: isBypass ? [] : stagedEntries.map(s => s.file),
    committedEntries: stagedEntries,
    committedMessage: msgText,
    remainingPending,
  };
}

function statFileStamp(root, rel) {
  try {
    const st = fs.statSync(path.join(root, rel));
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function buildCommitDocSyncKey(root, reminder) {
  const parts = ['commit-doc-sync', reminder.kind];
  if (reminder.kind === 'ref' && Array.isArray(reminder.matches)) {
    for (const m of reminder.matches) {
      const docs = (m.docs ?? []).map(d => `${d.doc}:${d.line}`).sort().join(',');
      parts.push(`${m.file}@${statFileStamp(root, m.file)}=>${docs}`);
    }
  } else if (Array.isArray(reminder.files)) {
    for (const f of reminder.files) {
      parts.push(`${f}@${statFileStamp(root, f)}`);
    }
  }
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

function shouldDowngradeReminder(env, envKey) {
  if (isNonInteractiveEnv(env)) return true;
  const src = env && typeof env === 'object' ? env : process.env;
  return String(src?.[envKey] ?? '').trim().toLowerCase() === 'warn';
}

function buildCommitParityKey(root, reminder) {
  const parts = ['commit-parity', reminder.mode ?? 'warn'];
  const groups = [...(reminder.groups ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  for (const g of groups) {
    const touched = [...(g.touched ?? [])].sort().map(f => `${f}@${statFileStamp(root, f)}`).join(',');
    const untouched = [...(g.untouched ?? [])].sort().join(',');
    parts.push(`${g.id}:${touched}=>${untouched}`);
  }
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

const ENTRY_DOC_CANDIDATES = ['README.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CONTRIBUTING.md'];

function extractDocSyncTargets(root, reminder) {
  if (reminder.kind === 'ref' && Array.isArray(reminder.matches)) {
    return [...new Set(reminder.matches.flatMap(m => (m.docs ?? []).map(d => d.doc)).filter(Boolean))];
  }
  return ENTRY_DOC_CANDIDATES.filter(name => fs.existsSync(path.join(root, name)));
}

function commitOrDeferReminderKey(root, scope, key, recordKey) {
  if (recordKey) recordKey(scope, key);
  else recordSessionReminderKey(root, scope, key);
}

function resolveCommitDocSyncReminder(root, stagedRelSet, config, sessionId, downgraded = false, nonInteractive = false, recordKey = null) {
  if (stagedRelSet.size === 0) return null;
  const reminder = collectDocSyncReminder(stagedRelSet, config, root);
  if (!reminder) return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = buildCommitDocSyncKey(root, reminder);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  commitOrDeferReminderKey(root, dedupScope, key, recordKey);
  const suffix = downgraded
    ? (nonInteractive
        ? '(Non-interactive warning: commit allowed; verify cited doc stays current.)'
        : '(Reminder: commit allowed; verify cited doc stays current.)')
    : '(Check cited doc; update & stage docs if drifted, or re-run git commit as-is if docs still hold.)';
  return {
    kind: reminder.kind,
    downgraded,
    targetDocs: extractDocSyncTargets(root, reminder),
    message: `${reminder.message} ${suffix}`,
  };
}

function shouldDisableReminder(env, envKey) {
  const src = env && typeof env === 'object' ? env : process.env;
  const val = String(src?.[envKey] ?? '').trim().toLowerCase();
  return val === 'off' || val === 'false' || val === '0';
}

function shouldForceBlockReminder(env, envKey) {
  if (isNonInteractiveEnv(env)) return false;
  const src = env && typeof env === 'object' ? env : process.env;
  const val = String(src?.[envKey] ?? '').trim().toLowerCase();
  return val === 'error' || val === 'block';
}

function buildCommitHardCutoverKey(root, reminder) {
  const parts = ['commit-hard-cutover', ...(reminder.signals ?? [])];
  for (const f of reminder.files ?? []) parts.push(`${f}@${statFileStamp(root, f)}`);
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

function resolveCommitHardCutoverReminder(root, stagedEntries, config, sessionId, downgraded = false, cutoverMeta = {}, recordKey = null) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  const reminder = collectHardCutoverReminder(stagedEntries, config, root, cutoverMeta);
  if (!reminder) return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = buildCommitHardCutoverKey(root, reminder);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  commitOrDeferReminderKey(root, dedupScope, key, recordKey);
  const suffix = downgraded
    ? '(Non-interactive warning: commit allowed; verify no legacy branches/fields remain.)'
    : '(Delete replaced code & migrate old tests if this is a contract change, or re-run git commit as-is if intentional.)';
  return {
    kind: reminder.kind,
    downgraded,
    files: reminder.files,
    signals: reminder.signals,
    message: `${reminder.message} ${suffix}`,
  };
}

function resolveCommitTestSyncReminder(root, stagedEntries, config, sessionId, commitType, recordKey = null) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  const reminder = collectTestSyncReminder(stagedEntries, config, root, { commitType });
  if (!reminder) return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const parts = ['commit-test-sync', reminder.commitType, ...reminder.files.map(f => `${f}@${statFileStamp(root, f)}`)];
  const key = crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  commitOrDeferReminderKey(root, dedupScope, key, recordKey);
  return { ...reminder, downgraded: true };
}

function appendCommitMsgTestSyncWarning(root, rawMsg, stagedInfo, config, deps, warnings) {
  if (shouldDisableReminder(deps.env, 'CODE_RATCHET_TEST_SYNC_REMINDER')) return;
  const hdr = extractHeaderMetaFromMessage(rawMsg);
  const tsRem = resolveCommitTestSyncReminder(root, stagedInfo, config, deps.sessionId ?? null, hdr?.type ?? null);
  if (tsRem) warnings.push(tsRem.message);
}

function resolveCommitVerifySkillReminder(root, stagedEntries, config, sessionId, recordKey = null) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return null;
  const reminder = collectVerifySkillReminder(root, stagedEntries, config);
  if (!reminder) return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = crypto.createHash('sha1').update(`commit-verify-skill|${reminder.status}|${reminder.skillDir}`).digest('hex').slice(0, 16);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  commitOrDeferReminderKey(root, dedupScope, key, recordKey);
  return { ...reminder, downgraded: true };
}

function resolveCommitParityReminder(root, stagedRelSet, config, sessionId, downgraded = false, recordKey = null) {
  if (stagedRelSet.size === 0) return null;
  const reminder = collectParityReminder(stagedRelSet, config, root);
  if (!reminder || reminder.mode !== 'warn') return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = buildCommitParityKey(root, reminder);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  commitOrDeferReminderKey(root, dedupScope, key, recordKey);
  const suffix = downgraded
    ? '(Non-interactive warning: commit allowed; verify parity siblings stay in sync.)'
    : '(Update & stage untouched sibling(s) if needed, or re-run git commit as-is if they do not need changes.)';
  return {
    kind: reminder.kind,
    mode: reminder.mode,
    downgraded,
    groups: reminder.groups,
    message: `${reminder.message} ${suffix}`,
  };
}

function loadRepoTxState(root, repoStates) {
  if (repoStates.has(root)) return repoStates.get(root);
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    const skipped = { skipped: true };
    repoStates.set(root, skipped);
    return skipped;
  }
  let config;
  try {
    config = readValidatedConfig(cfgPath);
  } catch (err) {
    const invalid = { root, invalidConfig: err?.message ?? 'invalid config' };
    repoStates.set(root, invalid);
    return invalid;
  }
  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') {
    const skipped = { skipped: true };
    repoStates.set(root, skipped);
    return skipped;
  }
  const stagedNumstat = new Map();
  const stagedStatus = new Map();
  const pendingStaged = getStagedFilesInfo(root, stagedNumstat, stagedStatus);
  const wtEntries = getWorkingTreeEntries(root, stagedNumstat, stagedStatus);
  const state = {
    root,
    config,
    commitCfg,
    pendingStaged,
    wtEntries,
    committedInChain: new Set(),
    stagedForReminders: new Set(),
    stagedEntriesForReminders: new Map(),
    cutoverReminderMeta: { commitType: null, isBreaking: false },
    lastCommittedEntries: null,
    lastCommittedMessage: null,
  };
  repoStates.set(root, state);
  return state;
}

function prefixTxReasons(txReasons, txCount, idx) {
  if (txCount <= 1) return txReasons;
  return txReasons.map(r => r.replace(/^(\[[^\]]+\])\s*/, `$1 (Commit #${idx + 1}) `));
}

function resolveRemindersAcrossRepos(activeRepos, deps) {
  for (const repoState of activeRepos) {
    const { root, config, commitCfg, stagedForReminders, stagedEntriesForReminders } = repoState;
    const disableDocSync = shouldDisableReminder(deps.env, 'CODE_RATCHET_DOC_SYNC_REMINDER');
    const nonInteractive = isNonInteractiveEnv(deps.env);
    const forceBlockDocSync = commitCfg.mode !== 'warn' && shouldForceBlockReminder(deps.env, 'CODE_RATCHET_DOC_SYNC_REMINDER');
    const downgradeDocSync = !forceBlockDocSync;
    const downgradeParity = commitCfg.mode === 'warn' || shouldDowngradeReminder(deps.env, 'CODE_RATCHET_PARITY_REMINDER');
    const disableHardCutover = shouldDisableReminder(deps.env, 'CODE_RATCHET_HARD_CUTOVER_REMINDER');
    const downgradeHardCutover = commitCfg.mode === 'warn' || shouldDowngradeReminder(deps.env, 'CODE_RATCHET_HARD_CUTOVER_REMINDER');
    const disableVerifySkill = shouldDisableReminder(deps.env, 'CODE_RATCHET_VERIFY_SKILL_REMINDER');
    const disableTestSync = shouldDisableReminder(deps.env, 'CODE_RATCHET_TEST_SYNC_REMINDER');
    const pendingDedup = [];
    const deferKey = blocking => (scope, key) => pendingDedup.push({ scope, key, blocking });
    const docSyncReminder = disableDocSync
      ? null
      : resolveCommitDocSyncReminder(
          root, stagedForReminders, config, deps.sessionId ?? null, downgradeDocSync, nonInteractive, deferKey(!downgradeDocSync)
        );
    const parityReminder = resolveCommitParityReminder(
      root, stagedForReminders, config, deps.sessionId ?? null, downgradeParity, deferKey(!downgradeParity)
    );
    const stagedList = [...stagedEntriesForReminders.values()];
    const hardCutoverReminder = disableHardCutover
      ? null
      : resolveCommitHardCutoverReminder(
          root,
          stagedList,
          config,
          deps.sessionId ?? null,
          downgradeHardCutover,
          repoState.cutoverReminderMeta,
          deferKey(!downgradeHardCutover)
        );
    const verifySkillReminder = disableVerifySkill
      ? null
      : resolveCommitVerifySkillReminder(root, stagedList, config, deps.sessionId ?? null, deferKey(false));
    const testSyncReminder = disableTestSync
      ? null
      : resolveCommitTestSyncReminder(
          root, stagedList, config, deps.sessionId ?? null, repoState.cutoverReminderMeta.commitType, deferKey(false)
        );
    if (docSyncReminder || parityReminder || hardCutoverReminder || verifySkillReminder || testSyncReminder) {
      const shouldDeny =
        (Boolean(docSyncReminder) && !downgradeDocSync) ||
        (Boolean(parityReminder) && !downgradeParity) ||
        (Boolean(hardCutoverReminder) && !downgradeHardCutover);
      // Only burn dedup keys for reminders actually delivered to the model (blocking on deny, or all on allow).
      for (const item of pendingDedup) {
        if (!shouldDeny || item.blocking) {
          recordSessionReminderKey(root, item.scope, item.key);
        }
      }
      return {
        decision: shouldDeny ? 'deny' : 'allow',
        reasons: [],
        root,
        hasCommit: true,
        stagedFiles: [...stagedForReminders],
        docSyncReminder,
        parityReminder,
        hardCutoverReminder,
        verifySkillReminder,
        testSyncReminder,
      };
    }
  }
  return null;
}

function emptyPreCommitResult(decision, reasons = [], root = null, extra = null) {
  return {
    decision,
    reasons,
    root,
    hasCommit: true,
    docSyncReminder: null,
    parityReminder: null,
    hardCutoverReminder: null,
    verifySkillReminder: null,
    testSyncReminder: null,
    ...(extra ?? {}),
  };
}

export function evaluatePreCommitCommand(commandLine, cwd, deps = {}) {
  const txs = parseGitTransactions(commandLine, cwd);
  if (!txs) return emptyPreCommitResult('allow', [], null, { hasCommit: false });

  const repoStates = new Map();
  const requestCache = { deadExportsCache: new Map(), statCache: new Map() };
  const activeRepos = [];
  const strictReasons = [];
  const warnReasons = [];
  let denyRoot = null;
  let warnRoot = null;
  let firstInvalid = null;

  for (let idx = 0; idx < txs.length; idx++) {
    const tx = txs[idx];
    const txRoot = findRepoRoot(tx.targetDir);
    if (!txRoot) continue;
    const repoState = loadRepoTxState(txRoot, repoStates);
    if (repoState.invalidConfig) {
      firstInvalid ??= repoState;
      continue;
    }
    if (repoState.skipped) continue;
    if (!activeRepos.includes(repoState)) activeRepos.push(repoState);

    const txOut = evaluateSingleTx(tx, {
      root: repoState.root,
      commitCfg: repoState.commitCfg,
      parity: repoState.config.parity,
      wtEntries: repoState.wtEntries,
      pendingStaged: repoState.pendingStaged,
      committedInChain: repoState.committedInChain,
      lastCommittedEntries: repoState.lastCommittedEntries,
      lastCommittedMessage: repoState.lastCommittedMessage,
      requestCache,
      deps,
    });
    repoState.lastCommittedEntries = txOut.committedEntries;
    repoState.lastCommittedMessage = txOut.committedMessage;
    repoState.pendingStaged = txOut.remainingPending;
    for (const f of txOut.stagedFiles) repoState.stagedForReminders.add(f);
    if (txOut.stagedFiles.length > 0) {
      for (const entry of txOut.committedEntries) repoState.stagedEntriesForReminders.set(entry.file, entry);
      const hdr = extractHeaderMetaFromMessage(txOut.committedMessage);
      if (hdr?.type === 'refactor') repoState.cutoverReminderMeta.commitType = 'refactor';
      else if (hdr?.type && !repoState.cutoverReminderMeta.commitType) repoState.cutoverReminderMeta.commitType = hdr.type;
      if (hdr?.isBreaking) repoState.cutoverReminderMeta.isBreaking = true;
    }

    const formatted = prefixTxReasons(txOut.reasons, txs.length, idx);
    const formattedWarns = prefixTxReasons(txOut.warnings ?? [], txs.length, idx);
    if (formattedWarns.length > 0) {
      warnRoot ??= repoState.root;
      for (const w of formattedWarns) {
        if (!warnReasons.includes(w)) warnReasons.push(w);
      }
    }
    if (formatted.length > 0) {
      if (repoState.commitCfg.mode === 'warn') {
        warnRoot ??= repoState.root;
        warnReasons.push(...formatted);
      } else {
        denyRoot ??= repoState.root;
        strictReasons.push(...formatted);
      }
    }
  }

  if (strictReasons.length > 0) {
    return emptyPreCommitResult('deny', strictReasons, denyRoot);
  }
  if (activeRepos.length === 0) {
    if (firstInvalid) {
      return emptyPreCommitResult('allow', [], firstInvalid.root, { invalidConfig: firstInvalid.invalidConfig });
    }
    return emptyPreCommitResult('allow');
  }
  if (warnReasons.length > 0) {
    return emptyPreCommitResult('allow', warnReasons, warnRoot);
  }
  const reminderRes = resolveRemindersAcrossRepos(activeRepos, deps);
  if (reminderRes) {
    return warnReasons.length > 0
      ? { ...reminderRes, reasons: [...warnReasons, ...(reminderRes.reasons ?? [])] }
      : reminderRes;
  }
  return emptyPreCommitResult('allow', [], activeRepos[0].root, {
    stagedFiles: [...activeRepos[0].stagedForReminders],
  });
}

function collectCommitHotspotHints(root, yellowFiles, config, options = {}) {
  if (!yellowFiles || yellowFiles.size === 0) return [];
  const churn = analyzeChurnHotspots(root, { config, timeoutMs: COMMIT_CHURN_TIMEOUT_MS, ...options.churnOptions });
  const hits = (churn?.hotspots ?? []).filter(h => yellowFiles.has(h.file));
  if (hits.length === 0) return [];
  const dedupScope = options.sessionId || 'commit-gate-default';
  const hints = [];
  for (const h of hits.slice(0, 2)) {
    const key = `churn-hint:${crypto.createHash('sha1').update(`${h.file}|${h.touchCount}|${h.fixCount}|${h.linePct}`).digest('hex').slice(0, 12)}`;
    if (hasSessionReminderKey(root, dedupScope, key)) continue;
    recordSessionReminderKey(root, dedupScope, key);
    hints.push(
      `[refactor-hint] ${h.file} is a near-cap churn hotspot (${h.touchCount} commits, ${h.fixCount} fixes, ${h.lines}/${h.cap}L = ${h.linePct}%) ` +
      "— consider offering a 'refactor:' split + .ratchet.json lock after this task (code-ratchet audit . --brief)"
    );
  }
  return hints;
}

export function runCommitGate(stage, root, msgFile, deps = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return { ok: true, skipped: true, errors: [], warnings: [] };
  const config = readValidatedConfig(cfgPath);
  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') return { ok: true, skipped: true, errors: [], warnings: [] };

  let errors = [];
  let warnings = [];
  let stagedRelFiles = [];
  if (stage === 'pre-commit') {
    const stagedInfo = getStagedFilesInfo(root);
    stagedRelFiles = stagedInfo.map(s => s.file).filter(Boolean);
    const res = evaluateStagedCommit(root, commitCfg, {
      stagedEntries: stagedInfo,
      runCheckFn: deps.runCheckFn,
      parity: config.parity,
      isCommitGate: true,
      deferCutoverToCommitMsg: hasManagedCommitMsgHook(root),
      skipExtraChecks: !commitCfg.runExtraChecks,
      homeDir: deps.homeDir,
      trustExtraChecks: deps.trustExtraChecks,
    });
    errors = res.errors;
    warnings = res.warnings ?? [];
    if (errors.length === 0) {
      if (warnings.length > 0) {
        const yellowFiles = new Set();
        for (const w of warnings) {
          const m = w.match(FILE_SIZE_YELLOW_RE);
          if (m) yellowFiles.add(m[1]);
        }
        warnings.push(...collectCommitHotspotHints(root, yellowFiles, config, {
          sessionId: deps.sessionId,
          churnOptions: deps.churnOptions,
        }));
      }
      if (!shouldDisableReminder(deps.env, 'CODE_RATCHET_VERIFY_SKILL_REMINDER')) {
        const vsRem = resolveCommitVerifySkillReminder(root, stagedInfo, config, deps.sessionId ?? null);
        if (vsRem) warnings.push(vsRem.message);
      }
    }
  } else if (stage === 'commit-msg') {
    if (!msgFile || !fs.existsSync(msgFile)) {
      const missingErr = [`[commit:msg] Missing commit message file '${msgFile ?? ''}'`];
      recordRunStats(root, { source: 'commit-gate', blocked: true, errors: missingErr });
      return { ok: false, skipped: false, errors: missingErr, warnings: [] };
    }
    const rawMsg = fs.readFileSync(msgFile, 'utf8');
    const stagedInfo = getStagedFilesInfo(root);
    stagedRelFiles = stagedInfo.map(s => s.file).filter(Boolean);
    errors = validateCommitMessage(rawMsg, stagedInfo, commitCfg, root, { warnings });
    if (errors.length === 0) appendCommitMsgTestSyncWarning(root, rawMsg, stagedInfo, config, deps, warnings);
  } else {
    throw new Error(`Unsupported commit-gate stage '${stage}' (expected 'pre-commit' or 'commit-msg')`);
  }

  if (commitCfg.mode === 'warn') {
    recordRunStats(root, { source: 'commit-gate', blocked: false, touchedFiles: stagedRelFiles });
    return { ok: true, skipped: false, errors: [], warnings: [...errors, ...warnings] };
  }
  const ok = errors.length === 0;
  recordRunStats(root, { source: 'commit-gate', blocked: !ok, errors, touchedFiles: stagedRelFiles });
  return { ok, skipped: false, errors, warnings };
}

export function buildCommitPlanForRepo(root) {
  const cfgPath = path.join(root, CONFIG_NAME);
  const config = fs.existsSync(cfgPath) ? readValidatedConfig(cfgPath) : {};
  const hasExplicit = config.commit !== undefined;
  const commitCfg = hasExplicit
    ? resolveCommitConfig(config.commit)
    : resolveCommitConfig({ mode: 'strict' });
  return { ...buildCommitPlan(root, commitCfg), mode: commitCfg.mode };
}
