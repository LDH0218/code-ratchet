import path from 'node:path';
import { scanFileLex } from '../lexer.mjs';

const PYTHON_STDLIB_MODULES = new Set(
  (
    '__future__ abc aifc argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii binhex ' +
    'bisect builtins bz2 calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall ' +
    'concurrent configparser contextlib contextvars copy copyreg cProfile crypt csv ctypes curses dataclasses ' +
    'datetime dbm decimal difflib dis distutils doctest email encodings enum errno faulthandler fcntl filecmp ' +
    'fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp gzip hashlib heapq ' +
    'hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 ' +
    'linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt ' +
    'multiprocessing netrc nis nntplib numbers operator optparse os ossaudiodev pathlib pdb pickle pickletools ' +
    'pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc ' +
    'queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex ' +
    'shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 ssl stat statistics string ' +
    'stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios ' +
    'test textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle ' +
    'turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg ' +
    'winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo'
  ).split(' ')
);

const PY_IDENT_RE = /^[A-Za-z_]\w*$/;
const PY_DOTTED_RE = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
const PY_LOWER_MOD_RE = /^[a-z_][a-z0-9_]*$/;
const PY_IMPORT_RE = /^\s*import\s+(.+)$/;
const PY_FROM_RE = /^\s*from\s+(\.+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?\s+import\s+(.*)$/;
const PY_TYPE_CHECKING_RE = /^(\s*)if\s+(?:typing\.)?TYPE_CHECKING\s*:/;
const TOML_SECTION_RE = /^\s*\[([^\]]+)\]\s*$/;

function isKnownPythonStdlib(modName) {
  if (typeof modName !== 'string' || !modName) return false;
  const top = modName.split('.')[0];
  return PYTHON_STDLIB_MODULES.has(top);
}

function extractQuotedStrings(text) {
  const out = [];
  for (const m of text.matchAll(/["']([^"']+)["']/g)) {
    if (m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

function collectTomlValue(lines, startIdx, rhsStart, resolver) {
  let buf = rhsStart;
  let depth = 0;
  for (const ch of buf) {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  let idx = startIdx;
  while (depth > 0 && idx + 1 < lines.length) {
    idx++;
    const next = resolver.stripHashComment(lines[idx]);
    buf += ` ${next}`;
    for (const ch of next) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
    }
  }
  return { val: buf.trim(), endIdx: idx };
}

function pushPyRoot(roots, resolver, candidate) {
  const norm = resolver.normalizePosix(candidate || '.');
  if (!norm || norm.startsWith('..')) return;
  if (!roots.includes(norm)) roots.push(norm);
}

function parsePyprojectRoots(text, resolver) {
  const roots = [];
  const lines = text.split('\n');
  let section = '';

  for (let i = 0; i < lines.length; i++) {
    const clean = resolver.stripHashComment(lines[i]).trim();
    if (!clean) continue;
    const secMatch = TOML_SECTION_RE.exec(clean);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) continue;
    const key = clean.slice(0, eqIdx).trim();
    const { val, endIdx } = collectTomlValue(lines, i, clean.slice(eqIdx + 1), resolver);
    i = endIdx;

    if (section === 'tool.setuptools.packages.find' && key === 'where') {
      for (const s of extractQuotedStrings(val)) pushPyRoot(roots, resolver, s);
    } else if (section === 'tool.setuptools' && key === 'package-dir') {
      const m = /["']\s*["']\s*=\s*["']([^"']+)["']/.exec(val);
      if (m) pushPyRoot(roots, resolver, m[1]);
    } else if ((section === 'tool.hatch.build.targets.wheel' || section === 'tool.hatch.build') && key === 'packages') {
      for (const pkg of extractQuotedStrings(val)) {
        const normPkg = resolver.normalizePosix(pkg);
        const parent = path.posix.dirname(normPkg);
        pushPyRoot(roots, resolver, parent === '.' ? '.' : parent);
      }
    } else if (section === 'tool.poetry' && key === 'packages') {
      for (const m of val.matchAll(/\bfrom\s*=\s*["']([^"']+)["']/g)) {
        pushPyRoot(roots, resolver, m[1]);
      }
    } else if (section === 'tool.pytest.ini_options' && key === 'pythonpath') {
      for (const s of extractQuotedStrings(val)) pushPyRoot(roots, resolver, s);
    }
  }
  return roots;
}

function getPythonRoots(resolver) {
  if (resolver.cache.python !== undefined) return resolver.cache.python;
  const roots = [];
  const pyprojectAbs = path.join(resolver.root, 'pyproject.toml');
  const txt = resolver.readText(pyprojectAbs);
  if (txt !== null) {
    for (const r of parsePyprojectRoots(txt, resolver)) pushPyRoot(roots, resolver, r);
  }
  if (resolver.isDir('src')) pushPyRoot(roots, resolver, 'src');
  pushPyRoot(roots, resolver, '.');
  resolver.cache.python = roots;
  return roots;
}

function resolveExistingPyPath(resolver, baseRel) {
  const norm = resolver.normalizePosix(baseRel);
  if (!norm || norm.startsWith('..')) return null;
  if (resolver.isFile(`${norm}.py`)) return `${norm}.py`;
  if (resolver.isFile(`${norm}/__init__.py`)) return `${norm}/__init__.py`;
  return null;
}

function resolveAbsolutePyModule(resolver, modPath) {
  const parts = modPath.split('.');
  const subPath = parts.join('/');
  const roots = getPythonRoots(resolver);

  for (const r of roots) {
    const base = r === '.' ? subPath : `${r}/${subPath}`;
    const hit = resolveExistingPyPath(resolver, base);
    if (hit) return { kind: 'internal', target: hit };
    if (resolver.isDir(base)) return { kind: 'internal', target: base };
  }

  const aliasMapped = resolver.resolveAlias(modPath);
  if (aliasMapped) {
    const hit = resolveExistingPyPath(resolver, aliasMapped);
    return { kind: 'internal', target: hit ?? `${aliasMapped}.py` };
  }

  if (isKnownPythonStdlib(modPath)) return { kind: 'stdlib', target: modPath };

  if (parts.length >= 2) {
    const topPkg = parts[0];
    for (const r of roots) {
      const topDir = r === '.' ? topPkg : `${r}/${topPkg}`;
      if (resolver.isDir(topDir)) {
        const base = r === '.' ? subPath : `${r}/${subPath}`;
        return { kind: 'internal', target: `${base}.py` };
      }
    }
  }

  return { kind: 'external', target: modPath };
}

function resolveRelativeBaseDir(fromDirRel, dotsLen) {
  const ups = dotsLen - 1;
  let cur = fromDirRel;
  for (let u = 0; u < ups; u++) {
    if (cur === '.' || cur === '') return null;
    cur = path.posix.dirname(cur);
  }
  return cur;
}

function resolveRelativePyFrom(resolver, fromDirRel, dots, mod, names) {
  const baseDir = resolveRelativeBaseDir(fromDirRel, dots.length);
  if (baseDir === null) return [{ raw: `${dots}${mod}`, kind: 'external', target: `${dots}${mod}` }];

  const modSub = mod ? mod.split('.').join('/') : '';
  const modBase = modSub ? (baseDir === '.' ? modSub : `${baseDir}/${modSub}`) : baseDir;
  const results = [];

  if (!mod) {
    for (const name of names) {
      if (name === '*') {
        const hit = resolveExistingPyPath(resolver, baseDir);
        results.push({ raw: `${dots}*`, kind: 'internal', target: hit ?? `${baseDir}/__init__.py` });
        continue;
      }
      const candBase = baseDir === '.' ? name : `${baseDir}/${name}`;
      const hit = resolveExistingPyPath(resolver, candBase);
      results.push({ raw: `${dots}${name}`, kind: 'internal', target: hit ?? `${candBase}.py` });
    }
    return results;
  }

  const exactModHit = resolveExistingPyPath(resolver, modBase);
  const modIsDir = resolver.isDir(modBase);
  for (const name of names) {
    if (name !== '*') {
      const subCand = `${modBase}/${name}`;
      const subHit = resolveExistingPyPath(resolver, subCand);
      if (subHit) {
        results.push({ raw: `${dots}${mod}.${name}`, kind: 'internal', target: subHit });
        continue;
      }
    }
    if (exactModHit) {
      results.push({ raw: `${dots}${mod}`, kind: 'internal', target: exactModHit });
    } else if (name !== '*' && (modIsDir || (!mod.includes('.') && PY_LOWER_MOD_RE.test(name)))) {
      results.push({ raw: `${dots}${mod}.${name}`, kind: 'internal', target: `${modBase}/${name}.py` });
    } else {
      results.push({ raw: `${dots}${mod}`, kind: 'internal', target: `${modBase}.py` });
    }
  }
  return results;
}

function resolveAbsolutePyFrom(resolver, mod, names) {
  const results = [];
  const roots = getPythonRoots(resolver);
  const modSub = mod.split('.').join('/');

  for (const name of names) {
    if (name !== '*') {
      const fullSub = `${modSub}/${name}`;
      let subHit = null;
      for (const r of roots) {
        const hit = resolveExistingPyPath(resolver, r === '.' ? fullSub : `${r}/${fullSub}`);
        if (hit) {
          subHit = hit;
          break;
        }
      }
      if (subHit) {
        results.push({ raw: `${mod}.${name}`, kind: 'internal', target: subHit });
        continue;
      }
    }
    const baseRes = resolveAbsolutePyModule(resolver, mod);
    results.push({ raw: mod, kind: baseRes.kind, target: baseRes.target });
  }
  return results;
}

function parsePyImportNames(rawList) {
  const cleaned = rawList.replace(/^\(/, '').replace(/\)$/, '');
  const names = [];
  for (const part of cleaned.split(',')) {
    const item = part.trim().split(/\s+as\s+/)[0].trim();
    if (item === '*' || PY_IDENT_RE.test(item)) names.push(item);
  }
  return names;
}

function collectLogicalPyLine(codeLines, startIdx) {
  let text = codeLines[startIdx] ?? '';
  let idx = startIdx;
  let parenDepth = 0;
  const countParens = s => {
    for (const ch of s) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    }
  };
  countParens(text);
  while (idx + 1 < codeLines.length && (parenDepth > 0 || text.trimEnd().endsWith('\\'))) {
    if (text.trimEnd().endsWith('\\')) text = text.trimEnd().slice(0, -1);
    idx++;
    const next = codeLines[idx] ?? '';
    countParens(next);
    text += ` ${next}`;
  }
  return { text, endIdx: idx };
}

function pushUniqueEdges(edges, seen, line, importKind, items) {
  for (const item of items) {
    const key = `${line}|${item.target}|${importKind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ line, raw: item.raw, kind: item.kind, target: item.target, importKind });
  }
}

export function extractPythonImports(content, rel, ext, resolver, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, ext);
  const { codeLines } = lex;
  const fromDirRel = path.posix.dirname(rel);
  const edges = [];
  const seen = new Set();
  let typeCheckingIndent = -1;

  for (let i = 0; i < codeLines.length; i++) {
    const rawLine = codeLines[i] ?? '';
    if (!rawLine.trim()) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (typeCheckingIndent !== -1 && indent <= typeCheckingIndent) {
      typeCheckingIndent = -1;
    }
    const tcMatch = PY_TYPE_CHECKING_RE.exec(rawLine);
    if (tcMatch) {
      typeCheckingIndent = tcMatch[1].length;
      continue;
    }

    const trimmed = rawLine.trimStart();
    if (!trimmed.startsWith('import ') && !trimmed.startsWith('from ')) continue;

    const lineNum = i + 1;
    const importKind = typeCheckingIndent !== -1 ? 'type' : 'value';
    const { text, endIdx } = collectLogicalPyLine(codeLines, i);
    i = endIdx;

    for (const stmt of text.split(';')) {
      const s = stmt.trim();
      if (!s) continue;
      const fromMatch = PY_FROM_RE.exec(s);
      if (fromMatch) {
        const dots = fromMatch[1] ?? '';
        const mod = fromMatch[2] ?? '';
        if (!dots && !mod) continue;
        const names = parsePyImportNames(fromMatch[3] ?? '');
        if (names.length === 0) continue;
        const resolved = dots
          ? resolveRelativePyFrom(resolver, fromDirRel, dots, mod, names)
          : resolveAbsolutePyFrom(resolver, mod, names);
        pushUniqueEdges(edges, seen, lineNum, importKind, resolved);
        continue;
      }

      const impMatch = PY_IMPORT_RE.exec(s);
      if (!impMatch) continue;
      const items = [];
      for (const part of impMatch[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim();
        if (!PY_DOTTED_RE.test(mod)) continue;
        const res = resolveAbsolutePyModule(resolver, mod);
        items.push({ raw: mod, kind: res.kind, target: res.target });
      }
      pushUniqueEdges(edges, seen, lineNum, importKind, items);
    }
  }
  return edges;
}
