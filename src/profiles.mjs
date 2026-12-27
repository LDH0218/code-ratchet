import fs from 'node:fs';
import path from 'node:path';
import { suggestBoundariesForProject } from './arch/boundaries.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './guards/doc-sync.mjs';
import { DEFAULT_MAX_PARAMS, DEFAULT_MAX_PROPS } from './guards/fragmentation.mjs';
import { DEFAULT_MIN_ENV_FILES, DEFAULT_MIN_LITERAL_FILES } from './guards/hardcoding.mjs';
import {
  buildSystemsPatterns, LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN,
} from './languages/builtin-systems.mjs';
import { buildWebPatterns } from './languages/builtin-web.mjs';
import {
  detectProjectLanguages, getDefaultTestPathExcludes, getLanguageByExt, getLanguageById,
  getLogicExts, getMarkupExts, getStylesheetExts,
} from './languages/registry.mjs';
import { hasRootTsCheckJs, JS_ESM_UNCHECKED_EXTS } from './guards/no-undef.mjs';
import {
  DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES, DEFAULT_TIER_MAX_LINES,
  isTestFilePath, JS_TS_EXTS, TS_DECL_EXCLUDES, TS_ONLY_EXTS,
} from './rules.mjs';

export { LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN };

export const DEFAULT_COMMIT_MAX_FILES = 15;
export const DEFAULT_COMMIT_MAX_LINES = 1000;

const COMMIT_LAYER_RULES = [
  ['platform', 'src/platform', 'infra'],
  ['core', 'src/core', 'shared'],
  ['shared', 'src/shared', 'shared'],
  ['shared', 'src/projects/shared', 'shared'],
  ['contracts', 'src/contracts', 'shared'],
  ['contracts', 'contracts', 'shared'],
  ['schemas', 'src/schemas', 'shared'],
  ['types', 'src/types', 'shared'],
  ['admin', 'src/admin', 'infra'],
  ['admin-web', 'admin-web', 'ui'],
  ['web', 'web', 'ui'],
  ['frontend', 'frontend', 'ui'],
  ['ui', 'app', 'ui'],
  ['ui', 'components', 'ui'],
  ['ui', 'styles', 'ui'],
  ['lib', 'lib', 'business'],
  ['tauri', 'src-tauri', 'infra'],
  ['ops', 'ops', 'infra'],
  ['scripts', 'scripts', 'infra'],
];
const SHARED_CONTRACT_DIRS = new Set(['shared', 'contracts', 'schemas', 'types']);

const COMMIT_SUBPROJECT_PARENTS = [
  ['src/projects', 'business'],
  ['packages', 'business'],
  ['apps', 'business'],
  ['crates', 'business'],
  ['services', 'business'],
  ['extensions', 'extension'],
];

const STACK_TAG_SKIP_IDS = new Set(['css', 'html', 'yaml-toml']);
const RUST_TEST_STOP = '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)';
const CANDIDATE_ROOT_DIRS = [
  'src', 'src-tauri/src', 'crates', 'internal', 'cmd', 'pkg', 'app', 'apps',
  'backend', 'server', 'services', 'lib', 'packages',
];
const TEST_SCAN_DIRS = ['tests', 'Tests', 'test', '__tests__', 'e2e'];
const UNIVERSAL_TEST_EXCLUDES = ['.test.', '.spec.', '/tests/', '/Tests/', '/__tests__/'];
const UNIVERSAL_GEN_EXCLUDES = ['.gen.', '.pb.', '_generated.', '/generated*/', '/migrations/'];
const LANG_SIZE_EXCLUDES = {
  typescript: [
    'dto.ts', 'dto.mts', 'dto.cts', 'contracts.ts', 'contracts.mts', 'contracts.cts',
    'schema.ts', 'schema.mts', 'schema.cts', 'types.ts', 'types.mts', 'types.cts',
    ...TS_DECL_EXCLUDES,
  ],
  rust: ['_tests.rs', 'tests.rs', '_test.rs', 'dto.rs', 'schema.rs'],
  go: ['_test.go', 'dto.go'],
  python: ['_test.py', '/test_', 'dto.py'],
  'c-cpp': ['_test.c', '_test.cc', '_test.cpp', '_test.cxx'],
};

function hasAnyExt(files, exts) {
  const set = new Set(exts);
  return files.some(f => set.has(path.extname(f).toLowerCase()));
}

function readPackageJsonSafe(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    throw makeContractError('VALIDATION_ERROR', `Invalid JSON in package.json: ${err.message}`);
  }
}

function filterTierMap(tiers, extSet) {
  const out = {};
  for (const [ext, cap] of Object.entries(tiers)) {
    if (extSet.has(ext)) out[ext] = cap;
  }
  return out;
}

function resolveScopedLists(activeLangIds, testOnlyLangIds, defaultSourceExts, defaultSizeExcludes) {
  const allScopedLangIds = new Set([...activeLangIds, ...testOnlyLangIds]);
  if (allScopedLangIds.size === 0) {
    return {
      isFallback: true,
      extensions: [...defaultSourceExts],
      tierMaxLines: structuredClone(DEFAULT_TIER_MAX_LINES),
      tierMaxFnLines: structuredClone(DEFAULT_TIER_MAX_FN_LINES),
      tierMaxComplexity: structuredClone(DEFAULT_TIER_MAX_COMPLEXITY),
      sizeExcludes: [...defaultSizeExcludes],
      logicExts: getLogicExts(),
      longLineExcludes: [...new Set(['tests/', ...getDefaultTestPathExcludes(), ...TS_DECL_EXCLUDES, '.gen.'])],
    };
  }
  const extensions = defaultSourceExts.filter(ext => allScopedLangIds.has(getLanguageByExt(ext)?.id));
  const prodExtSet = new Set(defaultSourceExts.filter(ext => activeLangIds.has(getLanguageByExt(ext)?.id)));
  const extSet = new Set(extensions);
  const langExcludes = [];
  const longLineLangExcludes = [];
  for (const id of allScopedLangIds) {
    if (LANG_SIZE_EXCLUDES[id]) langExcludes.push(...LANG_SIZE_EXCLUDES[id]);
    const lang = getLanguageById(id);
    if (lang?.testPathExcludes?.length) longLineLangExcludes.push(...lang.testPathExcludes);
  }
  if (allScopedLangIds.has('typescript')) longLineLangExcludes.push(...TS_DECL_EXCLUDES);
  return {
    isFallback: false,
    extensions,
    tierMaxLines: filterTierMap(DEFAULT_TIER_MAX_LINES, prodExtSet.size > 0 ? prodExtSet : extSet),
    tierMaxFnLines: filterTierMap(DEFAULT_TIER_MAX_FN_LINES, prodExtSet.size > 0 ? prodExtSet : extSet),
    tierMaxComplexity: filterTierMap(DEFAULT_TIER_MAX_COMPLEXITY, prodExtSet.size > 0 ? prodExtSet : extSet),
    sizeExcludes: [...new Set([...UNIVERSAL_TEST_EXCLUDES, ...langExcludes, ...UNIVERSAL_GEN_EXCLUDES])],
    logicExts: getLogicExts().filter(ext => (prodExtSet.size > 0 ? prodExtSet : extSet).has(ext)),
    longLineExcludes: [...new Set(['tests/', ...longLineLangExcludes, ...UNIVERSAL_TEST_EXCLUDES, '.gen.'])],
  };
}

function buildLongLinePattern(effectiveSizeRoots, maxLineChars, scoped, includeRustStop) {
  if (scoped.logicExts.length === 0) return null;
  return {
    id: 'long-line',
    description: `Disallow overly long lines (> ${maxLineChars} chars) in logic files (excludes JSX/TSX templates)`,
    roots: effectiveSizeRoots,
    extensions: scoped.logicExts,
    exclude: scoped.longLineExcludes,
    ...(includeRustStop ? { stopAtPattern: RUST_TEST_STOP } : {}),
    skipCommentLines: true,
    pattern: `^.{${maxLineChars + 1},}$`,
    budget: {},
  };
}

function detectStackContext(root, allFiles, nonExemptFiles, allDeps, markupExts) {
  const detectedLangs = detectProjectLanguages(root, nonExemptFiles, allDeps);
  const detectedIds = new Set(detectedLangs.map(l => l.id));

  const hasTailwind = Boolean(allDeps.tailwindcss || allDeps['@tailwindcss/vite'] || allDeps['@tailwindcss/postcss']);
  const hasTs = detectedIds.has('typescript') || hasAnyExt(allFiles, TS_ONLY_EXTS);
  const hasJsOrTs = hasTs || detectedIds.has('javascript') || hasAnyExt(allFiles, JS_TS_EXTS);
  const tauriLibPath = path.join(root, 'src-tauri', 'src', 'lib.rs');
  const hasTauri =
    fs.existsSync(tauriLibPath) && fs.readFileSync(tauriLibPath, 'utf8').includes('tauri::generate_handler!');
  const hasRust = detectedIds.has('rust') || hasTauri;
  const hasGo = detectedIds.has('go');
  const hasPython = detectedIds.has('python');
  const hasCCpp = detectedIds.has('c-cpp');
  const hasVue = detectedIds.has('vue') || hasAnyExt(allFiles, ['.vue']);
  const hasSvelte = detectedIds.has('svelte') || hasAnyExt(allFiles, ['.svelte']);
  const hasMarkup = hasAnyExt(allFiles, [...markupExts]);
  const hasCss = detectedIds.has('css') || hasAnyExt(allFiles, getStylesheetExts());

  const activeLangIds = new Set();
  if (hasJsOrTs) { activeLangIds.add('typescript'); activeLangIds.add('javascript'); }
  if (hasVue) activeLangIds.add('vue');
  if (hasSvelte) activeLangIds.add('svelte');
  if (hasCss) activeLangIds.add('css');
  if (hasRust) activeLangIds.add('rust');
  if (hasGo) activeLangIds.add('go');
  if (hasPython) activeLangIds.add('python');
  if (hasCCpp) activeLangIds.add('c-cpp');

  const tagSet = new Set();
  if (hasTailwind) tagSet.add('tailwind');
  if (hasTs) tagSet.add('typescript');
  if (hasMarkup) tagSet.add('frontend-markup');
  if (hasTauri) tagSet.add('tauri');
  if (hasRust) tagSet.add('rust');
  for (const lang of detectedLangs) {
    if (!STACK_TAG_SKIP_IDS.has(lang.id)) tagSet.add(lang.id);
  }

  return {
    stackTags: [...tagSet],
    activeLangIds,
    hasJsOrTs,
    hasSymbolGuardLang: hasJsOrTs || hasPython || hasRust || hasGo,
    hasMarkup,
    hasTauri,
    flags: {
      hasTailwind, hasCss, hasMarkup, hasTs, hasJsOrTs,
      hasRust, hasGo, hasPython, hasCCpp,
    },
  };
}

function collectTestOnlyLangIds(root, roots, walkSourceFiles, defaultSourceExts) {
  if (roots.includes('.')) return new Set();
  const extraTestRoots = TEST_SCAN_DIRS.filter(d => !roots.includes(d) && fs.existsSync(path.join(root, d)));
  if (extraTestRoots.length === 0) return new Set();
  const ids = new Set();
  for (const f of walkSourceFiles(root, extraTestRoots, defaultSourceExts)) {
    const lang = getLanguageByExt(path.extname(f));
    if (lang) ids.add(lang.id);
  }
  return ids;
}

function isExistingDir(root, rel) {
  try {
    return fs.statSync(path.join(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

function listChildDirs(root, relParent) {
  const full = path.join(root, relParent);
  if (!fs.existsSync(full)) return [];
  try {
    return fs.readdirSync(full, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => d.name)
      .sort();
  } catch {
    return [];
  }
}

function addModulePattern(modules, name, pattern, risk) {
  const cleanName = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleanName) return;
  if (!modules[cleanName]) modules[cleanName] = { paths: [], risk };
  if (!modules[cleanName].paths.includes(pattern)) {
    modules[cleanName].paths.push(pattern);
  }
}

/**
 * Infer default atomic commit module scopes from repository directory topology.
 */
export function detectCommitModules(root) {
  const modules = {};
  let hasMultiDomain = false;

  for (const [parent, risk] of COMMIT_SUBPROJECT_PARENTS) {
    const children = listChildDirs(root, parent);
    if (children.length > 0) hasMultiDomain = true;
    for (const child of children) {
      if (SHARED_CONTRACT_DIRS.has(child)) {
        addModulePattern(modules, child, `${parent}/${child}/**`, 'shared');
      } else {
        addModulePattern(modules, child, `${parent}/${child}/**`, risk);
      }
    }
  }

  for (const [name, relDir, risk] of COMMIT_LAYER_RULES) {
    if (!fs.existsSync(path.join(root, relDir))) continue;
    if (name !== 'scripts') hasMultiDomain = true;
    addModulePattern(modules, name, `${relDir}/**`, risk);
  }

  if (!hasMultiDomain) {
    if (fs.existsSync(path.join(root, 'src'))) addModulePattern(modules, 'core', 'src/**', 'business');
    if (fs.existsSync(path.join(root, 'bin'))) addModulePattern(modules, 'core', 'bin/**', 'business');
    if (fs.existsSync(path.join(root, 'scripts')) && !modules.scripts) {
      addModulePattern(modules, 'core', 'scripts/**', 'business');
    }
    if (fs.existsSync(path.join(root, 'commands')) || fs.existsSync(path.join(root, 'skills'))) {
      addModulePattern(modules, 'core', 'commands/**', 'business');
      addModulePattern(modules, 'core', 'skills/**', 'business');
    }
  } else if (fs.existsSync(path.join(root, 'src'))) {
    const topEntries = fs.readdirSync(path.join(root, 'src'), { withFileTypes: true })
      .filter(d => d.isFile())
      .map(d => `src/${d.name}`);
    for (const pat of topEntries) addModulePattern(modules, 'app', pat, 'infra');
  }

  if (isExistingDir(root, 'data') && !modules.data) addModulePattern(modules, 'data', 'data/**', 'data');
  if (isExistingDir(root, 'content') && !modules.content) addModulePattern(modules, 'content', 'content/**', 'data');
  if (fs.existsSync(path.join(root, 'docs')) || fs.existsSync(path.join(root, 'README.md'))) {
    addModulePattern(modules, 'docs', 'docs/**', 'docs');
    addModulePattern(modules, 'docs', '*.md', 'docs');
  }
  return modules;
}

function buildDefaultRatchetConfig(root, ctx) {
  const {
    CURRENT_ENGINE_GEN, DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY,
    roots, effectiveSizeRoots, scoped, stack, hasUncheckedJs, suggestedBoundaries, patterns,
  } = ctx;
  return {
    version: 1,
    engineGen: CURRENT_ENGINE_GEN,
    roots,
    extensions: scoped.extensions,
    ignore: stack.hasTauri || stack.flags.hasRust || scoped.isFallback ? ['src-tauri/target', 'scripts'] : ['scripts'],
    fileSize: {
      defaultMaxLines: DEFAULT_MAX_LINES,
      tierMaxLines: scoped.tierMaxLines,
      roots: effectiveSizeRoots,
      exclude: scoped.sizeExcludes,
      maxLines: {},
    },
    functionSize: {
      enabled: true,
      defaultMaxLines: DEFAULT_MAX_FN_LINES,
      tierMaxLines: scoped.tierMaxFnLines,
      maxLines: {},
    },
    complexity: {
      enabled: true,
      defaultMaxScore: DEFAULT_MAX_COMPLEXITY,
      tierMaxScores: scoped.tierMaxComplexity,
      maxScores: {},
    },
    ...(stack.hasSymbolGuardLang
      ? {
          deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
          thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
        }
      : {}),
    ...(stack.hasJsOrTs
      ? {
          syncIo: { mode: 'error', scope: 'async', exclude: [], baseline: {} },
        }
      : {}),
    ...(hasUncheckedJs
      ? { noUndef: { mode: 'auto', exclude: [], baseline: {} } }
      : {}),
    placeholder: { enabled: true, exclude: [], baseline: {} },
    testIntegrity: {
      enabled: true, disabledMode: 'error', tautology: 'error', emptyTest: 'error',
      noAssertWarn: true, exclude: [], baseline: {},
    },
    duplicateCode: { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] },
    fragmentation: {
      mode: 'error',
      maxParams: DEFAULT_MAX_PARAMS,
      maxProps: DEFAULT_MAX_PROPS,
      companionWarn: true,
      exclude: [],
      baseline: {},
    },
    hardcoding: {
      mode: 'error',
      userPath: true,
      localhost: true,
      envFallback: true,
      minEnvFiles: DEFAULT_MIN_ENV_FILES,
      minLiteralFiles: DEFAULT_MIN_LITERAL_FILES,
      exclude: [],
      ignore: [],
      baseline: { files: {}, spread: {} },
    },
    commit: {
      mode: 'strict',
      calibrated: false,
      maxFiles: DEFAULT_COMMIT_MAX_FILES,
      maxLines: DEFAULT_COMMIT_MAX_LINES,
      requireBody: true,
      blockNoVerify: true,
      blockBulkAddCommit: true,
      allowMixedPaths: ['.ratchet.json'],
      tooLargeExclude: [],
      modules: detectCommitModules(root),
    },
    docSync: {
      mode: 'error',
      maxAgentDocLines: DEFAULT_MAX_AGENT_DOC_LINES,
      blockHandoff: true,
      checkScripts: true,
      checkPaths: true,
      exclude: [],
      baseline: { paths: {}, scripts: {}, handoff: {}, bloat: {} },
    },
    ...(suggestedBoundaries ? { boundaries: suggestedBoundaries } : {}),
    nestedButton: stack.hasMarkup,
    ...(stack.hasTauri
      ? { tauriIpc: { rustEntry: 'src-tauri/src/lib.rs', srcRoot: 'src', contractsFile: 'src/lib/contracts.ts' } }
      : {}),
    patterns,
    extraChecks: [],
  };
}

export function detectProjectProfileWithDeps(root, deps) {
  const { walkSourceFiles, relPath, isSizeExemptPath, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES } = deps;
  const { DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS } = deps;
  const markupExts = deps.MARKUP_EXTS ?? getMarkupExts();

  const pkg = readPackageJsonSafe(root);
  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

  const discoveredRoots = CANDIDATE_ROOT_DIRS.filter(d => fs.existsSync(path.join(root, d)));
  const roots = discoveredRoots.length > 0 ? discoveredRoots : ['.'];

  const allFiles = walkSourceFiles(root, roots, DEFAULT_SOURCE_EXTS);
  const nonExemptFiles = relPath && isSizeExemptPath
    ? allFiles.filter(f => !isSizeExemptPath(relPath(root, f), DEFAULT_SIZE_EXCLUDES))
    : allFiles;
  const jsSourceFiles = nonExemptFiles.filter(f => {
    const base = path.basename(f);
    return !/\.config\.[mc]?[jt]sx?$/.test(base) && !isTestFilePath(relPath ? relPath(root, f) : f);
  });
  const hasUncheckedJs = hasAnyExt(jsSourceFiles, JS_ESM_UNCHECKED_EXTS) && !hasRootTsCheckJs(root);

  const testOnlyLangIds = collectTestOnlyLangIds(root, roots, walkSourceFiles, DEFAULT_SOURCE_EXTS);

  const stack = detectStackContext(root, allFiles, nonExemptFiles, allDeps, markupExts);
  const scoped = resolveScopedLists(stack.activeLangIds, testOnlyLangIds, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES);
  const frontendSizeRoots = fs.existsSync(path.join(root, 'src', 'features'))
    ? ['src/features']
    : discoveredRoots.includes('src')
      ? ['src']
      : [];
  const fileSizeRoots = [...new Set([...frontendSizeRoots, ...roots.filter(r => r !== 'src')])];
  const effectiveSizeRoots = fileSizeRoots.length > 0 ? fileSizeRoots : roots;

  const patternCtx = { root, roots, frontendSizeRoots, effectiveSizeRoots, ...stack.flags };
  const longLineRule = buildLongLinePattern(
    effectiveSizeRoots, DEFAULT_MAX_LINE_CHARS, scoped, stack.flags.hasRust || scoped.isFallback
  );
  const patterns = [
    ...buildWebPatterns(patternCtx),
    ...buildSystemsPatterns(patternCtx),
    ...(longLineRule ? [longLineRule] : []),
  ];
  const suggestedBoundaries = suggestBoundariesForProject(root, discoveredRoots);

  return {
    stackTags: stack.stackTags,
    config: buildDefaultRatchetConfig(root, {
      CURRENT_ENGINE_GEN, DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY,
      roots, effectiveSizeRoots, scoped, stack, hasUncheckedJs, suggestedBoundaries, patterns,
    }),
  };
}
