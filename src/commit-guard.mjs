import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_NAME, readValidatedConfig } from './config-io.mjs';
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

function summarizeModules(stagedEntries, commitCfg) {
  const modules = new Map();
  let exemptOnly = true;
  for (const entry of stagedEntries) {
    const info = classifyFileModule(entry.file, commitCfg);
    if (info.isExempt) continue;
    exemptOnly = false;
    if (!modules.has(info.scope)) modules.set(info.scope, []);
    modules.get(info.scope).push(info.file);
  }
  return { modules, exemptOnly };
}

function checkScopeParity(scope, stagedEntries, commitCfg, errors) {
  if (!scope || !Array.isArray(stagedEntries) || stagedEntries.length === 0) return;
  const { modules, exemptOnly } = summarizeModules(stagedEntries, commitCfg);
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

function validateCommitMessage(rawMessage, stagedEntries, commitCfg) {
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

  checkScopeParity(scope, stagedEntries, commitCfg, errors);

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
  const { modules } = summarizeModules(staged, commitCfg);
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

  const nonExempt = staged.filter(s => !classifyFileModule(s.file, commitCfg).isExempt);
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

function unquoteToken(tok) {
  if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

function tokenizeShell(cmd) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : (m[2] ?? m[3]));
  }
  return tokens;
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

function parseGitCommitCommand(commandLine) {
  const cmd = String(commandLine ?? '');
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(cmd)) return null;

  const segments = cmd.split(/&&|;|\|\|/).map(s => s.trim()).filter(Boolean);
  let targetDir = null;
  let bulkAdd = false;
  const chainedAdds = [];
  let commitSeg = null;

  for (const seg of segments) {
    const cdMatch = seg.match(/^cd\s+(.+)$/);
    if (cdMatch) {
      targetDir = unquoteToken(cdMatch[1].trim());
      continue;
    }
    const tokens = tokenizeShell(seg);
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
    if (sub === 'add') {
      for (const arg of tokens.slice(i + 1)) {
        if (arg === '-A' || arg === '--all' || arg === '.') bulkAdd = true;
        else if (!arg.startsWith('-')) chainedAdds.push(arg);
      }
    } else if (sub === 'commit') {
      commitSeg = tokens.slice(i + 1);
    }
  }

  if (!commitSeg) return null;
  return { targetDir, bulkAdd, chainedAdds, ...extractCommitFlags(commitSeg) };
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

export function evaluatePreCommitCommand(commandLine, cwd, deps = {}) {
  const parsed = parseGitCommitCommand(commandLine);
  if (!parsed) return { decision: 'allow', reasons: [] };

  const startDir = parsed.targetDir
    ? (path.isAbsolute(parsed.targetDir) ? parsed.targetDir : path.resolve(cwd, parsed.targetDir))
    : cwd;
  const root = findRepoRoot(startDir);
  if (!root) return { decision: 'allow', reasons: [] };

  let config;
  try {
    config = readValidatedConfig(path.join(root, CONFIG_NAME));
  } catch {
    return { decision: 'allow', reasons: [] };
  }

  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') return { decision: 'allow', reasons: [] };

  const reasons = [];
  if (parsed.noVerify && commitCfg.blockNoVerify) {
    reasons.push(
      '[commit:anti-bypass] `--no-verify` / `-n` is blocked by code-ratchet strict commit policy' +
      ' — FIX: resolve checks instead of bypassing'
    );
  }

  const wtEntries = getWorkingTreeEntries(root);
  if ((parsed.bulkAdd || parsed.commitAll) && commitCfg.blockBulkAddCommit) {
    const plan = buildCommitPlan(root, commitCfg, { entries: wtEntries });
    if (plan.batches.length > 1 || wtEntries.length > commitCfg.maxFiles) {
      const preview = formatCommitPlanText(plan).slice(0, 12).join('\n');
      reasons.push(
        "[commit:bulk-add] Bulk 'git add -A/.' or 'git commit -a' is blocked across mixed/large working tree" +
        ` — FIX: stage one module batch at a time:\n${preview}`
      );
    }
  }

  const stagedEntries = mergeChainedAdds(root, startDir, getStagedFilesInfo(root), wtEntries, parsed.chainedAdds);
  if (stagedEntries.length > 0) {
    const purity = evaluateStagedCommit(root, commitCfg, {
      stagedEntries,
      runCheckFn: deps.runCheckFn,
      skipExtraChecks: true,
    });
    reasons.push(...purity.errors);
  }

  let msgText = parsed.message;
  if (!msgText && parsed.msgFile) {
    try {
      msgText = fs.readFileSync(path.resolve(startDir, parsed.msgFile), 'utf8');
    } catch {
      msgText = null;
    }
  }
  if (msgText !== null && !BYPASS_MSG_RE.test(msgText.trim())) {
    reasons.push(...validateCommitMessage(msgText, stagedEntries, commitCfg));
  }

  if (reasons.length === 0) return { decision: 'allow', reasons: [] };
  if (commitCfg.mode === 'warn') return { decision: 'allow', reasons };
  return { decision: 'deny', reasons };
}

export function runCommitGate(stage, root, msgFile, deps = {}) {
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return { ok: true, skipped: true, errors: [], warnings: [] };
  const config = readValidatedConfig(cfgPath);
  const commitCfg = resolveCommitConfig(config.commit);
  if (commitCfg.mode === 'off') return { ok: true, skipped: true, errors: [], warnings: [] };

  let errors = [];
  if (stage === 'pre-commit') {
    errors = evaluateStagedCommit(root, commitCfg, { runCheckFn: deps.runCheckFn }).errors;
  } else if (stage === 'commit-msg') {
    if (!msgFile || !fs.existsSync(msgFile)) {
      return {
        ok: false, skipped: false,
        errors: [`[commit:msg] Missing commit message file '${msgFile ?? ''}'`], warnings: [],
      };
    }
    const rawMsg = fs.readFileSync(msgFile, 'utf8');
    errors = validateCommitMessage(rawMsg, getStagedFilesInfo(root), commitCfg);
  } else {
    throw new Error(`Unsupported commit-gate stage '${stage}' (expected 'pre-commit' or 'commit-msg')`);
  }

  if (commitCfg.mode === 'warn') return { ok: true, skipped: false, errors: [], warnings: errors };
  return { ok: errors.length === 0, skipped: false, errors, warnings: [] };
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
