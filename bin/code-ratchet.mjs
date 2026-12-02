#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  CONFIG_NAME,
  discoverRatchetProjects,
  initConfig,
  relPath,
  runCheck,
  tightenConfig,
  updateConfig,
  upgradeConfig,
} from '../src/core.mjs';
import { makeContractError } from '../src/contracts.mjs';
import { HARNESS_NAMES } from '../src/hook-proto.mjs';

const VALUE_FLAGS = new Set(['harness', 'max-depth', 'out']);
const DEFAULT_CLI_LIMIT = 15;
const DEFAULT_UPGRADE_LIMIT = 25;
const GLOBAL_HARNESS_FLAGS = [
  'claude',
  'codex',
  'opencode',
  'droid',
  'cursor',
  'cline',
  'windsurf',
  'kiro',
  'antigravity',
];
const COMMAND_FLAGS = {
  help: new Set(['help']),
  init: new Set(['help', 'json', 'out']),
  check: new Set(['help', 'changed', 'skip-extra', 'verbose', 'json', 'out']),
  tighten: new Set(['help', 'dry-run', 'verbose', 'json', 'out']),
  update: new Set(['help', 'dry-run', 'verbose', 'json', 'out']),
  upgrade: new Set(['help', 'dry-run', 'format', 'fmt', 'scan', 'max-depth', 'verbose', 'json', 'out']),
  sync: new Set(['help', 'link', 'copy', 'dry-run', 'format', 'fmt', 'include-dirty', 'max-depth', 'verbose', 'json', 'out']),
  status: new Set(['help', 'repo-only', 'skip-extra', 'json', 'out']),
  install: new Set(['help', 'all', 'link', 'copy', 'git-hook', 'copilot', 't3code', ...GLOBAL_HARNESS_FLAGS]),
  uninstall: new Set(['help', 'all', 'git-hook', 'copilot', 't3code', ...GLOBAL_HARNESS_FLAGS]),
  hook: new Set(['help', 'harness']),
};

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.verbose = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (VALUE_FLAGS.has(key) && val.trim().length === 0) {
          throw makeContractError('INVALID_ARGUMENT', `Flag --${key} requires a non-empty value`);
        }
        flags[key] = val;
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw makeContractError('INVALID_ARGUMENT', `Flag --${key} requires a value`);
          }
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      throw makeContractError('INVALID_ARGUMENT', `Unknown short flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function validateCommandArgs(cmd, flags) {
  const allowed = COMMAND_FLAGS[cmd];
  if (!allowed) {
    throw makeContractError('INVALID_ARGUMENT', `Unknown command: ${cmd}`);
  }
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw makeContractError('INVALID_ARGUMENT', `Unknown or unsupported flag --${key} for '${cmd}'`);
    }
  }
  if (flags.link && flags.copy) {
    throw makeContractError('INVALID_ARGUMENT', 'Cannot combine --link and --copy');
  }
  if (flags['max-depth'] !== undefined) {
    const raw = String(flags['max-depth']);
    if (!/^\d+$/.test(raw)) {
      throw makeContractError('INVALID_ARGUMENT', `Flag --max-depth must be a non-negative integer (got '${raw}')`);
    }
  }
  if (flags.harness !== undefined) {
    const norm = String(flags.harness).trim().toLowerCase();
    if (!HARNESS_NAMES.includes(norm)) {
      throw makeContractError(
        'INVALID_ARGUMENT',
        `Unsupported --harness '${flags.harness}' (expected one of: ${HARNESS_NAMES.join(', ')})`
      );
    }
  }
}

function printHelp() {
  console.log(`code-ratchet — Zero-dependency polyglot quality ratchet for AI coding harnesses

Usage:
  code-ratchet init [dir] [--json] [--out <file>]                           Auto-detect stack & freeze legacy baselines in .ratchet.json
  code-ratchet check [dir] [--changed] [--verbose] [--json] [--out <file>]  Verify no file-size or anti-pattern baseline regressed
  code-ratchet tighten [dir] [--dry-run] [--verbose] [--json] [--out <file>] Lower watermarks permanently after refactoring
  code-ratchet sync [dir] [--link] [--dry-run] [--format] [--json] [--out <file>] Refresh runtime/hooks (--link live-symlinks) & upgrade all workspace repos
  code-ratchet update [dir] [--dry-run] [--verbose] [--json] [--out <file>]  Re-measure baselines & bless directives after editing .ratchet.json
  code-ratchet upgrade [dir] [--dry-run] [--format] [--json] [--out <file>]  Upgrade single project or workspace dir to backfill rules & tighten
  code-ratchet status [dir] [--repo-only] [--json] [--out <file>]            Show repo ratchet status & detected AI harnesses
  code-ratchet install [--link] [options]                                    Install hooks (--all | --claude | --codex | --t3code | --opencode |
                                                                             --droid | --cursor | --cline | --windsurf | --kiro | --antigravity |
                                                                             --copilot | --git-hook)
  code-ratchet uninstall [options]                                           Cleanly remove installed hooks
  code-ratchet hook [--harness <name>]                                       Stdin/stdout hook adapter (invoked automatically by harnesses)
`);
}

function writeReportFile(outPath, payload) {
  const target = path.resolve(String(outPath));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return target;
}

function emitJsonOrOut(flags, payload, summaryExtra = {}) {
  const hasOut = typeof flags.out === 'string' && flags.out.trim().length > 0;
  const outFile = hasOut ? writeReportFile(flags.out, payload) : null;
  if (flags.json) {
    if (outFile) {
      process.stdout.write(`${JSON.stringify({ ok: payload.ok ?? true, out: outFile, ...summaryExtra })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    }
    return true;
  }
  if (outFile) {
    console.log(`[code-ratchet] Wrote full JSON report -> ${outFile}`);
  }
  return false;
}

function printCappedLines(items, renderLine, noun, flags, writer = console.log, limit = DEFAULT_CLI_LIMIT) {
  const max = flags.verbose ? items.length : limit;
  for (const item of items.slice(0, max)) {
    writer(renderLine(item));
  }
  if (items.length > max) {
    writer(`  ... and ${items.length - max} more ${noun} omitted (pass --verbose or --out <file> for full report)`);
  }
}

function resolveGlobalTargets(positional, flags, globalHarnesses, detectInstalledHarnesses) {
  const chosen = new Set();
  if (flags.t3code || positional.includes('t3code')) {
    chosen.add('claude');
    chosen.add('codex');
  }
  for (const name of globalHarnesses) {
    if (flags[name] || positional.includes(name)) chosen.add(name);
  }
  const repoOnly = Boolean(flags['git-hook'] || flags.copilot || positional.includes('copilot'));
  if (flags.all || (chosen.size === 0 && !repoOnly)) {
    for (const item of detectInstalledHarnesses()) {
      if (item.detected) chosen.add(item.target);
    }
  }
  return [...chosen];
}

function formatChangeLine(change) {
  const label = change.kind === 'pattern' ? `${change.ruleId} · ${change.key}` : `[${change.kind}] ${change.key}`;
  const from = change.from ?? 'none';
  const to = change.to ?? 'removed';
  return `  - ${label}: ${from} -> ${to}`;
}

async function handleStatus(positional, flags) {
  const root = path.resolve(positional[1] ?? process.cwd());
  const skipExtraChecks = Boolean(flags['skip-extra']);
  if (flags.json || flags.out) {
    const repo = runCheck(root, { skipExtraChecks });
    const payload = flags['repo-only']
      ? repo
      : { ...repo, harnesses: (await import('../src/installer.mjs')).detectInstalledHarnesses() };
    if (emitJsonOrOut(flags, payload, { enabled: repo.enabled, summary: repo.summary })) return;
  }
  if (positional[1] || flags['repo-only']) {
    const repo = runCheck(root, { skipExtraChecks });
    if (!repo.enabled) {
      console.log(`[code-ratchet] Repo status: disabled (no ${CONFIG_NAME})`);
    } else {
      console.log(`[code-ratchet] Repo status: ${repo.ok ? 'PASS' : `FAIL (${repo.errors.length})`} (${repo.summary})`);
    }
    if (flags['repo-only']) return;
  }
  const { detectInstalledHarnesses } = await import('../src/installer.mjs');
  console.log('[code-ratchet] Harness status:');
  for (const item of detectInstalledHarnesses()) {
    const state = item.configured ? 'INSTALLED' : item.detected ? 'detected (not installed)' : 'not found';
    console.log(`  - ${item.target.padEnd(13)} ${state}  (${item.configPath})`);
  }
}

async function handleInstallUninstall(cmd, positional, flags) {
  const {
    GLOBAL_HARNESSES,
    detectInstalledHarnesses,
    installCopilotRepoHook,
    installGitHook,
    installHarness,
    uninstallCopilotRepoHook,
    uninstallGitHook,
    uninstallHarness,
  } = await import('../src/installer.mjs');

  if (cmd === 'install') {
    const repoArg = positional.find(
      p => !GLOBAL_HARNESSES.includes(p) && p !== 'install' && p !== 'copilot' && p !== 't3code'
    );
    const repo = path.resolve(repoArg ?? process.cwd());
    const linkOpt = flags.link ? true : flags.copy ? false : undefined;
    if (flags['git-hook']) {
      const res = installGitHook(repo);
      console.log(`[code-ratchet] Installed Git pre-commit hook -> ${res.path}`);
    }
    if (flags.copilot || positional.includes('copilot')) {
      const res = installCopilotRepoHook(repo, { link: linkOpt });
      console.log(`[code-ratchet] Installed Copilot / VS Code Agent Stop hook -> ${res.path}`);
    }
    const targets = resolveGlobalTargets(positional.slice(1), flags, GLOBAL_HARNESSES, detectInstalledHarnesses);
    if (targets.length === 0 && !flags['git-hook'] && !flags.copilot && !positional.includes('copilot')) {
      console.log('[code-ratchet] No local harnesses detected. Pass explicit flags like --claude, --opencode, or --codex.');
      return;
    }
    for (const target of targets) {
      const res = installHarness(target, { link: linkOpt });
      console.log(`[code-ratchet] Installed ${res.target} hook${res.mode === 'link' ? ' (linked)' : ''} -> ${res.path}`);
      if (res.note) console.log(`  Note: ${res.note}`);
    }
    return;
  }

  const repoArg = positional.find(p => !GLOBAL_HARNESSES.includes(p) && p !== 'uninstall' && p !== 'copilot');
  const repo = path.resolve(repoArg ?? process.cwd());
  if (flags['git-hook']) {
    const res = uninstallGitHook(repo);
    if (res.removed) console.log(`[code-ratchet] Removed Git pre-commit hook (${res.path})`);
  }
  if (flags.copilot || positional.includes('copilot')) {
    const res = uninstallCopilotRepoHook(repo);
    if (res.removed) console.log(`[code-ratchet] Removed Copilot Stop hook (${res.path})`);
  }
  const explicit = GLOBAL_HARNESSES.filter(name => flags[name] || positional.includes(name));
  const list = explicit.length > 0 ? explicit : flags.all || (!flags['git-hook'] && !flags.copilot) ? GLOBAL_HARNESSES : [];
  for (const target of list) {
    const res = uninstallHarness(target);
    if (res.removed) console.log(`[code-ratchet] Uninstalled ${res.target} hook (${res.path})`);
  }
}

function renderProjectLine(dryRun) {
  return p => {
    if (p.skippedDirty) {
      return `  - ${p.project.padEnd(28)} active WIP (${p.dirtyCount} uncommitted file(s), untouched) [SKIPPED-WIP]`;
    }
    const parts = [];
    if (p.formattedWith.length > 0) parts.push(`formatted(${p.formattedWith.join(', ')})`);
    if (p.upgradedFields.length > 0) parts.push(`+${p.upgradedFields.join(', +')}`);
    if (p.addedRules.length > 0) parts.push(`+rules(${p.addedRules.join(', ')})`);
    if (p.changeCount > 0) parts.push(`${p.changeCount} baseline adjustment(s)`);
    const detail = parts.length > 0 ? parts.join(' · ') : 'already up to date';
    const state = dryRun ? 'PREVIEW' : p.ok ? 'PASS' : `WARN (${p.errors.length} existing violation(s))`;
    return `  - ${p.project.padEnd(28)} ${detail} [${state}]`;
  };
}

function handleUpgrade(root, flags) {
  const dryRun = Boolean(flags['dry-run']);
  const format = Boolean(flags.format || flags.fmt);
  const maxDepth = flags['max-depth'] ? Number(flags['max-depth']) : 4;
  const singleProject = fs.existsSync(path.join(root, CONFIG_NAME)) && !flags.scan;
  const targets = singleProject ? [root] : discoverRatchetProjects(root, { maxDepth });

  if (targets.length === 0) {
    const emptyPayload = { ok: true, dryRun, upgradedCount: 0, projects: [] };
    if (emitJsonOrOut(flags, emptyPayload, { dryRun, upgradedCount: 0 })) return;
    console.log(`[code-ratchet] No ${CONFIG_NAME} projects found under ${root}.`);
    return;
  }

  const projects = targets.map(projRoot => {
    const up = upgradeConfig(projRoot, { dryRun, format });
    const status = dryRun ? null : runCheck(projRoot, { skipExtraChecks: true });
    return {
      project: singleProject ? '.' : relPath(root, projRoot) || path.basename(projRoot),
      path: projRoot,
      addedRules: up.addedRules,
      upgradedFields: up.upgradedFields,
      formattedWith: up.formattedWith,
      changeCount: up.changes.length,
      changes: up.changes,
      ok: status ? status.ok : true,
      errors: status ? status.errors : [],
    };
  });

  const payload = { ok: projects.every(p => p.ok), dryRun, upgradedCount: projects.length, projects };
  if (emitJsonOrOut(flags, payload, { dryRun, upgradedCount: projects.length })) return;

  const verb = dryRun ? 'Dry-run preview for' : 'Upgraded';
  console.log(`[code-ratchet] ${verb} ${projects.length} project(s)${singleProject ? '' : ` under ${root}`}:`);
  printCappedLines(projects, renderProjectLine(dryRun), 'project(s)', flags, console.log, DEFAULT_UPGRADE_LIMIT);
}

async function handleSync(root, flags) {
  const { syncWorkspace } = await import('../src/sync.mjs');
  const runtimeMode = flags.link ? 'link' : flags.copy ? 'copy' : 'preserve';
  const res = syncWorkspace(root, {
    runtimeMode,
    dryRun: Boolean(flags['dry-run']),
    format: Boolean(flags.format || flags.fmt),
    includeDirty: Boolean(flags['include-dirty']),
    maxDepth: flags['max-depth'] !== undefined ? Number(flags['max-depth']) : 4,
  });
  if (
    emitJsonOrOut(flags, res, {
      dryRun: res.dryRun,
      runtimeMode: res.runtimeMode,
      harnessesRefreshed: res.harnessesRefreshed.length,
      upgradedCount: res.upgradedCount,
    })
  ) {
    return;
  }
  const verb = res.dryRun ? 'Dry-run sync preview' : 'Synced';
  console.log(
    `[code-ratchet] ${verb} (runtime=${res.runtimeMode}, harnesses=${res.harnessesRefreshed.length}, repos=${res.upgradedCount}):`
  );
  if (res.harnessesRefreshed.length > 0) {
    console.log(`  Harnesses : ${res.harnessesRefreshed.join(', ')}`);
  }
  if (res.copilotHooksRefreshed.length > 0 || res.gitHooksRefreshed.length > 0) {
    const hookParts = [];
    if (res.copilotHooksRefreshed.length > 0) hookParts.push(`copilot(${res.copilotHooksRefreshed.length})`);
    if (res.gitHooksRefreshed.length > 0) hookParts.push(`git-pre-commit(${res.gitHooksRefreshed.length})`);
    console.log(`  Repo hooks: ${hookParts.join(', ')}`);
  }
  printCappedLines(res.projects, renderProjectLine(res.dryRun), 'project(s)', flags, console.log, DEFAULT_UPGRADE_LIMIT);
}

export async function main(argv = process.argv.slice(2)) {
  let positional = [];
  let flags = {};
  try {
    ({ positional, flags } = parseArgs(argv));
    const cmd = positional[0] ?? (flags.help ? 'help' : 'check');

    if (cmd === 'help' || flags.help) {
      printHelp();
      return;
    }
    validateCommandArgs(cmd, flags);
    if (cmd === 'hook') {
      const { runHookCliFast } = await import('../src/hook-proto.mjs');
      await runHookCliFast(typeof flags.harness === 'string' ? flags.harness : undefined);
      return;
    }
    if (cmd === 'status') return await handleStatus(positional, flags);
    if (cmd === 'install' || cmd === 'uninstall') return await handleInstallUninstall(cmd, positional, flags);

    const root = path.resolve(positional[1] ?? process.cwd());

    if (cmd === 'init') {
      const { outPath, stackTags, config } = initConfig(root);
      if (flags.json || flags.out) {
        const status = runCheck(root, { skipExtraChecks: true });
        const payload = { ...status, outPath: relPath(root, outPath), stackTags };
        if (emitJsonOrOut(flags, payload, { outPath: relPath(root, outPath), stackTags })) return;
      }
      console.log(`[code-ratchet] Initialized ${relPath(root, outPath)}`);
      console.log(`  Detected stack : ${stackTags.join(', ') || 'generic'}`);
      console.log(
        `  Watermarked    : ${Object.keys(config.fileSize.maxLines).length} oversized file(s) (default cap ${config.fileSize.defaultMaxLines} lines)`
      );
      console.log(`  Active rules   : ${config.patterns.map(p => p.id).join(', ') || 'none'}`);
      if (config.tauriIpc) console.log('  Tauri IPC sync : enabled');
      return;
    }

    if (cmd === 'tighten' || cmd === 'update') {
      const dryRun = Boolean(flags['dry-run']);
      const { cfgPath, changes } =
        cmd === 'update' ? updateConfig(root, { dryRun }) : tightenConfig(root, { dryRun });
      if (flags.json || flags.out) {
        const status = runCheck(root, { skipExtraChecks: true });
        const payload = { ...status, cfgPath: relPath(root, cfgPath), dryRun, changes };
        if (emitJsonOrOut(flags, payload, { cfgPath: relPath(root, cfgPath), dryRun, changeCount: changes.length })) {
          return;
        }
      }
      if (dryRun) {
        console.log(`[code-ratchet] Dry run (${cmd}) for ${relPath(root, cfgPath)}: ${changes.length} change(s) would be applied.`);
        printCappedLines(changes, formatChangeLine, 'change(s)', flags);
        return;
      }
      console.log(`[code-ratchet] ${cmd === 'update' ? 'Updated' : 'Tightened'} baseline ${relPath(root, cfgPath)} (${changes.length} change(s))`);
      return;
    }

    if (cmd === 'upgrade') return handleUpgrade(root, flags);
    if (cmd === 'sync') return await handleSync(root, flags);

    if (cmd === 'check') {
      const res = runCheck(root, {
        changedOnly: Boolean(flags.changed),
        skipExtraChecks: Boolean(flags['skip-extra']),
      });
      if (emitJsonOrOut(flags, res, { errorCount: res.errors.length, summary: res.summary })) {
        if (!res.ok) process.exit(1);
        return;
      }
      if (res.skipped) {
        console.log(`[code-ratchet] No ${CONFIG_NAME} found, skipping.`);
        return;
      }
      if (!res.ok) {
        console.error(`\n[code-ratchet] Check failed with ${res.errors.length} violation(s):\n`);
        printCappedLines(res.errors, e => `  ✗ ${e}`, 'violation(s)', flags, console.error);
        console.error('');
        process.exit(1);
      }
      console.log(`[code-ratchet] PASS (${res.summary})`);
      if ((res.warnings?.length ?? 0) > 0) {
        printCappedLines(res.warnings, w => `  ⚠ ${w}`, 'warning(s)', flags);
      }
      if (res.tightenHints.length > 0) {
        console.log(
          `[code-ratchet] ${res.tightenHints.length} metric(s) improved below baseline — run 'code-ratchet tighten' to lock them in.`
        );
      }
      return;
    }

    const unknownErr = new Error(`Unknown command: ${cmd}`);
    unknownErr.code = 'INVALID_ARGUMENT';
    throw unknownErr;
  } catch (err) {
    const code = err instanceof SyntaxError ? 'VALIDATION_ERROR' : err?.code ?? 'EXECUTION_ERROR';
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: { code, message: err?.message ?? String(err) } })}\n`);
    } else {
      console.error(`[code-ratchet] Error: ${err?.message ?? err}`);
      if (code === 'INVALID_ARGUMENT') printHelp();
    }
    process.exit(2);
  }
}

const isDirectCli =
  process.argv[1] &&
  path.basename(process.argv[1]).startsWith('code-ratchet');

if (isDirectCli) {
  await main();
}
