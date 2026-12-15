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

const GLOB_CACHE_MAX = 256;
const globPatternCache = new Map();

function compileGlobPattern(pattern) {
  const cached = globPatternCache.get(pattern);
  if (cached) return cached;
  const leadingSlash = pattern.startsWith('/');
  const clean = pattern.replace(/^\.\//, '');
  const tokens = [];
  let i = 0;
  while (i < clean.length) {
    if (clean.startsWith('/**/', i)) {
      tokens.push({ kind: 'char', ch: '/' }, { kind: 'anyDirs' });
      i += 4;
    } else if (i === 0 && clean.startsWith('**/', i)) {
      tokens.push({ kind: 'anyDirs' });
      i += 3;
    } else if (clean.startsWith('/**', i) && i + 3 === clean.length) {
      tokens.push({ kind: 'slashOptEnd' }, { kind: 'star2' });
      i += 3;
    } else if (clean.startsWith('**', i)) {
      if (tokens[tokens.length - 1]?.kind !== 'star2') tokens.push({ kind: 'star2' });
      i += 2;
    } else if (clean[i] === '*') {
      const prev = tokens[tokens.length - 1]?.kind;
      if (prev !== 'star1' && prev !== 'star2') tokens.push({ kind: 'star1' });
      i += 1;
    } else {
      tokens.push({ kind: 'char', ch: clean[i] });
      i += 1;
    }
  }
  const hasEndAnchor = clean.endsWith('/**') || clean.endsWith('/');
  const compiled = { tokens, leadingSlash, requireEndAnchor: !hasEndAnchor };
  if (globPatternCache.size >= GLOB_CACHE_MAX) {
    globPatternCache.delete(globPatternCache.keys().next().value);
  }
  globPatternCache.set(pattern, compiled);
  return compiled;
}

function closeGlobEpsilon(dp, tokens, atEnd) {
  const len = tokens.length;
  for (let t = 0; t < len; t++) {
    if (!dp[t]) continue;
    const kind = tokens[t].kind;
    if (kind === 'star1' || kind === 'star2' || kind === 'anyDirs') dp[t + 1] = 1;
    else if (atEnd && kind === 'slashOptEnd') dp[len] = 1;
  }
}

function stepGlobNfa(cur, next, tokens, ch) {
  next.fill(0);
  for (let t = 0; t < tokens.length; t++) {
    if (!cur[t]) continue;
    const tok = tokens[t];
    if (tok.kind === 'char' && tok.ch === ch) next[t + 1] = 1;
    else if (tok.kind === 'star1' && ch !== '/') next[t] = 1;
    else if (tok.kind === 'star2') next[t] = 1;
    else if (tok.kind === 'anyDirs') {
      next[t] = 1;
      if (ch === '/') next[t + 1] = 1;
    } else if (tok.kind === 'slashOptEnd' && ch === '/') {
      next[t + 1] = 1;
    }
  }
}

function matchGlobNfa(compiled, str) {
  const { tokens, leadingSlash, requireEndAnchor } = compiled;
  const len = tokens.length;
  let cur = new Uint8Array(len + 1);
  let next = new Uint8Array(len + 1);
  for (let pos = 0; pos <= str.length; pos++) {
    if (leadingSlash || pos === 0 || str[pos - 1] === '/') cur[0] = 1;
    closeGlobEpsilon(cur, tokens, pos === str.length);
    if (!requireEndAnchor && cur[len]) return true;
    if (pos === str.length) return Boolean(cur[len]);
    stepGlobNfa(cur, next, tokens, str[pos]);
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return false;
}

export function matchesPathPattern(rel, pattern) {
  if (!pattern) return false;
  const norm = `/${rel}`;
  if (!pattern.includes('*')) {
    return pattern.startsWith('/') ? norm.includes(pattern) : rel.includes(pattern);
  }
  const compiled = compileGlobPattern(pattern);
  return matchGlobNfa(compiled, compiled.leadingSlash ? norm : rel);
}

export function isSizeExemptPath(rel, excludeList = DEFAULT_SIZE_EXCLUDES) {
  return excludeList.some(ex => matchesPathPattern(rel, ex));
}

export function isInRoots(rel, roots) {
  return roots.some(r => {
    const norm = r.replace(/\\/g, '/').replace(/\/+$/, '');
    const clean = norm === '.' || norm === './' ? '.' : norm.replace(/^(?:\.\/)+/, '');
    return clean === '.' || clean === '' || rel === clean || rel.startsWith(`${clean}/`);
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
