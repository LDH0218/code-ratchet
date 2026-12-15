import { skipBalancedDelim } from './builtin-web.mjs';

export const LEGACY_RUST_SILENT_DISCARD_PATTERN = '(?<=^|[;{])\\s*let\\s+_\\s*=(?!=)';
export const RUST_SILENT_DISCARD_PATTERN =
  '(?<=^|[;{])\\s*let\\s+_\\s*=(?!=)(?!.*\\.(?:send|try_send|send_replace)\\s*\\()';

const RUST_TEST_STOP_SOURCE = '^\\s*#\\[cfg\\((?:test\\b|all\\([^)]*\\btest\\b)';
const RUST_TEST_STOP_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;

const RUST_FN_RE = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/;
const GO_FN_RE = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;
const MAX_CCPP_SIG_LEN = 4096;

const CCPP_ABORT_CHARS = new Set(['=', ';', '{', '}', ',']);
const CCPP_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'catch', 'try', 'return', 'throw',
  'new', 'delete', 'sizeof', 'alignof', 'decltype', 'typeid', 'static_assert', 'noexcept',
  'co_return', 'co_yield', 'co_await', 'default', 'goto',
]);
const CCPP_PRECEDING_DISALLOW = new Set([
  'return', 'throw', 'new', 'delete', 'case', 'else', 'co_return', 'co_yield', 'co_await',
  'typedef', 'using', 'namespace',
]);

function skipWs(str, i) {
  while (i < str.length && /\s/.test(str[i])) i++;
  return i;
}

function stripCCppPrefix(str) {
  let i = skipWs(str, 0);
  while (i < str.length) {
    if (str[i] === '[' && str[i + 1] === '[') {
      const end = skipBalancedDelim(str, i, '[', ']');
      if (end === -1) return '';
      i = skipWs(str, end);
      continue;
    }
    if (str.startsWith('template', i) && !/[\w$]/.test(str[i + 8] ?? '')) {
      const lt = skipWs(str, i + 8);
      if (str[lt] !== '<') break;
      const end = skipBalancedDelim(str, lt, '<', '>');
      if (end === -1) return '';
      i = skipWs(str, end);
      continue;
    }
    break;
  }
  return str.slice(i);
}

function readCCppTokenEnd(str, start) {
  let i = start;
  while (i < str.length && !/\s/.test(str[i])) {
    const c = str[i];
    if (c === '(') return i;
    if (CCPP_ABORT_CHARS.has(c)) return -1;
    if (c === ':') {
      if (str[i + 1] !== ':') return -1;
      i += 2;
      continue;
    }
    if (c === '<' || c === '[') {
      const end = skipBalancedDelim(str, i, c, c === '<' ? '>' : ']');
      if (end === -1) return -1;
      i = end;
      continue;
    }
    i++;
  }
  return i;
}

function tokenizeCCppHeader(str) {
  const tokens = [];
  let i = skipWs(str, 0);
  while (i < str.length) {
    const ch = str[i];
    if (ch === '(') return tokens;
    if (CCPP_ABORT_CHARS.has(ch)) return null;
    const end = readCCppTokenEnd(str, i);
    if (end === -1) return null;
    if (end > i) tokens.push(str.slice(i, end));
    i = skipWs(str, end);
  }
  return null;
}

function extractCCppLeafName(rawToken) {
  let tok = rawToken.replace(/^[*&]+/, '');
  if (tok.endsWith('>')) {
    const lt = tok.indexOf('<');
    if (lt <= 0) return null;
    tok = tok.slice(0, lt);
  }
  const sep = tok.lastIndexOf('::');
  if (sep !== -1) tok = tok.slice(sep + 2);
  return /^~?[A-Za-z_]\w*$/.test(tok) ? tok : null;
}

function detectCCppFnName(trimmed) {
  if (trimmed.length > MAX_CCPP_SIG_LEN || !trimmed.includes('(') || trimmed.startsWith('#')) return null;
  const clean = stripCCppPrefix(trimmed);
  if (!clean) return null;
  const tokens = tokenizeCCppHeader(clean);
  if (!tokens || tokens.length === 0) return null;
  const leaf = extractCCppLeafName(tokens[tokens.length - 1]);
  if (!leaf || CCPP_CONTROL_KEYWORDS.has(leaf)) return null;
  if (tokens.length < 2 && !leaf.startsWith('~')) return null;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (CCPP_PRECEDING_DISALLOW.has(tokens[i])) return null;
  }
  return leaf;
}

function buildRustPatterns(ctx) {
  const roots = ctx.roots ?? ['.'];
  return [
    {
      id: 'rust-unwrap',
      description: 'Disallow new .unwrap() in production Rust code (use ?, unwrap_or, or explicit error handling)',
      roots,
      extensions: ['.rs'],
      exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs'],
      stopAtPattern: RUST_TEST_STOP_SOURCE,
      pattern: '\\.unwrap\\s*\\(\\s*\\)',
      budget: {},
    },
    {
      id: 'rust-silent-discard',
      description:
        'Disallow new silent Result/error discards (let _ = ...) in production Rust code ' +
        '(exempts channel send/try_send)',
      roots,
      extensions: ['.rs'],
      exclude: ['tests/', '_tests.rs', 'tests.rs', '_test.rs'],
      stopAtPattern: RUST_TEST_STOP_SOURCE,
      pattern: RUST_SILENT_DISCARD_PATTERN,
      budget: {},
    },
  ];
}

function buildGoPatterns(ctx) {
  return [
    {
      id: 'go-panic',
      description: 'Disallow new panic() in Go business logic (return error instead)',
      roots: ctx.roots ?? ['.'],
      extensions: ['.go'],
      exclude: ['_test.go', 'cmd/'],
      pattern: '\\bpanic\\s*\\(',
      budget: {},
    },
  ];
}

function buildPythonPatterns(ctx) {
  const roots = ctx.roots ?? ['.'];
  return [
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
    },
  ];
}

function buildCCppPatterns(ctx) {
  return [
    {
      id: 'cpp-empty-catch',
      description: 'Disallow empty catch blocks in production C++ code',
      roots: ctx.roots ?? ['.'],
      extensions: ['.cpp', '.cc', '.cxx', '.hpp'],
      exclude: ['_test.cpp', '_test.cc', '_test.cxx', '/test/', 'tests/'],
      pattern: '\\bcatch\\s*\\([^)]*\\)\\s*\\{\\s*\\}',
      budget: {},
    },
  ];
}

export function buildSystemsPatterns(ctx) {
  const patterns = [];
  if (ctx.hasRust) patterns.push(...buildRustPatterns(ctx));
  if (ctx.hasGo) patterns.push(...buildGoPatterns(ctx));
  if (ctx.hasPython) patterns.push(...buildPythonPatterns(ctx));
  if (ctx.hasCCpp) patterns.push(...buildCCppPatterns(ctx));
  return patterns;
}

const HASH_NON_REGEX_LEX = {
  hashComment: true,
  sqlComment: false,
  regexLiterals: false,
  tripleQuotes: false,
  rustRawStrings: false,
  tickEscapes: true,
  templateInterpolation: true,
};

const SLASH_NON_REGEX_LEX = {
  hashComment: false,
  sqlComment: false,
  regexLiterals: false,
  tripleQuotes: false,
  rustRawStrings: false,
  tickEscapes: true,
  templateInterpolation: true,
};

export const BUILTIN_SYSTEMS_LANGUAGES = [
  {
    id: 'rust',
    extensions: ['.rs'],
    includeInDefaultSource: true,
    isSeamProd: true,
    isLogic: true,
    lex: {
      hashComment: false,
      sqlComment: false,
      regexLiterals: false,
      tripleQuotes: false,
      rustRawStrings: true,
      tickEscapes: true,
      templateInterpolation: false,
    },
    caps: { maxLines: 1100 },
    fnStyle: 'brace',
    maxFnBraceDepth: 1,
    detectFnName: trimmed => trimmed.match(RUST_FN_RE)?.[1] ?? null,
    testStopPattern: RUST_TEST_STOP_RE,
    complexityStyle: 'brace',
    questionIsTernary: false,
    testPathExcludes: ['_tests.rs', 'tests.rs', '_test.rs'],
    codeOnlyPatternIds: ['rust-unwrap', 'rust-silent-discard'],
    detect: { manifestFiles: ['Cargo.toml', 'src-tauri/src/lib.rs'] },
    buildPatterns: buildRustPatterns,
  },
  {
    id: 'go',
    extensions: ['.go'],
    includeInDefaultSource: true,
    isSeamProd: true,
    isLogic: true,
    lex: {
      hashComment: false,
      sqlComment: false,
      regexLiterals: false,
      tripleQuotes: false,
      rustRawStrings: false,
      tickEscapes: false,
      templateInterpolation: false,
    },
    caps: { maxLines: 1100 },
    fnStyle: 'brace',
    maxFnBraceDepth: 1,
    detectFnName: trimmed => trimmed.match(GO_FN_RE)?.[1] ?? null,
    complexityStyle: 'brace',
    questionIsTernary: false,
    testPathExcludes: ['_test.go'],
    codeOnlyPatternIds: ['go-panic'],
    detect: { manifestFiles: ['go.mod'] },
    buildPatterns: buildGoPatterns,
  },
  {
    id: 'python',
    extensions: ['.py'],
    includeInDefaultSource: true,
    isSeamProd: true,
    isLogic: true,
    lex: {
      hashComment: true,
      sqlComment: false,
      regexLiterals: false,
      tripleQuotes: true,
      rustRawStrings: false,
      tickEscapes: true,
      templateInterpolation: false,
    },
    caps: { maxLines: 1100 },
    fnStyle: 'indent',
    complexityStyle: 'indent',
    questionIsTernary: false,
    testPathExcludes: ['_test.py', '/test_'],
    codeOnlyPatternIds: ['python-bare-except'],
    detect: { manifestFiles: ['pyproject.toml', 'requirements.txt'] },
    buildPatterns: buildPythonPatterns,
  },
  {
    id: 'c-cpp',
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp'],
    includeInDefaultSource: true,
    isSeamProd: true,
    isLogic: true,
    lex: SLASH_NON_REGEX_LEX,
    caps: { maxLines: 1000 },
    fnStyle: 'brace',
    maxFnBraceDepth: 2,
    detectFnName: detectCCppFnName,
    complexityStyle: 'brace',
    questionIsTernary: true,
    testPathExcludes: ['_test.c', '_test.cc', '_test.cpp', '_test.cxx'],
    codeOnlyPatternIds: ['cpp-empty-catch'],
    detect: { manifestFiles: ['CMakeLists.txt', 'Makefile', 'meson.build', 'compile_commands.json'] },
    buildPatterns: buildCCppPatterns,
  },
  {
    id: 'shell',
    extensions: ['.sh', '.bash', '.zsh'],
    includeInDefaultSource: false,
    isSeamProd: false,
    isLogic: false,
    lex: HASH_NON_REGEX_LEX,
    caps: {},
    fnStyle: 'none',
    complexityStyle: 'none',
    questionIsTernary: false,
  },
  {
    id: 'yaml-toml',
    extensions: ['.yml', '.yaml', '.toml'],
    includeInDefaultSource: false,
    isSeamProd: false,
    isLogic: false,
    lex: HASH_NON_REGEX_LEX,
    caps: {},
    fnStyle: 'none',
    complexityStyle: 'none',
    questionIsTernary: false,
  },
  {
    id: 'sql',
    extensions: ['.sql'],
    includeInDefaultSource: false,
    isSeamProd: false,
    isLogic: false,
    lex: {
      hashComment: false,
      sqlComment: true,
      regexLiterals: false,
      tripleQuotes: false,
      rustRawStrings: false,
      tickEscapes: true,
      templateInterpolation: true,
    },
    caps: {},
    fnStyle: 'none',
    complexityStyle: 'none',
    questionIsTernary: false,
  },
];
