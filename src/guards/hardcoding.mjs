import fs from 'node:fs';
import path from 'node:path';
import { getChangedLineSetForFile, getHeadRatchetConfig, resolveBoyScoutConfig } from './boy-scout.mjs';
import { isLineIgnoredByDirective, parseFileDirectives } from '../contracts.mjs';
import { scanFileLex, stripCommentsByLine } from '../lexer.mjs';
import {
  DEFAULT_SIZE_EXCLUDES, JS_TS_EXTS, isInRoots, isSizeExemptPath, isTestFileContent, isTestFilePath, matchesPathPattern,
} from '../rules.mjs';

export const DEFAULT_MIN_ENV_FILES = 2;
export const DEFAULT_MIN_LITERAL_FILES = 2;

const JS_FAMILY_EXTS = new Set([...JS_TS_EXTS, '.vue', '.svelte']);
const RUST_TEST_STOP_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;
const IMPORT_LINE_RE = /^\s*(?:import\b|export\s+.*?\s+from\b|from\s+['"]|require\s*\(|use\s+|package\s+)/;
const XMLNS_ATTR_RE = /\bxmlns(?::[A-Za-z0-9_-]+)?\s*=\s*$/i;

const STANDARD_ENV_VARS = new Set([
  'NODE_ENV', 'VITEST', 'JEST_WORKER_ID', 'CI', 'DEBUG', 'DEV', 'PROD', 'MODE', 'TEST',
  'PATH', 'HOME', 'USER', 'USERNAME', 'SHELL', 'TERM', 'PWD', 'OLDPWD', 'TMPDIR', 'TEMP', 'TMP',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'USERPROFILE',
  'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'COLUMNS', 'LINES', 'EDITOR', 'VISUAL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
]);

const EXEMPT_URL_HOSTS = new Set([
  'w3.org', 'www.w3.org', 'json-schema.org', 'schemas.openxmlformats.org', 'purl.org',
  'spdx.org', 'creativecommons.org', 'apache.org', 'www.apache.org', 'opensource.org',
  'example.com', 'example.org', 'example.net',
]);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

const USER_PATH_POSIX_RE = /(?:^|[\s=:,;(])\/(Users|home)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\//;
const USER_PATH_WIN_RE = /(?:^|[\s=:,;(])[A-Za-z]:[\\/]Users[\\/]([A-Za-z0-9][A-Za-z0-9._-]{0,63})[\\/]/;
const LOCALHOST_URL_RE = /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):([1-9]\d{1,4})(?:\/[^\s*{}]*)?$/i;
const LOCALHOST_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0):([1-9]\d{1,4})$/i;

const URL_LITERAL_RE = /^(?:https?|wss?):\/\/([A-Za-z0-9.-]+|\[::1\])(?::\d+)?(?:\/[^\s*{}]*)?$/i;
const MODEL_LITERAL_RE = new RegExp(
  '^(?:gpt-[3-9][a-z0-9._-]*|chatgpt-\\d[a-z0-9._-]*|claude-(?:[2-9]|sonnet|opus|haiku)[a-z0-9._-]*|' +
    'gemini-[1-9][a-z0-9._-]*|o[134]-(?:mini|pro|preview)[a-z0-9._-]*|' +
    'deepseek-(?:chat|reasoner|r\\d|v\\d)[a-z0-9._-]*|qwen\\d?[a-z0-9._-]*-[a-z0-9._-]+|llama-[2-9][a-z0-9._-]*)$',
  'i'
);
const CONFIG_PATH_LITERAL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)+\.(?:json|ya?ml|toml|sqlite|db|env)$/i;

const JS_ENV_ACCESS_RE = /(?:process\.env|import\.meta\.env)(?:\.([A-Z][A-Z0-9_]*)\b|\[(?:'([A-Z][A-Z0-9_]*)'|"([A-Z][A-Z0-9_]*)")\])/g;
const JS_FALLBACK_TAIL_RE = /^(?:[^;?\n]{0,80}?)(?:\|\||\?\?)\s*(?:'([^'\\\n]+)'|"([^"\\\n]+)"|`([^`\\\n$]+)`|(\d+(?:\.\d+)?))/;
const JS_TERNARY_TAIL_RE = /^[^?\n]{0,30}\?([^:\n]{1,60}):\s*(?:'([^'\\\n]+)'|"([^"\\\n]+)"|`([^`\\\n$]+)`|(\d+(?:\.\d+)?))/;
const PY_ENV_READ_RE = /os\.(?:getenv|environ\.get)\s*\(\s*['"]([A-Z][A-Z0-9_]*)['"]|os\.environ\s*\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g;
const PY_ENV_FALLBACK_RE = new RegExp(
  'os\\.(?:getenv|environ\\.get)\\s*\\(\\s*[\'"]([A-Z][A-Z0-9_]*)[\'"]\\s*' +
    '(?:,\\s*(?:\'([^\'\\\\\\n]+)\'|"([^"\\\\\\n]+)"|(\\d+(?:\\.\\d+)?))\\s*\\)|' +
    '\\)\\s+or\\s+(?:\'([^\'\\\\\\n]+)\'|"([^"\\\\\\n]+)"|(\\d+(?:\\.\\d+)?)))',
  'g'
);
const RUST_ENV_READ_RE = /(?:(?:std::)?env::var(?:_os)?|option_env!)\s*\(\s*"([A-Z][A-Z0-9_]*)"\s*\)/g;
const RUST_ENV_FALLBACK_HEAD_RE = /(?:std::)?env::var\s*\(\s*"([A-Z][A-Z0-9_]*)"\s*\)\s*\.unwrap_or(?:_else)?\s*\(/g;
const RUST_FALLBACK_VAL_RE = /"([^"\\\n]+)"|\b(\d+(?:\.\d+)?)\b/;
const GO_ENV_READ_RE = /os\.(?:Getenv|LookupEnv)\s*\(\s*"([A-Z][A-Z0-9_]*)"\s*\)/g;

function langFamilyForExt(ext) {
  if (JS_FAMILY_EXTS.has(ext)) return 'js';
  return ext ? ext.slice(1).toLowerCase() : 'other';
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveHardcodingConfig(raw) {
  const defaults = {
    mode: 'off', userPath: true, localhost: true, envFallback: true,
    minEnvFiles: DEFAULT_MIN_ENV_FILES, minLiteralFiles: DEFAULT_MIN_LITERAL_FILES,
    configEntry: null, exclude: [], ignore: [], baseline: { files: {}, spread: {} },
  };
  if (raw === undefined || raw === null) return defaults;
  if (typeof raw === 'string') return { ...defaults, mode: raw };
  return {
    mode: raw.mode ?? 'error', userPath: raw.userPath !== false,
    localhost: raw.localhost !== false, envFallback: raw.envFallback !== false,
    minEnvFiles: raw.minEnvFiles ?? DEFAULT_MIN_ENV_FILES, minLiteralFiles: raw.minLiteralFiles ?? DEFAULT_MIN_LITERAL_FILES,
    configEntry: raw.configEntry ?? null, exclude: raw.exclude ?? [], ignore: raw.ignore ?? [],
    baseline: { files: raw.baseline?.files ?? {}, spread: raw.baseline?.spread ?? {} },
  };
}

function isHardcodingTarget(rel, ext, config, hcCfg) {
  if (!hcCfg || hcCfg.mode === 'off') return false;
  if (!isInRoots(rel, config.roots ?? ['.'])) return false;
  const exts = config.extensions ?? [];
  if (exts.length > 0 && !exts.includes(ext)) return false;
  if (isTestFilePath(rel)) return false;
  if (isSizeExemptPath(rel, config.fileSize?.exclude ?? DEFAULT_SIZE_EXCLUDES)) return false;
  return !hcCfg.exclude.some(ex => matchesPathPattern(rel, ex));
}

function isIgnoredKey(key, rel, ignoreList) {
  if (!ignoreList || ignoreList.length === 0) return false;
  return ignoreList.includes(key) || ignoreList.includes(`${rel}::${key}`);
}

function isIgnoredLine(directives, lineNum) {
  return isLineIgnoredByDirective(directives, lineNum, 'hardcoding') || isLineIgnoredByDirective(directives, lineNum - 1, 'hardcoding');
}

function unescapeSimple(raw) {
  return raw.replace(/\\([\\'"`])/g, '$1');
}

function extractLineStringLiterals(line) {
  const out = [];
  const unclosed = { "'": false, '"': false, '`': false };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if ((ch !== "'" && ch !== '"' && ch !== '`') || unclosed[ch]) continue;
    let end = -1;
    let hasInterpolation = false;
    for (let j = i + 1; j < line.length; j++) {
      if (line[j] === '\\') { j++; continue; }
      if (ch === '`' && line[j] === '$' && line[j + 1] === '{') hasInterpolation = true;
      if (line[j] === ch) { end = j; break; }
    }
    if (end === -1) {
      unclosed[ch] = true;
      continue;
    }
    out.push({ value: unescapeSimple(line.slice(i + 1, end)), quote: ch, start: i, end, hasInterpolation });
    i = end;
  }
  return out;
}

function detectUserPath(lit) {
  const val = lit.value;
  const posix = val.match(USER_PATH_POSIX_RE);
  if (posix) {
    if (posix[1] === 'home' && posix[2].toLowerCase() === 'linuxbrew') return null;
    return val.trim().slice(0, 72);
  }
  return USER_PATH_WIN_RE.test(val) ? val.trim().slice(0, 72) : null;
}

function detectLocalhost(lit) {
  if (lit.hasInterpolation) return null;
  const val = lit.value.trim();
  return LOCALHOST_URL_RE.test(val) || LOCALHOST_HOST_RE.test(val) ? val : null;
}

function classifyConfigLiteral(lit, line, hcCfg) {
  if (lit.hasInterpolation) return null;
  const val = lit.value.trim();
  if (val.length < 5 || val.length > 140 || /\s/.test(val)) return null;
  const before = line.slice(Math.max(0, lit.start - 28), lit.start);
  if (XMLNS_ATTR_RE.test(before)) return null;

  const urlMatch = val.match(URL_LITERAL_RE);
  if (urlMatch) {
    const host = urlMatch[1].toLowerCase();
    if (EXEMPT_URL_HOSTS.has(host) || (hcCfg.localhost && LOCAL_HOSTS.has(host))) return null;
    return { kind: 'url', value: val, key: `url:${val}` };
  }
  if (val.length <= 64 && MODEL_LITERAL_RE.test(val)) return { kind: 'model', value: val, key: `model:${val}` };
  if (CONFIG_PATH_LITERAL_RE.test(val) && !val.startsWith('node_modules/')) return { kind: 'config-path', value: val, key: `config-path:${val}` };
  return null;
}

const isStandardEnvVar = key => STANDARD_ENV_VARS.has(String(key).toUpperCase());

const SENSITIVE_ENV_TOKENS = new Set([
  'TOKEN', 'SECRET', 'KEY', 'PASS', 'PASSWORD', 'PWD', 'AUTH', 'CRED', 'CREDS', 'CREDENTIAL', 'CREDENTIALS',
  'COOKIE', 'SESSION', 'PRIVATE', 'CERT', 'PEM', 'JWT', 'SIGN', 'URL', 'URI', 'HOST', 'HOSTNAME', 'ENDPOINT',
  'DSN', 'WEBHOOK', 'ORIGIN', 'DOMAIN', 'PROXY', 'DB', 'DATABASE', 'REDIS', 'MONGO', 'POSTGRES', 'PG', 'MYSQL',
  'SQLITE', 'S3', 'BUCKET', 'REGION', 'ACCOUNT', 'ORG', 'TENANT', 'PROJECT', 'USER', 'OWNER', 'EMAIL', 'ADDR',
  'ADDRESS', 'PATH', 'DIR', 'HOME', 'ROOT', 'BIN', 'SOCKET', 'PIPE',
]);
const SENSITIVE_ENV_COMPOUND_RE = /(?:^|_)(?:APP|CLIENT|CHAT|CHANNEL)_ID(?:_|$)/;
const BENIGN_ENV_TOKENS = new Set([
  'PORT', 'TIMEOUT', 'MS', 'SEC', 'SECONDS', 'INTERVAL', 'DELAY', 'TTL', 'LIMIT', 'MAX', 'MIN', 'SIZE',
  'CONCURRENCY', 'WORKERS', 'THREADS', 'RETRY', 'RETRIES', 'BATCH', 'LEVEL', 'LOG', 'DEBUG', 'VERBOSE', 'MODE',
  'MODEL', 'LANG', 'LOCALE', 'THEME', 'FORMAT', 'WIDTH', 'HEIGHT', 'FPS', 'QUALITY', 'RATE', 'BUFFER', 'CACHE',
  'ENABLE', 'DISABLE', 'ENABLED', 'DISABLED', 'FLAG', 'FEATURE', 'POLL', 'STEP', 'WINDOW', 'COOLDOWN', 'VOICE',
  'SPEED', 'VOLUME', 'TEMPERATURE', 'ENGINE',
]);
const BENIGN_ENV_COMPOUND_RE = /(?:^|_)TOP_P(?:_|$)/;
const DANGEROUS_FALLBACK_VAL_RE = new RegExp(
  '^(?:(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|rediss?|amqps?|sqlite):\\/\\/|' +
    '\\/[A-Za-z0-9._-]+\\/|' +
    '[A-Za-z]:[\\\\/]|' +
    '(?:sk-|pk_|gh[pou]_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\\.))',
  'i'
);

function shouldFlagEnvFallback(envKey, rawVal) {
  const upper = String(envKey).toUpperCase();
  const tokens = upper.split('_');
  if (SENSITIVE_ENV_COMPOUND_RE.test(upper) || tokens.some(t => SENSITIVE_ENV_TOKENS.has(t))) return true;
  const val = String(rawVal ?? '').trim();
  if (
    URL_LITERAL_RE.test(val) || LOCALHOST_URL_RE.test(val) || LOCALHOST_HOST_RE.test(val) ||
    USER_PATH_POSIX_RE.test(val) || USER_PATH_WIN_RE.test(val) || MODEL_LITERAL_RE.test(val) ||
    CONFIG_PATH_LITERAL_RE.test(val) || DANGEROUS_FALLBACK_VAL_RE.test(val)
  ) return true;
  return !(BENIGN_ENV_COMPOUND_RE.test(upper) || tokens.some(t => BENIGN_ENV_TOKENS.has(t)));
}

function detectJsEnvFallbacks(line, seenKeys, hits, lineNum, rel, ignoreList) {
  JS_ENV_ACCESS_RE.lastIndex = 0;
  for (const m of line.matchAll(JS_ENV_ACCESS_RE)) {
    const envKey = m[1] || m[2] || m[3];
    if (!envKey || isStandardEnvVar(envKey) || seenKeys.has(envKey) || isIgnoredKey(`env:${envKey}`, rel, ignoreList)) continue;
    const after = line.slice(m.index + m[0].length);
    const fb = after.match(JS_FALLBACK_TAIL_RE);
    const tern = fb ? null : after.match(JS_TERNARY_TAIL_RE);
    const lit = fb ? (fb[1] ?? fb[2] ?? fb[3] ?? fb[4]) : (tern && tern[1].includes(envKey) ? (tern[2] ?? tern[3] ?? tern[4] ?? tern[5]) : null);
    if (lit === null || !shouldFlagEnvFallback(envKey, lit)) continue;
    seenKeys.add(envKey);
    hits.push({ line: lineNum, kind: 'env-fallback', detail: `${envKey} -> ${lit}` });
  }
}

function detectRegexEnvFallbacks(re, line, seenKeys, hits, ctx) {
  const { lineNum, rel, ignoreList, valueGroups } = ctx;
  re.lastIndex = 0;
  for (const m of line.matchAll(re)) {
    const envKey = m[1];
    if (!envKey || isStandardEnvVar(envKey) || seenKeys.has(envKey) || isIgnoredKey(`env:${envKey}`, rel, ignoreList)) continue;
    const val = valueGroups.map(idx => m[idx]).find(v => v !== undefined);
    if (val === undefined || !shouldFlagEnvFallback(envKey, val)) continue;
    seenKeys.add(envKey);
    hits.push({ line: lineNum, kind: 'env-fallback', detail: `${envKey} -> ${val}` });
  }
}

function detectRustEnvFallbacks(line, seenKeys, hits, lineNum, rel, ignoreList) {
  RUST_ENV_FALLBACK_HEAD_RE.lastIndex = 0;
  for (const m of line.matchAll(RUST_ENV_FALLBACK_HEAD_RE)) {
    const envKey = m[1];
    if (!envKey || isStandardEnvVar(envKey) || seenKeys.has(envKey) || isIgnoredKey(`env:${envKey}`, rel, ignoreList)) continue;
    let depth = 1;
    let end = -1;
    for (let j = m.index + m[0].length; j < line.length; j++) {
      if (line[j] === '(') depth++;
      else if (line[j] === ')' && --depth === 0) { end = j; break; }
    }
    if (end === -1) continue;
    const valMatch = line.slice(m.index + m[0].length, end).match(RUST_FALLBACK_VAL_RE);
    if (!valMatch) continue;
    const val = valMatch[1] ?? valMatch[2];
    if (!shouldFlagEnvFallback(envKey, val)) continue;
    seenKeys.add(envKey);
    hits.push({ line: lineNum, kind: 'env-fallback', detail: `${envKey} -> ${val}` });
  }
}

function detectEnvFallbacksOnLine(line, ext, lineNum, rel, hcCfg, hits) {
  if (!hcCfg.envFallback) return;
  const seenKeys = new Set();
  if (JS_FAMILY_EXTS.has(ext)) return detectJsEnvFallbacks(line, seenKeys, hits, lineNum, rel, hcCfg.ignore);
  if (ext === '.py') {
    detectRegexEnvFallbacks(PY_ENV_FALLBACK_RE, line, seenKeys, hits, { lineNum, rel, ignoreList: hcCfg.ignore, valueGroups: [2, 3, 4, 5, 6, 7] });
  } else if (ext === '.rs') {
    detectRustEnvFallbacks(line, seenKeys, hits, lineNum, rel, hcCfg.ignore);
  }
}

const ENV_READ_BY_EXT = { '.py': PY_ENV_READ_RE, '.rs': RUST_ENV_READ_RE, '.go': GO_ENV_READ_RE };

function collectEnvReadsOnLine(line, ext, lineNum, rel, ignoreList, spreadMap) {
  const re = JS_FAMILY_EXTS.has(ext) ? JS_ENV_ACCESS_RE : ENV_READ_BY_EXT[ext];
  if (!re) return;

  re.lastIndex = 0;
  for (const m of line.matchAll(re)) {
    const envKey = m[1] || m[2] || m[3];
    if (!envKey || isStandardEnvVar(envKey)) continue;
    const key = `env:${envKey}`;
    if (isIgnoredKey(key, rel, ignoreList) || spreadMap.has(key)) continue;
    spreadMap.set(key, { key, kind: 'env', value: envKey, line: lineNum });
  }
}

function inspectLineLiterals(line, lineNum, rel, hcCfg, singleHits, spreadRefs) {
  for (const lit of extractLineStringLiterals(line)) {
    const up = hcCfg.userPath ? detectUserPath(lit) : null;
    if (up && !isIgnoredKey(`user-path:${up}`, rel, hcCfg.ignore)) singleHits.push({ line: lineNum, kind: 'user-path', detail: up });
    const lh = hcCfg.localhost ? detectLocalhost(lit) : null;
    if (lh && !isIgnoredKey(`localhost:${lh}`, rel, hcCfg.ignore)) singleHits.push({ line: lineNum, kind: 'localhost', detail: lh });
    const cls = classifyConfigLiteral(lit, line, hcCfg);
    if (cls && !isIgnoredKey(cls.key, rel, hcCfg.ignore) && !spreadRefs.has(cls.key)) spreadRefs.set(cls.key, { ...cls, line: lineNum });
  }
}

function scanHardcodingInFile(content, ext, precomputedDirectives, options = {}) {
  const hcCfg = resolveHardcodingConfig(options.config);
  const rel = options.rel ?? '';
  const family = langFamilyForExt(ext);
  if (hcCfg.mode === 'off' || isTestFileContent(content, ext)) return { singleHits: [], spreadRefs: new Map(), family };

  const directives = precomputedDirectives ?? parseFileDirectives(content, ext);
  if (directives.ignoreFile) return { singleHits: [], spreadRefs: new Map(), family };

  const rawLines = content.split('\n');
  const codeWithStrings = options.codeWithStringsLines ?? stripCommentsByLine(rawLines, ext);
  const singleHits = [];
  const spreadRefs = new Map();

  for (let i = 0; i < rawLines.length; i++) {
    if (ext === '.rs' && RUST_TEST_STOP_RE.test(rawLines[i])) break;
    const lineNum = i + 1;
    if (isIgnoredLine(directives, lineNum)) continue;
    const line = codeWithStrings[i] ?? '';
    if (!line.trim() || IMPORT_LINE_RE.test(line)) continue;

    if (line.includes('env') || line.includes('os.')) {
      detectEnvFallbacksOnLine(line, ext, lineNum, rel, hcCfg, singleHits);
      collectEnvReadsOnLine(line, ext, lineNum, rel, hcCfg.ignore, spreadRefs);
    }
    if (line.includes("'") || line.includes('"') || line.includes('`')) {
      inspectLineLiterals(line, lineNum, rel, hcCfg, singleHits, spreadRefs);
    }
  }
  return { singleHits, spreadRefs, family };
}

function readFileOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function getOrScanFileEntry(file, rel, ext, hcCfg, lexCache) {
  let entry = lexCache?.get(rel);
  if (!entry) {
    const content = readFileOrNull(file);
    if (content === null) return { singleHits: [], spreadRefs: new Map(), family: langFamilyForExt(ext) };
    const lex = scanFileLex(content, ext);
    entry = {
      content,
      directives: parseFileDirectives(content, ext),
      lex,
      strippedLines: lex.codeLines,
      strippedText: lex.codeLines.join('\n'),
      refText: lex.refCodeLines.join('\n'),
      codeWithStringsLines: lex.codeWithStringsLines,
    };
    lexCache?.set(rel, entry);
  }
  if (!entry.directives) entry.directives = parseFileDirectives(entry.content, ext);
  if (!entry.hardcoding) {
    entry.hardcoding = scanHardcodingInFile(entry.content, ext, entry.directives, {
      config: hcCfg, rel, codeWithStringsLines: entry.codeWithStringsLines ?? entry.lex?.codeWithStringsLines,
    });
  }
  return entry.hardcoding;
}

function addSpreadOccurrence(buckets, family, ref, rel) {
  let keyBucket = buckets.get(ref.key);
  if (!keyBucket) buckets.set(ref.key, (keyBucket = { key: ref.key, kind: ref.kind, value: ref.value, byFamily: new Map() }));
  let famMap = keyBucket.byFamily.get(family);
  if (!famMap) keyBucket.byFamily.set(family, (famMap = new Map()));
  if (!famMap.has(rel)) famMap.set(rel, ref.line);
}

function buildSpreadSummary(buckets, hcCfg) {
  const currentHardcodingSpread = {};
  const hardcodingSpreadDetails = {};
  for (const [key, bucket] of buckets) {
    const minFiles = bucket.kind === 'env' ? hcCfg.minEnvFiles : hcCfg.minLiteralFiles;
    const violatingFiles = [];
    const fileLines = {};
    let firstFile = null;
    let firstLine = null;
    for (const famMap of bucket.byFamily.values()) {
      if (famMap.size < minFiles) continue;
      for (const [file, line] of [...famMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        violatingFiles.push(file);
        fileLines[file] = line;
        if (firstFile === null) { firstFile = file; firstLine = line; }
      }
    }
    if (violatingFiles.length === 0) continue;
    currentHardcodingSpread[key] = violatingFiles.length;
    hardcodingSpreadDetails[key] = {
      key, kind: bucket.kind, value: bucket.value, count: violatingFiles.length,
      minFiles, files: violatingFiles, fileLines, firstFile, firstLine,
    };
  }
  return { currentHardcodingSpread, hardcodingSpreadDetails };
}

function scanPeerSpreadFiles(state) {
  const { root, allEligible, scopeSet, targetKeys, targetFamilies, needles, hcCfg, relPath, lexCache, buckets } = state;
  const needleRe = new RegExp(needles.map(escapeRegExp).join('|'));
  for (const file of allEligible) {
    const rel = relPath(root, file);
    if (scopeSet.has(rel)) continue;
    const ext = path.extname(rel);
    if (!targetFamilies.has(langFamilyForExt(ext))) continue;
    const raw = lexCache?.get(rel)?.content ?? readFileOrNull(file);
    if (raw === null || !needleRe.test(raw)) continue;
    if (lexCache && !lexCache.has(rel)) lexCache.set(rel, { content: raw });
    const res = getOrScanFileEntry(file, rel, ext, hcCfg, lexCache);
    for (const ref of res.spreadRefs.values()) {
      if (targetKeys.has(ref.key)) addSpreadOccurrence(buckets, res.family, ref, rel);
    }
  }
}

export function measureHardcoding(root, config, options) {
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  const empty = {
    currentHardcodingFiles: {}, hardcodingFileDetails: {},
    currentHardcodingSpread: {}, hardcodingSpreadDetails: {}, measuredHardcodingSpreadKeys: null,
  };
  if (hcCfg.mode === 'off' || (options.skipWarnings && hcCfg.mode === 'warn')) return empty;

  const { walkSourceFiles, relPath, filterRelSet, changedFilterSet, lexCache } = options;
  const scopeSet = filterRelSet ?? changedFilterSet;
  const filterTargets = files => files.filter(f => {
    const rel = relPath(root, f);
    return isHardcodingTarget(rel, path.extname(rel), config, hcCfg);
  });
  const targetFiles = filterTargets(
    walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? [], scopeSet ?? null)
  );
  if (targetFiles.length === 0) return empty;

  const currentHardcodingFiles = {};
  const hardcodingFileDetails = {};
  const buckets = new Map();
  const targetKeys = scopeSet ? new Set() : null;
  const targetFamilies = scopeSet ? new Set() : null;
  const needles = [];

  for (const file of targetFiles) {
    const rel = relPath(root, file);
    const res = getOrScanFileEntry(file, rel, path.extname(rel), hcCfg, lexCache);
    if (res.singleHits.length > 0) {
      currentHardcodingFiles[rel] = res.singleHits.length;
      hardcodingFileDetails[rel] = res.singleHits;
    }
    for (const ref of res.spreadRefs.values()) {
      addSpreadOccurrence(buckets, res.family, ref, rel);
      if (!targetKeys) continue;
      if (!targetKeys.has(ref.key)) needles.push(ref.value);
      targetKeys.add(ref.key);
      targetFamilies.add(res.family);
    }
  }

  if (scopeSet && targetKeys.size > 0) {
    const allEligible = filterTargets(
      walkSourceFiles(root, config.roots ?? ['.'], config.extensions ?? [], config.ignore ?? [])
    );
    scanPeerSpreadFiles({ root, allEligible, scopeSet, targetKeys, targetFamilies, needles, hcCfg, relPath, lexCache, buckets });
  }

  const { currentHardcodingSpread, hardcodingSpreadDetails } = buildSpreadSummary(buckets, hcCfg);
  return {
    currentHardcodingFiles, hardcodingFileDetails,
    currentHardcodingSpread, hardcodingSpreadDetails, measuredHardcodingSpreadKeys: targetKeys,
  };
}

const USER_PATH_HINT = {
  '.py': 'Path.home() / ..., os.environ[...]',
  '.rs': 'std::env::var("HOME")',
  '.go': 'os.UserHomeDir()',
};
const CRASH_IDIOM = { '.py': "os.environ['VAR']", '.rs': 'env::var("VAR")?' };

function formatSingleHitRemediation(hits, ext = '', configEntry = null) {
  const kinds = new Set(hits.map(h => h.kind));
  const target = configEntry ? `'${configEntry}'` : 'a single env/config module';
  if (kinds.has('env-fallback')) {
    const idiom = CRASH_IDIOM[ext] ?? 'throw if missing';
    return `read & validate in ${target} with Crash Early (${idiom}) — do NOT bypass via if/ternary/temp-var fallback; ` +
      "ask user to approve '// ratchet-ignore:hardcoding' only if a fixed default is genuinely required";
  }
  if (kinds.has('user-path')) {
    return `replace personal path with ${USER_PATH_HINT[ext] ?? 'path.join(os.homedir(), ...), env var'}, or repo-relative path`;
  }
  return `use dynamic port ('127.0.0.1:0' + port var), inject endpoint from ${target}, ` +
    "or ask user to approve '// ratchet-ignore:hardcoding' for an intentional fixed daemon default";
}

export function formatHardcodingSpreadGuidance(kind, configEntry = null) {
  const target = configEntry ? `existing '${configEntry}'` : 'one shared env/config module';
  if (kind === 'env') {
    return `consolidate env reading & Crash-Early validation into ${target} and import parsed config (do NOT read env directly across business files)`;
  }
  if (kind === 'config-path') {
    return 'route shared data/file paths through one Data Gateway/store module (seal callers with boundaries.rules[].denyPaths) ' +
      `or export once from a single domain module (do NOT invent new env vars for static paths); if env-dependent, centralize in ${target}`;
  }
  return `if static across environments, export once from a single domain constants module (do NOT invent new env vars for static paths/URLs); ` +
    `if env-dependent, centralize in ${target}`;
}

function checkHardcodingStepDown(count, baseline, headBaseline, boyEnabled, touched) {
  if (!boyEnabled || !touched || baseline <= 0 || count > baseline) return null;
  const refBaseline = Math.max(baseline, headBaseline ?? 0);
  const requiredCap = Math.max(0, refBaseline - 1);
  return count > requiredCap ? { requiredCap, refBaseline } : null;
}

function formatHitsPreview(hits) {
  return hits.slice(0, 3).map(h => `L${h.line} [${h.kind}] ${h.detail}`).join('; ');
}

function evaluateHardcodingFiles(m, hcCfg, scopeSet, step, errors, tightenHints) {
  for (const [file, hits] of Object.entries(m.hardcodingFileDetails ?? {})) {
    const allowed = hcCfg.baseline.files[file] ?? 0;
    if (hits.length > allowed) {
      errors.push(
        `[hardcoding] ${file}:${hits[0].line} ${hits.length} > baseline ${allowed} (${formatHitsPreview(hits)}) — ` +
          `FIX: ${formatSingleHitRemediation(hits, path.extname(file), hcCfg.configEntry)}`
      );
      continue;
    }
    if (hits.length < allowed) {
      tightenHints.push(`hardcoding · ${file} reduced to ${hits.length} (baseline ${allowed})`);
      continue;
    }
    const req = checkHardcodingStepDown(
      hits.length, allowed, step.boyEnabled && step.changedRelSet?.has(file) ? step.getHeadCfg()?.hardcoding?.baseline?.files?.[file] : 0,
      step.boyEnabled, Boolean(step.changedRelSet?.has(file))
    );
    if (req) {
      const changedLines = step.getChangedLines(file);
      const touchedDebt = changedLines === null || hits.some(h => changedLines.has(h.line));
      if (touchedDebt) {
        errors.push(
          `[boy-scout:hardcoding] ${file}:${hits[0].line} modified file with legacy hardcoding debt (${hits.length} > step-down cap ` +
            `${req.requiredCap}, baseline ${req.refBaseline}: ${formatHitsPreview(hits)}) — clean at least ${hits.length - req.requiredCap} hit(s): ` +
            formatSingleHitRemediation(hits, path.extname(file), hcCfg.configEntry)
        );
      } else {
        (m.boyScoutWarnings ??= []).push(
          `[yellow-zone] [boy-scout:hardcoding] ${file}:${hits[0].line} unrelated edit in file with legacy hardcoding debt ` +
            `(${hits.length} hit(s): ${formatHitsPreview(hits)}) — clean when touching those lines`
        );
      }
    }
  }
  for (const [file, allowed] of Object.entries(hcCfg.baseline.files)) {
    if (scopeSet && !scopeSet.has(file)) continue;
    if (allowed > 0 && !(file in (m.currentHardcodingFiles ?? {}))) {
      tightenHints.push(`hardcoding · ${file} cleaned (baseline ${allowed})`);
    }
  }
}

function evaluateHardcodingSpread(m, hcCfg, scopeSet, step, errors, tightenHints) {
  for (const [key, detail] of Object.entries(m.hardcodingSpreadDetails ?? {})) {
    const allowed = hcCfg.baseline.spread[key] ?? 0;
    const kindTag = detail.kind === 'env' ? 'env-spread' : 'literal-drift';
    const peerList = detail.files.slice(0, 4).join(', ');
    if (detail.count > allowed) {
      errors.push(
        `[hardcoding] ${detail.firstFile}:${detail.firstLine} [${kindTag}] '${detail.value}' duplicated across ${detail.count} files ` +
          `(${peerList}) > baseline ${allowed} — FIX: ${formatHardcodingSpreadGuidance(detail.kind, hcCfg.configEntry)}`
      );
      continue;
    }
    if (detail.count < allowed) {
      tightenHints.push(`hardcoding-spread ${key} reduced to ${detail.count} files (baseline ${allowed})`);
      continue;
    }
    const touchedFiles = step.boyEnabled && step.changedRelSet ? detail.files.filter(f => step.changedRelSet.has(f)) : [];
    const req = checkHardcodingStepDown(
      detail.count, allowed, touchedFiles.length > 0 ? step.getHeadCfg()?.hardcoding?.baseline?.spread?.[key] : 0,
      step.boyEnabled, touchedFiles.length > 0
    );
    if (req) {
      const debtTouchedFile = touchedFiles.find(f => {
        const cl = step.getChangedLines(f);
        const ln = detail.fileLines?.[f];
        return cl === null || (ln !== undefined && cl.has(ln));
      });
      if (debtTouchedFile) {
        const line = detail.fileLines?.[debtTouchedFile] ?? detail.firstLine;
        errors.push(
          `[boy-scout:hardcoding] ${debtTouchedFile}:${line} [${kindTag}] touched file participating in legacy '${detail.value}' spread ` +
            `(${detail.count} files > step-down cap ${req.requiredCap}, baseline ${req.refBaseline}: ${peerList}) — ` +
            formatHardcodingSpreadGuidance(detail.kind, hcCfg.configEntry)
        );
      } else {
        const touchedFile = touchedFiles[0];
        const line = detail.fileLines?.[touchedFile] ?? detail.firstLine;
        (m.boyScoutWarnings ??= []).push(
          `[yellow-zone] [boy-scout:hardcoding] ${touchedFile}:${line} [${kindTag}] unrelated edit in file participating in legacy ` +
            `'${detail.value}' spread (${detail.count} files: ${peerList}) — consolidate when touching that line`
        );
      }
    }
  }
  const measuredKeys = m.measuredHardcodingSpreadKeys;
  for (const [key, allowed] of Object.entries(hcCfg.baseline.spread)) {
    if (scopeSet && (!measuredKeys || !measuredKeys.has(key))) continue;
    if (allowed > 0 && !(key in (m.currentHardcodingSpread ?? {}))) {
      tightenHints.push(`hardcoding-spread ${key} consolidated to single source (baseline ${allowed})`);
    }
  }
}

export function evaluateHardcoding(m, config, scopeSet, errors, tightenHints, stepCtx = {}) {
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  if (hcCfg.mode !== 'error') return;
  const boyCfg = stepCtx.boyCfg ?? resolveBoyScoutConfig(config.boyScout);
  const step = {
    boyEnabled: Boolean(boyCfg.enabled),
    changedRelSet: stepCtx.changedRelSet ?? null,
    getHeadCfg: () => (stepCtx.root && stepCtx.headCache ? getHeadRatchetConfig(stepCtx.root, stepCtx.headCache) : null),
    getChangedLines: rel => (stepCtx.root && stepCtx.headCache ? getChangedLineSetForFile(stepCtx.root, rel, null, stepCtx.headCache) : null),
  };
  evaluateHardcodingFiles(m, hcCfg, scopeSet, step, errors, tightenHints);
  evaluateHardcodingSpread(m, hcCfg, scopeSet, step, errors, tightenHints);
}

export function formatHardcodingWarnings(m, config) {
  const warnings = [...(m.boyScoutWarnings ?? [])];
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  if (hcCfg.mode !== 'warn') return warnings;
  for (const [file, hits] of Object.entries(m.hardcodingFileDetails ?? {})) {
    const allowed = hcCfg.baseline.files[file] ?? 0;
    if (hits.length > allowed) {
      warnings.push(`[yellow-zone] [hardcoding] ${file}:${hits[0].line} ${hits.length} > baseline ${allowed} (${formatHitsPreview(hits)})`);
    }
  }
  for (const [key, detail] of Object.entries(m.hardcodingSpreadDetails ?? {})) {
    const allowed = hcCfg.baseline.spread[key] ?? 0;
    if (detail.count > allowed) {
      const kindTag = detail.kind === 'env' ? 'env-spread' : 'literal-drift';
      const peers = detail.files.slice(0, 4).join(', ');
      warnings.push(`[yellow-zone] [hardcoding] ${detail.firstFile}:${detail.firstLine} [${kindTag}] '${detail.value}' (${detail.count}f: ${peers})`);
    }
  }
  return warnings;
}

export function evaluatePreEditHardcoding(ctx) {
  const { rel, ext, oldContent, projectedContent, newDirectives, newLex, newCodeWithStringsLines, config, getOldCtx, denyErrors } = ctx;
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  if (hcCfg.mode !== 'error' || !isHardcodingTarget(rel, ext, config, hcCfg)) return;

  const newScan = scanHardcodingInFile(projectedContent, ext, newDirectives, {
    config: hcCfg, rel, codeWithStringsLines: newCodeWithStringsLines ?? newLex?.codeWithStringsLines,
  });
  if (newScan.singleHits.length === 0) return;

  const oldCtx = oldContent ? getOldCtx() : null;
  const oldScan = oldContent
    ? scanHardcodingInFile(oldContent, ext, oldCtx.directives, {
        config: hcCfg, rel, codeWithStringsLines: oldCtx.lex?.codeWithStringsLines,
      })
    : { singleHits: [] };

  const allowedSingle = Math.max(hcCfg.baseline.files[rel] ?? 0, oldScan.singleHits.length);
  if (newScan.singleHits.length > allowedSingle) {
    denyErrors.push(
      `[pre-edit:hardcoding] ${rel}:${newScan.singleHits[0].line} ${newScan.singleHits.length} > allowed ${allowedSingle} ` +
        `(${formatHitsPreview(newScan.singleHits)}) — ${formatSingleHitRemediation(newScan.singleHits, ext, hcCfg.configEntry)}`
    );
  }
}

export function evaluateAddedTextHardcoding({ rel, ext, addedText, config, denyErrors }) {
  const hcCfg = resolveHardcodingConfig(config.hardcoding);
  if (hcCfg.mode !== 'error' || !isHardcodingTarget(rel, ext, config, hcCfg)) return;
  const res = scanHardcodingInFile(addedText, ext, null, { config: hcCfg, rel });
  if (res.singleHits.length === 0) return;
  const preview = res.singleHits.slice(0, 3).map(h => `[${h.kind}] ${h.detail}`).join('; ');
  denyErrors.push(
    `[pre-edit:hardcoding] ${rel}: ${res.singleHits.length} hardcoded violation(s) in new code (${preview}) — ` +
      formatSingleHitRemediation(res.singleHits, ext, hcCfg.configEntry)
  );
}
