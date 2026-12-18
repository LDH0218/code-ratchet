import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig } from '../config-io.mjs';
import { collectDocSyncReminder } from '../guards/doc-sync.mjs';
import { collectParityReminder, evaluateParityHardGate } from '../guards/parity.mjs';
import { collectUnlinkedImportTargets } from './hook-proto.mjs';
import { detectCommitModules } from '../profiles.mjs';
import { resolveGitDir } from '../env-paths.mjs';
import { hasSessionReminderKey, recordSessionReminderKey } from './sessions.mjs';
import { recordRunStats } from '../telemetry/stats.mjs';
import {
  buildCommitPlan,
  evaluateBulkRenameIsolation,
  expandChainedMoves,
  findContractCutoverAnchors,
  findOpsTriggeredPaths,
  formatCommitPlanText,
  formatCommitTooLargeError,
  getHeadCommitFiles,
  getHeadCommitMessage,
  getStagedFilesInfo,
  getWorkingTreeEntries,
  inferWorkingTreeStatus,
  resolveCommitConfig,
  resolveEffectiveCommitMaxLines,
  STRUCTURAL_COMMIT_TYPES,
  summarizeCommitSize,
  toPosix,
} from './commit-plan.mjs';

const VALID_COMMIT_TYPES = new Set([
  'feat', 'fix', 'harden', 'refactor', 'perf', 'test', 'docs', 'chore', 'build', 'ci',
]);

const BANNED_SUBJECT_RE =
  /^(?:wip|fix(?:\s+bugs?)?|update(?:\s+files?)?|cleanup|clean\s+up|misc|changes?|stuff|tmp|temp|test|\.+)$/i;
const ALWAYS_BYPASS_MSG_RE = /^(?:Revert\s+"|fixup!\s+|squash!\s+|amend!\s+)/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_PREFIX_KEYWORDS = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do']);
const CMD_WRAPPERS = new Set(['env', 'command', 'sudo', 'time', 'nohup', 'exec']);
const SUBSHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const GIT_TWO_ARG_OPTS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--config-env',
]);
const COMMIT_TWO_ARG_OPTS = new Set([
  '--author', '--date', '--template', '--cleanup', '--trailer', '--fixup', '--squash',
  '-C', '-c', '-t',
]);
const CORE_HOOKS_PATH_RE = /(?:^|[\s=:])core\.hooksPath(?:=|\s|$)/i;
const HEREDOC_QUOTED_RE = /^\$\(\s*cat\s+<<-?\s*\\?(['"])([A-Za-z0-9_]+)\\?\1[^\n]*\n([\s\S]*?)\n[ \t]*\2\s*\)/;
const HEREDOC_BARE_RE = /^\$\(\s*cat\s+<<-?\s*\\?([A-Za-z0-9_]+)[^\n]*\n([\s\S]*?)\n[ \t]*\1\s*\)/;
const MAX_COMMIT_MSG_BYTES = 65536;
const OPS_LINE_RE = /^\s*OPS:\s*\S+/mi;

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

function matchCatHeredoc(slice) {
  const qm = slice.match(HEREDOC_QUOTED_RE);
  if (qm) return { len: qm[0].length, body: qm[3] };
  const bm = slice.match(HEREDOC_BARE_RE);
  if (bm) return { len: bm[0].length, body: bm[2] };
  return null;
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

function buildMixedModulesError(root, commitCfg, staged, modules, cutoverAnchors) {
  const activeScopes = [...modules.keys()];
  const breakdown = activeScopes.map(s => `${s} (${modules.get(s).length})`).join(', ');
  const plan = buildCommitPlan(root, commitCfg, {
    entries: staged.map(s => ({
      file: s.file,
      ...(s.oldFile ? { oldFile: s.oldFile } : {}),
      xy: `${s.status} `,
      lines: s.total,
      isUntracked: s.status === 'A',
    })),
  });
  const planPreview = plan.batches.slice(0, 4).map((b, i) => `  Batch ${i + 1} [${b.scope}]: ${b.suggestedAddCmd}`).join('\n');
  const cutoverHint = cutoverAnchors.length > 0
    ? `\n  OR for an atomic breaking contract cutover from [${cutoverAnchors.join(', ')}], ` +
      `use '<type>(${cutoverAnchors[0]})!: <subject>' with a Why/Changes/Verified body`
    : '';
  return (
    `[commit:mixed-modules] Staged files span ${activeScopes.length} modules [${breakdown}]` +
    ` — FIX: split into atomic module commits:\n${planPreview}${cutoverHint}`
  );
}

function checkScopeParity(parsed, stagedEntries, commitCfg, errors, root = null) {
  if (!Array.isArray(stagedEntries) || stagedEntries.length === 0) return { isContractCutover: false };
  const { scope, isBreaking, type } = parsed;
  const { modules, exemptOnly, cutoverAnchors, pureDirRename } = findContractCutoverAnchors(stagedEntries, commitCfg, root);
  if (exemptOnly) {
    if (scope && scope !== 'ratchet' && scope !== 'chore' && scope !== 'config') {
      errors.push(
        `[commit:scope-mismatch] Only ratchet/config files staged, but scope is '${scope}'` +
        " — FIX: use 'chore(ratchet): ...'"
      );
    }
    return { isContractCutover: false };
  }
  const stagedScopes = [...modules.keys()];
  if (isGitInMergeOrRebase(root) && (!scope || stagedScopes.includes(scope))) return { isContractCutover: false };

  if (stagedScopes.length > 1) {
    if (pureDirRename) {
      if (!STRUCTURAL_COMMIT_TYPES.has(type)) {
        errors.push(
          `[commit:mixed-refactor] Pure directory rename (${pureDirRename.fromScope} -> ${pureDirRename.toScope}) ` +
          `must use a structural commit type (${[...STRUCTURAL_COMMIT_TYPES].join('/')}), not '${type}'` +
          ' — FIX: separate directory renames from feature/fix commits'
        );
      }
      if (scope && scope !== pureDirRename.toScope) {
        errors.push(
          `[commit:scope-mismatch] Pure directory rename scope '(${scope})' must target destination module ` +
          `'${pureDirRename.toScope}' — FIX: use 'refactor(${pureDirRename.toScope}): ...'`
        );
      }
      return { isContractCutover: false };
    }
    if (isBreaking && scope && cutoverAnchors.includes(scope)) return { isContractCutover: true };
    if (!scope || (cutoverAnchors.includes(scope) && !isBreaking)) {
      const breakdown = stagedScopes.map(s => `${s} (${modules.get(s).length})`).join(', ');
      const fix = cutoverAnchors.length > 0
        ? `split by module, OR for a breaking contract cutover use '${type}(${cutoverAnchors[0]})!: <subject>'`
        : 'split commits by module';
      errors.push(`[commit:mixed-modules] Staged files span ${stagedScopes.length} modules [${breakdown}] — FIX: ${fix}`);
      return { isContractCutover: false };
    }
    const mismatches = stagedScopes.filter(s => s !== scope && !(scope === 'ratchet' && s === 'chore'));
    const offending = mismatches.flatMap(s => modules.get(s).slice(0, 3).map(f => `${f} (${s})`));
    const cutoverFix = cutoverAnchors.length > 0
      ? `, OR for a breaking contract cutover use '${type}(${cutoverAnchors[0]})!: <subject>'`
      : '';
    errors.push(
      `[commit:scope-mismatch] Commit scope '(${scope}${isBreaking ? '!' : ''})' does not match staged modules ` +
      `[${mismatches.join(', ')}]: ${offending.join(', ')} — FIX: split commits by module or match scope${cutoverFix}`
    );
    return { isContractCutover: false };
  }

  if (!scope) return { isContractCutover: false };
  const mismatches = stagedScopes.filter(s => s !== scope && !(scope === 'ratchet' && s === 'chore'));
  if (mismatches.length > 0) {
    const offending = mismatches.flatMap(s => modules.get(s).slice(0, 3).map(f => `${f} (${s})`));
    errors.push(
      `[commit:scope-mismatch] Commit scope '(${scope})' does not match staged modules ` +
      `[${mismatches.join(', ')}]: ${offending.join(', ')} — FIX: split commits by module or match scope`
    );
  }
  return { isContractCutover: false };
}

function validateCommitMessage(rawMessage, stagedEntries, commitCfg, root = null, options = {}) {
  const errors = [];
  const text = String(rawMessage ?? '').replace(/\r\n/g, '\n');
  const cleanLines = text.split('\n').filter(l => !l.trim().startsWith('#'));
  const header = (cleanLines[0] ?? '').trim();

  if (!header) {
    return ['[commit:msg] Empty commit message — FIX: use `<type>(<scope>): <subject>` with Why/Changes/Verified body'];
  }
  if (isBypassCommitMessage(header, root)) return [];

  const parsed = parseCommitHeader(header);
  if (!parsed || !VALID_COMMIT_TYPES.has(parsed.type)) {
    const shown = options.redactHeader ? '<external message file>' : header;
    errors.push(
      `[commit:msg] Header '${shown}' must follow '<type>(<scope>): <subject>' ` +
      `(types: ${[...VALID_COMMIT_TYPES].join(', ')})`
    );
    return errors;
  }

  const { type, scope, subject } = parsed;
  if (BANNED_SUBJECT_RE.test(subject.trim()) || subject.trim().length < 6) {
    const shownSubj = options.redactHeader ? '<redacted>' : subject.trim();
    errors.push(
      `[commit:msg] Vague commit subject '${shownSubj}'` +
      ' — FIX: state the concrete module behavior or boundary fixed'
    );
  }

  const hasMultipleConfiguredModules = Object.keys(commitCfg.modules).length > 1;
  if (commitCfg.mode === 'strict' && hasMultipleConfiguredModules && !scope) {
    errors.push(
      '[commit:msg] Missing (<scope>) in strict multi-module repo — FIX: specify module scope e.g. `fix(platform): ...`'
    );
  }

  const { isContractCutover } = checkScopeParity(parsed, stagedEntries, commitCfg, errors, root);
  if (!isGitInMergeOrRebase(root) && stagedEntries.length > 0) {
    const sizeSummary = summarizeCommitSize(stagedEntries, commitCfg, root);
    errors.push(...evaluateBulkRenameIsolation(sizeSummary, commitCfg, parsed));
  }

  const nonTrivialLines = stagedEntries.reduce((sum, e) => sum + (e.total ?? 0), 0);
  const needsBody = commitCfg.requireBody && (
    isContractCutover || (type !== 'docs' && (stagedEntries.length > 1 || nonTrivialLines > 15))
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
  if (staged.length === 0) return { ok: true, errors: [], stagedCount: 0 };

  const errors = [];
  const inVcsOp = isGitInMergeOrRebase(root);
  if (!inVcsOp) {
    const { modules, cutoverAnchors, pureDirRename } = findContractCutoverAnchors(staged, commitCfg, root);
    const activeScopes = [...modules.keys()];

    if (activeScopes.length > 1 && !pureDirRename) {
      const hdr = options.headerMeta ?? null;
      const authorizedByHeader = Boolean(hdr?.isBreaking && hdr.scope && cutoverAnchors.includes(hdr.scope));
      const deferredToCommitMsg = Boolean(options.deferCutoverToCommitMsg && cutoverAnchors.length > 0);
      if (!authorizedByHeader && !deferredToCommitMsg) {
        errors.push(buildMixedModulesError(root, commitCfg, staged, modules, cutoverAnchors));
      }
    }

    const sizeSummary = summarizeCommitSize(staged, commitCfg, root);
    const effectiveMaxLines = resolveEffectiveCommitMaxLines(staged, commitCfg, root);
    const tooLargeErr = formatCommitTooLargeError(sizeSummary, commitCfg, effectiveMaxLines);
    if (tooLargeErr) errors.push(tooLargeErr);
    errors.push(...evaluateBulkRenameIsolation(sizeSummary, commitCfg, options.headerMeta ?? null));
    const parityErr = evaluateParityHardGate(staged, options.parity);
    if (parityErr) errors.push(parityErr);
  }

  if (typeof options.runCheckFn === 'function') {
    const relSet = new Set(staged.map(s => s.file));
    const deadExportFilterSet = collectUnlinkedImportTargets(root, relSet);
    const chk = options.runCheckFn(root, {
      changedOnly: true,
      changedRelSet: relSet,
      deadExportFilterSet,
      isHook: true,
      isCommitGate: Boolean(options.isCommitGate),
      isPreEdit: Boolean(options.isPreEdit),
      skipExternalBins: Boolean(options.skipExternalBins),
      skipWarnings: true,
      skipExtraChecks: Boolean(options.skipExtraChecks),
      homeDir: options.homeDir,
      trustExtraChecks: options.trustExtraChecks,
    });
    if (chk && !chk.ok && Array.isArray(chk.errors)) {
      for (const err of chk.errors.slice(0, 8)) {
        errors.push(`[commit:quality] ${err}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, stagedCount: staged.length };
}

function readDoubleQuotedPart(cmd, startIdx) {
  let out = '';
  let i = startIdx + 1;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === '$' && cmd[i + 1] === '(') {
      const hm = matchCatHeredoc(cmd.slice(i));
      if (hm) { out += hm.body; i += hm.len; continue; }
    }
    if (ch === '\\' && cmd[i + 1] !== undefined) {
      const nxt = cmd[i + 1];
      out += (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') ? nxt : (nxt === '\n' ? '' : ch + nxt);
      i += 2;
      continue;
    }
    if (ch === '"') return { text: out, nextIdx: i };
    out += ch;
    i++;
  }
  return { text: out, nextIdx: cmd.length - 1 };
}

function splitShellSegments(cmd) {
  const segments = [];
  let curSeg = [];
  let curTok = '';
  let hasTok = false;

  const flushTok = () => { if (hasTok) curSeg.push(curTok); curTok = ''; hasTok = false; };
  const flushSeg = () => { flushTok(); if (curSeg.length > 0) segments.push(curSeg); curSeg = []; };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '$' && cmd[i + 1] === '(') {
      const hm = matchCatHeredoc(cmd.slice(i));
      if (hm) { curTok += hm.body; hasTok = true; i += hm.len - 1; continue; }
    }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      const close = end === -1 ? cmd.length : end;
      curTok += cmd.slice(i + 1, close);
      hasTok = true;
      i = close;
    } else if (ch === '"') {
      const dq = readDoubleQuotedPart(cmd, i);
      curTok += dq.text;
      hasTok = true;
      i = dq.nextIdx;
    } else if (ch === '\\' && cmd[i + 1] !== undefined) {
      if (cmd[i + 1] !== '\n') { curTok += cmd[i + 1]; hasTok = true; }
      i++;
    } else if ((ch === '&' && cmd[i + 1] === '&') || (ch === '|' && cmd[i + 1] === '|')) {
      flushSeg();
      i++;
    } else if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flushSeg();
    } else if (/\s/.test(ch)) {
      flushTok();
    } else {
      curTok += ch;
      hasTok = true;
    }
  }
  flushSeg();
  return segments;
}

function consumeCommitShortCluster(t, restArgs, idxRef, flags) {
  for (let p = 1; p < t.length; p++) {
    const ch = t[p];
    if (ch === 'n') flags.noVerify = true;
    else if (ch === 'a') flags.commitAll = true;
    else if (ch === 'm') {
      const rest = t.slice(p + 1);
      flags.msgParts.push(rest || (restArgs[++idxRef.i] ?? ''));
      return;
    } else if (ch === 'F') {
      const rest = t.slice(p + 1);
      if (rest) flags.msgFile = rest;
      else if (restArgs[idxRef.i + 1]) flags.msgFile = restArgs[++idxRef.i];
      return;
    }
  }
}

function extractCommitFlags(commitSeg) {
  const flags = { noVerify: false, commitAll: false, isAmend: false, msgParts: [], msgFile: null };
  const idxRef = { i: 0 };
  for (; idxRef.i < commitSeg.length; idxRef.i++) {
    const t = commitSeg[idxRef.i];
    if (t === '--') break;
    if (t === '--no-verify') flags.noVerify = true;
    else if (t === '--all') flags.commitAll = true;
    else if (t === '--amend') flags.isAmend = true;
    else if (t === '--message' && commitSeg[idxRef.i + 1] !== undefined) flags.msgParts.push(commitSeg[++idxRef.i]);
    else if (t.startsWith('--message=')) flags.msgParts.push(t.slice('--message='.length));
    else if (t === '--file' && commitSeg[idxRef.i + 1]) flags.msgFile = commitSeg[++idxRef.i];
    else if (t.startsWith('--file=')) flags.msgFile = t.slice('--file='.length);
    else if (t === '--untracked-files' && /^(?:no|normal|all)$/.test(commitSeg[idxRef.i + 1] ?? '')) idxRef.i++;
    else if (COMMIT_TWO_ARG_OPTS.has(t) && commitSeg[idxRef.i + 1] !== undefined) idxRef.i++;
    else if ((/^-[A-Za-z]+$/.test(t) || /^-[A-Za-z]*[mF]/.test(t)) && !t.startsWith('-C') && !t.startsWith('-c') && !t.startsWith('-t')) {
      consumeCommitShortCluster(t, commitSeg, idxRef, flags);
    }
  }
  return {
    noVerify: flags.noVerify,
    commitAll: flags.commitAll,
    isAmend: flags.isAmend,
    message: flags.msgParts.length > 0 ? flags.msgParts.join('\n\n') : null,
    msgFile: flags.msgFile,
  };
}

function resolveShellDir(baseDir, rawTarget) {
  if (!rawTarget || rawTarget === '-') return baseDir;
  return path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseDir, rawTarget);
}

function scanCommandPrefix(tokens) {
  let envHooksBypass = false;
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (SHELL_PREFIX_KEYWORDS.has(tok)) {
      i++;
      continue;
    }
    if (ENV_ASSIGN_RE.test(tok)) {
      if (CORE_HOOKS_PATH_RE.test(tok)) envHooksBypass = true;
      i++;
      continue;
    }
    if (CMD_WRAPPERS.has(tok)) {
      i++;
      while (i < tokens.length && (tokens[i].startsWith('-') || ENV_ASSIGN_RE.test(tokens[i]))) {
        if (CORE_HOOKS_PATH_RE.test(tokens[i])) envHooksBypass = true;
        if (tok === 'env' && (tokens[i] === '-u' || tokens[i] === '-C') && tokens[i + 1]) i += 2;
        else i++;
      }
      continue;
    }
    const base = path.posix.basename(tok.replace(/\\/g, '/')).toLowerCase();
    return { cmdIdx: i, base, envHooksBypass };
  }
  return { cmdIdx: -1, base: '', envHooksBypass };
}

function extractNestedShellScript(tokens, prefix) {
  if (prefix.cmdIdx === -1) return null;
  if (prefix.base === 'eval' && prefix.cmdIdx + 1 < tokens.length) {
    return tokens.slice(prefix.cmdIdx + 1).join(' ');
  }
  if (!SUBSHELL_BINS.has(prefix.base)) return null;
  for (let j = prefix.cmdIdx + 1; j < tokens.length; j++) {
    const arg = tokens[j];
    if (arg === '--') break;
    if ((arg === '-c' || /^-[A-Za-z]*c$/.test(arg)) && tokens[j + 1] !== undefined) {
      return tokens[j + 1];
    }
    if (!arg.startsWith('-')) break;
  }
  return null;
}

function parseGitSubcommand(tokens, gitIdx, initialDir) {
  let cmdDir = initialDir;
  let hookPathBypass = false;
  let i = gitIdx + 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    const tok = tokens[i];
    if (tok === '--') { i++; break; }
    if (GIT_TWO_ARG_OPTS.has(tok) && tokens[i + 1] !== undefined) {
      if (tok === '-C' || tok === '--work-tree') cmdDir = resolveShellDir(cmdDir, tokens[i + 1]);
      if (tok === '-c' && /^\s*core\.hooksPath\b/i.test(tokens[i + 1])) hookPathBypass = true;
      i += 2;
    } else {
      if (tok.startsWith('-C') && tok.length > 2) cmdDir = resolveShellDir(cmdDir, tok.slice(2));
      else if (tok.startsWith('-c') && /^\s*core\.hooksPath\b/i.test(tok.slice(2))) hookPathBypass = true;
      else if (tok.startsWith('--work-tree=')) cmdDir = resolveShellDir(cmdDir, tok.slice('--work-tree='.length));
      else if (tok.startsWith('--config-env=') && /\bcore\.hooksPath=/i.test(tok)) hookPathBypass = true;
      i++;
    }
  }
  return { sub: tokens[i], rest: tokens.slice(i + 1), cmdDir, hookPathBypass };
}

function applyGitAddArgs(rest, cmdDir, state) {
  let afterDash = false;
  let hasAllFlag = false;
  let hasUpdateFlag = false;
  const targets = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!afterDash && arg === '--') { afterDash = true; continue; }
    if (!afterDash && (arg === '--pathspec-from-file' || arg === '--chmod') && rest[i + 1] !== undefined) {
      i++;
      continue;
    }
    if (!afterDash && (arg === '-A' || arg === '--all')) { hasAllFlag = true; continue; }
    if (!afterDash && (arg === '-u' || arg === '--update')) { hasUpdateFlag = true; continue; }
    if (!afterDash && /^-[A-Za-z]+$/.test(arg)) {
      if (arg.includes('A')) hasAllFlag = true;
      if (arg.includes('u')) hasUpdateFlag = true;
      continue;
    }
    if (!afterDash && arg.startsWith('-')) continue;
    targets.push(arg);
  }
  if (targets.length === 0) {
    if (hasAllFlag) state.bulkAdd = true;
    if (hasUpdateFlag) state.updateTrackedAdd = true;
  } else {
    for (const target of targets) {
      state.chainedAdds.push({ dir: cmdDir, target, trackedOnly: hasUpdateFlag && !hasAllFlag });
    }
  }
}

function applyGitMvArgs(rest, cmdDir, state) {
  let afterDash = false;
  const targets = [];
  for (const arg of rest) {
    if (!afterDash && arg === '--') { afterDash = true; continue; }
    if (!afterDash && (arg === '-n' || arg === '--dry-run' || (/^-[A-Za-z]+$/.test(arg) && arg.includes('n')))) return;
    if (!afterDash && arg.startsWith('-')) continue;
    targets.push(arg);
  }
  if (targets.length >= 2) {
    state.chainedMoves.push({ dir: cmdDir, sources: targets.slice(0, -1), dest: targets[targets.length - 1] });
  }
}

function parseGitTransactions(commandLine, baseCwd, depth = 0, inheritedBypass = false) {
  const cmd = String(commandLine ?? '');
  const norm = cmd.replace(/["'\\]/g, '').replace(/\$\{IFS\}|\$IFS\b/g, ' ');
  if (!/\bgit(?:\.exe)?\b[\s\S]*\bcommit\b/i.test(norm)) return null;

  let cwdDir = baseCwd;
  let sessionHooksBypass = inheritedBypass;
  const state = { bulkAdd: false, updateTrackedAdd: false, sawReset: false, chainedAdds: [], chainedMoves: [] };
  const resetState = () => {
    state.bulkAdd = false;
    state.updateTrackedAdd = false;
    state.chainedAdds = [];
    state.chainedMoves = [];
  };
  const txs = [];

  for (const tokens of splitShellSegments(cmd)) {
    if (tokens[0] === 'export' || tokens.every(t => ENV_ASSIGN_RE.test(t))) {
      if (tokens.some(t => CORE_HOOKS_PATH_RE.test(t))) sessionHooksBypass = true;
      continue;
    }
    if (tokens[0] === 'cd' && tokens[1]) { cwdDir = resolveShellDir(cwdDir, tokens[1]); continue; }
    const prefix = scanCommandPrefix(tokens);
    if (prefix.cmdIdx === -1) continue;
    const nested = depth < 4 ? extractNestedShellScript(tokens, prefix) : null;
    if (nested) {
      const nestedTxs = parseGitTransactions(nested, cwdDir, depth + 1, sessionHooksBypass || prefix.envHooksBypass);
      if (nestedTxs) txs.push(...nestedTxs);
      continue;
    }
    if (prefix.base !== 'git' && prefix.base !== 'git.exe') continue;
    const { sub, rest, cmdDir, hookPathBypass } = parseGitSubcommand(tokens, prefix.cmdIdx, cwdDir);
    if (sub === 'reset') { state.sawReset = true; resetState(); }
    else if (sub === 'add') applyGitAddArgs(rest, cmdDir, state);
    else if (sub === 'mv') applyGitMvArgs(rest, cmdDir, state);
    else if (sub === 'commit') {
      const flags = extractCommitFlags(rest);
      txs.push({
        targetDir: cmdDir, ...state, ...flags,
        noVerify: flags.noVerify || sessionHooksBypass || prefix.envHooksBypass || hookPathBypass,
      });
      state.sawReset = false;
      resetState();
    }
  }
  return txs.length > 0 ? txs : null;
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
    total: wtEntry.lines,
  };
}

function resolveTxStagedEntries(root, baseStaged, remainingWt, tx, lastCommittedEntries = null) {
  const merged = new Map(baseStaged.map(s => [s.file, s]));
  let isWholeTreeAdd = tx.bulkAdd;
  let isWholeTreeUpdate = tx.updateTrackedAdd;

  const existingByFile = new Map([...remainingWt.map(e => [e.file, e]), ...merged.entries()]);
  for (const mvEntry of expandChainedMoves(root, tx.chainedMoves, existingByFile)) {
    if (mvEntry.oldFile) merged.delete(mvEntry.oldFile);
    merged.set(mvEntry.file, mvEntry);
  }

  for (const item of tx.chainedAdds) {
    const cleanTarget = item.target === ':/' || item.target === '/' ? '.' : item.target;
    const rel = toPosix(path.relative(root, path.resolve(item.dir, cleanTarget))).replace(/\/+$/, '');
    if (rel === '' || rel === '.') {
      if (item.trackedOnly) isWholeTreeUpdate = true;
      else isWholeTreeAdd = true;
      continue;
    }
    for (const wtEntry of remainingWt) {
      if (item.trackedOnly && wtEntry.isUntracked) continue;
      if (wtEntry.file === rel || wtEntry.file.startsWith(`${rel}/`)) {
        merged.set(wtEntry.file, toStagedFromWt(wtEntry));
      }
    }
  }

  if (isWholeTreeAdd || isWholeTreeUpdate || tx.commitAll) {
    for (const wtEntry of remainingWt) {
      if ((isWholeTreeAdd || !wtEntry.isUntracked) && !merged.has(wtEntry.file)) {
        merged.set(wtEntry.file, toStagedFromWt(wtEntry));
      }
    }
  }

  if (tx.isAmend) {
    const priorEntries = lastCommittedEntries ?? getHeadCommitFiles(root);
    for (const h of priorEntries) {
      if (!merged.has(h.file)) merged.set(h.file, h);
    }
  }
  return { entries: [...merged.values()], isWholeTreeAdd, isWholeTreeUpdate };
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
  const { entries: stagedEntries, isWholeTreeAdd, isWholeTreeUpdate } = resolveTxStagedEntries(
    root, baseStaged, remainingWt, tx, lastCommittedEntries
  );

  if ((isWholeTreeAdd || tx.commitAll || isWholeTreeUpdate) && commitCfg.blockBulkAddCommit) {
    const scopeWt = isWholeTreeAdd ? remainingWt : remainingWt.filter(e => !e.isUntracked);
    const plan = buildCommitPlan(root, commitCfg, { entries: scopeWt });
    const cappedCount = plan.batches.reduce((sum, b) => sum + (b.cappedFiles ?? 0), 0);
    if (plan.batches.length > 1 || cappedCount > commitCfg.maxFiles) {
      const preview = formatCommitPlanText(plan).slice(0, 12).join('\n');
      reasons.push(
        "[commit:bulk-add] Bulk 'git add -A/.' or 'git commit -a' is blocked across mixed/large working tree" +
        ` — FIX: stage one module batch at a time:\n${preview}`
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

  if (stagedEntries.length > 0) {
    const purity = evaluateStagedCommit(root, commitCfg, {
      stagedEntries,
      headerMeta,
      deferCutoverToCommitMsg,
      parity: state.parity,
      runCheckFn: deps.runCheckFn,
      skipExtraChecks: !commitCfg.runExtraChecks,
      skipExternalBins: true,
      isPreEdit: true,
    });
    reasons.push(...purity.errors);
  }

  if (msgText !== null && !isBypassCommitMessage(msgText.trim(), root)) {
    for (const msgErr of validateCommitMessage(msgText, stagedEntries, commitCfg, root, { redactHeader })) {
      if (!reasons.includes(msgErr)) reasons.push(msgErr);
    }
  }

  for (const s of stagedEntries) committedInChain.add(s.file);
  const isBypass = Boolean(msgText !== null && isBypassCommitMessage(msgText.trim(), root));
  return {
    reasons,
    stagedFiles: isBypass ? [] : stagedEntries.map(s => s.file),
    committedEntries: stagedEntries,
    committedMessage: msgText,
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
  const src = env && typeof env === 'object' ? env : process.env;
  const nonInteractive = String(src?.CODE_RATCHET_NON_INTERACTIVE ?? '').trim().toLowerCase();
  if (nonInteractive === '1' || nonInteractive === 'true') return true;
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

function resolveCommitDocSyncReminder(root, stagedRelSet, config, sessionId, downgraded = false) {
  if (stagedRelSet.size === 0) return null;
  const reminder = collectDocSyncReminder(stagedRelSet, config, root);
  if (!reminder) return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = buildCommitDocSyncKey(root, reminder);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  recordSessionReminderKey(root, dedupScope, key);
  const suffix = downgraded
    ? '(Non-interactive warning: commit allowed; verify cited doc stays current.)'
    : '(Check cited doc; update & stage docs if drifted, or re-run git commit as-is if docs still hold.)';
  return {
    kind: reminder.kind,
    downgraded,
    message: `${reminder.message} ${suffix}`,
  };
}

function resolveCommitParityReminder(root, stagedRelSet, config, sessionId, downgraded = false) {
  if (stagedRelSet.size === 0) return null;
  const reminder = collectParityReminder(stagedRelSet, config, root);
  if (!reminder || reminder.mode !== 'warn') return null;
  const dedupScope = sessionId || 'commit-gate-default';
  const key = buildCommitParityKey(root, reminder);
  if (hasSessionReminderKey(root, dedupScope, key)) return null;
  recordSessionReminderKey(root, dedupScope, key);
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

export function evaluatePreCommitCommand(commandLine, cwd, deps = {}) {
  const txs = parseGitTransactions(commandLine, cwd);
  if (!txs) return { decision: 'allow', reasons: [], root: null, docSyncReminder: null, parityReminder: null };

  const root = findRepoRoot(txs[0].targetDir) ?? findRepoRoot(cwd);
  if (!root) return { decision: 'allow', reasons: [], root: null, docSyncReminder: null, parityReminder: null };

  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    return { decision: 'allow', reasons: [], root: null, docSyncReminder: null, parityReminder: null };
  }
  let config;
  try {
    config = readValidatedConfig(cfgPath);
  } catch (err) {
    return {
      decision: 'allow',
      reasons: [],
      root,
      docSyncReminder: null,
      parityReminder: null,
      invalidConfig: err?.message ?? 'invalid config',
    };
  }

  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') {
    return { decision: 'allow', reasons: [], root: null, docSyncReminder: null, parityReminder: null };
  }

  const stagedNumstat = new Map();
  const stagedStatus = new Map();
  let pendingStaged = getStagedFilesInfo(root, stagedNumstat, stagedStatus);
  const wtEntries = getWorkingTreeEntries(root, stagedNumstat, stagedStatus);
  const committedInChain = new Set();
  const stagedForReminders = new Set();
  const reasons = [];
  let lastCommittedEntries = null;
  let lastCommittedMessage = null;

  for (let idx = 0; idx < txs.length; idx++) {
    const txOut = evaluateSingleTx(txs[idx], {
      root, commitCfg, parity: config.parity, wtEntries, pendingStaged, committedInChain,
      lastCommittedEntries, lastCommittedMessage, deps,
    });
    const { reasons: txReasons, stagedFiles } = txOut;
    lastCommittedEntries = txOut.committedEntries;
    lastCommittedMessage = txOut.committedMessage;
    for (const f of stagedFiles) stagedForReminders.add(f);
    if (txs.length > 1) {
      for (const r of txReasons) {
        reasons.push(r.replace(/^(\[[^\]]+\])\s*/, `$1 (Commit #${idx + 1}) `));
      }
    } else {
      reasons.push(...txReasons);
    }
    pendingStaged = [];
  }

  if (reasons.length > 0) {
    if (commitCfg.mode === 'warn') {
      return { decision: 'allow', reasons, root, docSyncReminder: null, parityReminder: null };
    }
    return { decision: 'deny', reasons, root, docSyncReminder: null, parityReminder: null };
  }

  const downgradeDocSync = commitCfg.mode === 'warn' || shouldDowngradeReminder(deps.env, 'CODE_RATCHET_DOC_SYNC_REMINDER');
  const downgradeParity = commitCfg.mode === 'warn' || shouldDowngradeReminder(deps.env, 'CODE_RATCHET_PARITY_REMINDER');
  const docSyncReminder = resolveCommitDocSyncReminder(
    root, stagedForReminders, config, deps.sessionId ?? null, downgradeDocSync
  );
  const parityReminder = resolveCommitParityReminder(
    root, stagedForReminders, config, deps.sessionId ?? null, downgradeParity
  );
  if (docSyncReminder || parityReminder) {
    const shouldDeny = (Boolean(docSyncReminder) && !downgradeDocSync) || (Boolean(parityReminder) && !downgradeParity);
    return {
      decision: shouldDeny ? 'deny' : 'allow',
      reasons: [],
      root,
      docSyncReminder,
      parityReminder,
    };
  }
  return { decision: 'allow', reasons: [], root, docSyncReminder: null, parityReminder: null };
}

export function runCommitGate(stage, root, msgFile, deps = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return { ok: true, skipped: true, errors: [], warnings: [] };
  const config = readValidatedConfig(cfgPath);
  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') return { ok: true, skipped: true, errors: [], warnings: [] };

  let errors = [];
  if (stage === 'pre-commit') {
    errors = evaluateStagedCommit(root, commitCfg, {
      runCheckFn: deps.runCheckFn,
      parity: config.parity,
      isCommitGate: true,
      deferCutoverToCommitMsg: hasManagedCommitMsgHook(root),
      skipExtraChecks: !commitCfg.runExtraChecks,
      homeDir: deps.homeDir,
      trustExtraChecks: deps.trustExtraChecks,
    }).errors;
  } else if (stage === 'commit-msg') {
    if (!msgFile || !fs.existsSync(msgFile)) {
      const missingErr = [`[commit:msg] Missing commit message file '${msgFile ?? ''}'`];
      recordRunStats(root, { source: 'commit-gate', blocked: true, errors: missingErr });
      return { ok: false, skipped: false, errors: missingErr, warnings: [] };
    }
    const rawMsg = fs.readFileSync(msgFile, 'utf8');
    errors = validateCommitMessage(rawMsg, getStagedFilesInfo(root), commitCfg, root);
  } else {
    throw new Error(`Unsupported commit-gate stage '${stage}' (expected 'pre-commit' or 'commit-msg')`);
  }

  if (commitCfg.mode === 'warn') {
    recordRunStats(root, { source: 'commit-gate', blocked: false });
    return { ok: true, skipped: false, errors: [], warnings: errors };
  }
  const ok = errors.length === 0;
  recordRunStats(root, { source: 'commit-gate', blocked: !ok, errors });
  return { ok, skipped: false, errors, warnings: [] };
}

export function buildCommitPlanForRepo(root) {
  const cfgPath = path.join(root, CONFIG_NAME);
  const config = fs.existsSync(cfgPath) ? readValidatedConfig(cfgPath) : {};
  const hasExplicit = config.commit !== undefined;
  const commitCfg = hasExplicit
    ? resolveCommitConfig(config.commit)
    : resolveCommitConfig({ mode: 'strict', modules: detectCommitModules(root) });
  if (Object.keys(commitCfg.modules).length === 0) {
    commitCfg.modules = resolveCommitConfig({ modules: detectCommitModules(root) }).modules;
  }
  return { ...buildCommitPlan(root, commitCfg), calibrated: commitCfg.calibrated, mode: commitCfg.mode };
}
