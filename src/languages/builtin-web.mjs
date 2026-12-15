import fs from 'node:fs';
import path from 'node:path';

const JS_FN_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const JS_CONST_HEAD_RE = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)/;
const MAX_ARROW_LINE_LEN = 4096;

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const JS_EXTS = ['.js', '.jsx', '.mjs', '.cjs'];
const JS_TS_ALL_EXTS = [...TS_EXTS, ...JS_EXTS];
const TS_DECL_EXCLUDES = ['.d.ts', '.d.mts', '.d.cts'];

const TAILWIND_ARBITRARY_PX_PATTERN =
  '(?<![\\w-])(text|rounded|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|' +
  'gap|gap-x|gap-y|space-x|space-y|h|w|min-h|max-h|min-w|max-w)' +
  '-\\[\\d+(?:\\.\\d+)?(?:px|rem|em)\\]';

const TS_EMPTY_CATCH_PATTERN =
  '(?:\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}|' +
  '\\.catch\\s*\\(\\s*(?:\\(\\s*\\)|[A-Za-z_$][\\w$]*)\\s*=>\\s*\\{\\s*\\}\\s*\\))';

const SVG_INLINE_BLOAT_PATTERN =
  '(?:\\bd\\s*=\\s*["\']\\s*[Mm]\\s*[-+.\\d][^"\'\\n]{215,}["\']|' +
  '\\bpoints\\s*=\\s*["\']\\s*[-+.\\d][^"\'\\n]{215,}["\']|' +
  '<svg\\b(?=[^\\n]{180,})[^\\n]*<(?:path|g|rect|circle|ellipse|polygon|polyline|line|text|/svg)\\b)';

export function skipBalancedDelim(str, idx, openCh, closeCh) {
  let depth = 0;
  for (let i = idx; i < str.length; i++) {
    if (str[i] === openCh) depth++;
    else if (str[i] === closeCh) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function skipWs(str, i) {
  while (i < str.length && /\s/.test(str[i])) i++;
  return i;
}

export function findEqualsAtDepthZero(str, start) {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '=' && str[i + 1] !== '>' && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    }
  }
  return -1;
}

function hasArrowAfterReturnType(str, start) {
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '{' || ch === '[' || ch === '<') depth++;
    else if ((ch === ')' || ch === '}' || ch === ']' || ch === '>') && depth > 0) depth--;
    else if (depth === 0) {
      if (ch === '=' && str[i + 1] === '>') return true;
      if (ch === ';') return false;
    }
  }
  return false;
}

function matchJsArrowFn(trimmed) {
  if (trimmed.length > MAX_ARROW_LINE_LEN || !trimmed.includes('=>')) return null;
  const m = trimmed.match(JS_CONST_HEAD_RE);
  if (!m) return null;
  const eqIdx = findEqualsAtDepthZero(trimmed, m[0].length);
  if (eqIdx === -1) return null;
  let i = skipWs(trimmed, eqIdx + 1);
  if (trimmed.startsWith('async', i) && /\s/.test(trimmed[i + 5] ?? '')) i = skipWs(trimmed, i + 5);
  if (trimmed[i] === '<') {
    i = skipBalancedDelim(trimmed, i, '<', '>');
    if (i === -1) return null;
    i = skipWs(trimmed, i);
  }
  if (trimmed[i] === '(') {
    i = skipBalancedDelim(trimmed, i, '(', ')');
    if (i === -1) return null;
  } else {
    const idMatch = trimmed.slice(i).match(/^[A-Za-z_$][\w$]*/);
    if (!idMatch) return null;
    i += idMatch[0].length;
  }
  i = skipWs(trimmed, i);
  if (trimmed.startsWith('=>', i)) return m[1];
  if (trimmed[i] !== ':') return null;
  return hasArrowAfterReturnType(trimmed, i + 1) ? m[1] : null;
}

function detectJsTsFnName(trimmed) {
  const m = trimmed.match(JS_FN_RE);
  if (m) return m[1];
  return matchJsArrowFn(trimmed);
}

function isJsTsConstArrow(trimmed) {
  return JS_CONST_HEAD_RE.test(trimmed);
}

function detectThemeHints(root) {
  const hints = {};
  if (!root) {
    hints['rounded-[14px]'] = 'rounded-xl';
    return hints;
  }
  const candidates = [
    'src/index.css',
    'src/app.css',
    'src/globals.css',
    'app/globals.css',
    'src/styles/globals.css',
  ];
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

function makeTailwindPattern(ctx) {
  const roots = ctx.roots ?? ['.'];
  const frontendSizeRoots = ctx.frontendSizeRoots ?? [];
  return {
    id: 'tailwind-arbitrary-px',
    description: 'Disallow new Tailwind arbitrary px/rem values (prefer theme tokens)',
    roots: frontendSizeRoots.length ? frontendSizeRoots : roots,
    extensions: ['.tsx', '.jsx', '.vue', '.svelte', '.ts', '.js'],
    pattern: TAILWIND_ARBITRARY_PX_PATTERN,
    hints: detectThemeHints(ctx.root),
    budget: {},
  };
}

function makeCssImportantPattern(ctx) {
  return {
    id: 'css-important',
    description: 'Disallow new !important overrides',
    roots: ctx.roots ?? ['.'],
    extensions: ['.css', '.scss', '.vue', '.svelte'],
    pattern: '!important\\b',
    budget: {},
  };
}

function makeTsExplicitAnyPattern(ctx) {
  return {
    id: 'ts-explicit-any',
    description: 'Disallow new explicit any annotations',
    roots: ctx.roots ?? ['.'],
    extensions: [...TS_EXTS],
    exclude: [...TS_DECL_EXCLUDES],
    pattern: '(?::\\s*any\\b|\\bas\\s+any\\b)',
    budget: {},
  };
}

function makeTsEmptyCatchPattern(ctx) {
  return {
    id: 'ts-empty-catch',
    description: 'Disallow empty catch blocks or silent Promise catch handlers',
    roots: ctx.roots ?? ['.'],
    extensions: [...JS_TS_ALL_EXTS],
    exclude: ['.test.', '.spec.', '__tests__/', 'tests/'],
    pattern: TS_EMPTY_CATCH_PATTERN,
    budget: {},
  };
}

function makeSvgInlineBloatPattern(ctx) {
  return {
    id: 'svg-inline-bloat',
    description: 'Disallow hardcoded long SVG path/points strings or bulky inline <svg> blocks in source code',
    message:
      'Keep vector assets out of code: move static illustrations to standalone .svg in assets/ or data/, ' +
      'load long paths from JSON/data, or refactor dynamic SVG into structured data + small primitives + .map()',
    roots: ctx.roots ?? ['.'],
    extensions: [...JS_TS_ALL_EXTS, '.vue', '.svelte'],
    exclude: ['.test.', '.spec.', '__tests__/', 'tests/', '/test/', ...TS_DECL_EXCLUDES, '.gen.'],
    pattern: SVG_INLINE_BLOAT_PATTERN,
    budget: {},
  };
}

export function buildWebPatterns(ctx) {
  const { hasTailwind, hasCss, hasMarkup, hasTs, hasJsOrTs } = ctx;
  const patterns = [];
  if (hasTailwind) {
    patterns.push(makeTailwindPattern(ctx));
  } else if (hasCss && hasMarkup) {
    patterns.push(makeCssImportantPattern(ctx));
  }
  if (hasTs) patterns.push(makeTsExplicitAnyPattern(ctx));
  if (hasJsOrTs) patterns.push(makeTsEmptyCatchPattern(ctx));
  if (hasJsOrTs || hasMarkup) patterns.push(makeSvgInlineBloatPattern(ctx));
  return patterns;
}

const WEB_SCRIPT_LEX = {
  hashComment: false,
  sqlComment: false,
  regexLiterals: true,
  tripleQuotes: false,
  rustRawStrings: false,
  tickEscapes: true,
  templateInterpolation: true,
};

const WEB_STATIC_LEX = {
  hashComment: false,
  sqlComment: false,
  regexLiterals: false,
  tripleQuotes: false,
  rustRawStrings: false,
  tickEscapes: true,
  templateInterpolation: true,
};

export const BUILTIN_WEB_LANGUAGES = [
  {
    id: 'typescript',
    extensions: [...TS_EXTS],
    includeInDefaultSource: true,
    isSeamProd: true,
    markupExts: ['.tsx'],
    logicExts: ['.ts', '.mts', '.cts'],
    declExcludes: [...TS_DECL_EXCLUDES],
    lex: WEB_SCRIPT_LEX,
    caps: {
      maxLines: 1000,
      byExt: {
        '.tsx': { maxLines: 1000, maxFnLines: 250, maxComplexity: 65 },
      },
    },
    fnStyle: 'brace',
    maxFnBraceDepth: 1,
    detectFnName: detectJsTsFnName,
    isConstArrow: isJsTsConstArrow,
    complexityStyle: 'brace',
    questionIsTernary: true,
    codeOnlyPatternIds: ['ts-explicit-any', 'ts-empty-catch'],
    detect: { manifestFiles: ['tsconfig.json'], pkgDeps: ['typescript'] },
    buildPatterns: ctx => [
      ...(ctx.hasTailwind ? [makeTailwindPattern(ctx)] : []),
      makeTsExplicitAnyPattern(ctx),
      makeTsEmptyCatchPattern(ctx),
      makeSvgInlineBloatPattern(ctx),
    ],
  },
  {
    id: 'javascript',
    extensions: [...JS_EXTS],
    includeInDefaultSource: true,
    isSeamProd: true,
    markupExts: ['.jsx'],
    logicExts: ['.js', '.mjs', '.cjs'],
    lex: WEB_SCRIPT_LEX,
    caps: {
      maxLines: 1000,
      byExt: {
        '.jsx': { maxLines: 1000, maxFnLines: 250, maxComplexity: 65 },
      },
    },
    fnStyle: 'brace',
    maxFnBraceDepth: 1,
    detectFnName: detectJsTsFnName,
    isConstArrow: isJsTsConstArrow,
    complexityStyle: 'brace',
    questionIsTernary: true,
    codeOnlyPatternIds: ['ts-empty-catch'],
    buildPatterns: ctx => [
      ...(ctx.hasTailwind ? [makeTailwindPattern(ctx)] : []),
      makeTsEmptyCatchPattern(ctx),
      makeSvgInlineBloatPattern(ctx),
    ],
  },
  {
    id: 'vue',
    extensions: ['.vue'],
    includeInDefaultSource: true,
    isSeamProd: true,
    markupExts: ['.vue'],
    lex: WEB_SCRIPT_LEX,
    caps: { maxLines: 1000 },
    fnStyle: 'none',
    complexityStyle: 'brace',
    questionIsTernary: true,
    buildPatterns: ctx => [
      ...(ctx.hasTailwind ? [makeTailwindPattern(ctx)] : []),
      makeSvgInlineBloatPattern(ctx),
    ],
  },
  {
    id: 'svelte',
    extensions: ['.svelte'],
    includeInDefaultSource: true,
    isSeamProd: true,
    markupExts: ['.svelte'],
    lex: WEB_SCRIPT_LEX,
    caps: { maxLines: 1000 },
    fnStyle: 'none',
    complexityStyle: 'brace',
    questionIsTernary: true,
    buildPatterns: ctx => [
      ...(ctx.hasTailwind ? [makeTailwindPattern(ctx)] : []),
      makeSvgInlineBloatPattern(ctx),
    ],
  },
  {
    id: 'css',
    extensions: ['.css', '.scss'],
    includeInDefaultSource: true,
    isSeamProd: false,
    stylesheetExts: ['.css', '.scss', '.sass', '.less'],
    lex: WEB_STATIC_LEX,
    caps: { maxLines: 1000 },
    fnStyle: 'none',
    complexityStyle: 'none',
    questionIsTernary: false,
    buildPatterns: ctx => {
      if (ctx.hasTailwind) return [makeTailwindPattern(ctx)];
      if (ctx.hasMarkup) return [makeCssImportantPattern(ctx)];
      return [];
    },
  },
  {
    id: 'html',
    extensions: ['.html'],
    includeInDefaultSource: false,
    isSeamProd: false,
    markupExts: ['.html'],
    lex: WEB_STATIC_LEX,
    caps: {},
    fnStyle: 'none',
    complexityStyle: 'none',
    questionIsTernary: false,
    buildPatterns: ctx => [makeSvgInlineBloatPattern(ctx)],
  },
];
