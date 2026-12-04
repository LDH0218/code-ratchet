import fs from 'node:fs';
import path from 'node:path';
import { makeContractError } from './contracts.mjs';

function hasAnyExt(files, exts) {
  const set = new Set(exts);
  return files.some(f => set.has(path.extname(f)));
}

function hasRootFileWithSuffix(root, suffix) {
  try {
    return fs.readdirSync(root).some(name => name.endsWith(suffix));
  } catch {
    return false;
  }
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
      extensions: ['.ts', '.tsx'],
      exclude: ['.d.ts'],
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
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
      exclude: ['.test.', '.spec.', '__tests__/', 'tests/'],
      pattern: emptyCatchPattern,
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
        description: 'Disallow new silent Result/error discards (let _ = ...) in production Rust code',
        roots,
        extensions: ['.rs'],
        exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs'],
        stopAtPattern: rustStop,
        pattern: '(?<=^|[;{])\\s*let\\s+_\\s*=(?!=)',
        budget: {},
      }
    );
  }
  return patterns;
}

function buildBackendPatterns(ctx, maxLineChars) {
  const { roots, effectiveSizeRoots, hasGo, hasPython, hasJvm, hasKotlin, hasDotnet, hasCpp, hasPhp, hasRuby } = ctx;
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
  if (hasJvm) {
    patterns.push({
      id: 'jvm-print-stacktrace',
      description: 'Disallow new .printStackTrace() calls (use structured logger)',
      roots,
      extensions: ['.java', '.kt'],
      exclude: ['src/test/', 'Test.java', 'Test.kt'],
      pattern: '\\.printStackTrace\\s*\\(',
      budget: {},
    });
  }
  if (hasKotlin) {
    patterns.push({
      id: 'kotlin-not-null-assert',
      description: 'Disallow new !! non-null assertions in Kotlin production code',
      roots,
      extensions: ['.kt'],
      exclude: ['src/test/', 'Test.kt'],
      pattern: '!!(?!=)',
      budget: {},
    });
  }
  if (hasDotnet) {
    patterns.push({
      id: 'csharp-empty-catch',
      description: 'Disallow new empty catch blocks',
      roots,
      extensions: ['.cs'],
      exclude: ['Tests/', '.Tests/'],
      pattern: '\\bcatch\\b[^\\{]*\\{\\s*\\}',
      budget: {},
    });
  }
  if (hasCpp) {
    patterns.push({
      id: 'cpp-unsafe-cstr',
      description: 'Disallow unsafe C buffer functions (gets/strcpy/strcat/sprintf)',
      roots,
      extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'],
      pattern: '\\b(gets|strcpy|strcat|sprintf)\\s*\\(',
      budget: {},
    });
  }
  if (hasPhp) {
    patterns.push({
      id: 'php-debug-dump',
      description: 'Disallow leftover var_dump/dd debug calls',
      roots,
      extensions: ['.php'],
      exclude: ['tests/'],
      pattern: '\\b(var_dump|dd)\\s*\\(',
      budget: {},
    });
  }
  if (hasRuby) {
    patterns.push({
      id: 'ruby-binding-pry',
      description: 'Disallow leftover binding.pry / debugger breakpoints',
      roots,
      extensions: ['.rb'],
      exclude: ['spec/', 'test/'],
      pattern: '\\b(binding\\.pry|byebug|debugger)\\b',
      budget: {},
    });
  }
  patterns.push({
    id: 'long-line',
    description: `Disallow overly long lines (> ${maxLineChars} chars) that pack logic onto a single line`,
    roots: effectiveSizeRoots,
    extensions: [
      '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
      '.rs', '.go', '.py', '.java', '.kt', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp',
    ],
    exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs', '.test.', '.spec.', '.d.ts', '.gen.'],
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
  const { walkSourceFiles, CURRENT_ENGINE_GEN, DEFAULT_SOURCE_EXTS, DEFAULT_SIZE_EXCLUDES, MARKUP_EXTS } = deps;
  const { DEFAULT_MAX_LINES, DEFAULT_MAX_FN_LINES, DEFAULT_MAX_COMPLEXITY, DEFAULT_MAX_LINE_CHARS } = deps;

  const pkg = readPackageJsonSafe(root);
  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

  const candidateDirs = [
    'src', 'src-tauri/src', 'crates', 'internal', 'cmd', 'pkg', 'app',
    'backend', 'server', 'services', 'lib', 'Sources', 'packages',
  ];
  const discoveredRoots = candidateDirs.filter(d => fs.existsSync(path.join(root, d)));
  const roots = discoveredRoots.length > 0 ? discoveredRoots : ['.'];

  const allFiles = walkSourceFiles(root, roots, DEFAULT_SOURCE_EXTS);
  const hasTailwind = Boolean(allDeps.tailwindcss || allDeps['@tailwindcss/vite'] || allDeps['@tailwindcss/postcss']);
  const hasTs =
    fs.existsSync(path.join(root, 'tsconfig.json')) || Boolean(allDeps.typescript) || hasAnyExt(allFiles, ['.ts', '.tsx']);
  const hasJsOrTs = hasTs || hasAnyExt(allFiles, ['.js', '.jsx', '.mjs', '.cjs']);
  const tauriLibPath = path.join(root, 'src-tauri', 'src', 'lib.rs');
  const hasTauri =
    fs.existsSync(tauriLibPath) && fs.readFileSync(tauriLibPath, 'utf8').includes('tauri::generate_handler!');
  const hasRust = fs.existsSync(path.join(root, 'Cargo.toml')) || hasTauri || hasAnyExt(allFiles, ['.rs']);
  const hasGo = fs.existsSync(path.join(root, 'go.mod')) || hasAnyExt(allFiles, ['.go']);
  const hasPython =
    fs.existsSync(path.join(root, 'pyproject.toml')) ||
    fs.existsSync(path.join(root, 'requirements.txt')) ||
    hasAnyExt(allFiles, ['.py']);
  const hasJvm =
    fs.existsSync(path.join(root, 'pom.xml')) ||
    fs.existsSync(path.join(root, 'build.gradle')) ||
    fs.existsSync(path.join(root, 'build.gradle.kts')) ||
    hasAnyExt(allFiles, ['.java', '.kt']);
  const hasKotlin = hasAnyExt(allFiles, ['.kt']);
  const hasDotnet =
    hasRootFileWithSuffix(root, '.sln') || hasRootFileWithSuffix(root, '.csproj') || hasAnyExt(allFiles, ['.cs']);
  const hasCpp =
    fs.existsSync(path.join(root, 'CMakeLists.txt')) || hasAnyExt(allFiles, ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp']);
  const hasPhp = fs.existsSync(path.join(root, 'composer.json')) || hasAnyExt(allFiles, ['.php']);
  const hasRuby = fs.existsSync(path.join(root, 'Gemfile')) || hasAnyExt(allFiles, ['.rb']);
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
    hasTailwind, hasCss, hasMarkup, hasTs, hasJsOrTs, hasRust,
    hasGo, hasPython, hasJvm, hasKotlin, hasDotnet, hasCpp, hasPhp, hasRuby,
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
    hasJvm && 'jvm',
    hasKotlin && 'kotlin',
    hasDotnet && 'dotnet',
    hasCpp && 'c/c++',
    hasPhp && 'php',
    hasRuby && 'ruby',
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
        tierMaxLines: {
          '.tsx': 450, '.jsx': 450, '.vue': 450, '.svelte': 450,
          '.ts': 600, '.js': 600, '.mjs': 600,
          '.rs': 900, '.go': 900, '.py': 900, '.java': 900, '.kt': 900, '.cs': 900, '.cpp': 900,
        },
        roots: effectiveSizeRoots,
        exclude: DEFAULT_SIZE_EXCLUDES,
        maxLines: {},
      },
      functionSize: {
        enabled: true,
        defaultMaxLines: DEFAULT_MAX_FN_LINES,
        maxLines: {},
      },
      complexity: {
        enabled: true,
        defaultMaxScore: DEFAULT_MAX_COMPLEXITY,
        maxScores: {},
      },
      ...(hasJsOrTs
        ? {
            deadExports: { enabled: true, mode: 'dead-only', ignore: [], baseline: {} },
            thinShim: { mode: 'error', exclude: [], ignore: [], baseline: {} },
          }
        : {}),
      placeholder: { enabled: true, exclude: [], baseline: {} },
      duplicateCode: { mode: 'error', minLines: 10, minTokens: 40, exclude: [], baseline: [] },
      nestedButton: hasMarkup,
      ...(hasTauri
        ? { tauriIpc: { rustEntry: 'src-tauri/src/lib.rs', srcRoot: 'src', contractsFile: 'src/lib/contracts.ts' } }
        : {}),
      patterns,
      extraChecks: [],
    },
  };
}
