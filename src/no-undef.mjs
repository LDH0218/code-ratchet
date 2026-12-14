import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLineIgnoredByDirective, parseFileDirectives } from './contracts.mjs';
import { matchesPathPattern, TS_DECL_EXCLUDES } from './rules.mjs';

export const JS_ESM_UNCHECKED_EXTS = ['.js', '.mjs', '.cjs', '.jsx'];
const JS_ESM_SET = new Set(JS_ESM_UNCHECKED_EXTS);
const oxlintBinCache = new Map();

function normalizeNoUndefMode(val, fallback) {
  return val === 'auto' || val === 'error' || val === 'warn' || val === 'off' ? val : fallback;
}

export function resolveNoUndefConfig(raw) {
  const defaults = { mode: 'off', exclude: [], baseline: {} };
  if (raw === undefined || raw === false) return defaults;
  if (raw === true) return { ...defaults, mode: 'auto' };
  if (typeof raw === 'string') return { ...defaults, mode: normalizeNoUndefMode(raw, 'auto') };
  return {
    mode: normalizeNoUndefMode(raw.mode, 'auto'),
    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
    baseline: raw.baseline && typeof raw.baseline === 'object' ? { ...raw.baseline } : {},
  };
}

export function hasRootTsCheckJs(root) {
  const tsPath = path.join(root, 'tsconfig.json');
  if (!fs.existsSync(tsPath)) return false;
  try {
    const raw = fs.readFileSync(tsPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '');
    const parsed = JSON.parse(raw);
    return parsed?.compilerOptions?.checkJs === true;
  } catch {
    return false;
  }
}

function detectOxlintBin(root) {
  const localBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint');
  if (fs.existsSync(localBin)) return localBin;
  if (oxlintBinCache.has('global')) return oxlintBinCache.get('global');
  let resolved = null;
  try {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(finder, ['oxlint'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, encoding: 'utf8' });
    const first = out.split(/\r?\n/).find(l => l.trim().length > 0);
    if (first) resolved = first.trim();
  } catch {
    resolved = null;
  }
  oxlintBinCache.set('global', resolved);
  return resolved;
}

function ensureFallbackOxlintConfig() {
  const cfgPath = path.join(os.tmpdir(), 'code-ratchet-oxlint-no-undef.json');
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        env: { node: true, es2024: true, browser: true },
        rules: { 'no-undef': 'error' },
      }),
      'utf8'
    );
  }
  return cfgPath;
}

function parseOxlintStdout(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
  } catch {
    return [];
  }
}

function isNoUndefTarget(rel, ext, nuCfg) {
  if (!JS_ESM_SET.has(ext)) return false;
  if (TS_DECL_EXCLUDES.some(ex => rel.endsWith(ex))) return false;
  if ((nuCfg.exclude ?? []).some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

export function measureNoUndef(root, config, deps) {
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode === 'off') return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: null };
  if (hasRootTsCheckJs(root)) return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: null };

  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = deps;
  const targetFilter = filterRelSet ?? changedFilterSet ?? null;
  const candidates = walkSourceFiles(root, config.roots ?? ['.'], JS_ESM_UNCHECKED_EXTS, config.ignore ?? [], targetFilter)
    .filter(abs => isNoUndefTarget(relPath(root, abs), path.extname(abs), nuCfg));

  if (candidates.length === 0) return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: null };

  const oxlintBin = typeof deps.detectOxlintBin === 'function' ? deps.detectOxlintBin(root) : detectOxlintBin(root);
  if (!oxlintBin) {
    return { currentNoUndef: {}, noUndefDetails: {}, noUndefSkippedReason: 'oxlint-missing' };
  }

  const repoOxlintCfg = path.join(root, '.oxlintrc.json');
  const cfgPath = fs.existsSync(repoOxlintCfg) ? repoOxlintCfg : ensureFallbackOxlintConfig();
  const baseArgs = ['-c', cfgPath, '--disable-nested-config', '-A', 'all', '-D', 'no-undef', '--format', 'json'];

  const diags = [];
  for (let i = 0; i < candidates.length; i += 150) {
    const chunk = candidates.slice(i, i + 150);
    let stdout = '';
    try {
      stdout = execFileSync(oxlintBin, [...baseArgs, ...chunk], {
        cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, encoding: 'utf8',
      });
    } catch (err) {
      stdout = String(err?.stdout ?? '');
    }
    diags.push(...parseOxlintStdout(stdout));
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

  return { currentNoUndef, noUndefDetails, noUndefSkippedReason: null };
}

export function evaluateNoUndef(m, config, filterRelSet, errors, tightenHints, warnings = [], options = {}) {
  const nuCfg = resolveNoUndefConfig(config.noUndef);
  if (nuCfg.mode === 'off') return;

  if (m.noUndefSkippedReason === 'oxlint-missing' && !options.isHook && !options.skipWarnings) {
    warnings.push(
      '[no-undef] JS/ESM repo has no tsconfig checkJs and oxlint was not found — ' +
        "install 'oxlint' (npm i -D oxlint) or add .oxlintrc.json to catch ReferenceError bugs"
    );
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

  if (!filterRelSet) {
    for (const [file, prev] of Object.entries(nuCfg.baseline)) {
      if (prev > 0 && !(file in (m.currentNoUndef ?? {}))) {
        tightenHints.push(`noUndef · ${file} cleaned (baseline ${prev})`);
      }
    }
  }
}
