import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_COMMIT_MAX_FILES, DEFAULT_COMMIT_MAX_LINES, detectCommitModules } from './commit-plan.mjs';
import { makeContractError } from './contracts.mjs';
import { DEFAULT_MAX_AGENT_DOC_LINES } from './doc-sync.mjs';
import { DEFAULT_MAX_PARAMS, DEFAULT_MAX_PROPS } from './fragmentation.mjs';
import { DEFAULT_MIN_ENV_FILES, DEFAULT_MIN_LITERAL_FILES } from './hardcoding.mjs';
import { hasRootTsCheckJs, JS_ESM_UNCHECKED_EXTS } from './no-undef.mjs';
import {
  DEFAULT_TIER_MAX_COMPLEXITY, DEFAULT_TIER_MAX_FN_LINES, DEFAULT_TIER_MAX_LINES,
  isTestFilePath, JS_TS_EXTS, JS_TS_LOGIC_EXTS, TS_DECL_EXCLUDES, TS_ONLY_EXTS,
} from './rules.mjs';

export const LEGACY_RUST_SILENT_DISCARD_PATTERN = '(?<=^|[;{])\\s*let\\s+_\\s*=(?!=)';
export const RUST_SILENT_DISCARD_PATTERN =
  '(?<=^|[;{])\\s*let\\s+_\\s*=(?!=)(?!.*\\.(?:send|try_send|send_replace)\\s*\\()';
const SVG_INLINE_BLOAT_PATTERN =
  '(?:\\bd\\s*=\\s*["\']\\s*[Mm]\\s*[-+.\\d][^"\'\\n]{215,}["\']|' +
  '\\bpoints\\s*=\\s*["\']\\s*[-+.\\d][^"\'\\n]{215,}["\']|' +
  '<svg\\b(?=[^\\n]{180,})[^\\n]*<(?:path|g|rect|circle|ellipse|polygon|polyline|line|text|/svg)\\b)';

function hasAnyExt(files, exts) {
  const set = new Set(exts);
  return files.some(f => set.has(path.extname(f)));
}

function detectThemeHints(root) {
  const hints = {};
  const candidates = ['src/index.css', 'src/app.css', 'src/globals.css', 'app/globals.css', 'src/styles/globals.css'];
  for (const rel of candidates) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const css = fs.readFileSync(full, 'utf8');
    for (const m of css.matchAll(/--text-([a-z0-9-]+)\s*:\s*(\d+(?:\.\d+)?px)\s*;/gi)) {
      hints[`text-[${m[2]}]`] = `text-${m[1]}`;
    }
    for (const m of css.matchAll(/--radius-([a-z0-9-]+)\s*:\s*(\d+(?:\.\d+)?px)\s*;/gi)) {
      hints[`rounded-[${m[2]}]`] = `rounded-${m[1]}`;
    }
  }
  if (!hints['rounded-[14px]']) hints['rounded-[14px]'] = 'rounded-xl';
  return hints;
}

function buildWebAndRustPatterns(ctx) {
  const { root, roots, frontendSizeRoots, hasTailwind, hasCss, hasMarkup, hasTs, hasJsOrTs, hasRust } = ctx;
  const patterns = [];
  if (hasTailwind) {
    const twPattern =
      '(?<![\\w-])(text|rounded|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|' +
      'gap|gap-x|gap-y|space-x|space-y|h|w|min-h|max-h|min-w|max-w)' +
      '-\\[\\d+(?:\\.\\d+)?(?:px|rem|em)\\]';
    patterns.push({
      id: 'tailwind-arbitrary-px',
      description: 'Disallow new Tailwind arbitrary px/rem values (prefer theme tokens)',
      roots: frontendSizeRoots.length ? frontendSizeRoots : roots,
      extensions: ['.tsx', '.jsx', '.vue', '.svelte', '.ts', '.js'],
      pattern: twPattern,
      hints: detectThemeHints(root),
      budget: {},
    });
  } else if (hasCss && hasMarkup) {
    patterns.push({
      id: 'css-important',
      description: 'Disallow new !important overrides',
      roots,
      extensions: ['.css', '.scss', '.vue', '.svelte'],
      pattern: '!important\\b',
      budget: {},
    });
  }
  if (hasTs) {
    patterns.push({
      id: 'ts-explicit-any',
      description: 'Disallow new explicit any annotations',
      roots,
      extensions: [...TS_ONLY_EXTS],
      exclude: [...TS_DECL_EXCLUDES],
      pattern: '(?::\\s*any\\b|\\bas\\s+any\\b)',
      budget: {},
    });
  }
  if (hasJsOrTs) {
    const emptyCatchPattern =
      '(?:\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}|' +
      '\\.catch\\s*\\(\\s*(?:\\(\\s*\\)|[A-Za-z_$][\\w$]*)\\s*=>\\s*\\{\\s*\\}\\s*\\))';
    patterns.push({
      id: 'ts-empty-catch',
      description: 'Disallow empty catch blocks or silent Promise catch handlers',
      roots,
      extensions: [...JS_TS_EXTS],
      exclude: ['.test.', '.spec.', '__tests__/', 'tests/'],
      pattern: emptyCatchPattern,
      budget: {},
    });
  }
  if (hasJsOrTs || hasMarkup) {
    patterns.push({
      id: 'svg-inline-bloat',
      description: 'Disallow hardcoded long SVG path/points strings or bulky inline <svg> blocks in source code',
      message:
        'Keep vector assets out of code: move static illustrations to standalone .svg in assets/ or data/, ' +
        'load long paths from JSON/data, or refactor dynamic SVG into structured data + small primitives + .map()',
      roots,
      extensions: [...JS_TS_EXTS, '.vue', '.svelte'],
      exclude: ['.test.', '.spec.', '__tests__/', 'tests/', '/test/', ...TS_DECL_EXCLUDES, '.gen.'],
      pattern: SVG_INLINE_BLOAT_PATTERN,
      budget: {},
    });
  }
  if (hasRust) {
    const rustStop = '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)';
    patterns.push(
      {
        id: 'rust-unwrap',
        description: 'Disallow new .unwrap() in production Rust code (use ?, unwrap_or, or explicit error handling)',
        roots,
        extensions: ['.rs'],
        exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs'],
        stopAtPattern: rustStop,
        pattern: '\\.unwrap\\s*\\(\\s*\\)',
        budget: {},
      },
      {
        id: 'rust-silent-discard',
        description: 'Disallow new silent Result/error discards (let _ = ...) in production Rust code (exempts channel send/try_send)',
        roots,
        extensions: ['.rs'],
        exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs'],
        stopAtPattern: rustStop,
        pattern: RUST_SILENT_DISCARD_PATTERN,
        budget: {},
      }
    );
  }
  return patterns;
}

function buildBackendPatterns(ctx, maxLineChars) {
  const { roots, effectiveSizeRoots, hasGo, hasPython } = ctx;
  const patterns = [];
  if (hasGo) {
    patterns.push({
      id: 'go-panic',
      description: 'Disallow new panic() in Go business logic (return error instead)',
      roots,
      extensions: ['.go'],
      exclude: ['_test.go', 'cmd/'],
      pattern: '\\bpanic\\s*\\(',
      budget: {},
    });
  }
  if (hasPython) {
    patterns.push(
      {
        id: 'python-bare-except',
        description: 'Disallow new bare except: clauses (catch specific Exception types)',
        roots,
        extensions: ['.py'],
        exclude: ['tests/', 'test_', '_test.py'],
        pattern: '^\\s*except\\s*:',
        budget: {},
      },
      {
        id: 'python-bare-type-ignore',
        description: 'Disallow new bare # type: ignore without error codes',
        roots,
        extensions: ['.py'],
        skipCommentLines: false,
        pattern: '#\\s*type:\\s*ignore(?!\\[)',
        budget: {},
      }
    );
  }
  patterns.push({
    id: 'long-line',
    description: `Disallow overly long lines (> ${maxLineChars} chars) in logic files (excludes JSX/TSX templates)`,
    roots: effectiveSizeRoots,
    extensions: [...JS_TS_LOGIC_EXTS, '.rs', '.go', '.py'],
    exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs', '_test.go', '_test.py', '/test_', '.test.', '.spec.', ...TS_DECL_EXCLUDES, '.gen.'],
    stopAtPattern: '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)',
    skipCommentLines: true,
    pattern: `^.{${maxLineChars + 1},}$`,
    budget: {},
  });
  return patterns;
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

export function detectProjectProfileWithDeps(root, deps) {
  const { walkSourceFiles, relPath, isSizeExemptPath, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES, MARKUP_EXTS } = deps;
  const { DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS } = deps;

  const pkg = readPackageJsonSafe(root);
  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

  const candidateDirs = [
    'src', 'src-tauri/src', 'crates', 'internal', 'cmd', 'pkg', 'app',
    'backend', 'server', 'services', 'lib', 'packages',
  ];
  const discoveredRoots = candidateDirs.filter(d => fs.existsSync(path.join(root, d)));
  const roots = discoveredRoots.length > 0 ? discoveredRoots : ['.'];

  const allFiles = walkSourceFiles(root, roots, DEFAULT_SOURCE_EXTS);
  const hasTailwind = Boolean(allDeps.tailwindcss || allDeps['@tailwindcss/vite'] || allDeps['@tailwindcss/postcss']);
  const hasTs =
    fs.existsSync(path.join(root, 'tsconfig.json')) || Boolean(allDeps.typescript) || hasAnyExt(allFiles, TS_ONLY_EXTS);
  const hasJsOrTs = hasTs || hasAnyExt(allFiles, ['.js', '.jsx', '.mjs', '.cjs']);
  const nonExemptFiles = relPath && isSizeExemptPath
    ? allFiles.filter(f => !isSizeExemptPath(relPath(root, f), DEFAULT_SIZE_EXCLUDES))
    : allFiles;
  const jsSourceFiles = nonExemptFiles.filter(f => {
    const base = path.basename(f);
    return !/\.config\.[mc]?[jt]sx?$/.test(base) && !isTestFilePath(relPath ? relPath(root, f) : f);
  });
  const hasUncheckedJs = hasAnyExt(jsSourceFiles, JS_ESM_UNCHECKED_EXTS) && !hasRootTsCheckJs(root);
  const tauriLibPath = path.join(root, 'src-tauri', 'src', 'lib.rs');
  const hasTauri =
    fs.existsSync(tauriLibPath) && fs.readFileSync(tauriLibPath, 'utf8').includes('tauri::generate_handler!');
  const hasRust = fs.existsSync(path.join(root, 'Cargo.toml')) || hasTauri || hasAnyExt(allFiles, ['.rs']);
  const hasGo = fs.existsSync(path.join(root, 'go.mod')) || hasAnyExt(allFiles, ['.go']);
  const hasPython =
    fs.existsSync(path.join(root, 'pyproject.toml')) ||
    fs.existsSync(path.join(root, 'requirements.txt')) ||
    hasAnyExt(nonExemptFiles, ['.py']);
  const hasMarkup = hasAnyExt(allFiles, [...MARKUP_EXTS]);
  const hasCss = hasAnyExt(allFiles, ['.css', '.scss']);

  const frontendSizeRoots = fs.existsSync(path.join(root, 'src', 'features'))
    ? ['src/features']
    : discoveredRoots.includes('src')
      ? ['src']
      : [];
  const fileSizeRoots = [...new Set([...frontendSizeRoots, ...roots.filter(r => r !== 'src')])];
  const effectiveSizeRoots = fileSizeRoots.length > 0 ? fileSizeRoots : roots;
  const ctx = {
    root, roots, frontendSizeRoots, effectiveSizeRoots,
    hasTailwind, hasCss, hasMarkup, hasTs, hasJsOrTs, hasRust, hasGo, hasPython,
  };
  const patterns = [...buildWebAndRustPatterns(ctx), ...buildBackendPatterns(ctx, DEFAULT_MAX_LINE_CHARS)];

  const stackTags = [
    hasTailwind && 'tailwind',
    hasTs && 'typescript',
    hasMarkup && 'frontend-markup',
    hasTauri && 'tauri',
    hasRust && 'rust',
    hasGo && 'go',
    hasPython && 'python',
  ].filter(Boolean);

  return {
    stackTags,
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
      ...(hasJsOrTs
        ? {
            deadExports: { enabled: true, mode: 'strict', ignore: [], baseline: {} },
            thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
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
      nestedButton: hasMarkup,
      ...(hasTauri
        ? { tauriIpc: { rustEntry: 'src-tauri/src/lib.rs', srcRoot: 'src', contractsFile: 'src/lib/contracts.ts' } }
        : {}),
      patterns,
      extraChecks: [],
    },
  };
}
