import path from 'node:path';
import { scanFileLex } from '../lexer.mjs';

const GO_STDLIB_PACKAGES = new Set(
  (
    'archive archive/tar archive/zip arena bufio builtin bytes cmp compress compress/bzip2 compress/flate ' +
    'compress/gzip compress/lzw compress/zlib container container/heap container/list container/ring context ' +
    'crypto crypto/aes crypto/cipher crypto/des crypto/dsa crypto/ecdh crypto/ecdsa crypto/ed25519 ' +
    'crypto/elliptic crypto/fips140 crypto/hkdf crypto/hmac crypto/md5 crypto/mlkem crypto/pbkdf2 crypto/rand ' +
    'crypto/rc4 crypto/rsa crypto/sha1 crypto/sha256 crypto/sha3 crypto/sha512 crypto/subtle crypto/tls ' +
    'crypto/x509 crypto/x509/pkix database database/sql database/sql/driver debug debug/buildinfo debug/dwarf ' +
    'debug/elf debug/gosym debug/macho debug/pe debug/plan9obj embed encoding encoding/ascii85 encoding/asn1 ' +
    'encoding/base32 encoding/base64 encoding/binary encoding/csv encoding/gob encoding/hex encoding/json ' +
    'encoding/pem encoding/xml errors expvar flag fmt go/ast go/build go/build/constraint go/constant go/doc ' +
    'go/doc/comment go/format go/importer go/parser go/printer go/scanner go/token go/types go/version hash ' +
    'hash/adler32 hash/crc32 hash/crc64 hash/fnv hash/maphash html html/template image image/color ' +
    'image/color/palette image/draw image/gif image/jpeg image/png index/suffixarray io io/fs io/ioutil iter ' +
    'log log/slog log/syslog maps math math/big math/bits math/cmplx math/rand math/rand/v2 mime mime/multipart ' +
    'mime/quotedprintable net net/http net/http/cgi net/http/cookiejar net/http/fcgi net/http/httptest ' +
    'net/http/httptrace net/http/httputil net/http/pprof net/mail net/netip net/rpc net/rpc/jsonrpc net/smtp ' +
    'net/textproto net/url os os/exec os/signal os/user path path/filepath plugin reflect regexp regexp/syntax ' +
    'runtime runtime/asan runtime/cgo runtime/coverage runtime/debug runtime/metrics runtime/msan runtime/pprof ' +
    'runtime/race runtime/trace slices sort strconv strings structs sync sync/atomic syscall testing ' +
    'testing/fstest testing/iotest testing/quick testing/slogtest text/scanner text/tabwriter text/template ' +
    'text/template/parse time time/tzdata unicode unicode/utf16 unicode/utf8 unique unsafe weak'
  ).split(' ')
);

const GO_MOD_LINE_RE = /^\s*module\s+(?:"([^"]+)"|`([^`]+)`|([^\s/]+(?:\/[^\s/]+)*))/;
const GO_IMPORT_GROUP_RE = /^\s*import\s*\((.*)$/;
const GO_IMPORT_SINGLE_RE = /^\s*import(?:\s+(?:\.|_|[A-Za-z_]\w*))?\s*$/;
const GO_STRING_RE = /"([^"]+)"|`([^`]+)`/g;

export function isKnownGoStdlib(spec) {
  if (typeof spec !== 'string' || !spec) return false;
  return GO_STDLIB_PACKAGES.has(spec);
}

function parseGoModModule(text) {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    const m = GO_MOD_LINE_RE.exec(line);
    if (m) return m[1] ?? m[2] ?? m[3] ?? null;
  }
  return null;
}

function getGoModuleForDir(resolver, fromDirRel) {
  const cache = resolver.cache.go;
  if (cache.has(fromDirRel)) return cache.get(fromDirRel);

  const visited = [];
  let cur = fromDirRel;
  let found = null;
  while (true) {
    if (cache.has(cur)) {
      found = cache.get(cur);
      break;
    }
    visited.push(cur);
    const modAbs = cur === '.' ? path.join(resolver.root, 'go.mod') : path.join(resolver.root, cur, 'go.mod');
    const txt = resolver.readText(modAbs);
    if (txt !== null) {
      const modulePath = parseGoModModule(txt);
      if (modulePath) {
        found = { modulePath, modDirRel: cur };
        break;
      }
    }
    if (cur === '.') break;
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  for (const d of visited) cache.set(d, found);
  return found;
}

function extractGoStrings(strText) {
  const specs = [];
  for (const m of strText.matchAll(GO_STRING_RE)) {
    const spec = (m[1] ?? m[2] ?? '').trim();
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveGoImport(resolver, fromDirRel, goMod, raw) {
  if (goMod && (raw === goMod.modulePath || raw.startsWith(`${goMod.modulePath}/`))) {
    const sub = raw === goMod.modulePath ? '' : raw.slice(goMod.modulePath.length + 1);
    const target = goMod.modDirRel === '.'
      ? (sub || '.')
      : (sub ? `${goMod.modDirRel}/${sub}` : goMod.modDirRel);
    return { kind: 'internal', target: resolver.normalizePosix(target) || '.', isPackageTarget: true };
  }

  if (raw.startsWith('./') || raw.startsWith('../')) {
    const norm = resolver.normalizePosix(fromDirRel === '.' ? raw : path.posix.join(fromDirRel, raw));
    if (norm && !norm.startsWith('..')) {
      return { kind: 'internal', target: norm, isPackageTarget: true };
    }
  }

  const aliasMapped = resolver.resolveAlias(raw);
  if (aliasMapped) {
    return { kind: 'internal', target: aliasMapped, isPackageTarget: true };
  }

  const firstSeg = raw.split('/')[0];
  if (!firstSeg.includes('.')) {
    return { kind: 'stdlib', target: raw, isPackageTarget: false };
  }
  return { kind: 'external', target: raw, isPackageTarget: false };
}

function pushGoSpecs(specs, lineNum, strText) {
  for (const raw of extractGoStrings(strText)) specs.push({ line: lineNum, raw });
}

function processGoGroupOpen(codeLine, strLine, restCode, lineNum, specs) {
  const openPos = strLine.indexOf('(');
  const afterOpen = openPos !== -1 ? strLine.slice(openPos + 1) : '';
  if (restCode.includes(')')) {
    const strClose = afterOpen.indexOf(')');
    pushGoSpecs(specs, lineNum, strClose !== -1 ? afterOpen.slice(0, strClose) : afterOpen);
    return false;
  }
  pushGoSpecs(specs, lineNum, afterOpen);
  return true;
}

function extractGoRawSpecs(lex) {
  const { codeLines, codeWithStringsLines } = lex;
  const specs = [];
  let inGroup = false;

  for (let i = 0; i < codeLines.length; i++) {
    const codeLine = codeLines[i] ?? '';
    const strLine = codeWithStringsLines[i] ?? '';
    const lineNum = i + 1;

    if (inGroup) {
      if (codeLine.includes(')')) {
        const strClose = strLine.lastIndexOf(')');
        pushGoSpecs(specs, lineNum, strClose !== -1 ? strLine.slice(0, strClose) : strLine);
        inGroup = false;
      } else {
        pushGoSpecs(specs, lineNum, strLine);
      }
      continue;
    }

    if (!codeLine.trim()) continue;
    const grpMatch = GO_IMPORT_GROUP_RE.exec(codeLine);
    if (grpMatch) {
      inGroup = processGoGroupOpen(codeLine, strLine, grpMatch[1] ?? '', lineNum, specs);
      continue;
    }
    if (codeLine.split(';').some(stmt => GO_IMPORT_SINGLE_RE.test(stmt))) {
      pushGoSpecs(specs, lineNum, strLine);
    }
  }
  return specs;
}

export function extractGoImports(content, rel, ext, resolver, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, ext);
  const rawSpecs = extractGoRawSpecs(lex);
  if (rawSpecs.length === 0) return [];

  const fromDirRel = path.posix.dirname(rel);
  const goMod = getGoModuleForDir(resolver, fromDirRel);
  const edges = [];
  const seen = new Set();

  for (const { line, raw } of rawSpecs) {
    const resolved = resolveGoImport(resolver, fromDirRel, goMod, raw);
    const key = `${line}|${resolved.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const edge = {
      line,
      raw,
      kind: resolved.kind,
      target: resolved.target,
      importKind: 'value',
    };
    if (resolved.isPackageTarget) edge.isPackageTarget = true;
    edges.push(edge);
  }
  return edges;
}
