import path from 'node:path';
import { DEFAULT_MAX_COMPLEXITY } from './complexity.mjs';

export const DEFAULT_MAX_LINES = 800;
export const DEFAULT_MAX_FN_LINES = 180;

export const TS_ONLY_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
export const JS_TS_LOGIC_EXTS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
export const JS_TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
export const TS_DECL_EXCLUDES = ['.d.ts', '.d.mts', '.d.cts'];

// Cliff file-size caps by responsibility: catch true monoliths without forcing UI/backend fragmentation
export const DEFAULT_TIER_MAX_LINES = {
  '.tsx': 750, '.jsx': 750, '.vue': 750, '.svelte': 750,
  '.ts': 700, '.mts': 700, '.cts': 700, '.js': 700, '.mjs': 700, '.cjs': 700, '.css': 800, '.scss': 800,
  '.rs': 1100, '.go': 1100, '.py': 1100,
};

// Relaxed function & complexity caps for JSX/TSX components (JSX trees & conditional rendering naturally inflate metrics)
export const DEFAULT_TIER_MAX_FN_LINES = {
  '.tsx': 300, '.jsx': 300,
};

export const DEFAULT_TIER_MAX_COMPLEXITY = {
  '.tsx': 65, '.jsx': 65,
};

const TEST_PATH_EXCLUDES = [
  '_tests.rs', 'tests.rs', '_test.rs', '_test.go', '_test.py', '/test_', '.test.', '.spec.',
  '/tests/', '/Tests/', '/__tests__/',
];

const NON_TEST_SIZE_EXCLUDES = [
  'dto.rs', 'dto.ts', 'dto.mts', 'dto.cts', 'dto.py', 'dto.go',
  'contracts.ts', 'contracts.mts', 'contracts.cts', 'schema.ts', 'schema.mts', 'schema.cts',
  'schema.rs', 'types.ts', 'types.mts', 'types.cts',
  ...TS_DECL_EXCLUDES, '.gen.', '.pb.', '_generated.', '/generated*/', '/migrations/',
];

const DEFAULT_TEST_ROOTS = ['tests', 'Tests', 'test', '__tests__', 'e2e'];

// Tests, pure DTO/contract/schema definitions, migrations, and generated code/dirs are exempt from line/function caps
export const DEFAULT_SIZE_EXCLUDES = [...TEST_PATH_EXCLUDES, ...NON_TEST_SIZE_EXCLUDES];

const TEST_PATH_SET = new Set(TEST_PATH_EXCLUDES);

const globRegexCache = new Map();

function compileGlobPattern(pattern) {
  const cached = globRegexCache.get(pattern);
  if (cached) return cached;
  const leadingSlash = pattern.startsWith('/');
  const clean = pattern.replace(/^\.\//, '');
  let reStr = '';
  let i = 0;
  while (i < clean.length) {
    if (clean.startsWith('/**/', i)) {
      reStr += '(?:/|/.+/)';
      i += 4;
    } else if (i === 0 && clean.startsWith('**/', i)) {
      reStr += '(?:^|.*/)';
      i += 3;
    } else if (clean.startsWith('/**', i) && i + 3 === clean.length) {
      reStr += '(?:/.*)?$';
      i += 3;
    } else if (clean.startsWith('**', i)) {
      reStr += '.*';
      i += 2;
    } else if (clean[i] === '*') {
      reStr += '[^/]*';
      i += 1;
    } else {
      reStr += clean[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  const hasEndAnchor = reStr.endsWith('$') || clean.endsWith('/');
  const prefix = leadingSlash ? '' : '(?:^|/)';
  const suffix = hasEndAnchor ? '' : '$';
  const compiled = { regex: new RegExp(`${prefix}${reStr}${suffix}`), leadingSlash };
  globRegexCache.set(pattern, compiled);
  return compiled;
}

export function matchesPathPattern(rel, pattern) {
  if (!pattern) return false;
  const norm = `/${rel}`;
  if (!pattern.includes('*')) {
    return pattern.startsWith('/') ? norm.includes(pattern) : rel.includes(pattern);
  }
  const { regex, leadingSlash } = compileGlobPattern(pattern);
  return regex.test(leadingSlash ? norm : rel);
}

export function isSizeExemptPath(rel, excludeList = DEFAULT_SIZE_EXCLUDES) {
  return excludeList.some(ex => matchesPathPattern(rel, ex));
}

export function isInRoots(rel, roots) {
  return roots.some(r => {
    const clean = r.replace(/\\/g, '/').replace(/\/$/, '');
    return clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
  });
}

export function isTestFilePath(rel) {
  return isSizeExemptPath(rel, TEST_PATH_EXCLUDES) || matchesPathPattern(rel, '/test/') || matchesPathPattern(rel, '/e2e/');
}

export function placeholderSizeExcludes(sizeExclude = DEFAULT_SIZE_EXCLUDES) {
  return sizeExclude.filter(ex => !TEST_PATH_SET.has(ex));
}

export function resolvePlaceholderRoots(config) {
  if (Array.isArray(config.placeholder?.roots) && config.placeholder.roots.length > 0) {
    return config.placeholder.roots;
  }
  const base = config.roots ?? ['.'];
  return base.includes('.') ? base : [...new Set([...base, ...DEFAULT_TEST_ROOTS])];
}

export function defaultCapForFile(rel, fileSizeCfg = {}) {
  const ext = path.extname(rel);
  const tiers = fileSizeCfg.tierMaxLines ?? DEFAULT_TIER_MAX_LINES;
  if (tiers && typeof tiers[ext] === 'number') return tiers[ext];
  return fileSizeCfg.defaultMaxLines ?? DEFAULT_MAX_LINES;
}

export function defaultFnCapForFile(rel, fnSizeCfg = {}) {
  const ext = path.extname(rel);
  const tiers = fnSizeCfg.tierMaxLines ?? DEFAULT_TIER_MAX_FN_LINES;
  if (tiers && typeof tiers[ext] === 'number') return tiers[ext];
  return fnSizeCfg.defaultMaxLines ?? DEFAULT_MAX_FN_LINES;
}

export function defaultComplexityCapForFile(rel, compCfg = {}) {
  const ext = path.extname(rel);
  const tiers = compCfg.tierMaxScores ?? DEFAULT_TIER_MAX_COMPLEXITY;
  if (tiers && typeof tiers[ext] === 'number') return tiers[ext];
  return compCfg.defaultMaxScore ?? DEFAULT_MAX_COMPLEXITY;
}
