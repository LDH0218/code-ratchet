import path from 'node:path';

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

function matchCatHeredoc(slice) {
  const qm = slice.match(HEREDOC_QUOTED_RE);
  if (qm) return { len: qm[0].length, body: qm[3] };
  const bm = slice.match(HEREDOC_BARE_RE);
  if (bm) return { len: bm[0].length, body: bm[2] };
  return null;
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

export function parseGitTransactions(commandLine, baseCwd, depth = 0, inheritedBypass = false) {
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
