import path from 'node:path';
import { scanFileLex } from '../lexer.mjs';

const C_CPP_STDLIB_HEADERS = new Set(
  (
    'assert.h complex.h ctype.h errno.h fenv.h float.h inttypes.h iso646.h limits.h locale.h math.h setjmp.h ' +
    'signal.h stdalign.h stdarg.h stdatomic.h stdbit.h stdbool.h stdckdint.h stddef.h stdint.h stdio.h stdlib.h ' +
    'stdnoreturn.h string.h tgmath.h threads.h time.h uchar.h wchar.h wctype.h ' +
    'dirent.h dlfcn.h fcntl.h fnmatch.h glob.h grp.h iconv.h libgen.h netdb.h poll.h pthread.h pwd.h regex.h ' +
    'sched.h semaphore.h spawn.h strings.h syslog.h termios.h unistd.h utime.h ' +
    'Windows.h windows.h winsock2.h ws2tcpip.h process.h io.h direct.h ' +
    'algorithm any array atomic barrier bit bitset cassert cctype cerrno cfenv cfloat charconv chrono cinttypes ' +
    'climits clocale cmath codecvt compare complex concepts condition_variable coroutine csetjmp csignal cstdarg ' +
    'cstddef cstdint cstdio cstdlib cstring ctime cuchar cwchar cwctype deque exception execution expected ' +
    'filesystem flat_map flat_set format forward_list fstream functional future generator initializer_list iomanip ' +
    'ios iosfwd iostream istream iterator latch limits list locale map mdspan memory memory_resource mutex new ' +
    'numbers numeric optional ostream print queue random ranges ratio regex scoped_allocator semaphore set ' +
    'shared_mutex source_location span spanstream sstream stack stacktrace stdexcept stdfloat stop_token ' +
    'streambuf string string_view strstream syncstream system_error thread tuple type_traits typeindex typeinfo ' +
    'unordered_map unordered_set utility valarray variant vector version'
  ).split(' ')
);

const C_CPP_STDLIB_PREFIXES = ['sys/', 'arpa/', 'netinet/', 'linux/', 'mach/', 'bits/'];
const ANGLE_INCLUDE_RE = /^\s*#\s*include\s*<([^>\r\n]+)>/;
const QUOTED_INCLUDE_CODE_RE = /^\s*#\s*include\s*$/;
const QUOTED_INCLUDE_STR_RE = /^\s*#\s*include\s*"([^"\r\n]+)"/;

export function isKnownCCppStdlib(header) {
  if (typeof header !== 'string' || !header) return false;
  if (C_CPP_STDLIB_HEADERS.has(header)) return true;
  return C_CPP_STDLIB_PREFIXES.some(prefix => header.startsWith(prefix));
}

function getCCppIncludeRoots(resolver) {
  if (resolver.cache.cCpp !== undefined) return resolver.cache.cCpp;
  const roots = [];
  for (const cand of ['include', 'src']) {
    if (resolver.isDir(cand)) roots.push(cand);
  }
  roots.push('.');
  resolver.cache.cCpp = roots;
  return roots;
}

function findUnderRoots(resolver, roots, header) {
  const clean = resolver.normalizePosix(header);
  if (!clean || clean.startsWith('..')) return null;
  for (const r of roots) {
    const cand = r === '.' ? clean : `${r}/${clean}`;
    if (resolver.isFile(cand)) return cand;
  }
  return null;
}

function resolveQuotedInclude(resolver, fromDirRel, raw) {
  const aliasMapped = resolver.resolveAlias(raw);
  if (aliasMapped) return { kind: 'internal', target: aliasMapped };

  const relCand = resolver.normalizePosix(fromDirRel === '.' ? raw : path.posix.join(fromDirRel, raw));
  if (relCand && !relCand.startsWith('..') && resolver.isFile(relCand)) {
    return { kind: 'internal', target: relCand };
  }

  const rootHit = findUnderRoots(resolver, getCCppIncludeRoots(resolver), raw);
  if (rootHit) return { kind: 'internal', target: rootHit };

  if (relCand && !relCand.startsWith('..')) return { kind: 'internal', target: relCand };
  return { kind: 'external', target: raw };
}

function resolveAngleInclude(resolver, raw) {
  if (isKnownCCppStdlib(raw)) return { kind: 'stdlib', target: raw };

  const aliasMapped = resolver.resolveAlias(raw);
  if (aliasMapped) return { kind: 'internal', target: aliasMapped };

  const roots = getCCppIncludeRoots(resolver).filter(r => r !== '.');
  const localHit = findUnderRoots(resolver, roots, raw);
  if (localHit) return { kind: 'internal', target: localHit };

  return { kind: 'external', target: raw };
}

export function extractCCppImports(content, rel, ext, resolver, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, ext);
  const { codeLines, codeWithStringsLines } = lex;
  const fromDirRel = path.posix.dirname(rel);
  const edges = [];
  const seen = new Set();

  for (let i = 0; i < codeLines.length; i++) {
    const codeLine = codeLines[i] ?? '';
    if (!codeLine.includes('#')) continue;

    let raw = null;
    let isQuoted = false;
    const angleMatch = ANGLE_INCLUDE_RE.exec(codeLine);
    if (angleMatch) {
      raw = angleMatch[1].trim();
    } else if (QUOTED_INCLUDE_CODE_RE.test(codeLine)) {
      const strMatch = QUOTED_INCLUDE_STR_RE.exec(codeWithStringsLines[i] ?? '');
      if (strMatch) {
        raw = strMatch[1].trim();
        isQuoted = true;
      }
    }
    if (!raw) continue;

    const resolved = isQuoted
      ? resolveQuotedInclude(resolver, fromDirRel, raw)
      : resolveAngleInclude(resolver, raw);
    const lineNum = i + 1;
    const key = `${lineNum}|${resolved.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ line: lineNum, raw, kind: resolved.kind, target: resolved.target, importKind: 'value' });
  }
  return edges;
}
