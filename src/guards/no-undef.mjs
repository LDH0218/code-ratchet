import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { matchesPathPattern, TS_DECL_EXCLUDES } from '../rules.mjs';

export const JS_ESM_UNCHECKED_EXTS = ['.js', '.mjs', '.cjs', '.jsx'];
const JS_ESM_SET = new Set(JS_ESM_UNCHECKED_EXTS);
const BUILTIN_OXLINT_CONFIG = fileURLToPath(new URL('./oxlint-no-undef.json', import.meta.url));
const MAX_ARGV_FILE_BYTES = 4000;
const MAX_FILES_PER_CHUNK = 150;
const DEFAULT_HOOK_BUDGET_MS = 6000;
const DEFAULT_CLI_BUDGET_MS = 20000;
const oxlintBinCache = new Map();

function normalizeNoUndefMode(val, fallback) {
  return val === 'auto' || val === 'error' || val === 'warn' || val === 'off' ? val : fallback;
}

export function resolveNoUndefConfig(raw) {
  const defaults = { mode: 'off', baselinePending: false, exclude: [], baseline: {} };
  if (raw === undefined || raw === false) return defaults;
  if (raw === true) return { ...defaults, mode: 'auto' };
  if (typeof raw === 'string') return { ...defaults, mode: normalizeNoUndefMode(raw, 'auto') };
  return {
    mode: normalizeNoUndefMode(raw.mode, 'auto'),
    baselinePending: Boolean(raw.baselinePending),
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
    baseline: raw.baseline && typeof raw.baseline === 'object' ? { ...raw.baseline } : {},
  };
}

function stripJsonc(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function resolveTsConfigExtendsPath(baseFile, extRef) {
  if (typeof extRef !== 'string' || !extRef) return null;
  if (extRef.startsWith('.') || path.isAbsolute(extRef)) {
    const resolved = path.resolve(path.dirname(baseFile), extRef);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    if (fs.existsSync(`${resolved}.json`)) return `${resolved}.json`;
    return null;
  }
  return null;
}

function readMergedCheckJs(filePath, depth, visited) {
  if (depth > 5 || visited.has(filePath) || !fs.existsSync(filePath)) return null;
  visited.add(filePath);
  try {
    const parsed = JSON.parse(stripJsonc(fs.readFileSync(filePath, 'utf8')));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.compilerOptions && typeof parsed.compilerOptions.checkJs === 'boolean') {
      return parsed.compilerOptions.checkJs;
    }
    if (typeof parsed.extends === 'string') {
      const parent = resolveTsConfigExtendsPath(filePath, parsed.extends);
      if (parent) return readMergedCheckJs(parent, depth + 1, visited);
    }
  } catch {
    return null;
  }
  return null;
}

export function hasRootTsCheckJs(root) {
  const candidates = [path.join(root, 'tsconfig.json'), path.join(root, 'jsconfig.json')];
  for (const cfgFile of candidates) {
    if (readMergedCheckJs(cfgFile, 0, new Set()) === true) return true;
  }
  return false;
}

function isExecutableFile(candidate, platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readCmdJsTarget(cmdPath) {
  try {
    const raw = fs.readFileSync(cmdPath, 'utf8');
    const matches = raw.matchAll(/["']?(?:%~?dp0%?)([^"'\r\n]+?\.(?:[cm]?js))["']?/gi);
    const baseDir = path.dirname(cmdPath);
    for (const m of matches) {
      const rel = m[1].replace(/^[\\/]+/, '').replace(/\\/g, path.sep);
      const target = path.resolve(baseDir, rel);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
    }
  } catch {
    return null;
  }
  return null;
}

function readOxlintPkgBin(cmdPath) {
  const pkgDir = path.resolve(path.dirname(cmdPath), '..', 'oxlint');
  const pkgJson = path.join(pkgDir, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.oxlint;
    if (!rel) return null;
    const target = path.resolve(pkgDir, rel);
    return fs.existsSync(target) && fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

function resolveWindowsOxlintLauncher(binPath) {
  if (!binPath) return null;
  if (!/\.(cmd|bat)$/i.test(binPath)) return { command: binPath, prefixArgs: [] };
  const exeSibling = binPath.replace(/\.(cmd|bat)$/i, '.exe');
  if (fs.existsSync(exeSibling) && fs.statSync(exeSibling).isFile()) {
    return { command: exeSibling, prefixArgs: [] };
  }
  const jsTarget = readCmdJsTarget(binPath) ?? readOxlintPkgBin(binPath);
  if (jsTarget) {
    if (/\.exe$/i.test(jsTarget)) return { command: jsTarget, prefixArgs: [] };
    return { command: process.execPath, prefixArgs: [jsTarget] };
  }
  return null;
}

function findOxlintInDir(dir, platform) {
  if (!dir) return null;
  if (platform === 'win32') {
    for (const name of ['oxlint.exe', 'oxlint.cmd', 'oxlint']) {
      const candidate = path.join(dir, name);
      if (!isExecutableFile(candidate, platform)) continue;
      if (name.endsWith('.cmd') && !resolveWindowsOxlintLauncher(candidate)) continue;
      return candidate;
    }
    return null;
  }
  const candidate = path.join(dir, 'oxlint');
  return isExecutableFile(candidate, platform) ? candidate : null;
}

function detectOxlintBin(root, options = {}) {
  const platform = options.platform ?? process.platform;
  const allowLocal = options.trustLocalBins === true && !options.readOnly && !options.isHook;
  if (allowLocal) {
    const localBin = findOxlintInDir(path.join(root, 'node_modules', '.bin'), platform);
    if (localBin) return localBin;
  }
  const pathEnv = process.env.PATH ?? '';
  const cacheKey = `${platform}\0${pathEnv}`;
  if (oxlintBinCache.has(cacheKey)) return oxlintBinCache.get(cacheKey);
  let resolved = null;
  for (const dir of pathEnv.split(path.delimiter)) {
    const hit = findOxlintInDir(dir.trim(), platform);
    if (hit) {
      resolved = hit;
      break;
    }
  }
  if (oxlintBinCache.size > 8) oxlintBinCache.clear();
  oxlintBinCache.set(cacheKey, resolved);
  return resolved;
}

function parseOxlintStdout(raw) {
  if (!raw || typeof raw !== 'string') return { ok: false, diagnostics: [] };
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return { ok: false, diagnostics: [] };
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed?.diagnostics)) return { ok: false, diagnostics: [] };
    return { ok: true, diagnostics: parsed.diagnostics };
  } catch {
    return { ok: false, diagnostics: [] };
  }
}

function isNoUndefTarget(rel, ext, nuCfg) {
  if (!JS_ESM_SET.has(ext)) return false;
  if (TS_DECL_EXCLUDES.some(ex => rel.endsWith(ex))) return false;
  if ((nuCfg.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

function chunkFilesByArgvBudget(relFiles, maxBytes = MAX_ARGV_FILE_BYTES, maxCount = MAX_FILES_PER_CHUNK) {
  const chunks = [];
  let cur = [];
  let curBytes = 0;
  for (const rel of relFiles) {
    const entryBytes = Buffer.byteLength(rel) + 1;
    if (cur.length > 0 && (cur.length >= maxCount || curBytes + entryBytes > maxBytes)) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(rel);
    curBytes += entryBytes;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

function runOxlintChunk(oxlintBin, baseArgs, chunk, root, timeoutMs, platform) {
  const launch = platform === 'win32'
    ? resolveWindowsOxlintLauncher(oxlintBin)
    : { command: oxlintBin, prefixArgs: [] };
  if (!launch) {
    return { ok: false, error: 'unsupported Windows oxlint .cmd shim without JS/EXE target' };
  }
  try {
    const safeChunk = chunk.map(f => (f.startsWith('-') ? `./${f}` : f));
    const stdout = execFileSync(launch.command, [...launch.prefixArgs, ...baseArgs, ...safeChunk], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
    });
    const parsed = parseOxlintStdout(stdout);
    return parsed.ok
      ? { ok: true, diagnostics: parsed.diagnostics }
      : { ok: false, error: 'unexpected non-JSON oxlint output' };
  } catch (err) {
    if (err?.signal || err?.code === 'ETIMEDOUT' || err?.code === 'ENOENT' || err?.code === 'EINVAL') {
      return { ok: false, error: err?.code || err?.signal || 'oxlint failed' };
    }
    const parsed = parseOxlintStdout(String(err?.stdout ?? ''));
    if (parsed.ok) return { ok: true, diagnostics: parsed.diagnostics };
    const stderrFirst = String(err?.stderr ?? '').split(/\r?\n/).find(l => l.trim()) ?? '';
    return { ok: false, error: stderrFirst || err?.message || 'oxlint exited with error' };
  }
}

export function measureNoUndef(root, config, deps) {
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode === 'off') {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'disabled', noUndefError: null };
  }
  if (deps.skipExternalBins || deps.isPreEdit) {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'pre-edit-fast-path', noUndefError: null };
  }
  if (nuCfg.mode === 'auto' && hasRootTsCheckJs(root)) {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'tsconfig-checkjs', noUndefError: null };
  }

  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = deps;
  const targetFilter = filterRelSet ?? changedFilterSet ?? null;
  const candidates = walkSourceFiles(root, config.roots ?? ['.'], JS_ESM_UNCHECKED_EXTS, config.ignore ?? [], targetFilter)
    .filter(abs => isNoUndefTarget(relPath(root, abs), path.extname(abs), nuCfg));

  if (candidates.length === 0) {
    return {
      currentNoUndef: {},
      noUndefDetails: {},
      noUndefSkippedReason: targetFilter !== null ? 'no-target-files' : null,
      noUndefError: null,
    };
  }

  const platform = deps.platform ?? process.platform;
  const oxlintBin = typeof deps.detectOxlintBin === 'function'
    ? deps.detectOxlintBin(root, deps)
    : detectOxlintBin(root, deps);
  if (!oxlintBin) {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'oxlint-missing', noUndefError: null };
  }

  const repoOxlintCfg = path.join(root, '.oxlintrc.json');
  const cfgPath = fs.existsSync(repoOxlintCfg) ? repoOxlintCfg : BUILTIN_OXLINT_CONFIG;
  const baseArgs = ['-c', cfgPath, '--disable-nested-config', '-A', 'all', '-D', 'no-undef', '--format', 'json'];

  const relCandidates = candidates.map(abs => relPath(root, abs));
  const chunks = chunkFilesByArgvBudget(relCandidates);
  const totalBudgetMs = deps.oxlintBudgetMs ?? (deps.isHook ? DEFAULT_HOOK_BUDGET_MS : DEFAULT_CLI_BUDGET_MS);
  const deadline = performance.now() + totalBudgetMs;

  const diags = [];
  for (const chunk of chunks) {
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) {
      return {
        currentNoUndef: {},
        noUndefDetails: {},
        noUndefSkippedReason: 'oxlint-error',
        noUndefError: 'oxlint time budget exceeded',
      };
    }
    const res = runOxlintChunk(oxlintBin, baseArgs, chunk, root, Math.min(8000, remainingMs), platform);
    if (!res.ok) {
      return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'oxlint-error', noUndefError: res.error };
    }
    diags.push(...res.diagnostics);
  }

  const currentNoUndef = {};
  const noUndefDetails = {};
  for (const d of diags) {
    if (!d?.filename) continue;
    const abs = path.isAbsolute(d.filename) ? d.filename : path.resolve(root, d.filename);
    const rel = relPath(root, abs);
    const line = d.labels?.[0]?.span?.line ?? 1;
    const lex = lexCache?.get(rel);
    const content = lex?.content ?? deps.readFileSafe?.(abs);
    if (content != null) {
      const dirs = lex?.directives ?? parseFileDirectives(content);
      if (
        dirs.ignoreFile ||
        isLineIgnoredByDirective(dirs, line, 'no-undef') ||
        isLineIgnoredByDirective(dirs, line - 1, 'no-undef')
      ) continue;
    }
    currentNoUndef[rel] = (currentNoUndef[rel] ?? 0) + 1;
    if (!noUndefDetails[rel]) noUndefDetails[rel] = [];
    noUndefDetails[rel].push({ line, message: String(d.message ?? 'undefined symbol') });
  }

  return { currentNoUndef, noUndefDetails, noUndefSkippedReason: null, noUndefError: null };
}

export function evaluateNoUndef(m, config, filterRelSet, errors, tightenHints, warnings = [], options = {}) {
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode === 'off') return;

  if (m.noUndefSkippedReason) {
    if (!options.isHook && !options.skipWarnings) {
      if (m.noUndefSkippedReason === 'oxlint-missing') {
        warnings.push(
          '[no-undef] JS/ESM repo has no tsconfig checkJs and oxlint was not found — ' +
            "install 'oxlint' (npm i -D oxlint) or add .oxlintrc.json to catch ReferenceError bugs"
        );
      } else if (m.noUndefSkippedReason === 'oxlint-error') {
        warnings.push(`[no-undef] oxlint execution failed (${m.noUndefError ?? 'unknown error'}) — existing baseline preserved`);
      }
    }
    return;
  }

  if (nuCfg.baselinePending) {
    tightenHints.push('noUndef · froze initial baseline');
    if (!options.isHook && !options.skipWarnings && (options.readOnly || config.autoTighten === false)) {
      warnings.push(
        "[no-undef] initial baseline is pending — run 'code-ratchet check' (writable) or 'code-ratchet approve' to freeze legacy baseline"
      );
    }
    return;
  }

  for (const [file, hits] of Object.entries(m.noUndefDetails ?? {})) {
    const count = hits.length;
    const allowed = nuCfg.baseline[file] ?? 0;
    const preview = hits.slice(0, 3).map(h => `L${h.line} ${h.message}`).join(', ');
    if (count > allowed) {
      const msg =
        `[no-undef] ${file}: ${count} > baseline ${allowed} (${preview}) — ` +
        'FIX: import/declare the identifier or remove the dead reference (prevents runtime ReferenceError)';
      if (nuCfg.mode === 'warn') warnings.push(msg);
      else errors.push(msg);
    } else if (count < allowed) {
      tightenHints.push(`noUndef · ${file} reduced to ${count} (baseline ${allowed})`);
    }
  }

  const cleanedFiles = filterRelSet ? [...filterRelSet] : Object.keys(nuCfg.baseline);
  for (const file of cleanedFiles) {
    const prev = nuCfg.baseline[file] ?? 0;
    if (prev > 0 && !(file in (m.currentNoUndef ?? {}))) {
      tightenHints.push(`noUndef · ${file} cleaned (baseline ${prev})`);
    }
  }
}
