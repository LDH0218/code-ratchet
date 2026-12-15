import fs from 'node:fs';
import path from 'node:path';
import { suggestBoundariesForProject } from './boundaries.mjs';
import { DEFAULT_COMMIT_MAX_FILES, DEFAULT_COMMIT_MAX_LINES, detectCommitModules } from './commit-plan.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './doc-sync.mjs';
import { DEFAULT_MAX_PARAMS, DEFAULT_MAX_PROPS } from './fragmentation.mjs';
import { DEFAULT_MIN_ENV_FILES, DEFAULT_MIN_LITERAL_FILES } from './hardcoding.mjs';
import {
  buildSystemsPatterns, LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN,
} from './languages/builtin-systems.mjs';
import { buildWebPatterns } from './languages/builtin-web.mjs';
import {
  detectProjectLanguages, getDefaultTestPathExcludes, getLogicExts, getMarkupExts, getStylesheetExts,
} from './languages/registry.mjs';
import { hasRootTsCheckJs, JS_ESM_UNCHECKED_EXTS } from './no-undef.mjs';
import {
  DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES, DEFAULT_TIER_MAX_LINES,
  isTestFilePath, JS_TS_EXTS, TS_DECL_EXCLUDES, TS_ONLY_EXTS,
} from './rules.mjs';

export { LEGACY_RUST_SILENT_DISCARD_PATTERN, RUST_SILENT_DISCARD_PATTERN };

const STACK_TAG_SKIP_IDS = new Set(['css', 'html', 'yaml-toml']);
const RUST_TEST_STOP = '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)';
const CANDIDATE_ROOT_DIRS = [
  'src', 'src-tauri/src', 'crates', 'internal', 'cmd', 'pkg', 'app',
  'backend', 'server', 'services', 'lib', 'packages',
];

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

function buildLongLinePattern(effectiveSizeRoots, maxLineChars) {
  const exclude = [...new Set(['tests/', ...getDefaultTestPathExcludes(), ...TS_DECL_EXCLUDES, '.gen.'])];
  return {
    id: 'long-line',
    description: `Disallow overly long lines (> ${maxLineChars} chars) in logic files (excludes JSX/TSX templates)`,
    roots: effectiveSizeRoots,
    extensions: getLogicExts(),
    exclude,
    stopAtPattern: RUST_TEST_STOP,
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
  const hasMarkup = hasAnyExt(allFiles, [...markupExts]);
  const hasCss = detectedIds.has('css') || hasAnyExt(allFiles, getStylesheetExts());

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

  const stack = detectStackContext(root, allFiles, nonExemptFiles, allDeps, markupExts);
  const frontendSizeRoots = fs.existsSync(path.join(root, 'src', 'features'))
    ? ['src/features']
    : discoveredRoots.includes('src')
      ? ['src']
      : [];
  const fileSizeRoots = [...new Set([...frontendSizeRoots, ...roots.filter(r => r !== 'src')])];
  const effectiveSizeRoots = fileSizeRoots.length > 0 ? fileSizeRoots : roots;

  const patternCtx = { root, roots, frontendSizeRoots, effectiveSizeRoots, ...stack.flags };
  const patterns = [
    ...buildWebPatterns(patternCtx),
    ...buildSystemsPatterns(patternCtx),
    buildLongLinePattern(effectiveSizeRoots, DEFAULT_MAX_LINE_CHARS),
  ];
  const suggestedBoundaries = suggestBoundariesForProject(root, discoveredRoots);

  return {
    stackTags: stack.stackTags,
    config: {
      version: 1,
      engineGen: CURRENT_ENGINE_GEN,
      roots,
      extensions: DEFAULT_SOURCE_EXTS,
      ignore: ['src-tauri/target', 'scripts'],
      fileSize: {
        defaultMaxLines: DEFAULT_MAX_LINES,
        tierMaxLines: structuredClone(DEFAULT_TIER_MAX_LINES),
        roots: effectiveSizeRoots,
        exclude: DEFAULT_SIZE_EXCLUDES,
        maxLines: {},
      },
      functionSize: {
        enabled: true,
        defaultMaxLines: DEFAULT_MAX_FN_LINES,
        tierMaxLines: structuredClone(DEFAULT_TIER_MAX_FN_LINES),
        maxLines: {},
      },
      complexity: {
        enabled: true,
        defaultMaxScore: DEFAULT_MAX_COMPLEXITY,
        tierMaxScores: structuredClone(DEFAULT_TIER_MAX_COMPLEXITY),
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
        baseline: { paths: {}, scripts: {}, handoff: {} },
      },
      ...(suggestedBoundaries ? { boundaries: suggestedBoundaries } : {}),
      nestedButton: stack.hasMarkup,
      ...(stack.hasTauri
        ? { tauriIpc: { rustEntry: 'src-tauri/src/lib.rs', srcRoot: 'src', contractsFile: 'src/lib/contracts.ts' } }
        : {}),
      patterns,
      extraChecks: [],
    },
  };
}
