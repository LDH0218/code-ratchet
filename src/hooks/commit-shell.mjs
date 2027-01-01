import path from 'node:path';

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_PREFIX_KEYWORDS = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do']);
const CMD_WRAPPERS = new Set(['env', 'command', 'sudo', 'time', 'nohup', 'exec']);
const SUBSHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const SHELL_TWO_ARG_OPTS = new Set(['-o', '+o', '--rcfile', '--init-file']);
const GIT_TWO_ARG_OPTS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--config-env',
]);
const COMMIT_TWO_ARG_OPTS = new Set([
  '--author', '--date', '--template', '--cleanup', '--trailer', '--fixup', '--squash',
  '--reuse-message', '--reedit-message', '--pathspec-from-file', '-C', '-c', '-t',
]);
const CORE_HOOKS_PATH_RE = /(?:^|[\s=:'"])core\.hooksPath(?:=|\s|'|"|$)/i;
const LEADING_REDIR_ATTACHED_RE = /^(?:\d+)?(?:&>>?|>>?|<<?|<&|>&|<>)\S+/;
const LEADING_REDIR_OP_RE = /^(?:\d+)?(?:&>>?|>>?|<<?|<&|>&|<>)$/;
const GIT_REVISION_RE = /^(?:HEAD(?:[~^]\d*)*|ORIG_HEAD|MERGE_HEAD|FETCH_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|@(?:\{[^}]+\})?|[0-9a-f]{7,40})$/i;
const HEREDOC_QUOTED_RE = /^\$\(\s*cat\s+<<-?\s*\\?(['"])([A-Za-z0-9_]+)\\?\1[^\n]*\n([\s\S]*?)\n[ \t]*\2\s*\)/;
const HEREDOC_BARE_RE = /^\$\(\s*cat\s+<<-?\s*\\?([A-Za-z0-9_]+)[^\n]*\n([\s\S]*?)\n[ \t]*\1\s*\)/;
const ANSI_C_ESCAPES = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};
const ANSI_C_CODE_RE = /^\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|c([\s\S])|([0-7]{1,3}))/;

function decodeAnsiCEscape(cm) {
  if (cm[1]) return String.fromCharCode(parseInt(cm[1], 16) & 0xff);
  if (cm[2] || cm[3]) {
    const val = parseInt(cm[2] ?? cm[3], 16);
    return val <= 0x10ffff ? String.fromCodePoint(val) : cm[0];
  }
  if (cm[4]) {
    const ctrl = cm[4] === '?' ? 0x7f : (cm[4].charCodeAt(0) & 0x1f);
    return String.fromCharCode(ctrl);
  }
  return String.fromCharCode(parseInt(cm[5], 8) & 0xff);
}

function readAnsiCSingleQuoted(cmd, startIdx) {
  let out = '';
  let i = startIdx + 2;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === "'") return { text: out, nextIdx: i };
    if (ch === '\\' && cmd[i + 1] !== undefined) {
      const nxt = cmd[i + 1];
      const simple = ANSI_C_ESCAPES[nxt];
      if (simple !== undefined) { out += simple; i += 2; continue; }
      const cm = cmd.slice(i).match(ANSI_C_CODE_RE);
      if (cm) {
        out += decodeAnsiCEscape(cm);
        i += cm[0].length;
        continue;
      }
      out += ch + nxt;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, nextIdx: cmd.length - 1 };
}

function matchCatHeredoc(slice) {
  const qm = slice.match(HEREDOC_QUOTED_RE);
  if (qm) return { len: qm[0].length, body: qm[3] };
  const bm = slice.match(HEREDOC_BARE_RE);
  if (bm) return { len: bm[0].length, body: bm[2] };
  return null;
}

function readDollarSubshell(cmd, startIdx) {
  let depth = 1;
  let i = startIdx + 2;
  let inSingle = false;
  let inAnsiSingle = false;
  let inDouble = false;
  while (i < cmd.length && depth > 0) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inAnsiSingle) {
      if (ch === '\\' && cmd[i + 1] !== undefined) { i += 2; continue; }
      if (ch === "'") inAnsiSingle = false;
      i++;
      continue;
    }
    if (ch === '\\' && cmd[i + 1] !== undefined) {
      i += 2;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else if (ch === '$' && cmd[i + 1] === '(') { depth++; i += 2; continue; }
      else if (ch === ')' && depth > 1) depth--;
      i++;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === "'") { inAnsiSingle = true; i += 2; continue; }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0) return { inner: cmd.slice(startIdx + 2, i), nextIdx: i };
    i++;
  }
  return { inner: cmd.slice(startIdx + 2), nextIdx: cmd.length - 1 };
}

function readBacktickSubshell(cmd, startIdx) {
  let inner = '';
  let i = startIdx + 1;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === '\\' && cmd[i + 1] !== undefined) {
      const nxt = cmd[i + 1];
      inner += (nxt === '`' || nxt === '$' || nxt === '\\') ? nxt : (ch + nxt);
      i += 2;
      continue;
    }
    if (ch === '`') return { inner, nextIdx: i };
    inner += ch;
    i++;
  }
  return { inner, nextIdx: cmd.length - 1 };
}

function readDoubleQuotedPart(cmd, startIdx, subCommands) {
  let out = '';
  let i = startIdx + 1;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === '$' && cmd[i + 1] === '(') {
      const hm = matchCatHeredoc(cmd.slice(i));
      if (hm) { out += hm.body; i += hm.len; continue; }
      const sub = readDollarSubshell(cmd, i);
      if (sub.inner.trim()) subCommands.push(sub.inner);
      out += cmd.slice(i, sub.nextIdx + 1);
      i = sub.nextIdx + 1;
      continue;
    }
    if (ch === '`') {
      const sub = readBacktickSubshell(cmd, i);
      if (sub.inner.trim()) subCommands.push(sub.inner);
      out += cmd.slice(i, sub.nextIdx + 1);
      i = sub.nextIdx + 1;
      continue;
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
  let curSubs = [];
  let curTok = '';
  let hasTok = false;

  const flushTok = () => { if (hasTok) curSeg.push(curTok); curTok = ''; hasTok = false; };
  const flushSeg = () => {
    flushTok();
    if (curSeg.length > 0 || curSubs.length > 0) segments.push({ tokens: curSeg, subCommands: curSubs });
    curSeg = [];
    curSubs = [];
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const nxt = cmd[i + 1];
    if (ch === '$' && nxt === '(') {
      const hm = matchCatHeredoc(cmd.slice(i));
      if (hm) { curTok += hm.body; hasTok = true; i += hm.len - 1; continue; }
      const sub = readDollarSubshell(cmd, i);
      if (sub.inner.trim()) curSubs.push(sub.inner);
      curTok += cmd.slice(i, sub.nextIdx + 1);
      hasTok = true;
      i = sub.nextIdx;
      continue;
    }
    if (ch === '$' && nxt === "'") {
      const ac = readAnsiCSingleQuoted(cmd, i);
      curTok += ac.text;
      hasTok = true;
      i = ac.nextIdx;
      continue;
    }
    if (ch === '`') {
      const sub = readBacktickSubshell(cmd, i);
      if (sub.inner.trim()) curSubs.push(sub.inner);
      curTok += cmd.slice(i, sub.nextIdx + 1);
      hasTok = true;
      i = sub.nextIdx;
      continue;
    }
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      const close = end === -1 ? cmd.length : end;
      curTok += cmd.slice(i + 1, close);
      hasTok = true;
      i = close;
    } else if (ch === '"') {
      const dq = readDoubleQuotedPart(cmd, i, curSubs);
      curTok += dq.text;
      hasTok = true;
      i = dq.nextIdx;
    } else if (ch === '\\' && nxt !== undefined) {
      if (nxt !== '\n') { curTok += nxt; hasTok = true; }
      i++;
    } else if ((ch === '>' || ch === '<') && nxt === '&') {
      curTok += `${ch}&`;
      hasTok = true;
      i++;
    } else if (ch === '&' && nxt === '>') {
      curTok += '&>';
      hasTok = true;
      i++;
    } else if ((ch === '&' && nxt === '&') || (ch === '|' && nxt === '|')) {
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
    else if (ch === 'i') { flags.includeMode = true; flags.onlyMode = false; }
    else if (ch === 'o') { flags.onlyMode = true; flags.includeMode = false; }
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
  const flags = {
    noVerify: false,
    commitAll: false,
    isAmend: false,
    includeMode: false,
    onlyMode: false,
    pathspecs: [],
    msgParts: [],
    msgFile: null,
  };
  const idxRef = { i: 0 };
  let afterDash = false;
  for (; idxRef.i < commitSeg.length; idxRef.i++) {
    const t = commitSeg[idxRef.i];
    if (afterDash) { flags.pathspecs.push(t); continue; }
    if (t === '--') { afterDash = true; continue; }
    if (t === '--no-verify') flags.noVerify = true;
    else if (t === '--all') flags.commitAll = true;
    else if (t === '--amend') flags.isAmend = true;
    else if (t === '--include') { flags.includeMode = true; flags.onlyMode = false; }
    else if (t === '--only') { flags.onlyMode = true; flags.includeMode = false; }
    else if (t === '--message' && commitSeg[idxRef.i + 1] !== undefined) flags.msgParts.push(commitSeg[++idxRef.i]);
    else if (t.startsWith('--message=')) flags.msgParts.push(t.slice('--message='.length));
    else if (t === '--file' && commitSeg[idxRef.i + 1]) flags.msgFile = commitSeg[++idxRef.i];
    else if (t.startsWith('--file=')) flags.msgFile = t.slice('--file='.length);
    else if (t === '--untracked-files' && /^(?:no|normal|all)$/.test(commitSeg[idxRef.i + 1] ?? '')) idxRef.i++;
    else if (COMMIT_TWO_ARG_OPTS.has(t) && commitSeg[idxRef.i + 1] !== undefined) idxRef.i++;
    else if ((/^-[A-Za-z]+$/.test(t) || /^-[A-Za-z]*[mF]/.test(t)) && !t.startsWith('-C') && !t.startsWith('-c') && !t.startsWith('-t')) {
      consumeCommitShortCluster(t, commitSeg, idxRef, flags);
    } else if (!t.startsWith('-')) {
      flags.pathspecs.push(t);
    }
  }
  return {
    noVerify: flags.noVerify,
    commitAll: flags.commitAll,
    isAmend: flags.isAmend,
    includeMode: flags.includeMode,
    pathspecs: flags.pathspecs,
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
    if (LEADING_REDIR_ATTACHED_RE.test(tok)) {
      i++;
      continue;
    }
    if (LEADING_REDIR_OP_RE.test(tok)) {
      i += tokens[i + 1] !== undefined ? 2 : 1;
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
    if (SHELL_TWO_ARG_OPTS.has(arg) && tokens[j + 1] !== undefined) {
      j++;
      continue;
    }
    if ((arg === '-c' || /^-[A-Za-z]*c$/.test(arg)) && tokens[j + 1] !== undefined) {
      return tokens[j + 1];
    }
    if (!arg.startsWith('-') && !arg.startsWith('+')) break;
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
      if (tok === '--config-env' && /^\s*core\.hooksPath=/i.test(tokens[i + 1])) hookPathBypass = true;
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
      state.chainedOps.push({ kind: 'add', dir: cmdDir, target, trackedOnly: hasUpdateFlag && !hasAllFlag });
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
    state.chainedOps.push({ kind: 'mv', dir: cmdDir, sources: targets.slice(0, -1), dest: targets[targets.length - 1] });
  }
}

function applyGitResetArgs(rest, cmdDir, state, resetState) {
  let afterDash = false;
  const beforeDash = [];
  const afterDashSpecs = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!afterDash && arg === '--') { afterDash = true; continue; }
    if (afterDash) { afterDashSpecs.push(arg); continue; }
    if (arg === '--pathspec-from-file' && rest[i + 1] !== undefined) { i++; continue; }
    if (arg.startsWith('-')) continue;
    beforeDash.push(arg);
  }
  let pathspecs = afterDashSpecs;
  if (pathspecs.length === 0) {
    if (beforeDash.length === 0 || (beforeDash.length === 1 && GIT_REVISION_RE.test(beforeDash[0]))) {
      state.sawReset = true;
      resetState();
      return;
    }
    pathspecs = beforeDash.length >= 2 && GIT_REVISION_RE.test(beforeDash[0]) ? beforeDash.slice(1) : beforeDash;
  }
  for (const target of pathspecs) {
    state.chainedOps.push({ kind: 'reset', dir: cmdDir, target });
  }
}

export function parseGitTransactions(commandLine, baseCwd, depth = 0, inheritedBypass = false) {
  const cmd = String(commandLine ?? '');
  const norm = cmd.replace(/["'\\]/g, '').replace(/\$\{IFS\}|\$IFS\b/g, ' ');
  if (!cmd.includes("$'") && !/\bgit(?:\.exe)?\b[\s\S]*\bcommit\b/i.test(norm)) return null;

  let cwdDir = baseCwd;
  let sessionHooksBypass = inheritedBypass;
  const state = { bulkAdd: false, updateTrackedAdd: false, sawReset: false, chainedOps: [] };
  const resetState = () => {
    state.bulkAdd = false;
    state.updateTrackedAdd = false;
    state.chainedOps = [];
  };
  const txs = [];

  for (const { tokens, subCommands } of splitShellSegments(cmd)) {
    const lineEnvBypass = tokens.some(t => ENV_ASSIGN_RE.test(t) && CORE_HOOKS_PATH_RE.test(t));
    if (depth < 4 && subCommands.length > 0) {
      for (const subCmd of subCommands) {
        const subTxs = parseGitTransactions(subCmd, cwdDir, depth + 1, sessionHooksBypass || lineEnvBypass);
        if (subTxs) txs.push(...subTxs);
      }
    }
    if (tokens.length === 0) continue;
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
    if (sub === 'reset') applyGitResetArgs(rest, cmdDir, state, resetState);
    else if (sub === 'add') applyGitAddArgs(rest, cmdDir, state);
    else if (sub === 'mv') applyGitMvArgs(rest, cmdDir, state);
    else if (sub === 'commit') {
      const flags = extractCommitFlags(rest);
      txs.push({
        targetDir: cmdDir,
        bulkAdd: state.bulkAdd,
        updateTrackedAdd: state.updateTrackedAdd,
        sawReset: state.sawReset,
        chainedOps: [...state.chainedOps],
        ...flags,
        noVerify: flags.noVerify || sessionHooksBypass || prefix.envHooksBypass || hookPathBypass,
      });
      state.sawReset = false;
      resetState();
    }
  }
  return txs.length > 0 ? txs : null;
}
