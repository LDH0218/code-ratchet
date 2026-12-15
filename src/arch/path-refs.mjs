import path from 'node:path';

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WEB_ASSET_DIRS = new Set(['public', 'assets', 'static', 'images', 'img', 'icons', 'media', 'fonts']);
const WEB_ATTR_BEFORE_RE = /(?:\b(?:src|href|poster|srcSet|url|background|backgroundImage)\s*[:=]\s*|\burl\s*\(\s*)$/i;
const PATH_CALL_HEAD_RE = /\b(?:path(?:\.posix|\.win32)?\.(?:join|resolve)|os\.path\.join|filepath\.Join|Path(?:Buf)?::(?:from|new)|Path)\s*\(/g;
const DOT_JOIN_RE = /\.join\s*\(\s*(['"`])([^'"`\n]{1,120})\1\s*\)/g;
const LITERAL_RE = /(['"`])((?:\\.|(?!\1)[^\\\n]){1,180})\1/g;

function normalizeRefPath(raw) {
  let clean = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!clean || URL_SCHEME_RE.test(clean)) return null;
  clean = clean.split(/[?#]/)[0].trim();
  if (!clean) return null;
  // Normalize template interpolations like data/${id}/foo.json -> data/*/foo.json
  clean = clean.replace(/\$\{[^}]*\}/g, '*');
  clean = clean.replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '').replace(/^\/+/, '');
  const norm = path.posix.normalize(clean);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return null;
  return norm.replace(/\/+$/, '');
}

function matchDirPrefix(norm, dirSet) {
  const slash = norm.indexOf('/');
  const head = slash === -1 ? norm : norm.slice(0, slash);
  if (dirSet && !dirSet.has(head)) return null;
  return head;
}

function extractStringLiteralRefs(line, lineNum, dirSet, opts, out, seen) {
  LITERAL_RE.lastIndex = 0;
  for (const m of line.matchAll(LITERAL_RE)) {
    const raw = m[2];
    if (!raw || raw.length < 3 || raw.length > 180 || /\s/.test(raw) || URL_SCHEME_RE.test(raw)) continue;
    if (!raw.includes('/')) continue;
    const norm = normalizeRefPath(raw);
    if (!norm || !norm.includes('/')) continue;
    const dir = matchDirPrefix(norm, dirSet);
    if (!dir) continue;
    // Skip leading-slash web URLs inside JSX/CSS src/href/url(...) for public/assets unless explicitly allowed
    const isLeadingSlash = raw.startsWith('/');
    if (isLeadingSlash && !opts.allowWebAssetLeadingSlash && WEB_ASSET_DIRS.has(dir)) {
      const before = line.slice(Math.max(0, m.index - 32), m.index);
      if (WEB_ATTR_BEFORE_RE.test(before)) continue;
    }
    const key = `${lineNum}::${norm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ line: lineNum, dir, target: norm, raw, viaConstructor: false });
  }
}

function extractConstructorSegments(argsText) {
  const segs = [];
  LITERAL_RE.lastIndex = 0;
  for (const m of argsText.matchAll(LITERAL_RE)) {
    const val = m[2].trim();
    if (!val || URL_SCHEME_RE.test(val) || /\s/.test(val)) continue;
    segs.push(val);
  }
  return segs;
}

function findBalancedParenEnd(line, openIdx) {
  let depth = 1;
  let quote = null;
  for (let i = openIdx + 1; i < line.length && i - openIdx <= 260; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

function extractPathCallRefs(line, lineNum, dirSet, out, seen) {
  PATH_CALL_HEAD_RE.lastIndex = 0;
  for (const m of line.matchAll(PATH_CALL_HEAD_RE)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findBalancedParenEnd(line, openIdx);
    if (closeIdx === -1) continue;
    const argsText = line.slice(openIdx + 1, closeIdx);
    const segs = extractConstructorSegments(argsText);
    if (segs.length === 0) continue;
    for (let i = 0; i < segs.length; i++) {
      const segNorm = normalizeRefPath(segs[i]);
      if (!segNorm) continue;
      const dir = matchDirPrefix(segNorm, dirSet);
      if (!dir) continue;
      const tail = segs.slice(i + 1).map(s => normalizeRefPath(s)).filter(Boolean);
      const combined = tail.length > 0 ? path.posix.normalize(`${segNorm}/${tail.join('/')}`) : segNorm;
      const key = `${lineNum}::${combined}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ line: lineNum, dir, target: combined, raw: line.slice(m.index, closeIdx + 1).slice(0, 80), viaConstructor: true });
      break;
    }
  }
  DOT_JOIN_RE.lastIndex = 0;
  for (const m of line.matchAll(DOT_JOIN_RE)) {
    const segNorm = normalizeRefPath(m[2]);
    if (!segNorm) continue;
    const dir = matchDirPrefix(segNorm, dirSet);
    if (!dir) continue;
    const key = `${lineNum}::${segNorm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ line: lineNum, dir, target: segNorm, raw: m[0], viaConstructor: true });
  }
}

/**
 * Extract top-level directory prefixes from path glob patterns (e.g. "data/**" -> ["data"]).
 * Returns null if any pattern is a wildcard/regex that cannot be narrowed to static prefixes.
 */
export function extractDirPrefixesFromPatterns(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const dirs = new Set();
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (raw.startsWith('re:')) return null;
    const clean = raw.replace(/^path:/, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const first = clean.split('/')[0];
    if (!first || first.includes('*') || first.includes('?')) return null;
    dirs.add(first);
  }
  return [...dirs];
}

/**
 * Extract explicit repository-relative path references from comment-stripped source lines.
 * Covers string/template literals ("data/foo.json", `data/${id}`) and multi-segment path constructors
 * (path.join(..., "data", "foo"), os.path.join, filepath.Join, Path::new).
 */
export function extractRepoPathRefs(codeWithStringsLines, targetDirNames = null, opts = {}) {
  if (!Array.isArray(codeWithStringsLines) || codeWithStringsLines.length === 0) return [];
  const dirSet = Array.isArray(targetDirNames) ? new Set(targetDirNames.filter(Boolean)) : null;
  if (dirSet && dirSet.size === 0) return [];
  const dirTokens = dirSet ? [...dirSet] : null;
  const out = [];
  const seen = new Set();

  for (let i = 0; i < codeWithStringsLines.length; i++) {
    const line = codeWithStringsLines[i];
    if (!line || line.length < 4) continue;
    if (dirTokens && !dirTokens.some(tok => line.includes(tok))) continue;
    const lineNum = i + 1;
    extractStringLiteralRefs(line, lineNum, dirSet, opts, out, seen);
    extractPathCallRefs(line, lineNum, dirSet, out, seen);
  }
  return out;
}
