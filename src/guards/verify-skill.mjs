import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveGitDir } from '../env-paths.mjs';

const VERIFY_SKILL_ROOTS = [
  '.agents/skills',
  '.claude/skills',
  '.cursor/skills',
  '.pi/skills',
  'skills',
];

const DEFAULT_STALE_COMMIT_THRESHOLD = 3;
const GIT_TIMEOUT_MS = 1500;
const MAX_SKILL_DOC_BYTES = 256 * 1024;

const APP_SCRIPT_NAMES = new Set(['dev', 'start', 'serve', 'preview', 'tauri', 'electron', 'web', 'app']);
const APP_DEP_NAMES = new Set([
  'next', 'nuxt', 'vite', '@sveltejs/kit', 'astro', 'react-scripts', 'remix', '@remix-run/node',
  'electron', '@tauri-apps/api', '@tauri-apps/cli',
  'express', 'fastify', 'koa', 'hono', '@nestjs/core', 'elysia',
  'commander', 'yargs', 'cac', 'oclif', 'ink', 'citty',
]);
const ENTRYPOINT_DIR_CANDIDATES = [
  'bin', 'cmd', 'app', 'apps', 'pages', 'routes', 'api', 'server', 'backend', 'cli',
  'src/pages', 'src/routes', 'src/app', 'src/commands', 'src/cli', 'src/api',
  'src/endpoints', 'src/handlers', 'src/views', 'src/screens', 'src-tauri/src',
];
const ENTRYPOINT_FILE_CANDIDATES = [
  'index.html', 'main.go', 'manage.py', 'app.py', 'main.py',
  'src/main.rs', 'src/main.ts', 'src/main.tsx', 'src/main.js', 'src/main.mjs',
  'src/App.tsx', 'src/App.jsx', 'src/App.vue', 'src/App.svelte',
];
const ENTRYPOINT_PATH_RE =
  /(?:^|\/)(?:bin|cmd|pages?|routes?|commands?|cli|endpoints?|handlers?|views?|screens?)\/|(?:^|\/)(?:main\.(?:go|rs|py|ts|tsx|js|mjs)|app\.(?:py|tsx|jsx|vue|svelte)|manage\.py|index\.html)$/i;
const TEST_OR_DOC_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|spec|docs?|assets?|\.agents|\.claude|\.cursor|\.pi|skills)\/|(?:\.test|\.spec|_test)\.[^/]+$|\.(?:md|mdx|txt|png|jpe?g|svg|webp|ico|lock|json|yaml|yml|toml)$/i;
const MD_LINK_RE = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HTML_COMMENT_OR_INLINE_CODE_RE = /<!--[\s\S]*?-->|(`+)([^`\n]+?)\1/g;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function toPosix(p) {
  return String(p ?? '').split(path.sep).join('/');
}

function readTextSafe(absPath) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_SKILL_DOC_BYTES) return null;
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(absPath) {
  const raw = readTextSafe(absPath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hasAnySourceFileInDir(absDir) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (ent.isFile() && !/\.(?:md|txt|json|lock)$/i.test(ent.name)) return true;
    if (ent.isDirectory() && hasAnySourceFileInDir(path.join(absDir, ent.name))) return true;
  }
  return false;
}

function hasPackageBin(pkg) {
  if (!pkg || !pkg.bin) return false;
  if (typeof pkg.bin === 'string') return pkg.bin.trim().length > 0;
  if (typeof pkg.bin === 'object') return Object.keys(pkg.bin).length > 0;
  return false;
}

function collectPackageSurfaces(pkg, surfaces) {
  if (!pkg || typeof pkg !== 'object') return;
  if (hasPackageBin(pkg)) surfaces.add('cli');
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
  for (const name of scripts) {
    if (APP_SCRIPT_NAMES.has(name.toLowerCase())) {
      surfaces.add(name.toLowerCase() === 'tauri' || name.toLowerCase() === 'electron' ? 'desktop' : 'app');
    }
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const dep of Object.keys(deps)) {
    if (!APP_DEP_NAMES.has(dep)) continue;
    if (dep === 'electron' || dep.startsWith('@tauri-apps/')) surfaces.add('desktop');
    else if (dep === 'commander' || dep === 'yargs' || dep === 'cac' || dep === 'oclif' || dep === 'ink' || dep === 'citty') {
      surfaces.add('cli');
    } else if (dep === 'express' || dep === 'fastify' || dep === 'koa' || dep === 'hono' || dep === '@nestjs/core' || dep === 'elysia') {
      surfaces.add('api');
    } else {
      surfaces.add('web');
    }
  }
}

function collectNonJsSurfaces(root, surfaces) {
  if (fs.existsSync(path.join(root, 'src-tauri', 'Cargo.toml')) || fs.existsSync(path.join(root, 'src-tauri', 'src', 'lib.rs'))) {
    surfaces.add('desktop-tauri');
  }
  const cargo = readTextSafe(path.join(root, 'Cargo.toml'));
  if ((cargo && /\[\[bin\]\]/.test(cargo)) || fs.existsSync(path.join(root, 'src', 'main.rs'))) {
    surfaces.add('rust-bin');
  }
  if (fs.existsSync(path.join(root, 'go.mod')) && (fs.existsSync(path.join(root, 'cmd')) || fs.existsSync(path.join(root, 'main.go')))) {
    surfaces.add('go-bin');
  }
  const pyproject = readTextSafe(path.join(root, 'pyproject.toml'));
  if (pyproject) {
    if (/\[(?:project|tool\.poetry)\.scripts\]/.test(pyproject)) surfaces.add('python-cli');
    if (/\b(?:fastapi|flask|django|uvicorn|streamlit|gradio|typer|click)\b/i.test(pyproject)) surfaces.add('python-app');
  }
  if (fs.existsSync(path.join(root, 'manage.py'))) surfaces.add('python-app');
  const binDir = path.join(root, 'bin');
  if (fs.existsSync(binDir) && hasAnySourceFileInDir(binDir)) surfaces.add('cli');
}

function collectEntrypointTargets(root) {
  const dirs = [];
  for (const rel of ENTRYPOINT_DIR_CANDIDATES) {
    const abs = path.join(root, rel);
    try {
      if (fs.statSync(abs).isDirectory()) dirs.push(rel);
    } catch {
      /* ignore */
    }
  }
  const files = [];
  for (const rel of ENTRYPOINT_FILE_CANDIDATES) {
    const abs = path.join(root, rel);
    try {
      if (fs.statSync(abs).isFile()) files.push(rel);
    } catch {
      /* ignore */
    }
  }
  return { entrypointDirs: dirs, entrypointFiles: files };
}

function detectRunnableSurface(root) {
  const surfaces = new Set();
  collectPackageSurfaces(readJsonSafe(path.join(root, 'package.json')), surfaces);
  collectNonJsSurfaces(root, surfaces);
  const { entrypointDirs, entrypointFiles } = collectEntrypointTargets(root);
  const sorted = [...surfaces].sort();
  return {
    runnable: sorted.length > 0,
    surfaces: sorted,
    entrypointDirs,
    entrypointFiles,
  };
}

function discoverVerifySkills(root) {
  const found = [];
  const seen = new Set();
  for (const baseRel of VERIFY_SKILL_ROOTS) {
    const baseAbs = path.join(root, baseRel);
    let entries;
    try {
      entries = fs.readdirSync(baseAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('verify-')) continue;
      const dirRel = toPosix(path.join(baseRel, ent.name));
      const skillFileRel = `${dirRel}/SKILL.md`;
      if (seen.has(dirRel)) continue;
      if (!fs.existsSync(path.join(root, skillFileRel))) continue;
      seen.add(dirRel);
      found.push({ dir: dirRel, skillFile: skillFileRel, name: ent.name });
    }
  }
  return found.sort((a, b) => a.dir.localeCompare(b.dir));
}

function hasValidSkillFrontmatter(content) {
  if (typeof content !== 'string') return false;
  const m = content.match(FRONTMATTER_RE);
  if (!m) return false;
  const body = m[1];
  return /^\s*name\s*:\s*\S+/m.test(body) && /^\s*description\s*:\s*\S+/m.test(body);
}

function stripMarkdownNonLinkZones(content) {
  const lines = String(content ?? '').split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(FENCE_RE);
    if (m) {
      if (!fence) {
        fence = { ch: m[1][0], len: m[1].length };
        lines[i] = '';
        continue;
      }
      if (m[1][0] === fence.ch && m[1].length >= fence.len && /^\s*$/.test(line.slice(m[0].length))) {
        fence = null;
        lines[i] = '';
        continue;
      }
    }
    if (fence) lines[i] = '';
  }
  return lines.join('\n').replace(HTML_COMMENT_OR_INLINE_CODE_RE, ' ');
}

function extractRelativeMdLinks(content) {
  const links = [];
  const cleaned = stripMarkdownNonLinkZones(content);
  MD_LINK_RE.lastIndex = 0;
  for (const m of cleaned.matchAll(MD_LINK_RE)) {
    const trimmed = String(m[1] ?? '').trim();
    let raw = '';
    if (trimmed.startsWith('<')) {
      const closeIdx = trimmed.indexOf('>');
      if (closeIdx === -1) continue;
      raw = trimmed.slice(1, closeIdx).trim();
    } else {
      raw = trimmed.split(/\s+/)[0] ?? '';
    }
    if (!raw || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    const clean = raw.split('#')[0].split('?')[0];
    if (!clean) continue;
    links.push(clean);
  }
  return links;
}

function auditVerifySkillIndex(root, skillDirRel, skillFileRel) {
  const skillText = readTextSafe(path.join(root, skillFileRel));
  const missingFrontmatter = !hasValidSkillFrontmatter(skillText);
  const featuresDirRel = `${skillDirRel}/features`;
  const featuresDirAbs = path.join(root, featuresDirRel);
  const indexIssues = { missingReadme: false, deadLinks: [], unindexedFiles: [] };

  let entries;
  try {
    entries = fs.readdirSync(featuresDirAbs, { withFileTypes: true });
  } catch {
    return { missingFrontmatter, featuresCount: 0, indexIssues };
  }

  const featureFiles = entries
    .filter(ent => ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md')
    .map(ent => ent.name)
    .sort();
  const readmeEntry = entries.find(ent => ent.isFile() && ent.name.toLowerCase() === 'readme.md');
  if (!readmeEntry) {
    if (featureFiles.length > 0) indexIssues.missingReadme = true;
    return { missingFrontmatter, featuresCount: featureFiles.length, indexIssues };
  }

  const readmeAbs = path.join(featuresDirAbs, readmeEntry.name);
  const readmeText = readTextSafe(readmeAbs) ?? '';
  const linkedFeatureNames = new Set();
  const deadLinks = new Set();

  for (const link of extractRelativeMdLinks(readmeText)) {
    const resolved = path.resolve(featuresDirAbs, link);
    const relFromRoot = toPosix(path.relative(root, resolved));
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) continue;
    if (!fs.existsSync(resolved)) {
      deadLinks.add(link);
      continue;
    }
    const relFromFeatures = toPosix(path.relative(featuresDirAbs, resolved));
    if (!relFromFeatures.includes('/') && relFromFeatures.toLowerCase().endsWith('.md')) {
      linkedFeatureNames.add(relFromFeatures);
    }
  }

  indexIssues.deadLinks = [...deadLinks].sort();
  indexIssues.unindexedFiles = featureFiles.filter(f => !linkedFeatureNames.has(f));
  return { missingFrontmatter, featuresCount: featureFiles.length, indexIssues };
}

function runGitSafe(root, args, timeoutMs = GIT_TIMEOUT_MS) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function isEntrypointPath(relPath, surface = null) {
  const norm = toPosix(relPath).replace(/^\.\//, '');
  if (!norm || TEST_OR_DOC_PATH_RE.test(norm)) return false;
  if (ENTRYPOINT_PATH_RE.test(norm)) return true;
  if (surface) {
    for (const dir of surface.entrypointDirs ?? []) {
      if (norm === dir || norm.startsWith(`${dir}/`)) return true;
    }
    for (const file of surface.entrypointFiles ?? []) {
      if (norm === file) return true;
    }
  }
  return false;
}

function hasEnclosingGitDir(root) {
  let dir = path.resolve(root);
  while (true) {
    if (resolveGitDir(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function countEntrypointCommits(commitLogOut, skillDirRel, surface) {
  if (!commitLogOut) return 0;
  let count = 0;
  let inCommit = false;
  let matchedEntrypoint = false;
  const commitPrefix = '__COMMIT__';
  for (const rawLine of commitLogOut.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(commitPrefix)) {
      if (inCommit && matchedEntrypoint) count++;
      inCommit = true;
      matchedEntrypoint = false;
      continue;
    }
    if (!inCommit || matchedEntrypoint) continue;
    const rel = toPosix(line);
    if (!rel.startsWith(`${skillDirRel}/`) && isEntrypointPath(rel, surface)) {
      matchedEntrypoint = true;
    }
  }
  if (inCommit && matchedEntrypoint) count++;
  return count;
}

function measureVerifySkillStaleness(root, skillDirRel, surface, options = {}) {
  const threshold = Number.isInteger(options.staleCommitThreshold) && options.staleCommitThreshold >= 1
    ? options.staleCommitThreshold
    : DEFAULT_STALE_COMMIT_THRESHOLD;
  if (!hasEnclosingGitDir(root)) {
    return { gitAvailable: false, committed: false, lastCommit: null, newEntrypointFiles: [], entrypointCommits: 0, stale: false };
  }
  const lastLog = runGitSafe(root, ['log', '-n', '1', '--format=%H', '--', skillDirRel]);
  if (lastLog === null) {
    return { gitAvailable: false, committed: false, lastCommit: null, newEntrypointFiles: [], entrypointCommits: 0, stale: false };
  }
  const lastCommit = lastLog.trim();
  if (!lastCommit) {
    return { gitAvailable: true, committed: false, lastCommit: null, newEntrypointFiles: [], entrypointCommits: 0, stale: false };
  }

  const diffOut = runGitSafe(root, ['diff', '--name-only', '--relative', '--diff-filter=A', `${lastCommit}..HEAD`]);
  const newEntrypointFiles = (diffOut ?? '')
    .split('\n')
    .map(l => toPosix(l.trim()))
    .filter(f => f && !f.startsWith(`${skillDirRel}/`) && isEntrypointPath(f, surface))
    .sort();

  const targets = [...new Set([...(surface.entrypointDirs ?? []), ...(surface.entrypointFiles ?? [])])];
  let entrypointCommits = 0;
  if (targets.length > 0) {
    const scanCap = String(Math.max(threshold * 10, 50));
    const commitOut = runGitSafe(
      root,
      ['log', '--format=__COMMIT__%H', '--name-only', '--relative', '-n', scanCap, `${lastCommit}..HEAD`, '--', ...targets]
    );
    if (commitOut !== null) {
      entrypointCommits = countEntrypointCommits(commitOut, skillDirRel, surface);
    }
  }

  const stale = newEntrypointFiles.length > 0 || entrypointCommits >= threshold;
  return {
    gitAvailable: true,
    committed: true,
    lastCommit: lastCommit.slice(0, 7),
    newEntrypointFiles,
    entrypointCommits,
    stale,
  };
}

function summarizeIndexIssues(skill) {
  const parts = [];
  if (skill.missingFrontmatter) parts.push('SKILL.md missing YAML frontmatter (name/description)');
  if (skill.indexIssues.missingReadme) parts.push('features/README.md missing');
  if (skill.indexIssues.deadLinks.length > 0) {
    parts.push(`dead feature link(s): ${skill.indexIssues.deadLinks.slice(0, 3).join(', ')}`);
  }
  if (skill.indexIssues.unindexedFiles.length > 0) {
    parts.push(`unindexed feature file(s): ${skill.indexIssues.unindexedFiles.slice(0, 3).join(', ')}`);
  }
  return parts;
}

function summarizeStaleness(skill) {
  const parts = [];
  const added = skill.staleness.newEntrypointFiles ?? [];
  if (added.length > 0) {
    const preview = added.slice(0, 3).join(', ');
    const more = added.length > 3 ? ` +${added.length - 3}` : '';
    parts.push(`${added.length} new entrypoint file(s) (${preview}${more})`);
  }
  if ((skill.staleness.entrypointCommits ?? 0) > 0) {
    parts.push(`${skill.staleness.entrypointCommits} entrypoint commit(s)`);
  }
  return parts.join(' & ');
}

function resolveVerifySkillConfig(raw) {
  if (raw === false || raw === 'off') return { mode: 'off', staleCommitThreshold: DEFAULT_STALE_COMMIT_THRESHOLD };
  if (raw && typeof raw === 'object') {
    const mode = raw.mode === 'off' || raw.enabled === false ? 'off' : 'warn';
    const staleCommitThreshold = Number.isInteger(raw.staleCommitThreshold) && raw.staleCommitThreshold >= 1
      ? raw.staleCommitThreshold
      : DEFAULT_STALE_COMMIT_THRESHOLD;
    return { mode, staleCommitThreshold };
  }
  return { mode: 'warn', staleCommitThreshold: DEFAULT_STALE_COMMIT_THRESHOLD };
}

export function analyzeVerifySkillHealth(root, options = {}) {
  const cfg = resolveVerifySkillConfig(options.config?.verifySkill ?? options.verifySkill);
  if (cfg.mode === 'off') {
    return {
      status: 'not-applicable',
      runnable: false,
      surfaces: [],
      skills: [],
      issues: [],
      recommendedAction: null,
    };
  }
  const surface = detectRunnableSurface(root);
  const discovered = discoverVerifySkills(root);
  if (discovered.length === 0) {
    if (!surface.runnable) {
      return {
        status: 'not-applicable',
        runnable: false,
        surfaces: [],
        skills: [],
        issues: [],
        recommendedAction: null,
      };
    }
    return {
      status: 'missing',
      runnable: true,
      surfaces: surface.surfaces,
      skills: [],
      issues: [`Runnable surface (${surface.surfaces.join(', ')}) has no project-local verify-<app> E2E skill`],
      recommendedAction: 'create',
    };
  }

  const skills = discovered.map(item => {
    const idx = auditVerifySkillIndex(root, item.dir, item.skillFile);
    const staleness = options.skipGit
      ? { gitAvailable: false, committed: false, lastCommit: null, newEntrypointFiles: [], entrypointCommits: 0, stale: false }
      : measureVerifySkillStaleness(root, item.dir, surface, { staleCommitThreshold: cfg.staleCommitThreshold });
    return { ...item, ...idx, staleness };
  });

  const indexDriftIssues = [];
  const staleIssues = [];
  for (const skill of skills) {
    const idxParts = summarizeIndexIssues(skill);
    if (idxParts.length > 0) indexDriftIssues.push(`${skill.dir}: ${idxParts.join('; ')}`);
    if (skill.staleness.stale) {
      const staleSummary = summarizeStaleness(skill);
      staleIssues.push(`${skill.dir}: ${staleSummary} since last update (${skill.staleness.lastCommit})`);
    }
  }

  if (indexDriftIssues.length > 0) {
    return {
      status: 'index-drift',
      runnable: surface.runnable,
      surfaces: surface.surfaces,
      skills,
      issues: [...indexDriftIssues, ...staleIssues],
      recommendedAction: 'maintain',
    };
  }
  if (staleIssues.length > 0) {
    return {
      status: 'stale',
      runnable: surface.runnable,
      surfaces: surface.surfaces,
      skills,
      issues: staleIssues,
      recommendedAction: 'maintain',
    };
  }
  return {
    status: 'ok',
    runnable: surface.runnable,
    surfaces: surface.surfaces,
    skills,
    issues: [],
    recommendedAction: null,
  };
}

export function formatVerifySkillLines(health) {
  if (!health || health.status === 'ok' || health.status === 'not-applicable') return [];
  if (health.status === 'missing') {
    return [
      `  [verify-skill:missing] Runnable surface (${health.surfaces.join(', ')}) has no verify-<app> E2E skill — ` +
      'run /ratchet to generate & prove one ($HOME/.code-ratchet/runtime/skills/ratchet/verify-playbook.md or bundled skills/ratchet/verify-playbook.md Mode A)',
    ];
  }
  const tag = health.status === 'index-drift' ? 'verify-skill:index' : 'verify-skill:stale';
  const summary = health.issues.slice(0, 2).join(' | ');
  const more = health.issues.length > 2 ? ` (+${health.issues.length - 2} more)` : '';
  return [
    `  [${tag}] ${summary}${more} — run /ratchet to reconcile & live-verify (Mode B, commit separately)`,
  ];
}

export function collectVerifySkillReminder(root, stagedEntriesOrSet, config = {}, options = {}) {
  const cfg = resolveVerifySkillConfig(config?.verifySkill);
  if (cfg.mode === 'off') return null;

  const entries = [];
  if (stagedEntriesOrSet instanceof Set) {
    for (const file of stagedEntriesOrSet) entries.push({ file: toPosix(file), status: 'M' });
  } else if (Array.isArray(stagedEntriesOrSet)) {
    for (const item of stagedEntriesOrSet) {
      if (typeof item === 'string') entries.push({ file: toPosix(item), status: 'M' });
      else if (item?.file) entries.push({ file: toPosix(item.file), status: String(item.status ?? 'M') });
    }
  }
  if (entries.length === 0) return null;

  const skills = discoverVerifySkills(root);
  if (skills.length === 0) return null;

  const touchesVerifySkill = entries.some(e => skills.some(s => e.file === s.dir || e.file.startsWith(`${s.dir}/`)));
  const surface = detectRunnableSurface(root);

  if (touchesVerifySkill) {
    const health = analyzeVerifySkillHealth(root, { config, skipGit: true });
    if (health.status !== 'index-drift') return null;
    const targetDir = health.skills.find(s => summarizeIndexIssues(s).length > 0)?.dir ?? skills[0].dir;
    return {
      kind: 'verify-skill',
      status: 'index-drift',
      skillDir: targetDir,
      message:
        `[code-ratchet] [verify-skill:index] ${health.issues.slice(0, 2).join(' | ')} — ` +
        'reconcile features/README.md and SKILL.md frontmatter (Mode B).',
    };
  }

  const touchedEntrypoints = entries.filter(e => isEntrypointPath(e.file, surface));
  if (touchedEntrypoints.length === 0) return null;

  const stagedAddedEntrypoints = touchedEntrypoints
    .filter(e => e.status.toUpperCase().startsWith('A'))
    .map(e => e.file)
    .sort();
  const health = analyzeVerifySkillHealth(root, { config, ...options });
  if (health.status === 'index-drift') {
    const targetDir = health.skills.find(s => summarizeIndexIssues(s).length > 0)?.dir ?? skills[0].dir;
    return {
      kind: 'verify-skill',
      status: 'index-drift',
      skillDir: targetDir,
      message:
        `[code-ratchet] [verify-skill:index] ${health.issues.slice(0, 2).join(' | ')} — ` +
        'run /ratchet Mode B maintenance in a separate commit after this task.',
    };
  }

  const staleSkill = health.skills.find(s => s.staleness.stale);
  if (staleSkill || stagedAddedEntrypoints.length > 0) {
    const targetDir = staleSkill?.dir ?? skills[0].dir;
    const reasonParts = [];
    if (stagedAddedEntrypoints.length > 0) {
      const preview = stagedAddedEntrypoints.slice(0, 3).join(', ');
      reasonParts.push(`staged new entrypoint(s): ${preview}`);
    }
    if (staleSkill) {
      const s = summarizeStaleness(staleSkill);
      if (s) reasonParts.push(`${s} since last verify-skill update (${staleSkill.staleness.lastCommit})`);
    }
    return {
      kind: 'verify-skill',
      status: 'stale',
      skillDir: targetDir,
      message:
        `[code-ratchet] [verify-skill:stale] ${targetDir} may be outdated (${reasonParts.join('; ')}) — ` +
        'consider running /ratchet Mode B maintenance in a separate commit after this task.',
    };
  }

  return null;
}
