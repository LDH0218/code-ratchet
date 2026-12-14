import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { scanFileLex } from './lexer.mjs';
import { isInRoots, isTestFilePath, JS_TS_EXTS, matchesPathPattern, TS_DECL_EXCLUDES } from './rules.mjs';

const JS_TS_SET = new Set(JS_TS_EXTS);
const SYNC_IO_RE =
  /\b(?:readFileSync|writeFileSync|appendFileSync|statSync|readdirSync|existsSync|execSync|execFileSync|spawnSync)\s*\(/g;
const ASYNC_HEAD_RE = /(?:^|[^\w$])async\s+(?:function\b|\(|[A-Za-z_$][\w$]*\s*(?:\(|=>))/;

const DEFAULT_SYNC_IO_EXCLUDES = [
  'scripts/', 'ops/', 'bin/', '/migrations/',
  '/cli/', 'cli.', '-cli.', '_cli.',
  '/config/', 'config.', '-config.', '_config.',
  '/setup/', 'setup.', 'bootstrap.', 'init.',
  ...TS_DECL_EXCLUDES,
];

function normalizeSubMode(val, fallback) {
  return val === 'off' || val === 'warn' || val === 'error' ? val : fallback;
}

export function resolveSyncIoConfig(raw) {
  const defaults = {
    mode: 'off',
    scope: 'async',
    syncHelperMode: 'off',
    exclude: [],
    baseline: {},
  };
  if (raw === undefined || raw === false) return defaults;
  if (raw === true) return { ...defaults, mode: 'error' };
  if (typeof raw === 'string') return { ...defaults, mode: normalizeSubMode(raw, 'error') };
  const scope = raw.scope === 'runtime' ? 'runtime' : 'async';
  return {
    mode: normalizeSubMode(raw.mode, 'error'),
    scope,
    syncHelperMode: normalizeSubMode(raw.syncHelperMode, scope === 'runtime' ? 'error' : 'off'),
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
    baseline: raw.baseline && typeof raw.baseline === 'object' ? { ...raw.baseline } : {},
  };
}

function isSyncIoTarget(rel, ext, config, syncCfg) {
  if (!syncCfg || syncCfg.mode === 'off') return false;
  if (!JS_TS_SET.has(ext) || isTestFilePath(rel)) return false;
  if (!isInRoots(rel, config.roots ?? ['.'])) return false;
  if (DEFAULT_SYNC_IO_EXCLUDES.some(ex => matchesPathPattern(rel, ex))) return false;
  if ((config.ignore ?? []).some(ig => matchesPathPattern(rel, ig))) return false;
  if ((syncCfg.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

function isSyncIoIgnored(directives, lineNum) {
  return (
    isLineIgnoredByDirective(directives, lineNum, 'sync-io') ||
    isLineIgnoredByDirective(directives, lineNum, 'sync-io-in-async')
  );
}

function scanLineForSyncIo(line, lineNum, kind, hits) {
  SYNC_IO_RE.lastIndex = 0;
  for (const m of line.matchAll(SYNC_IO_RE)) {
    const api = m[0].replace(/\s*\($/, '');
    hits.push({ line: lineNum, api, kind, detail: `${api}() inside ${kind === 'async' ? 'async function' : 'runtime module'}` });
  }
}

function scanSyncIoInFile(content, ext, directives = null, lexed = null, opts = {}) {
  const dirs = directives ?? parseFileDirectives(content);
  if (dirs.ignoreFile) return { hits: [] };
  const codeLines = lexed?.codeLines ?? scanFileLex(content, ext).codeLines;
  const checkHelpers = opts.scope === 'runtime' || (opts.syncHelperMode && opts.syncHelperMode !== 'off');
  const hits = [];

  let braceDepth = 0;
  let parenDepth = 0;
  let pendingAsync = false;
  const asyncDepths = [];

  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i] ?? '';
    if (!line.trim()) continue;
    const lineNum = i + 1;
    const ignored = isSyncIoIgnored(dirs, lineNum);

    if (ASYNC_HEAD_RE.test(line)) pendingAsync = true;

    const alreadyInAsync = asyncDepths.length > 0;
    let enteredAsyncOnLine = false;

    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '{') {
        braceDepth++;
        if (pendingAsync && parenDepth === 0) {
          asyncDepths.push(braceDepth);
          enteredAsyncOnLine = true;
          pendingAsync = false;
        }
      } else if (ch === '}') {
        while (asyncDepths.length > 0 && asyncDepths[asyncDepths.length - 1] >= braceDepth) {
          asyncDepths.pop();
        }
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }

    let matchedOnLine = false;
    if ((alreadyInAsync || enteredAsyncOnLine) && !ignored) {
      scanLineForSyncIo(line, lineNum, 'async', hits);
      matchedOnLine = true;
    } else if (pendingAsync && parenDepth === 0 && /=>\s*[^{]/.test(line)) {
      if (!ignored) {
        scanLineForSyncIo(line, lineNum, 'async', hits);
        matchedOnLine = true;
      }
      pendingAsync = false;
    }

    if (!matchedOnLine && checkHelpers && !ignored) {
      scanLineForSyncIo(line, lineNum, 'helper', hits);
    }
  }
  return { hits };
}

export function measureSyncIo(root, config, deps) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode === 'off') {
    return { currentSyncIo: {}, syncIoDetails: {}, syncIoHelperHits: {} };
  }
  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = deps;
  const targetFilter = filterRelSet ?? changedFilterSet ?? null;
  const files = walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? JS_TS_EXTS, config.ignore ?? [], targetFilter);

  const currentSyncIo = {};
  const syncIoDetails = {};
  const syncIoHelperHits = {};

  for (const file of files) {
    const rel = relPath(root, file);
    const ext = path.extname(rel);
    if (!isSyncIoTarget(rel, ext, config, syncCfg)) continue;
    const lex = lexCache?.get(rel);
    const content = lex?.content ?? deps.readFileSafe?.(file);
    if (content == null) continue;
    const directives = lex?.directives ?? parseFileDirectives(content);
    const { hits } = scanSyncIoInFile(content, ext, directives, lex, syncCfg);
    if (hits.length === 0) continue;

    const asyncHits = hits.filter(h => h.kind === 'async');
    const helperHits = hits.filter(h => h.kind === 'helper');
    const blockingHits = syncCfg.scope === 'runtime' ? hits : asyncHits;
    if (blockingHits.length > 0) {
      currentSyncIo[rel] = blockingHits.length;
      syncIoDetails[rel] = blockingHits;
    }
    if (syncCfg.scope !== 'runtime' && helperHits.length > 0) {
      if (syncCfg.syncHelperMode === 'error') {
        currentSyncIo[rel] = (currentSyncIo[rel] ?? 0) + helperHits.length;
        syncIoDetails[rel] = [...(syncIoDetails[rel] ?? []), ...helperHits];
      } else if (syncCfg.syncHelperMode === 'warn') {
        syncIoHelperHits[rel] = helperHits;
      }
    }
  }

  return { currentSyncIo, syncIoDetails, syncIoHelperHits };
}

function formatSyncIoFix() {
  return "FIX: switch to async 'fs/promises' / async child_process, add an mtime/TTL cache, or move sync I/O to startup initialization";
}

export function evaluateSyncIo(m, config, filterRelSet, errors, tightenHints, warnings = []) {
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode === 'off') return;

  for (const [file, hits] of Object.entries(m.syncIoDetails ?? {})) {
    const count = hits.length;
    const allowed = syncCfg.baseline[file] ?? 0;
    const preview = hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    if (count > allowed) {
      const msg = `[sync-io] ${file}: ${count} > baseline ${allowed} (${preview}) — ${formatSyncIoFix()}`;
      if (syncCfg.mode === 'warn') warnings.push(msg);
      else errors.push(msg);
    } else if (count < allowed) {
      tightenHints.push(`syncIo · ${file} reduced to ${count} (baseline ${allowed})`);
    }
  }

  for (const [file, hits] of Object.entries(m.syncIoHelperHits ?? {})) {
    const allowed = syncCfg.baseline[file] ?? 0;
    if (hits.length <= allowed) continue;
    const preview = hits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    warnings.push(`[sync-io] ${file}: ${hits.length} sync helper I/O (${preview}) — verify not called on async hot path`);
  }

  if (!filterRelSet) {
    for (const [file, prev] of Object.entries(syncCfg.baseline)) {
      if (prev > 0 && !(file in (m.currentSyncIo ?? {}))) {
        tightenHints.push(`syncIo · ${file} cleaned (baseline ${prev})`);
      }
    }
  }
}

export function evaluatePreEditSyncIo(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newLex, config, getOldCtx, denyErrors } = ctx;
  const syncCfg = resolveSyncIoConfig(config.syncIo);
  if (syncCfg.mode !== 'error' || !isSyncIoTarget(rel, ext, config, syncCfg)) return;

  const newHits = scanSyncIoInFile(projectedContent, ext, newDirectives, newLex, syncCfg).hits
    .filter(h => syncCfg.scope === 'runtime' || syncCfg.syncHelperMode === 'error' || h.kind === 'async');
  if (newHits.length === 0) return;

  const oldHits = oldContent
    ? scanSyncIoInFile(oldContent, ext, getOldCtx().directives, getOldCtx().lex, syncCfg).hits
      .filter(h => syncCfg.scope === 'runtime' || syncCfg.syncHelperMode === 'error' || h.kind === 'async')
    : [];
  const allowed = Math.max(syncCfg.baseline[rel] ?? 0, oldHits.length);
  if (newHits.length > allowed) {
    const preview = newHits.slice(0, 3).map(h => `L${h.line} ${h.api}()`).join(', ');
    denyErrors.push(
      `[pre-edit:sync-io] ${rel}: projected ${newHits.length} > allowed ${allowed} (${preview}) — ${formatSyncIoFix()}`
    );
  }
}
