import path from 'node:path';
import { DEFAULT_MAX_COMPLEXITY } from './complexity.mjs';

export const DEFAULT_MAX_LINES = 800;
export const DEFAULT_MAX_FN_LINES = 120;

// Tiered file-size caps by responsibility: tight on UI, moderate on scripts, generous on backend engines
export const DEFAULT_TIER_MAX_LINES = {
  '.tsx': 450, '.jsx': 450, '.vue': 450, '.svelte': 450,
  '.ts': 600, '.js': 600, '.mjs': 600, '.cjs': 600, '.css': 600, '.scss': 600,
  '.rs': 900, '.go': 900, '.py': 900,
};

// Relaxed function & complexity caps for JSX/TSX components (JSX trees & conditional rendering naturally inflate metrics)
export const DEFAULT_TIER_MAX_FN_LINES = {
  '.tsx': 240, '.jsx': 240,
};

export const DEFAULT_TIER_MAX_COMPLEXITY = {
  '.tsx': 40, '.jsx': 40,
};

// Tests, pure DTO/contract/schema definitions, migrations, and generated code/dirs are exempt from line/function caps
export const DEFAULT_SIZE_EXCLUDES = [
  '_tests.rs', 'tests.rs', '_test.rs', '_test.go', '_test.py', '/test_', '.test.', '.spec.',
  '/tests/', '/Tests/', '/__tests__/',
  'dto.rs', 'dto.ts', 'dto.py', 'dto.go', 'contracts.ts', 'schema.ts', 'schema.rs', 'types.ts',
  '.d.ts', '.gen.', '.pb.', '_generated.', '/generated*/', '/migrations/',
];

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
