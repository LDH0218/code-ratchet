import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveGitDir } from '../env-paths.mjs';
import { isIgnoredRelPath } from '../repo-walk.mjs';
import { matchesPathPattern } from '../rules.mjs';
import { resolveLayoutConfig } from './layout-schema.mjs';

const SKIP_WALK_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.turbo', 'coverage',
]);
const IGNORED_OS_FILES = new Set(['.DS_Store', 'Thumbs.db']);

function hasAncestorGitDir(root) {
  let dir = path.resolve(root);
  while (true) {
    if (resolveGitDir(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function loadGitTrackedSet(root) {
  if (!hasAncestorGitDir(root)) return null;
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, timeout: 4000,
    }).toString('utf8');
    const set = new Set();
    for (const entry of out.split('\0')) {
      if (entry) set.add(entry.split(path.sep).join('/'));
    }
    return set;
  } catch {
    return null;
  }
}

function isExcludedByRule(rel, ignorePaths, ruleExcludes) {
  if (ignorePaths.length > 0 && isIgnoredRelPath(rel, ignorePaths)) return true;
  return ruleExcludes.some(ex => matchesPathPattern(rel, ex));
}

function joinRel(dirRel, name) {
  return dirRel === '.' ? name : `${dirRel}/${name}`;
}

function hasTrackedDescendant(prefix, trackedSet) {
  const dirPrefix = `${prefix}/`;
  for (const f of trackedSet) {
    if (f === prefix || f.startsWith(dirPrefix)) return true;
  }
  return false;
}

function collectRecursiveExtViolations(absDir, relDir, rule, ctx, hits) {
  let entries;
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (IGNORED_OS_FILES.has(ent.name) || SKIP_WALK_DIRS.has(ent.name)) continue;
    const rel = joinRel(relDir, ent.name);
    if (isExcludedByRule(rel, ctx.ignorePaths, rule.exclude)) continue;
    const full = path.join(absDir, ent.name);
    if (ent.isDirectory()) {
      collectRecursiveExtViolations(full, rel, rule, ctx, hits);
      continue;
    }
    if (!ent.isFile()) continue;
    if (rule.trackedOnly && ctx.trackedSet && !ctx.trackedSet.has(rel)) continue;
    const ext = path.posix.extname(ent.name).toLowerCase() || '<noext>';
    if (rule.denyExtensions.length > 0 && rule.denyExtensions.includes(ext)) {
      hits.push({
        ruleId: rule.id, mode: rule.mode, key: `ext:${rel}`, target: rel, kind: 'deny-ext',
        detail: `forbidden extension '${ext}' at '${rel}'`, message: rule.message,
      });
    } else if (rule.allowExtensions && !rule.allowExtensions.includes(ext)) {
      hits.push({
        ruleId: rule.id, mode: rule.mode, key: `ext:${rel}`, target: rel, kind: 'allow-ext',
        detail: `extension '${ext}' not in allowExtensions [${rule.allowExtensions.join(', ')}] at '${rel}'`,
        message: rule.message,
      });
    }
  }
}

function evaluateSingleLayoutRule(root, rule, ctx) {
  const absDir = rule.dir === '.' ? root : path.join(root, rule.dir);
  let entries;
  try {
    if (!fs.statSync(absDir).isDirectory()) return [];
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const hits = [];
  const allowSubSet = rule.allowSubdirs ? new Set(rule.allowSubdirs) : null;
  const denySubSet = new Set(rule.denySubdirs);
  const allowRootSet = new Set(rule.allowRootFiles);
  let countedEntries = 0;

  for (const ent of entries) {
    if (IGNORED_OS_FILES.has(ent.name) || SKIP_WALK_DIRS.has(ent.name)) continue;
    const rel = joinRel(rule.dir, ent.name);
    if (isExcludedByRule(rel, ctx.ignorePaths, rule.exclude)) continue;
    if (ent.isDirectory()) {
      if (rule.trackedOnly && ctx.trackedSet && !hasTrackedDescendant(rel, ctx.trackedSet)) continue;
      countedEntries++;
      if (allowSubSet && !allowSubSet.has(ent.name)) {
        hits.push({
          ruleId: rule.id, mode: rule.mode, key: `subdir:${rel}`, target: rel, kind: 'allow-subdir',
          detail: `unexpected subdirectory '${rel}' (allowed: ${rule.allowSubdirs.join(', ') || 'none'})`,
          message: rule.message,
        });
      } else if (denySubSet.has(ent.name)) {
        hits.push({
          ruleId: rule.id, mode: rule.mode, key: `subdir:${rel}`, target: rel, kind: 'deny-subdir',
          detail: `forbidden subdirectory '${rel}'`, message: rule.message,
        });
      }
    } else if (ent.isFile()) {
      if (rule.trackedOnly && ctx.trackedSet && !ctx.trackedSet.has(rel)) continue;
      countedEntries++;
      if (rule.denyRootFiles && !allowRootSet.has(ent.name)) {
        hits.push({
          ruleId: rule.id, mode: rule.mode, key: `root-file:${rel}`, target: rel, kind: 'root-file',
          detail: `loose file '${rel}' disallowed directly in '${rule.dir}/'`, message: rule.message,
        });
      }
    }
  }

  if (rule.maxEntries !== null && countedEntries > rule.maxEntries) {
    hits.push({
      ruleId: rule.id, mode: rule.mode, key: `max-entries:${rule.dir}`, target: rule.dir, kind: 'max-entries',
      detail: `'${rule.dir}/' has ${countedEntries} direct entries > cap ${rule.maxEntries}`,
      message: rule.message,
    });
  }
  if (rule.denyExtensions.length > 0 || rule.allowExtensions) {
    collectRecursiveExtViolations(absDir, rule.dir, rule, ctx, hits);
  }
  return hits;
}

/**
 * Measure CLI-only directory layout guardrails. Intentionally skipped on hooks & --changed runs.
 */
export function measureLayout(root, config, options = {}) {
  const empty = { currentLayout: {}, layoutDetails: {}, layoutSkipped: false, layoutSkippedRules: [] };
  const lCfg = resolveLayoutConfig(config?.layout);
  if (!lCfg.enabled) return empty;
  if (options.isHook || options.filterRelSet) return { ...empty, layoutSkipped: true };

  const needTracked = lCfg.rules.some(r => r.mode !== 'off' && r.trackedOnly);
  const trackedSet = needTracked
    ? ('trackedSet' in options ? options.trackedSet : loadGitTrackedSet(root))
    : null;
  const ctx = {
    ignorePaths: config.ignore ?? [],
    trackedSet,
  };
  const currentLayout = {};
  const layoutDetails = {};
  const layoutSkippedRules = [];
  for (const rule of lCfg.rules) {
    if (rule.mode === 'off') continue;
    if (rule.trackedOnly && !ctx.trackedSet) {
      layoutSkippedRules.push(rule.id);
      continue;
    }
    const hits = evaluateSingleLayoutRule(root, rule, ctx);
    if (hits.length === 0) continue;
    hits.sort((a, b) => a.key.localeCompare(b.key));
    currentLayout[rule.id] = [...new Set(hits.map(h => h.key))].sort();
    layoutDetails[rule.id] = hits;
  }
  return { currentLayout, layoutDetails, layoutSkipped: false, layoutSkippedRules };
}

export function evaluateLayout(m, config, errors, tightenHints, warnings = []) {
  const lCfg = resolveLayoutConfig(config?.layout);
  if (!lCfg.enabled || m.layoutSkipped) return;
  const ruleById = new Map(lCfg.rules.map(r => [r.id, r]));
  const skippedRules = new Set(m.layoutSkippedRules ?? []);
  for (const ruleId of skippedRules) {
    warnings?.push(`[layout:${ruleId}] skipped trackedOnly rule (git tracked file list unavailable)`);
  }

  for (const [ruleId, hits] of Object.entries(m.layoutDetails ?? {})) {
    const rule = ruleById.get(ruleId);
    const mode = rule?.mode ?? lCfg.mode;
    if (mode === 'off') continue;
    const allowed = new Set(lCfg.baseline[ruleId] ?? []);
    for (const h of hits) {
      if (allowed.has(h.key)) continue;
      const suffix = h.message ? ` — ${h.message}` : '';
      const msg = `[layout:${ruleId}] ${h.detail}${suffix}`;
      if (mode === 'warn') warnings?.push(msg);
      else errors.push(msg);
    }
  }
  for (const [ruleId, prevKeys] of Object.entries(lCfg.baseline ?? {})) {
    if (skippedRules.has(ruleId)) continue;
    const curSet = new Set(m.currentLayout?.[ruleId] ?? []);
    for (const key of prevKeys) {
      if (!curSet.has(key)) tightenHints.push(`layout:${ruleId} ${key} cleaned`);
    }
  }
}

function buildNextLayoutBaseline(prevBase, curMap, skippedRules, acceptAll, changes) {
  const nextBase = {};
  for (const ruleId of skippedRules) {
    if (prevBase[ruleId]?.length) nextBase[ruleId] = [...prevBase[ruleId]].sort();
  }
  if (acceptAll) {
    for (const [ruleId, keys] of Object.entries(curMap)) {
      const sorted = [...new Set(keys)].sort();
      if (sorted.length > 0) nextBase[ruleId] = sorted;
      const prevSet = new Set(prevBase[ruleId] ?? []);
      for (const k of sorted) {
        if (!prevSet.has(k)) changes.push({ kind: 'layout', ruleId, key: `${ruleId}::${k}`, from: null, to: 'baseline' });
      }
    }
    return nextBase;
  }
  for (const [ruleId, prevKeys] of Object.entries(prevBase)) {
    if (skippedRules.has(ruleId)) continue;
    const curSet = new Set(curMap[ruleId] ?? []);
    const kept = prevKeys.filter(k => curSet.has(k)).sort();
    if (kept.length > 0) nextBase[ruleId] = kept;
  }
  return nextBase;
}

export function reconcileLayoutBaseline(next, measurement, policy, changes) {
  if (!next.layout || next.layout === 'off' || measurement.layoutSkipped) return;
  if (typeof next.layout !== 'object' || next.layout.mode === 'off') return;
  const prevBase = next.layout.baseline ?? {};
  const skippedRules = new Set(measurement.layoutSkippedRules ?? []);
  const nextBase = buildNextLayoutBaseline(
    prevBase, measurement.currentLayout ?? {}, skippedRules, policy.mode === 'update', changes
  );
  for (const [ruleId, prevKeys] of Object.entries(prevBase)) {
    const nextSet = new Set(nextBase[ruleId] ?? []);
    for (const k of prevKeys) {
      if (!nextSet.has(k)) changes.push({ kind: 'layout', ruleId, key: `${ruleId}::${k}`, from: 'baseline', to: null });
    }
  }
  next.layout = { ...next.layout, baseline: nextBase };
}
