#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import {
  CONFIG_NAME,
  approveConfig,
  initConfig,
  maybeAutoEvolveRepo,
  relPath,
  runCheck,
  tightenConfig,
} from '../src/core.mjs';
import { analyzeArchitecture, formatArchitectureReport } from '../src/arch/index.mjs';
import { buildCommitPlanForRepo, runCommitGate } from '../src/commit-guard.mjs';
import { formatCommitPlanText } from '../src/commit-plan.mjs';
import { makeContractError } from '../src/contracts.mjs';
import { analyzeDebt } from '../src/debt.mjs';
import { formatDebtReport } from '../src/debt-format.mjs';
import { collectFleetDiagnostics, formatFleetDiagnosticsReport } from '../src/fleet.mjs';
import { classifyApproveChanges, extractBaselineCountsFromConfig } from '../src/fleet-scorecard.mjs';
import { HARNESS_NAMES } from '../src/hook-proto.mjs';
import { formatRepoStatsLines, readRepoStats, recordRunStats, registerKnownRepo } from '../src/stats.mjs';

const VALUE_FLAGS = new Set(['harness', 'out', 'event']);
const DEFAULT_CLI_LIMIT = 15;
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
  check: new Set(['help', 'changed', 'readonly', 'skip-extra', 'verbose', 'json', 'out', 'debt']),
  init: new Set(['help', 'json', 'out']),
  approve: new Set(['help', 'dry-run', 'verbose', 'json', 'out']),
  status: new Set(['help', 'all', 'fresh', 'repo-only', 'skip-extra', 'verbose', 'json', 'out', 'debt']),
  audit: new Set(['help', 'verbose', 'json', 'out']),
  install: new Set(['help', 'all', 'link', 'copy', 'git-hook', 'copilot', 't3code', ...GLOBAL_HARNESS_FLAGS]),
  uninstall: new Set(['help', 'all', 'git-hook', 'copilot', 't3code', ...GLOBAL_HARNESS_FLAGS]),
  'commit-plan': new Set(['help', 'json', 'out']),
  'commit-gate': new Set(['help', 'json']),
  hook: new Set(['help', 'harness', 'event']),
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
  console.log(`code-ratchet — Zero-dependency architecture boundaries & quality ratchet (JS/TS, Python, Go, Rust, C/C++)

Usage:
  code-ratchet [check] [dir] [--changed] [--readonly] [--debt] [--verbose] [--json] [--out <file>]
                             Check for regressions (auto-initializes empty repos, auto-upgrades rules,
                             and auto-tightens improved baselines unless --readonly or CI=true)
  code-ratchet approve [dir] [--dry-run] [--verbose] [--json] [--out <file>]
                             Human sign-off: bless added ratchet-* directives & re-sample baselines
  code-ratchet status [dir] [--all] [--fresh] [--repo-only] [--debt] [--verbose] [--json] [--out <file>]
                             Show repo ratchet status, cross-repo fleet audit (--all), ROI debt tiers (--debt), & harnesses
  code-ratchet audit [dir] [--verbose] [--json] [--out <file>]
                             Read-only architecture & topology triage (data mixing, runtime data/ coupling, flat dirs, git bloat, graph hubs)
  code-ratchet install [--link] [options]
                             Install/refresh hooks (--all | --claude | --codex | --t3code | --opencode |
                             --droid | --cursor | --cline | --windsurf | --kiro | --antigravity |
                             --copilot | --git-hook)
  code-ratchet uninstall [options]
                             Cleanly remove installed hooks
  code-ratchet commit-plan [dir] [--json] [--out <file>]
                             Cluster dirty files into atomic module commit batches & message templates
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

function resolveUninstallTargets(positional, flags, globalHarnesses) {
  const validPositional = new Set([...globalHarnesses, 't3code', 'copilot', 'git-hook']);
  const hasRepoFlag = Boolean(flags['git-hook'] || flags.copilot || positional.includes('copilot') || positional.includes('git-hook'));
  for (const arg of positional.slice(1)) {
    if (validPositional.has(arg)) continue;
    if ((hasRepoFlag || flags.all) && fs.existsSync(arg) && fs.statSync(arg).isDirectory()) continue;
    throw makeContractError(
      'INVALID_ARGUMENT',
      `Unknown uninstall target '${arg}'. Pass --all or a valid harness (e.g. --claude, --codex, --copilot, --git-hook).`
    );
  }
  if (flags.all) return globalHarnesses;
  const chosen = new Set(globalHarnesses.filter(name => flags[name] || positional.includes(name)));
  if (flags.t3code || positional.includes('t3code')) {
    chosen.add('claude');
    chosen.add('codex');
  }
  if (chosen.size > 0) return [...chosen];
  if (hasRepoFlag) return [];
  throw makeContractError(
    'INVALID_ARGUMENT',
    'Specify --all or a target harness to uninstall (e.g. --claude, --codex, --copilot, --git-hook).'
  );
}

function formatChangeLine(change) {
  const label = change.kind === 'pattern' ? `${change.ruleId} · ${change.key}` : `[${change.kind}] ${change.key}`;
  const from = change.from ?? 'none';
  const to = change.to ?? 'removed';
  return `  - ${label}: ${from} -> ${to}`;
}

function printDebtLines(debt, flags) {
  if (!debt) return;
  for (const line of formatDebtReport(debt, { verbose: Boolean(flags.verbose) })) {
    console.log(line);
  }
}

function handleInit(root, flags) {
  const { outPath, stackTags, config } = initConfig(root);
  recordRunStats(root, {
    source: 'cli',
    blocked: false,
    baselineSnapshot: extractBaselineCountsFromConfig(config),
  });
  const debt = flags.debt ? analyzeDebt(root) : null;
  if (flags.json || flags.out) {
    const status = runCheck(root, { skipExtraChecks: true });
    const payload = { ...status, initialized: true, outPath: relPath(root, outPath), stackTags, ...(debt ? { debt } : {}) };
    const extra = { initialized: true, outPath: relPath(root, outPath), stackTags, ...(debt ? { debtTotal: debt.totalItems } : {}) };
    if (emitJsonOrOut(flags, payload, extra)) return;
  }
  console.log(`[code-ratchet] Initialized ${relPath(root, outPath)}`);
  console.log(`  Detected stack : ${stackTags.join(', ') || 'generic'}`);
  console.log(
    `  Watermarked    : ${Object.keys(config.fileSize.maxLines).length} oversized file(s) (default cap ${config.fileSize.defaultMaxLines} lines)`
  );
  console.log(`  Active rules   : ${config.patterns.map(p => p.id).join(', ') || 'none'}`);
  if (config.boundaries && typeof config.boundaries === 'object' && config.boundaries.mode !== 'off') {
    const ruleCnt = config.boundaries.rules?.length ?? 0;
    const edgeCnt = Object.values(config.boundaries.baseline?.edges ?? {}).reduce((n, a) => n + a.length, 0);
    const cycCnt = config.boundaries.baseline?.cycles?.length ?? 0;
    const nc = config.boundaries.noCycles;
    const cycState = nc === true || (nc && typeof nc === 'object' && nc.enabled !== false && nc.mode !== 'off') ? 'on' : 'off';
    console.log(
      `  Boundaries     : ${config.boundaries.mode} (${ruleCnt} rule(s), noCycles=${cycState}, ` +
      `frozen ${edgeCnt} edge(s), ${cycCnt} cycle(s))`
    );
  }
  if (config.tauriIpc) console.log('  Tauri IPC sync : enabled');
  printDebtLines(debt, flags);
}

function renderCheckOutcome(res, evolve, autoTightened, isReadOnly, debt, flags) {
  if (evolve?.autoUpgraded) {
    console.log('[code-ratchet] Auto-upgraded .ratchet.json to latest engine rules.');
  }
  if (!res.ok) {
    console.error(`\n[code-ratchet] Check failed with ${res.errors.length} violation(s):\n`);
    printCappedLines(res.errors, e => `  ✗ ${e}`, 'violation(s)', flags, console.error);
    console.error('');
    printDebtLines(debt, flags);
    process.exit(1);
  }
  console.log(`[code-ratchet] PASS (${res.summary})`);
  if (autoTightened > 0) {
    console.log(`[code-ratchet] Auto-tightened ${autoTightened} improved baseline(s).`);
  } else if (isReadOnly && res.tightenHints.length > 0) {
    console.log(`[code-ratchet] ${res.tightenHints.length} metric(s) improved below baseline.`);
  }
  if ((res.warnings?.length ?? 0) > 0) {
    printCappedLines(res.warnings, w => `  ⚠ ${w}`, 'warning(s)', flags);
  }
  printDebtLines(debt, flags);
}

function handleMissingConfigCheck(root, flags, isReadOnly) {
  if (!isReadOnly) return handleInit(root, flags);
  const skipped = runCheck(root);
  const debt = flags.debt ? analyzeDebt(root) : null;
  const payload = debt ? { ...skipped, debt } : skipped;
  const extra = debt ? { skipped: true, debtTotal: 0 } : { skipped: true };
  if (emitJsonOrOut(flags, payload, extra)) return;
  console.log(`[code-ratchet] No ${CONFIG_NAME} found, skipping (read-only).`);
}

function isEnvTruthy(val) {
  if (!val) return false;
  const norm = String(val).trim().toLowerCase();
  return norm !== '' && norm !== '0' && norm !== 'false' && norm !== 'no' && norm !== 'off';
}

function handleCheck(root, flags) {
  const isReadOnly = Boolean(flags.readonly || isEnvTruthy(process.env.CI));
  const changedOnly = Boolean(flags.changed);
  const canMutate = !isReadOnly && !changedOnly;
  if (!fs.existsSync(path.join(root, CONFIG_NAME))) {
    return handleMissingConfigCheck(root, flags, isReadOnly);
  }

  const evolve = canMutate ? maybeAutoEvolveRepo(root) : null;
  let preTightenSnapshot;
  try {
    preTightenSnapshot = extractBaselineCountsFromConfig(JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf8')));
  } catch {
    preTightenSnapshot = undefined;
  }
  const t0 = performance.now();
  const res = runCheck(root, {
    changedOnly,
    skipExtraChecks: Boolean(flags['skip-extra']),
    readOnly: isReadOnly,
    includeMeasurement: Boolean(flags.debt && !changedOnly),
  });
  const scanMs = Math.round(performance.now() - t0);
  const hasPendingNoUndef = res.tightenHints.some(h => h.startsWith('noUndef · froze initial baseline'));
  const shouldTighten = res.ok && canMutate && (hasPendingNoUndef || (Boolean(evolve?.autoTighten) && res.tightenHints.length > 0));
  const tightenOut = shouldTighten ? tightenConfig(root) : null;
  const effectiveChanges = (tightenOut?.changes ?? []).filter(c => c.from !== 'pending');
  const autoTightened = effectiveChanges.length;

  if (!isReadOnly && !res.skipped) {
    recordRunStats(root, {
      source: 'cli', blocked: !res.ok, errors: res.errors, scanMs,
      autoUpgraded: Boolean(evolve?.autoUpgraded), baselinesTightened: autoTightened,
      tightenedChanges: tightenOut?.changes, noUndefSkippedReason: res.noUndefSkippedReason ?? null,
      baselineSnapshot: preTightenSnapshot,
    });
  } else if (isReadOnly && !res.skipped) {
    registerKnownRepo(root);
  }

  const debt = flags.debt ? analyzeDebt(root, !tightenOut && res.measurement ? { measurement: res.measurement } : {}) : null;
  const { measurement: _omittedMeasurement, ...publicRes } = res;
  const payload = { ...publicRes, autoUpgraded: Boolean(evolve?.autoUpgraded), autoTightened };
  const extra = { errorCount: res.errors.length, summary: res.summary, autoTightened };
  if (debt) {
    payload.debt = debt;
    extra.debtTotal = debt.totalItems;
  }
  if (emitJsonOrOut(flags, payload, extra)) {
    if (!res.ok) process.exit(1);
    return;
  }
  renderCheckOutcome(res, evolve, autoTightened, isReadOnly, debt, flags);
}

function handleAudit(root, flags) {
  const arch = analyzeArchitecture(root);
  if (emitJsonOrOut(flags, arch, { verdict: arch.verdict, findings: arch.counts.total })) return;
  for (const line of formatArchitectureReport(arch, { verbose: Boolean(flags.verbose) })) console.log(line);
}

function handleCommitPlan(root, flags) {
  const plan = buildCommitPlanForRepo(root);
  if (emitJsonOrOut(flags, plan, { batchCount: plan.batchCount, calibrated: plan.calibrated })) return;
  for (const line of formatCommitPlanText(plan)) console.log(line);
  if (!plan.calibrated) {
    console.log('[code-ratchet] Note: commit.modules is uncalibrated — run /ratchet to refine boundaries in .ratchet.json.');
  }
}

function handleCommitGate(positional, flags) {
  const stage = positional[1];
  const root = path.resolve(positional[2] ?? process.cwd());
  const msgFile = positional[3] ? path.resolve(positional[3]) : undefined;
  if (stage !== 'pre-commit' && stage !== 'commit-msg') {
    throw makeContractError('INVALID_ARGUMENT', `Usage: code-ratchet commit-gate <pre-commit|commit-msg> [dir] [msgFile]`);
  }
  const res = runCommitGate(stage, root, msgFile, { runCheckFn: runCheck });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(res)}\n`);
    if (!res.ok) process.exit(1);
    return;
  }
  for (const w of res.warnings ?? []) console.warn(`  ⚠ ${w}`);
  if (!res.ok) {
    console.error(`\n[code-ratchet] Commit gate (${stage}) blocked ${res.errors.length} issue(s):\n`);
    for (const err of res.errors) console.error(`  ✗ ${err}`);
    console.error('');
    process.exit(1);
  }
}

function handleApprove(root, flags) {
  const dryRun = Boolean(flags['dry-run']);
  let prevCfg = null;
  if (!dryRun) {
    try { prevCfg = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf8')); } catch { prevCfg = null; }
  }
  const prevStats = dryRun ? null : readRepoStats(root);
  const { cfgPath, config: nextCfg, changes } = approveConfig(root, { dryRun });
  if (!dryRun && changes.length > 0) {
    const { onboardingChanges, overrideChanges, tightenedChanges } = classifyApproveChanges(changes, prevCfg, prevStats);
    const toSamples = list => list.slice(0, 5).map(c => `${c.kind}:${c.key} (${c.from ?? 'null'} -> ${c.to ?? 'null'})`);
    if (onboardingChanges.length > 0) {
      recordRunStats(root, {
        source: 'cli', onboarded: onboardingChanges.length,
        kinds: [...new Set(onboardingChanges.map(c => c.kind).filter(Boolean))],
        onboardedRules: onboardingChanges.map(c => c.ruleId ?? c.kind).filter(Boolean),
        samples: toSamples(onboardingChanges),
        baselineSnapshot: extractBaselineCountsFromConfig(nextCfg),
      });
    }
    if (overrideChanges.length > 0) {
      recordRunStats(root, {
        source: 'cli', approved: overrideChanges.length,
        kinds: [...new Set(overrideChanges.map(c => c.kind).filter(Boolean))],
        approvedRules: overrideChanges.map(c => c.ruleId ?? c.kind).filter(Boolean),
        samples: toSamples(overrideChanges),
      });
    }
    if (tightenedChanges.length > 0) {
      recordRunStats(root, { source: 'cli', blocked: false, tightenedChanges });
    }
  }
  if (flags.json || flags.out) {
    const status = runCheck(root, { skipExtraChecks: true });
    const payload = { ...status, cfgPath: relPath(root, cfgPath), dryRun, changes };
    if (emitJsonOrOut(flags, payload, { cfgPath: relPath(root, cfgPath), dryRun, changeCount: changes.length })) {
      return;
    }
  }
  if (dryRun) {
    console.log(`[code-ratchet] Dry run (approve) for ${relPath(root, cfgPath)}: ${changes.length} change(s) would be applied.`);
    printCappedLines(changes, formatChangeLine, 'change(s)', flags);
    return;
  }
  console.log(`[code-ratchet] Approved baseline ${relPath(root, cfgPath)} (${changes.length} change(s))`);
}

function formatAutoFeaturesLine(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, CONFIG_NAME), 'utf8'));
    const autoUp = cfg.autoUpgrade === false ? 'off' : 'on';
    const autoTi = cfg.autoTighten === false ? 'off' : 'on';
    const gen = cfg.engineGen ?? 1;
    const antiSlop = ['deadExports', 'thinShim', 'placeholder', 'duplicateCode', 'boundaries'].filter(k => {
      const v = cfg[k];
      return v && v !== 'off' && v.enabled !== false && v.mode !== 'off';
    });
    return `  Auto-guardrails : autoUpgrade=${autoUp} (gen=${gen}) · autoTighten=${autoTi} · anti-slop=[${antiSlop.join(', ') || 'none'}]`;
  } catch {
    return null;
  }
}

function printRepoStatus(root, repo, stats) {
  if (!repo.enabled) {
    console.log(`[code-ratchet] Repo status: disabled (no ${CONFIG_NAME})`);
    return;
  }
  console.log(`[code-ratchet] Repo status: ${repo.ok ? 'PASS' : `FAIL (${repo.errors.length})`} (${repo.summary})`);
  const autoLine = formatAutoFeaturesLine(root);
  if (autoLine) console.log(autoLine);
  for (const line of formatRepoStatsLines(stats)) console.log(line);
}

async function emitStatusJson(repo, flags, stats, debt) {
  const { measurement: _omittedMeasurement, ...publicRepo } = repo;
  const base = { ...publicRepo, stats, ...(debt ? { debt } : {}) };
  const payload = flags['repo-only']
    ? base
    : { ...base, harnesses: (await import('../src/installer.mjs')).detectInstalledHarnesses() };
  const extra = { enabled: publicRepo.enabled, summary: publicRepo.summary, ...(debt ? { debtTotal: debt.totalItems } : {}) };
  return emitJsonOrOut(flags, payload, extra);
}

async function handleStatus(positional, flags) {
  if (flags.all) {
    const fleet = collectFleetDiagnostics({
      skipExtraChecks: flags['skip-extra'] !== false,
      fresh: Boolean(flags.fresh),
    });
    const extra = { repoCount: fleet.repoCount, failCount: fleet.failCount, anomalyCount: fleet.anomalyCount };
    if (emitJsonOrOut(flags, fleet, extra)) return;
    for (const line of formatFleetDiagnosticsReport(fleet)) console.log(line);
    return;
  }
  const root = path.resolve(positional[1] ?? process.cwd());
  const skipExtraChecks = Boolean(flags['skip-extra']);
  const hasConfig = fs.existsSync(path.join(root, CONFIG_NAME));
  if (hasConfig) registerKnownRepo(root);
  const stats = hasConfig ? readRepoStats(root) : null;
  const needRepoCheck = Boolean(flags.json || flags.out || positional[1] || flags['repo-only'] || hasConfig || flags.debt);
  const repo = needRepoCheck
    ? runCheck(root, { skipExtraChecks, readOnly: true, includeMeasurement: Boolean(flags.debt) })
    : null;
  const debt = flags.debt ? analyzeDebt(root, repo?.measurement ? { measurement: repo.measurement } : {}) : null;
  if ((flags.json || flags.out) && (await emitStatusJson(repo, flags, stats, debt))) return;

  if (positional[1] || flags['repo-only'] || hasConfig) {
    printRepoStatus(root, repo, stats);
    printDebtLines(debt, flags);
    if (flags['repo-only']) return;
  } else {
    printDebtLines(debt, flags);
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
    installAllHarnesses,
    installCopilotRepoHook,
    installGitHook,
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
      const res = installGitHook(repo, { link: linkOpt });
      console.log(`[code-ratchet] Installed Git pre-commit & commit-msg hooks -> ${res.path}`);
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
    p => !GLOBAL_HARNESSES.includes(p) && p !== 'uninstall' && p !== 'copilot' && p !== 't3code' && p !== 'git-hook'
  );
  const repo = path.resolve(repoArg ?? process.cwd());
  const list = resolveUninstallTargets(positional, flags, GLOBAL_HARNESSES);
  if (flags['git-hook'] || positional.includes('git-hook')) {
    const res = uninstallGitHook(repo);
    if (res.removed) console.log(`[code-ratchet] Removed Git pre-commit & commit-msg hooks (${res.path})`);
  }
  if (flags.copilot || positional.includes('copilot')) {
    const res = uninstallCopilotRepoHook(repo);
    if (res.removed) console.log(`[code-ratchet] Removed Copilot Stop hook (${res.path})`);
  }
  for (const target of list) {
    const res = uninstallHarness(target);
    if (res.removed) console.log(`[code-ratchet] Uninstalled ${res.target} hook (${res.path})`);
  }
}

function resolveCommandAndDir(positional, flags) {
  const first = positional[0];
  if (!first) return { cmd: flags.help ? 'help' : 'check', dirArg: undefined };
  if (Object.prototype.hasOwnProperty.call(COMMAND_FLAGS, first)) {
    return { cmd: first, dirArg: positional[1] };
  }
  if (first.startsWith('.') || first.startsWith('/') || fs.existsSync(first)) {
    return { cmd: 'check', dirArg: first };
  }
  return { cmd: first, dirArg: positional[1] };
}

async function handleHookCommand(flags) {
  const harnessArg = typeof flags.harness === 'string' ? flags.harness : undefined;
  if (flags.event === 'pre-edit') {
    const { runPreEditCliFast } = await import('../src/pre-edit.mjs');
    runPreEditCliFast(harnessArg);
    return;
  }
  const { runHookCliFast } = await import('../src/hook-cli.mjs');
  await runHookCliFast(harnessArg);
}

function extractArgFlag(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return undefined;
}

function emitHookFailOpenAllow(argv, flags) {
  const rawHarness = typeof flags.harness === 'string' ? flags.harness : extractArgFlag(argv, 'harness');
  const norm = rawHarness ? String(rawHarness).trim().toLowerCase() : 'antigravity';
  const harness = HARNESS_NAMES.includes(norm) ? norm : 'antigravity';
  const event = typeof flags.event === 'string' ? flags.event : extractArgFlag(argv, 'event');
  if (event === 'pre-edit') {
    if (harness === 'antigravity' || harness === 'opencode') process.stdout.write('{"decision":"allow"}\n');
    return;
  }
  if (harness === 'cline') process.stdout.write('{"cancel":false}\n');
  else if (harness === 'antigravity' || harness === 'opencode' || harness === 'cursor') process.stdout.write('{}\n');
}

export async function main(argv = process.argv.slice(2)) {
  let positional = [];
  let flags = {};
  let resolvedCmd;
  try {
    ({ positional, flags } = parseArgs(argv));
    const { cmd, dirArg } = resolveCommandAndDir(positional, flags);
    resolvedCmd = cmd;

    if (cmd === 'help' || flags.help) {
      printHelp();
      return;
    }
    validateCommandArgs(cmd, flags);

    if (cmd === 'hook') return await handleHookCommand(flags);
    if (cmd === 'status') return await handleStatus(positional, flags);
    if (cmd === 'install' || cmd === 'uninstall') return await handleInstallUninstall(cmd, positional, flags);

    const root = path.resolve(dirArg ?? process.cwd());
    if (cmd === 'audit') return handleAudit(root, flags);
    if (cmd === 'commit-plan') return handleCommitPlan(root, flags);
    if (cmd === 'commit-gate') return handleCommitGate(positional, flags);
    if (cmd === 'init') return handleInit(root, flags);
    if (cmd === 'approve') return handleApprove(root, flags);
    if (cmd === 'check') return handleCheck(root, flags);

    throw makeContractError('INVALID_ARGUMENT', `Unknown command: ${cmd}`);
  } catch (err) {
    const isHookCmd = resolvedCmd === 'hook' || positional[0] === 'hook' || argv[0] === 'hook' || flags.event === 'pre-edit';
    if (isHookCmd) {
      emitHookFailOpenAllow(argv, flags);
      console.error(`[code-ratchet] hook skipped (fail-open): ${err?.message ?? err}`);
      return;
    }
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
