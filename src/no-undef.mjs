import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { matchesPathPattern, TS_DECL_EXCLUDES } from './rules.mjs';

export const JS_ESM_UNCHECKED_EXTS = ['.js', '.mjs', '.cjs', '.jsx'];
const JS_ESM_SET = new Set(JS_ESM_UNCHECKED_EXTS);
const BUILTIN_OXLINT_CONFIG = fileURLToPath(new URL('./oxlint-no-undef.json', import.meta.url));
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

function detectOxlintBin(root) {
  const localBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint');
  if (fs.existsSync(localBin)) return localBin;
  const cacheKey = process.env.PATH ?? '';
  if (oxlintBinCache.has(cacheKey)) return oxlintBinCache.get(cacheKey);
  let resolved = null;
  try {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(finder, ['oxlint'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, encoding: 'utf8' });
    const first = out.split(/\r?\n/).find(l => l.trim().length > 0);
    if (first) resolved = first.trim();
  } catch {
    resolved = null;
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

function runOxlintChunk(oxlintBin, baseArgs, chunk, root) {
  try {
    const stdout = execFileSync(oxlintBin, [...baseArgs, ...chunk], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, encoding: 'utf8',
    });
    const parsed = parseOxlintStdout(stdout);
    return parsed.ok
      ? { ok: true, diagnostics: parsed.diagnostics }
      : { ok: false, error: 'unexpected non-JSON oxlint output' };
  } catch (err) {
    if (err?.signal || err?.code === 'ETIMEDOUT' || err?.code === 'ENOENT') {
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
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: null, noUndefError: null };
  }

  const oxlintBin = typeof deps.detectOxlintBin === 'function' ? deps.detectOxlintBin(root) : detectOxlintBin(root);
  if (!oxlintBin) {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'oxlint-missing', noUndefError: null };
  }

  const repoOxlintCfg = path.join(root, '.oxlintrc.json');
  const cfgPath = fs.existsSync(repoOxlintCfg) ? repoOxlintCfg : BUILTIN_OXLINT_CONFIG;
  const baseArgs = ['-c', cfgPath, '--disable-nested-config', '-A', 'all', '-D', 'no-undef', '--format', 'json'];

  const diags = [];
  for (let i = 0; i < candidates.length; i += 150) {
    const res = runOxlintChunk(oxlintBin, baseArgs, candidates.slice(i, i + 150), root);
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
      if (dirs.ignoreFile || isLineIgnoredByDirective(dirs, line, 'no-undef')) continue;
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
