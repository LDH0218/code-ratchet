import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CONFIG_NAME } from '../config-io.mjs';
import { makeContractError } from '../contracts.mjs';
import { isTestFilePath } from '../rules.mjs';

const VALID_SPLITS = new Set(['dev', 'holdout', 'all']);
const MAX_REPORT_BYTES = 4096;
const MAX_LOG_COMMITS = 2000;
const MAX_SUSPECT_INSPECT = 25;
const MAX_BLAME_FILES = 2;
const MAX_BLAME_HUNKS = 6;
const GIT_LOG_TIMEOUT_MS = 10_000;
const GIT_SMALL_TIMEOUT_MS = 3_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const ZERO_SHA = '0000000000000000000000000000000000000000';

const PROD_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.rs', '.go', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
  '.java', '.kt', '.swift', '.rb', '.php', '.cs', '.vue', '.svelte',
  '.sql', '.graphql', '.proto', '.css', '.scss',
  '.sh', '.bash', '.zsh', '.ps1', '.service', '.timer', '.conf',
]);

const NON_PROD_BASENAMES = new Set([
  '.ratchet.json', 'hooks.json', 'plugin.json', 'package.json', 'cargo.toml',
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock',
  'cargo.lock', 'poetry.lock', 'uv.lock', 'pipfile.lock', 'go.sum', 'gemfile.lock',
  'composer.lock', 'flake.lock', 'package.resolved', 'biome.json',
  '.gitignore', '.gitattributes', '.editorconfig', '.npmrc',
]);

const NON_PROD_PATH_RE = new RegExp(
  '(?:^|/)(?:docs|\\.github|\\.vscode|\\.claude-plugin|\\.codex-plugin|\\.agents|generated|__snapshots__|snapshots)/' +
  '|\\.(?:md|mdx|txt|rst|adoc|d\\.[cm]?ts|gen\\.[^/]+|pb\\.[^/]+|snap|map|png|jpe?g|gif|svg|ico|webp|pdf)$' +
  '|_generated\\.' +
  '|(?:^|/)(?:readme|changelog|license|agents|claude|review)(?:\\.[^/]+)?$' +
  '|(?:^|/)(?:tsconfig|vitest\\.config|jest\\.config|playwright\\.config|eslint\\.config|prettier\\.config|\\.eslintrc|\\.prettierrc)',
  'i'
);

const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.*)$/i;
const NON_FIX_PREFIXES = new Set([
  'feat', 'refactor', 'docs', 'test', 'chore', 'ci', 'style', 'perf', 'build', 'revert', 'release', 'harden',
]);
const FREEFORM_FIX_RE = /\b(?:fix|fixes|fixed|fixing|bugfix|hotfix|regression)\b/i;

const STRUCTURAL_SIGNALS = [
  ['cycle', /\b(?:cycles?|acyclic|sccs?|circular)\b/i],
  ['decouple', /\bdecoupl(?:e|ed|ing)\b/i],
  ['sever-import', /\bsever\b.*\bimports?\b/i],
  ['cross-layer', /\bcross[- ]layer\b/i],
  ['facade', /\bfacades?\b/i],
  ['boundary', /\bboundar(?:y|ies)\b/i],
  ['host-trait', /(?:^|[^a-z0-9_])[a-z0-9_]*host\s+traits?\b/i],
  ['layered', /\blayered\b/i],
  ['baseline', /\bbaselines?\b/i],
  ['ratchet', /\bratchet\b/i],
  ['watermark', /\bwatermarks?\b/i],
  ['refactor', /\brefactor(?:ed|ing|s)?\b/i],
  ['extract', /\bextract(?:ed|ing|s)?\b/i],
  ['rename', /\brenam(?:e|ed|ing)\b/i],
  ['move', /\bmov(?:e|ed|ing)\b/i],
  ['merge-shard', /\bmerge\s+shards?\b/i],
  ['lint-fmt', /\b(?:lint(?:ing)?|fmt|format(?:ting)?|typo|docs|chore|clippy|oxlint|eslint|prettier)\b/i],
];

const RUNTIME_OVERRIDE_RE = new RegExp(
  '\\b(?:' +
  'races?|toctou|panics?|leaks?|crash(?:es|ing)?|deadlocks?|oauth|secrets?|tokens?|argv|' +
  '0?660|2775|perm|perms|permissions?|ownership|readystate|reconnect(?:s|ed|ing)?|' +
  'infinity|nan|wait_cancelled|checked_deadline(?:_after)?|fail[- ]closed|fallbacks?' +
  ')\\b',
  'i'
);

const GENERIC_DIRS = new Set(['.', '', 'src', 'lib', 'app', 'crates', 'packages', 'apps']);

const THEME_PATTERNS = [
  ['permissions', /\b(?:0?660|0?600|0?640|0?700|2775|perm|perms|permissions?|chmod|chown|ownership|group|supplementarygroups|auth)\b/i],
  ['ws', /\b(?:ws|wss|websockets?|sockets?|reconnect(?:s|ed|ing)?|readystate|socketgen|pong|ws[-_][a-z0-9]+)\b/i, /(?:Ws(?:Pool|Client|Feed|Stream|Conn|Manager|Handler)|WebSocket)/],
  ['oracle', /\b(?:oracle(?:px)?|bands?)\b/i],
  ['concurrency-lock', /\b(?:flock|mutex(?:es)?|races?|toctou|deadlocks?|inflight|in[- ]flight)\b|\blocks?\b(?!\s+(?:ratchet|boundar(?:y|ies)))/i],
  ['cancellation', /\b(?:cancel(?:led|ed|lation|s)?|wait_cancelled|deadlines?|checked_deadline(?:_after)?|timeouts?)\b/i],
  ['security-secret', /\b(?:secrets?|tokens?|redact(?:ion|ed|ing)?|oauth|argv)\b/i],
];

const BUILTIN_COVERAGE_KEYS = [
  'fileSize', 'functionSize', 'complexity', 'deadExports', 'thinShim', 'placeholder',
  'duplicateCode', 'fragmentation', 'testIntegrity', 'hardcoding', 'syncIo', 'noUndef',
  'docSync', 'commit', 'nestedButton', 'tauriIpc',
];

function execGit(root, args, timeout = GIT_SMALL_TIMEOUT_MS, maxBuffer = 4 * 1024 * 1024) {
  return execFileSync('git', args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer,
    encoding: 'utf8',
  });
}

function validateMineInputs(root, options) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw makeContractError('INVALID_ARGUMENT', 'Repository root must be a non-empty path string');
  }
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
    throw makeContractError('INVALID_ARGUMENT', 'mineBugHistory options must be a plain object');
  }
  const opts = options ?? {};
  const limit = opts.limit === undefined ? 60 : opts.limit;
  const sinceDays = opts.sinceDays === undefined ? 90 : opts.sinceDays;
  const split = opts.split === undefined ? 'dev' : opts.split;

  if (typeof split !== 'string' || !VALID_SPLITS.has(split)) {
    throw makeContractError('INVALID_ARGUMENT', `Invalid split '${split}' (expected one of: dev, holdout, all)`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw makeContractError('INVALID_ARGUMENT', `Invalid limit '${limit}' (expected integer in 1..500)`);
  }
  if (!Number.isInteger(sinceDays) || sinceDays < 1 || sinceDays > 3650) {
    throw makeContractError('INVALID_ARGUMENT', `Invalid sinceDays '${sinceDays}' (expected integer in 1..3650)`);
  }

  const resolvedRoot = path.resolve(root);
  let stat;
  try { stat = fs.statSync(resolvedRoot); } catch {
    throw makeContractError('INVALID_ARGUMENT', `Repository directory does not exist: ${resolvedRoot}`);
  }
  if (!stat.isDirectory()) {
    throw makeContractError('INVALID_ARGUMENT', `Repository path is not a directory: ${resolvedRoot}`);
  }
  try {
    if (execGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') {
      throw makeContractError('INVALID_ARGUMENT', `Not inside a valid git repository: ${resolvedRoot}`);
    }
  } catch (err) {
    if (err?.code === 'INVALID_ARGUMENT') throw err;
    throw makeContractError('INVALID_ARGUMENT', `Not inside a valid git repository: ${resolvedRoot}`);
  }
  return { resolvedRoot, limit, sinceDays, split };
}

function assignSplit(hash) {
  const digest = crypto.createHash('sha256').update(String(hash)).digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) % 4 === 0 ? 'holdout' : 'dev';
}

function isProdFile(relFile) {
  const rel = String(relFile ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || isTestFilePath(rel)) return false;
  const base = path.posix.basename(rel).toLowerCase();
  if (NON_PROD_BASENAMES.has(base) || NON_PROD_PATH_RE.test(rel)) return false;
  if (PROD_EXTS.has(path.posix.extname(base))) return true;
  return (base === 'dockerfile' || base === 'makefile') && rel.startsWith('ops/');
}

function parseCommitSubject(subject) {
  const m = String(subject ?? '').match(CONVENTIONAL_RE);
  if (!m) return { type: null, scope: null, isFix: FREEFORM_FIX_RE.test(String(subject ?? '')) };
  const type = m[1].toLowerCase();
  const scope = m[2] ? m[2].trim() : null;
  if (type === 'fix' || type === 'bugfix' || type === 'hotfix') return { type: 'fix', scope, isFix: true };
  if (NON_FIX_PREFIXES.has(type)) return { type, scope, isFix: false };
  return { type, scope, isFix: FREEFORM_FIX_RE.test(m[3] ?? '') };
}

function classifyFixCommit(subject, prodFiles) {
  if (prodFiles.length === 0) return { kind: 'structural-fix', reason: 'non-prod-only' };
  const matched = STRUCTURAL_SIGNALS.find(([, re]) => re.test(subject));
  if (matched && !RUNTIME_OVERRIDE_RE.test(subject)) return { kind: 'structural-fix', reason: matched[0] };
  return { kind: 'logic-fix', reason: null };
}

function sampleGitLog(root, sinceDays) {
  try { execGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { return []; }
  const out = execGit(
    root,
    [
      '-c', 'core.quotepath=false', 'log', '--no-merges',
      `--since=${sinceDays}.days`, '-n', String(MAX_LOG_COMMITS), '--name-only',
      '--pretty=format:%x1e%H%x1f%h%x1f%cs%x1f%at%x1f%P%x1f%s%x1f',
    ],
    GIT_LOG_TIMEOUT_MS,
    GIT_MAX_BUFFER
  );
  const commits = [];
  for (const chunk of out.split('\x1e')) {
    if (!chunk) continue;
    const fields = chunk.split('\x1f');
    if (fields.length < 7) continue;
    const [hash, shortHash, date, atRaw, parentsRaw, subject, filesRaw] = fields;
    const files = [];
    const seen = new Set();
    for (const line of filesRaw.split(/\r?\n/)) {
      const f = line.trim().replace(/\\/g, '/');
      if (!f || seen.has(f)) continue;
      seen.add(f);
      files.push(f);
    }
    commits.push({
      hash: hash.trim(), shortHash: shortHash.trim(), date: date.trim(),
      authorTimestamp: Number.parseInt(atRaw, 10) || 0,
      hasParent: parentsRaw.trim().length > 0,
      subject: subject.trim(),
      files, prodFiles: files.filter(isProdFile), nonProdFiles: files.filter(f => !isProdFile(f)),
    });
  }
  return commits;
}

function inspectRatchetCoverage(root) {
  const empty = {
    configured: false, ruleCount: 0,
    boundaries: { enabled: false, mode: 'off', ruleCount: 0, noCycles: false },
    layout: { enabled: false, mode: 'off', ruleCount: 0 },
    patterns: { count: 0, ids: [] }, extraChecks: [],
  };
  const cfgPath = path.join(root, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) return empty;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return empty; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return empty;

  const b = cfg.boundaries;
  const bMode = typeof b === 'object' && b !== null ? (b.mode ?? 'error') : 'off';
  const bEnabled = Boolean(b && typeof b === 'object' && bMode !== 'off');
  const bRules = Array.isArray(b?.rules) ? b.rules.length : 0;
  const nc = b?.noCycles;
  const noCycles = Boolean(bEnabled && (nc === true || (nc && typeof nc === 'object' && nc.enabled !== false && nc.mode !== 'off')));

  const l = cfg.layout;
  const lMode = typeof l === 'object' && l !== null ? (l.mode ?? 'error') : 'off';
  const lEnabled = Boolean(l && typeof l === 'object' && lMode !== 'off');
  const lRules = Array.isArray(l?.rules) ? l.rules.length : 0;

  const patternIds = Array.isArray(cfg.patterns) ? cfg.patterns.map(p => String(p?.id ?? '')).filter(Boolean) : [];
  const extraChecks = Array.isArray(cfg.extraChecks) ? cfg.extraChecks.map(c => String(c?.name ?? c?.command ?? '')).filter(Boolean) : [];
  let builtinActive = 0;
  for (const key of BUILTIN_COVERAGE_KEYS) {
    const v = cfg[key];
    if (v && v !== 'off' && v.enabled !== false && v.mode !== 'off') builtinActive++;
  }
  const ruleCount = patternIds.length + (bEnabled ? bRules + (noCycles ? 1 : 0) : 0) + (lEnabled ? lRules : 0) + extraChecks.length + builtinActive;
  return {
    configured: true, ruleCount,
    boundaries: { enabled: bEnabled, mode: bMode, ruleCount: bRules, noCycles },
    layout: { enabled: lEnabled, mode: lMode, ruleCount: lRules },
    patterns: { count: patternIds.length, ids: patternIds }, extraChecks,
  };
}

function parseDeletedHunks(diffText) {
  const byFile = new Map();
  let currentOldFile = null;
  let totalDeletedLines = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) { currentOldFile = null; continue; }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).trim();
      currentOldFile = target === '/dev/null' ? null : (target.startsWith('a/') ? target.slice(2) : target);
      continue;
    }
    if (!currentOldFile || !line.startsWith('@@ ')) continue;
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/);
    if (!m) continue;
    const oldStart = Number.parseInt(m[1], 10);
    const oldCount = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
    if (oldCount <= 0) continue;
    let entry = byFile.get(currentOldFile);
    if (!entry) { entry = { file: currentOldFile, hunks: [], deletedCount: 0 }; byFile.set(currentOldFile, entry); }
    entry.hunks.push({ start: oldStart, end: oldStart + oldCount - 1, count: oldCount });
    entry.deletedCount += oldCount;
    totalDeletedLines += oldCount;
  }
  return { files: [...byFile.values()], totalDeletedLines };
}

function runBoundedBlame(root, parentRef, selectedFiles) {
  const counts = new Map();
  let totalBlamed = 0;
  let hunksUsed = 0;
  for (const item of selectedFiles) {
    const remaining = MAX_BLAME_HUNKS - hunksUsed;
    if (remaining <= 0) break;
    const hunks = item.hunks.slice(0, remaining);
    hunksUsed += hunks.length;
    const args = ['-c', 'core.quotepath=false', 'blame', '--porcelain'];
    for (const h of hunks) args.push('-L', `${h.start},${h.end}`);
    args.push(parentRef, '--', item.file);
    let blameOut;
    try { blameOut = execGit(root, args); } catch { continue; }
    let currentSha = null;
    for (const line of blameOut.split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f]{40})\s+\d+\s+\d+/);
      if (m) { currentSha = m[1]; continue; }
      if (line.startsWith('\t') && currentSha) {
        if (currentSha !== ZERO_SHA) {
          counts.set(currentSha, (counts.get(currentSha) ?? 0) + 1);
          totalBlamed++;
        }
        currentSha = null;
      }
    }
  }
  return { counts, totalBlamed };
}

function readCommitSummaryIfNonMerge(root, hash) {
  try {
    const raw = execGit(root, ['show', '-s', '--format=%P%x1f%h%x1f%cs%x1f%s', hash]).trim();
    const [parentsRaw, shortHash, date, subject] = raw.split('\x1f');
    if ((parentsRaw ?? '').trim().split(/\s+/).filter(Boolean).length > 1) return null;
    return { hash, shortHash: shortHash ?? hash.slice(0, 7), date: date ?? '', subject: subject ?? '' };
  } catch { return null; }
}

function findSuspectIntro(root, commit, withheldHashes) {
  if (!commit.hasParent || commit.prodFiles.length === 0) return null;
  let diffText;
  try {
    diffText = execGit(root, ['-c', 'core.quotepath=false', 'show', '--no-color', '-U0', '--format=', commit.hash, '--', ...commit.prodFiles]);
  } catch { return null; }
  const { files, totalDeletedLines } = parseDeletedHunks(diffText);
  if (totalDeletedLines === 0 || files.length === 0) return null;

  const selected = files.sort((a, b) => b.deletedCount - a.deletedCount).slice(0, MAX_BLAME_FILES);
  const { counts, totalBlamed } = runBoundedBlame(root, `${commit.hash}^`, selected);
  if (totalBlamed === 0 || counts.size === 0) return null;

  let topSha = null;
  let topCount = 0;
  for (const [sha, cnt] of counts) {
    if (cnt > topCount) { topSha = sha; topCount = cnt; }
  }
  if (!topSha || withheldHashes.has(topSha)) return null;
  const passed = totalDeletedLines <= 3 ? topCount === totalDeletedLines : topCount / totalDeletedLines >= 0.8;
  if (!passed) return null;

  const meta = readCommitSummaryIfNonMerge(root, topSha);
  if (!meta) return null;
  return { ...meta, confidence: 'low', matchedLines: topCount, totalDeletedLines };
}

function deriveCommitScopes(commit) {
  if (commit.scope) {
    const parts = commit.scope.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts;
  }
  const firstProd = commit.prodFiles[0];
  if (!firstProd) return ['repo'];
  const dir = path.posix.dirname(firstProd);
  return [GENERIC_DIRS.has(dir) ? firstProd : dir];
}

function addClusterHit(map, key, meta, commit) {
  let entry = map.get(key);
  if (!entry) {
    entry = { ...meta, key, count: 0, commits: [], samples: [], scopeCounts: new Map(), seen: new Set() };
    map.set(key, entry);
  }
  if (entry.seen.has(commit.hash)) return;
  entry.seen.add(commit.hash);
  entry.count++;
  entry.commits.push(commit.shortHash);
  if (entry.samples.length < 3) entry.samples.push(`${commit.shortHash} ${commit.subject}`);
  if (meta.kind === 'theme') {
    for (const sc of deriveCommitScopes(commit)) entry.scopeCounts.set(sc, (entry.scopeCounts.get(sc) ?? 0) + 1);
  }
}

function subjectBody(subject) {
  const m = String(subject ?? '').match(CONVENTIONAL_RE);
  return m ? (m[3] ?? '') : String(subject ?? '');
}

function computeRecurrenceClusters(visibleLogicFixes) {
  const fileMap = new Map();
  const dirMap = new Map();
  const themeMap = new Map();
  for (const commit of visibleLogicFixes) {
    for (const f of commit.prodFiles) {
      addClusterHit(fileMap, f, { kind: 'file' }, commit);
      const dir = path.posix.dirname(f);
      if (!GENERIC_DIRS.has(dir)) addClusterHit(dirMap, dir, { kind: 'dir' }, commit);
    }
    const body = subjectBody(commit.subject);
    for (const [theme, primaryRe, secondaryRe] of THEME_PATTERNS) {
      if (primaryRe.test(body) || (secondaryRe && secondaryRe.test(body))) {
        addClusterHit(themeMap, theme, { kind: 'theme', theme }, commit);
      }
    }
  }
  const finalize = map => [...map.values()].filter(c => c.count >= 2).map(c => {
    if (c.kind === 'theme') {
      const scopes = [...c.scopeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([sc]) => sc);
      return {
        kind: 'theme', key: scopes.length === 1 ? `${scopes[0]}:${c.theme}` : `theme:${c.theme}`,
        theme: c.theme, scopes, count: c.count, commits: c.commits, samples: c.samples,
      };
    }
    return { kind: c.kind, key: c.key, count: c.count, commits: c.commits, samples: c.samples };
  });
  const kindOrder = { theme: 0, file: 1, dir: 2 };
  return [...finalize(themeMap), ...finalize(fileMap), ...finalize(dirMap)]
    .sort((a, b) => b.count - a.count || (kindOrder[a.kind] - kindOrder[b.kind]) || a.key.localeCompare(b.key));
}

function collectSampledCommits(commits, limit) {
  const allLogicFixes = [];
  const structuralFixes = [];
  const rawNegativeCandidates = [];
  const laterLogicFixedFiles = new Set();
  let sampledFixCount = 0;

  for (const c of commits) {
    const parsed = parseCommitSubject(c.subject);
    if (parsed.isFix) {
      const cls = classifyFixCommit(c.subject, c.prodFiles);
      if (cls.kind === 'logic-fix') {
        for (const f of c.prodFiles) laterLogicFixedFiles.add(f);
      }
      if (sampledFixCount >= limit) continue;
      sampledFixCount++;
      if (cls.kind === 'structural-fix') {
        structuralFixes.push({
          hash: c.hash, shortHash: c.shortHash, date: c.date, subject: c.subject,
          reason: cls.reason, prodFiles: c.prodFiles, nonProdFiles: c.nonProdFiles,
        });
      } else {
        allLogicFixes.push({
          hash: c.hash, shortHash: c.shortHash, date: c.date, authorTimestamp: c.authorTimestamp,
          hasParent: c.hasParent, subject: c.subject, scope: parsed.scope,
          prodFiles: c.prodFiles, nonProdFiles: c.nonProdFiles, split: assignSplit(c.hash), suspectIntro: null,
        });
      }
    } else if ((parsed.type === 'feat' || parsed.type === 'refactor') && c.prodFiles.length > 0) {
      if (!c.prodFiles.some(f => laterLogicFixedFiles.has(f))) {
        rawNegativeCandidates.push({
          hash: c.hash, shortHash: c.shortHash, date: c.date, subject: c.subject, type: parsed.type,
          scope: parsed.scope, prodFiles: c.prodFiles, nonProdFiles: c.nonProdFiles, split: assignSplit(c.hash),
        });
      }
    }
  }

  const logicDirs = new Set();
  for (const lf of allLogicFixes) {
    for (const f of lf.prodFiles) logicDirs.add(path.posix.dirname(f));
  }
  const filteredNegs = logicDirs.size === 0
    ? rawNegativeCandidates
    : rawNegativeCandidates.filter(nc => nc.prodFiles.some(f => logicDirs.has(path.posix.dirname(f))));
  return { sampledFixCount, allLogicFixes, structuralFixes, allNegativeControls: filteredNegs.slice(0, limit) };
}

/**
 * Read-only git bug-history exam generator (`code-ratchet audit [dir] --mine`).
 * Never modifies `.ratchet.json` or anything in the target repository.
 */
export function mineBugHistory(root, options = {}) {
  const t0 = performance.now();
  const { resolvedRoot, limit, sinceDays, split } = validateMineInputs(root, options);
  const commits = sampleGitLog(resolvedRoot, sinceDays);
  const { sampledFixCount, allLogicFixes, structuralFixes, allNegativeControls } = collectSampledCommits(commits, limit);

  const devLogic = allLogicFixes.filter(c => c.split === 'dev');
  const holdoutLogic = allLogicFixes.filter(c => c.split === 'holdout');
  const devNeg = allNegativeControls.filter(c => c.split === 'dev');
  const holdoutNeg = allNegativeControls.filter(c => c.split === 'holdout');

  const visibleLogicRaw = split === 'dev' ? devLogic : (split === 'holdout' ? holdoutLogic : allLogicFixes);
  const visibleNeg = split === 'dev' ? devNeg : (split === 'holdout' ? holdoutNeg : allNegativeControls);
  const withheldHashes = split === 'dev'
    ? new Set([...holdoutLogic.map(c => c.hash), ...holdoutNeg.map(c => c.hash)])
    : new Set();

  const logicFixes = visibleLogicRaw.map((item, idx) => ({
    hash: item.hash, shortHash: item.shortHash, date: item.date, subject: item.subject,
    scope: item.scope, prodFiles: item.prodFiles, nonProdFiles: item.nonProdFiles, split: item.split,
    suspectIntro: idx < MAX_SUSPECT_INSPECT ? findSuspectIntro(resolvedRoot, item, withheldHashes) : null,
  }));

  const recurrenceClusters = computeRecurrenceClusters(logicFixes);
  const ratchetCoverage = inspectRatchetCoverage(resolvedRoot);
  const displayDir = resolvedRoot === process.cwd() ? '.' : root;

  return {
    root: resolvedRoot, split, sinceDays, limit, elapsedMs: Math.round(performance.now() - t0),
    counts: {
      scannedCommits: commits.length, sampledFixes: sampledFixCount,
      structuralFixes: structuralFixes.length, visibleLogicFixes: logicFixes.length,
      visibleNegativeControls: visibleNeg.length, recurrenceClusters: recurrenceClusters.length,
    },
    holdout: {
      withheld: split === 'dev', logicFixes: holdoutLogic.length, negativeControls: holdoutNeg.length,
      command: `code-ratchet audit ${displayDir} --mine --split holdout`,
    },
    ratchetCoverage, recurrenceClusters, logicFixes, structuralFixes, negativeControls: visibleNeg,
  };
}

function truncateText(text, maxChars) {
  const s = String(text ?? '');
  return s.length <= maxChars ? s : `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatCoverageLine(cov) {
  if (!cov?.configured) return '  Ratchet : not configured (.ratchet.json absent)';
  const { boundaries: b, layout: l } = cov;
  const extra = cov.extraChecks?.length ? ` · extra=[${cov.extraChecks.slice(0, 3).join(',')}]` : '';
  return (
    `  Ratchet : configured (${cov.ruleCount} rules) · boundaries=${b.mode}(${b.ruleCount}${b.noCycles ? ',noCycles' : ''}) · ` +
    `layout=${l.mode}(${l.ruleCount}) · patterns=${cov.patterns.count}${extra}`
  );
}

function formatClusterLine(c) {
  const commits = c.commits.slice(0, 4).join(', ') + (c.commits.length > 4 ? ` +${c.commits.length - 4}` : '');
  if (c.kind === 'theme') {
    const scopeStr = c.scopes?.length ? ` (${c.scopes.slice(0, 3).join(', ')})` : '';
    return `- [theme] ${c.theme}${scopeStr} x${c.count}: ${commits}`;
  }
  return `- [${c.kind}] ${truncateText(c.key, 56)} x${c.count}: ${commits}`;
}

function formatLogicFixLine(item) {
  const files = item.prodFiles.slice(0, 2).map(f => path.posix.basename(f)).join(', ');
  const moreFiles = item.prodFiles.length > 2 ? `+${item.prodFiles.length - 2}` : '';
  const si = item.suspectIntro;
  const intro = si ? ` | intro~low:${si.shortHash}(${si.matchedLines}/${si.totalDeletedLines})` : '';
  return `- ${item.shortHash} (${item.date}) ${truncateText(item.subject, 76)} [${files}${moreFiles}]${intro}`;
}

function appendBudgetedSection(lines, title, candidates, budgetState) {
  if (!candidates || candidates.length === 0) return;
  const heading = `\n## ${title}`;
  const headingBytes = Buffer.byteLength(heading, 'utf8') + 1;
  if (budgetState.used + headingBytes > budgetState.maxMiddleBytes) { budgetState.truncated = true; return; }
  let added = 0;
  for (const row of candidates) {
    const rowBytes = Buffer.byteLength(row, 'utf8') + 1;
    const needed = added === 0 ? headingBytes + rowBytes : rowBytes;
    if (budgetState.used + needed > budgetState.maxMiddleBytes) { budgetState.truncated = true; break; }
    if (added === 0) lines.push(heading);
    lines.push(row);
    budgetState.used += needed;
    added++;
  }
}

/**
 * Format compact (<4KB UTF-8) bug-history exam report for AI & human review.
 */
export function formatMineReport(report) {
  const c = report.counts ?? {};
  const h = report.holdout ?? {};
  const holdoutLine = h.withheld
    ? `  Holdout : WITHHELD (${h.logicFixes} logic-fix, ${h.negativeControls} neg-controls) — later run: ${h.command}`
    : (report.split === 'holdout'
      ? `  Holdout : BLIND EVAL SPLIT (${h.logicFixes} logic-fix, ${h.negativeControls} neg-controls)`
      : `  Split   : ALL (includes ${h.logicFixes} holdout logic-fix, ${h.negativeControls} holdout neg-controls)`);

  const headerLines = [
    `[code-ratchet] Bug-History Exam (${report.split}, ${report.sinceDays}d, limit=${report.limit}, ${report.elapsedMs}ms)`,
    `  Sampled : ${c.scannedCommits ?? 0} commits -> ${c.visibleLogicFixes ?? 0} logic-fix, ` +
      `${c.structuralFixes ?? 0} structural-fix filtered, ${c.visibleNegativeControls ?? 0} neg-controls`,
    holdoutLine,
    formatCoverageLine(report.ratchetCoverage),
  ];
  const footerLines = [
    '\n## Next Steps (4-Step /ratchet mine Loop)',
    '1) Confirm sampled logic-fix positives & recurrence clusters above.',
    '2) Escalation ladder first (arch/types -> .ratchet.json -> tests; prove check catches a real bug; drop superseded doc rules).',
    '3) Distill only static-unreachable semantic/concurrency hazards into a 1-screen REVIEW.md ' +
      '(define repo failure mode, require file:line evidence, skip CI/ratchet checks, cap nits <= 5).',
    '4) Blind-check REVIEW.md against dev + neg-controls, then run `--mine --split holdout` to verify generalization.',
  ];
  const truncHint = '... truncated to fit <4KB budget; pass --json or --out <file> for full report';
  const headerBytes = Buffer.byteLength(headerLines.join('\n'), 'utf8');
  const footerBytes = Buffer.byteLength(footerLines.join('\n'), 'utf8') + 1;
  const hintBytes = Buffer.byteLength(truncHint, 'utf8') + 1;
  const budgetState = { used: headerBytes, maxMiddleBytes: Math.max(headerBytes, MAX_REPORT_BYTES - footerBytes - hintBytes), truncated: false };

  const lines = [...headerLines];
  const clusters = report.recurrenceClusters ?? [];
  const topClusters = [...clusters.filter(x => x.kind === 'theme').slice(0, 6), ...clusters.filter(x => x.kind !== 'theme').slice(0, 4)];
  appendBudgetedSection(lines, `Recurrence Clusters (${clusters.length})`, topClusters.map(formatClusterLine), budgetState);

  const logicItems = report.logicFixes ?? [];
  appendBudgetedSection(lines, `Sampled logic-fix Positives (${logicItems.length})`, logicItems.slice(0, 10).map(formatLogicFixLine), budgetState);
  if (logicItems.length > 10) budgetState.truncated = true;

  const structItems = report.structuralFixes ?? [];
  appendBudgetedSection(
    lines,
    `Structural-Fix Filtered (${structItems.length})`,
    structItems.slice(0, 3).map(s => `- ${s.shortHash} [${s.reason}] ${truncateText(s.subject, 76)}`),
    budgetState
  );

  const negItems = report.negativeControls ?? [];
  appendBudgetedSection(
    lines,
    `Negative Controls (${negItems.length})`,
    negItems.slice(0, 4).map(n => `- ${n.shortHash} (${n.date}) ${truncateText(n.subject, 78)}`),
    budgetState
  );

  if (budgetState.truncated) lines.push(truncHint);
  lines.push(...footerLines);
  while (lines.length > 1 && Buffer.byteLength(lines.join('\n'), 'utf8') > MAX_REPORT_BYTES) {
    lines.splice(Math.max(headerLines.length, lines.length - footerLines.length - 1), 1);
  }
  return lines;
}
