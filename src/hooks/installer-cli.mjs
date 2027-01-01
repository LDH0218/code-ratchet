import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { makeContractError } from '../contracts.mjs';
import {
  GLOBAL_HARNESSES,
  detectInstalledHarnesses,
  installAllHarnesses,
  installGitHook,
  uninstallGitHook,
  uninstallHarness,
} from './installer.mjs';

function resolveGlobalTargets(positional, flags) {
  const chosen = new Set();
  for (const name of GLOBAL_HARNESSES) {
    if (flags[name] || positional.includes(name)) chosen.add(name);
  }
  const repoOnly = Boolean(flags['git-hook']);
  if (flags.all || (chosen.size === 0 && !repoOnly)) {
    for (const item of detectInstalledHarnesses()) {
      if (item.detected) chosen.add(item.target);
    }
  }
  return [...chosen];
}

function resolveUninstallTargets(positional, flags) {
  const validPositional = new Set([...GLOBAL_HARNESSES, 'git-hook']);
  const hasRepoFlag = Boolean(flags['git-hook'] || positional.includes('git-hook'));
  for (const arg of positional.slice(1)) {
    if (validPositional.has(arg)) continue;
    if ((hasRepoFlag || flags.all) && fs.existsSync(arg) && fs.statSync(arg).isDirectory()) continue;
    throw makeContractError(
      'INVALID_ARGUMENT',
      `Unknown uninstall target '${arg}'. Pass --all or a valid harness (e.g. --claude, --codex, --cursor, --antigravity, --git-hook).`
    );
  }
  if (flags.all) return GLOBAL_HARNESSES;
  const chosen = new Set(GLOBAL_HARNESSES.filter(name => flags[name] || positional.includes(name)));
  if (chosen.size > 0) return [...chosen];
  if (hasRepoFlag) return [];
  throw makeContractError(
    'INVALID_ARGUMENT',
    'Specify --all or a target harness to uninstall (e.g. --claude, --codex, --cursor, --antigravity, --git-hook).'
  );
}

/**
 * Execute `code-ratchet install` and `code-ratchet uninstall` CLI subcommands.
 */
export function runInstallUninstallCommand(cmd, positional, flags) {
  if (cmd === 'install') {
    const repoArg = positional.find(
      p => !GLOBAL_HARNESSES.includes(p) && p !== 'install'
    );
    const repo = path.resolve(repoArg ?? process.cwd());
    const linkOpt = flags.link ? true : flags.copy ? false : undefined;
    if (flags['git-hook']) {
      const res = installGitHook(repo, { link: linkOpt });
      console.log(`[code-ratchet] Installed Git pre-commit & commit-msg hooks -> ${res.path}`);
    }
    const targets = resolveGlobalTargets(positional.slice(1), flags);
    if (targets.length === 0 && !flags['git-hook']) {
      console.log('[code-ratchet] No local harnesses detected. Pass explicit flags like --claude, --codex, --cursor, or --antigravity.');
      return;
    }
    const { installed, failed } = installAllHarnesses(targets, { link: linkOpt });
    for (const res of installed) {
      console.log(`[code-ratchet] Installed ${res.target} hook${res.mode === 'link' ? ' (linked)' : ''} -> ${res.path}`);
      if (res.note) console.log(`  Note: ${res.note}`);
    }
    for (const item of failed) {
      console.error(`[code-ratchet] Failed to install ${item.target} hook: ${item.error}`);
    }
    if (failed.length > 0) process.exitCode = 1;
    return;
  }

  const repoArg = positional.find(
    p => !GLOBAL_HARNESSES.includes(p) && p !== 'uninstall' && p !== 'git-hook'
  );
  const repo = path.resolve(repoArg ?? process.cwd());
  const list = resolveUninstallTargets(positional, flags);
  if (flags['git-hook'] || positional.includes('git-hook')) {
    const res = uninstallGitHook(repo);
    if (res.removed) console.log(`[code-ratchet] Removed Git pre-commit & commit-msg hooks (${res.path})`);
  }
  for (const target of list) {
    const res = uninstallHarness(target);
    if (res.removed) console.log(`[code-ratchet] Uninstalled ${res.target} hook (${res.path})`);
  }
}
