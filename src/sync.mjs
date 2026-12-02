import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContractError } from './contracts.mjs';
import {
  CONFIG_NAME,
  DISCOVERY_SKIP_DIRS,
  listGitChangedRelFiles,
  maybeAutoEvolveRepo,
  maybeAutoTightenAfterPass,
  relPath,
  runCheck,
  upgradeConfig,
} from './core.mjs';
import {
  detectInstalledHarnesses,
  ensureManagedRuntime,
  installCopilotRepoHook,
  installGitHook,
  installHarness,
} from './installer.mjs';

const HOOK_MARKER = '# >>> code-ratchet >>>';

const RUNTIME_MODES = new Set(['preserve', 'link', 'copy']);

function resolveSyncRuntimeLinkOption(options) {
  if (options.link && options.copy) {
    throw makeContractError('INVALID_ARGUMENT', 'Cannot set both link and copy options');
  }
  if (options.runtimeMode !== undefined) {
    if (!RUNTIME_MODES.has(options.runtimeMode)) {
      throw makeContractError(
        'INVALID_ARGUMENT',
        `Invalid runtimeMode '${options.runtimeMode}' (expected 'preserve' | 'link' | 'copy')`
      );
    }
    if ((options.runtimeMode === 'link' && options.copy) || (options.runtimeMode === 'copy' && options.link)) {
      throw makeContractError('INVALID_ARGUMENT', 'Conflicting runtimeMode and link/copy flags');
    }
    return options.runtimeMode === 'link' ? true : options.runtimeMode === 'copy' ? false : undefined;
  }
  return options.copy ? false : options.link ? true : undefined;
}

export function discoverSyncTargets(baseDir, options = {}) {
  const maxDepth = options.maxDepth ?? 4;
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw makeContractError('INVALID_ARGUMENT', `maxDepth must be a non-negative integer (got ${maxDepth})`);
  }
  const ratchetDirs = [];
  const copilotHookDirs = [];
  const gitHookDirs = [];

  function walk(dir, depth) {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    const resolved = path.resolve(dir);
    if (fs.existsSync(path.join(resolved, CONFIG_NAME))) {
      ratchetDirs.push(resolved);
    }
    if (fs.existsSync(path.join(resolved, '.github', 'hooks', 'code-ratchet.json'))) {
      copilotHookDirs.push(resolved);
    }
    const preCommit = path.join(resolved, '.git', 'hooks', 'pre-commit');
    if (fs.existsSync(preCommit)) {
      try {
        if (fs.readFileSync(preCommit, 'utf8').includes(HOOK_MARKER)) {
          gitHookDirs.push(resolved);
        }
      } catch (err) {
        void err;
      }
    }
    if (depth === maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (DISCOVERY_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(resolved, entry.name), depth + 1);
    }
  }

  walk(path.resolve(baseDir), 0);
  return {
    ratchetDirs: [...new Set(ratchetDirs)].sort(),
    copilotHookDirs: [...new Set(copilotHookDirs)].sort(),
    gitHookDirs: [...new Set(gitHookDirs)].sort(),
  };
}

export function syncWorkspace(baseDir, options = {}) {
  const home = options.homeDir ?? os.homedir();
  const root = path.resolve(baseDir ?? process.cwd());
  const dryRun = Boolean(options.dryRun);
  const format = Boolean(options.format);
  const maxDepth = options.maxDepth ?? 4;
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw makeContractError('INVALID_ARGUMENT', `maxDepth must be a non-negative integer (got ${maxDepth})`);
  }
  const linkOpt = resolveSyncRuntimeLinkOption(options);

  const statuses = detectInstalledHarnesses({ homeDir: home });
  const configuredTargets = statuses.filter(s => s.configured).map(s => s.target);
  const detectedTargets = statuses.filter(s => s.detected).map(s => s.target);
  const harnessTargets =
    options.syncHarnesses === false
      ? []
      : configuredTargets.length > 0
        ? configuredTargets
        : detectedTargets;

  let runtimeMode = linkOpt ? 'link' : 'copy';
  let runtimeBinPath;
  const harnessesRefreshed = [];

  if (!dryRun && (harnessTargets.length > 0 || linkOpt !== undefined)) {
    const rt = ensureManagedRuntime(home, { link: linkOpt });
    runtimeMode = rt.mode ?? runtimeMode;
    runtimeBinPath = rt.binPath;
    for (const target of harnessTargets) {
      installHarness(target, { homeDir: home, link: linkOpt });
      harnessesRefreshed.push(target);
    }
  } else {
    harnessesRefreshed.push(...harnessTargets);
  }

  const includeDirty = Boolean(options.includeDirty);
  const { ratchetDirs, copilotHookDirs, gitHookDirs } = discoverSyncTargets(root, { maxDepth });
  const singleProject = ratchetDirs.length === 1 && ratchetDirs[0] === root;

  const dirtyRepoSet = new Set();
  const projects = ratchetDirs.map(projRoot => {
    const label = singleProject ? '.' : relPath(root, projRoot) || path.basename(projRoot);
    if (!singleProject && !includeDirty) {
      const dirty = listGitChangedRelFiles(projRoot);
      if (dirty && dirty.size > 0) {
        dirtyRepoSet.add(projRoot);
        return {
          project: label,
          path: projRoot,
          skippedDirty: true,
          dirtyCount: dirty.size,
          addedRules: [],
          upgradedFields: [],
          formattedWith: [],
          changeCount: 0,
          changes: [],
          ok: true,
          errors: [],
        };
      }
    }
    const up = upgradeConfig(projRoot, { dryRun, format });
    const status = dryRun ? null : runCheck(projRoot, { skipExtraChecks: true });
    return {
      project: label,
      path: projRoot,
      skippedDirty: false,
      dirtyCount: 0,
      addedRules: up.addedRules,
      upgradedFields: up.upgradedFields,
      formattedWith: up.formattedWith,
      changeCount: up.changes.length,
      changes: up.changes,
      ok: status ? status.ok : true,
      errors: status ? status.errors : [],
    };
  });

  const copilotHooksRefreshed = [];
  for (const repoDir of copilotHookDirs) {
    if (dirtyRepoSet.has(repoDir)) continue;
    if (!dryRun) installCopilotRepoHook(repoDir, { homeDir: home, link: linkOpt });
    copilotHooksRefreshed.push(relPath(root, repoDir) || '.');
  }

  const gitHooksRefreshed = [];
  for (const repoDir of gitHookDirs) {
    if (dirtyRepoSet.has(repoDir)) continue;
    if (!dryRun) {
      const bin = runtimeBinPath ?? ensureManagedRuntime(home, { link: linkOpt }).binPath;
      installGitHook(repoDir, { binPath: bin });
    }
    gitHooksRefreshed.push(relPath(root, repoDir) || '.');
  }

  return {
    ok: projects.every(p => p.ok),
    dryRun,
    runtimeMode,
    harnessesRefreshed,
    copilotHooksRefreshed,
    gitHooksRefreshed,
    upgradedCount: projects.length,
    projects,
  };
}

export { maybeAutoEvolveRepo, maybeAutoTightenAfterPass };
