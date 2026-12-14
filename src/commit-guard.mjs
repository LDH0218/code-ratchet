import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig } from './config-io.mjs';
import { recordRunStats } from './stats.mjs';
import {
  buildCommitPlan,
  classifyFileModule,
  detectCommitModules,
  formatCommitPlanText,
  getStagedFilesInfo,
  getWorkingTreeEntries,
  resolveCommitConfig,
  toPosix,
} from './commit-plan.mjs';

const VALID_COMMIT_TYPES = new Set([
  'feat', 'fix', 'harden', 'refactor', 'perf', 'test', 'docs', 'chore', 'build', 'ci',
]);

const BANNED_SUBJECT_RE =
  /^(?:wip|fix(?:\s+bugs?)?|update(?:\s+files?)?|cleanup|clean\s+up|misc|changes?|stuff|tmp|temp|test|\.+)$/i;
const BYPASS_MSG_RE = /^(?:Merge\s+|Revert\s+"|fixup!\s+|squash!\s+|amend!\s+)/;

function summarizeModules(stagedEntries, commitCfg, root = null) {
  const modules = new Map();
  let exemptOnly = true;
  for (const entry of stagedEntries) {
    const info = classifyFileModule(entry.file, commitCfg, root);
    if (info.isExempt) continue;
    exemptOnly = false;
    if (!modules.has(info.scope)) modules.set(info.scope, []);
    modules.get(info.scope).push(info.file);
  }
  return { modules, exemptOnly };
}

function checkScopeParity(scope, stagedEntries, commitCfg, errors, root = null) {
  if (!scope || !Array.isArray(stagedEntries) || stagedEntries.length === 0) return;
  const { modules, exemptOnly } = summarizeModules(stagedEntries, commitCfg, root);
  if (exemptOnly) {
    if (scope !== 'ratchet' && scope !== 'chore' && scope !== 'config') {
      errors.push(
        `[commit:scope-mismatch] Only ratchet/config files staged, but scope is '${scope}'` +
        " — FIX: use 'chore(ratchet): ...'"
      );
    }
    return;
  }
  const stagedScopes = [...modules.keys()];
  const mismatches = stagedScopes.filter(s => s !== scope && !(scope === 'ratchet' && s === 'chore'));
  if (mismatches.length > 0) {
    const offending = mismatches.flatMap(s => modules.get(s).slice(0, 3).map(f => `${f} (${s})`));
    errors.push(
      `[commit:scope-mismatch] Commit scope '(${scope})' does not match staged modules ` +
      `[${mismatches.join(', ')}]: ${offending.join(', ')} — FIX: split commits by module or match scope`
    );
  }
}

function validateCommitMessage(rawMessage, stagedEntries, commitCfg, root = null) {
  const errors = [];
  const text = String(rawMessage ?? '').replace(/\r\n/g, '\n');
  const cleanLines = text.split('\n').filter(l => !l.trim().startsWith('#'));
  const header = (cleanLines[0] ?? '').trim();

  if (!header) {
    return ['[commit:msg] Empty commit message — FIX: use `<type>(<scope>): <subject>` with Why/Changes/Verified body'];
  }
  if (BYPASS_MSG_RE.test(header)) return [];

  const m = header.match(/^([a-z]+)(?:\(([a-z0-9._/-]+)\))?:\s+(.+)$/);
  if (!m || !VALID_COMMIT_TYPES.has(m[1])) {
    errors.push(
      `[commit:msg] Header '${header}' must follow '<type>(<scope>): <subject>' ` +
      `(types: ${[...VALID_COMMIT_TYPES].join(', ')})`
    );
    return errors;
  }

  const [, type, scope, subject] = m;
  if (BANNED_SUBJECT_RE.test(subject.trim()) || subject.trim().length < 6) {
    errors.push(
      `[commit:msg] Vague commit subject '${subject.trim()}'` +
      ' — FIX: state the concrete module behavior or boundary fixed'
    );
  }

  const hasMultipleConfiguredModules = Object.keys(commitCfg.modules).length > 1;
  if (commitCfg.mode === 'strict' && hasMultipleConfiguredModules && !scope) {
    errors.push(
      '[commit:msg] Missing (<scope>) in strict multi-module repo — FIX: specify module scope e.g. `fix(platform): ...`'
    );
  }

  checkScopeParity(scope, stagedEntries, commitCfg, errors, root);

  const nonTrivialLines = stagedEntries.reduce((sum, e) => sum + (e.total ?? 0), 0);
  const needsBody = commitCfg.requireBody && type !== 'docs' && (stagedEntries.length > 1 || nonTrivialLines > 15);
  const bodyText = cleanLines.slice(1).join('\n').trim();
  if (needsBody && bodyText.length < 12) {
    errors.push(
      '[commit:msg] Missing structured body for non-trivial commit' +
      ' — FIX: add `Why:`, `Changes:`, and `Verified:` lines explaining motivation and checks run'
    );
  }

  return errors;
}

function evaluateStagedCommit(root, commitCfg, options = {}) {
  const staged = options.stagedEntries ?? getStagedFilesInfo(root);
  if (staged.length === 0) return { ok: true, errors: [], stagedCount: 0 };

  const errors = [];
  const { modules } = summarizeModules(staged, commitCfg, root);
  const activeScopes = [...modules.keys()];

  if (activeScopes.length > 1) {
    const breakdown = activeScopes.map(s => `${s} (${modules.get(s).length})`).join(', ');
    const plan = buildCommitPlan(root, commitCfg, {
      entries: staged.map(s => ({ file: s.file, xy: `${s.status} `, lines: s.total, isUntracked: s.status === 'A' })),
    });
    const planPreview = plan.batches.slice(0, 4).map((b, i) => `  Batch ${i + 1} [${b.scope}]: ${b.suggestedAddCmd}`).join('\n');
    errors.push(
      `[commit:mixed-modules] Staged files span ${activeScopes.length} modules [${breakdown}]` +
      ` — FIX: split into atomic module commits:\n${planPreview}`
    );
  }

  const nonExempt = staged.filter(s => !classifyFileModule(s.file, commitCfg, root).isExempt);
  const totalLines = nonExempt.reduce((sum, s) => sum + (s.total ?? 0), 0);
  const allNewOrDeleted = nonExempt.length > 0 && nonExempt.every(s => s.status === 'A' || s.status === 'D');
  if (!allNewOrDeleted && nonExempt.length > commitCfg.maxFiles) {
    errors.push(
      `[commit:too-large] Staged ${nonExempt.length} files > cap ${commitCfg.maxFiles} — FIX: split into smaller commits`
    );
  } else if (!allNewOrDeleted && totalLines > commitCfg.maxLines) {
    errors.push(
      `[commit:too-large] Staged ${totalLines} changed lines > cap ${commitCfg.maxLines}` +
      ' — FIX: separate pure refactors from behavior changes'
    );
  }

  if (typeof options.runCheckFn === 'function') {
    const relSet = new Set(staged.map(s => s.file));
    const chk = options.runCheckFn(root, {
      changedOnly: true,
      changedRelSet: relSet,
      isHook: true,
      skipWarnings: true,
      skipExtraChecks: Boolean(options.skipExtraChecks),
    });
    if (chk && !chk.ok && Array.isArray(chk.errors)) {
      for (const err of chk.errors.slice(0, 8)) {
        errors.push(`[commit:quality] ${err}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, stagedCount: staged.length };
}

function splitShellSegments(cmd) {
  const segments = [];
  const tokenRe = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|(&&|\|\||;)|([^\s;&|]+)/g;
  let cur = [];
  let m;
  while ((m = tokenRe.exec(cmd)) !== null) {
    if (m[3]) {
      if (cur.length > 0) segments.push(cur);
      cur = [];
      continue;
    }
    const val = m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : (m[2] ?? m[4]);
    cur.push(val);
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

function extractCommitFlags(commitSeg) {
  let noVerify = false;
  let commitAll = false;
  const msgParts = [];
  let msgFile = null;
  for (let i = 0; i < commitSeg.length; i++) {
    const t = commitSeg[i];
    if (t === '--no-verify' || t === '-n') noVerify = true;
    else if (t === '-a' || t === '--all' || /^-[A-Za-z]*a[A-Za-z]*$/.test(t)) commitAll = true;
    else if ((t === '-m' || t === '--message') && commitSeg[i + 1] !== undefined) msgParts.push(commitSeg[++i]);
    else if (t.startsWith('--message=')) msgParts.push(t.slice('--message='.length));
    else if (t.startsWith('-m') && t.length > 2) msgParts.push(t.slice(2));
    else if ((t === '-F' || t === '--file') && commitSeg[i + 1]) msgFile = commitSeg[++i];
  }
  return { noVerify, commitAll, message: msgParts.length > 0 ? msgParts.join('\n\n') : null, msgFile };
}

function parseGitTransactions(commandLine) {
  const cmd = String(commandLine ?? '');
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(cmd)) return null;

  const segments = splitShellSegments(cmd);
  let targetDir = null;
  let bulkAdd = false;
  let sawReset = false;
  let chainedAdds = [];
  const txs = [];

  for (const tokens of segments) {
    if (tokens[0] === 'cd' && tokens[1]) {
      targetDir = tokens[1];
      continue;
    }
    const gitIdx = tokens.indexOf('git');
    if (gitIdx === -1) continue;
    let i = gitIdx + 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      if (tokens[i] === '-C' && tokens[i + 1]) {
        targetDir = tokens[i + 1];
        i += 2;
      } else {
        i++;
      }
    }
    const sub = tokens[i];
    if (sub === 'reset') {
      sawReset = true;
      bulkAdd = false;
      chainedAdds = [];
    } else if (sub === 'add') {
      for (const arg of tokens.slice(i + 1)) {
        if (arg === '-A' || arg === '--all' || arg === '.') bulkAdd = true;
        else if (!arg.startsWith('-')) chainedAdds.push(arg);
      }
    } else if (sub === 'commit') {
      txs.push({
        targetDir,
        sawReset,
        bulkAdd,
        chainedAdds,
        ...extractCommitFlags(tokens.slice(i + 1)),
      });
      sawReset = false;
      bulkAdd = false;
      chainedAdds = [];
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

function mergeChainedAdds(root, startDir, stagedEntries, wtEntries, chainedAdds) {
  if (chainedAdds.length === 0) return stagedEntries;
  const wtMap = new Map(wtEntries.map(e => [e.file, e]));
  const merged = new Map(stagedEntries.map(s => [s.file, s]));
  for (const rawTarget of chainedAdds) {
    const rel = toPosix(path.relative(root, path.resolve(startDir, rawTarget)));
    for (const [wtFile, wtEntry] of wtMap) {
      if (wtFile === rel || wtFile.startsWith(`${rel.replace(/\/$/, '')}/`)) {
        merged.set(wtFile, { file: wtFile, status: wtEntry.isUntracked ? 'A' : 'M', total: wtEntry.lines });
      }
    }
  }
  return [...merged.values()];
}

function evaluateSingleTx(tx, state) {
  const { root, startDir, commitCfg, wtEntries, pendingStaged, committedInChain, deps } = state;
  const reasons = [];

  if (tx.noVerify && commitCfg.blockNoVerify) {
    reasons.push(
      '[commit:anti-bypass] `--no-verify` / `-n` is blocked by code-ratchet strict commit policy' +
      ' — FIX: resolve checks instead of bypassing'
    );
  }

  const remainingWt = wtEntries.filter(e => !committedInChain.has(e.file));
  if ((tx.bulkAdd || tx.commitAll) && commitCfg.blockBulkAddCommit) {
    const plan = buildCommitPlan(root, commitCfg, { entries: remainingWt });
    if (plan.batches.length > 1 || remainingWt.length > commitCfg.maxFiles) {
      const preview = formatCommitPlanText(plan).slice(0, 12).join('\n');
      reasons.push(
        "[commit:bulk-add] Bulk 'git add -A/.' or 'git commit -a' is blocked across mixed/large working tree" +
        ` — FIX: stage one module batch at a time:\n${preview}`
      );
    }
  }

  const baseStaged = tx.sawReset ? [] : pendingStaged;
  const stagedEntries = mergeChainedAdds(root, startDir, baseStaged, remainingWt, tx.chainedAdds);
  if (stagedEntries.length > 0) {
    const purity = evaluateStagedCommit(root, commitCfg, {
      stagedEntries,
      runCheckFn: deps.runCheckFn,
      skipExtraChecks: true,
    });
    reasons.push(...purity.errors);
  }

  let msgText = tx.message;
  if (!msgText && tx.msgFile) {
    try {
      msgText = fs.readFileSync(path.resolve(startDir, tx.msgFile), 'utf8');
    } catch {
      msgText = null;
    }
  }
  if (msgText !== null && !BYPASS_MSG_RE.test(msgText.trim())) {
    reasons.push(...validateCommitMessage(msgText, stagedEntries, commitCfg, root));
  }

  for (const s of stagedEntries) committedInChain.add(s.file);
  return reasons;
}

export function evaluatePreCommitCommand(commandLine, cwd, deps = {}) {
  const txs = parseGitTransactions(commandLine);
  if (!txs) return { decision: 'allow', reasons: [], root: null };

  const firstDir = txs[0].targetDir;
  const startDir = firstDir ? (path.isAbsolute(firstDir) ? firstDir : path.resolve(cwd, firstDir)) : cwd;
  const root = findRepoRoot(startDir);
  if (!root) return { decision: 'allow', reasons: [], root: null };

  let config;
  try {
    config = readValidatedConfig(path.join(root, CONFIG_NAME));
  } catch {
    return { decision: 'allow', reasons: [], root: null };
  }

  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') return { decision: 'allow', reasons: [], root: null };

  const wtEntries = getWorkingTreeEntries(root);
  let pendingStaged = getStagedFilesInfo(root);
  const committedInChain = new Set();
  const reasons = [];

  for (let idx = 0; idx < txs.length; idx++) {
    const tx = txs[idx];
    const txDir = tx.targetDir ? (path.isAbsolute(tx.targetDir) ? tx.targetDir : path.resolve(cwd, tx.targetDir)) : startDir;
    const txReasons = evaluateSingleTx(tx, {
      root, startDir: txDir, commitCfg, wtEntries, pendingStaged, committedInChain, deps,
    });
    if (txs.length > 1) {
      for (const r of txReasons) {
        reasons.push(r.replace(/^(\[[^\]]+\])\s*/, `$1 (Commit #${idx + 1}) `));
      }
    } else {
      reasons.push(...txReasons);
    }
    pendingStaged = [];
  }

  if (reasons.length === 0) return { decision: 'allow', reasons: [], root };
  if (commitCfg.mode === 'warn') return { decision: 'allow', reasons, root };
  return { decision: 'deny', reasons, root };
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
      skipExtraChecks: !commitCfg.runExtraChecks,
    }).errors;
  } else if (stage === 'commit-msg') {
    if (!msgFile || !fs.existsSync(msgFile)) {
      const missingErr = [`[commit:msg] Missing commit message file '${msgFile ?? ''}'`];
      recordRunStats(root, { source: 'hook', blocked: true, errors: missingErr });
      return { ok: false, skipped: false, errors: missingErr, warnings: [] };
    }
    const rawMsg = fs.readFileSync(msgFile, 'utf8');
    errors = validateCommitMessage(rawMsg, getStagedFilesInfo(root), commitCfg, root);
  } else {
    throw new Error(`Unsupported commit-gate stage '${stage}' (expected 'pre-commit' or 'commit-msg')`);
  }

  if (commitCfg.mode === 'warn') {
    recordRunStats(root, { source: 'hook', blocked: false });
    return { ok: true, skipped: false, errors: [], warnings: errors };
  }
  const ok = errors.length === 0;
  recordRunStats(root, { source: 'hook', blocked: !ok, errors });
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
    commitCfg.modules = detectCommitModules(root);
  }
  return { ...buildCommitPlan(root, commitCfg), calibrated: commitCfg.calibrated, mode: commitCfg.mode };
}
