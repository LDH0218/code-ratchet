import fs from 'node:fs';
import path from 'node:path';
import { scanFileLex } from '../lexer.mjs';

const RUST_TEST_STOP_RE = /^\s*#\[cfg\((?:test\b|all\([^)]*\btest\b)/;
const RUST_MOD_DECL_RE = /(?:^|[;{}\]])\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/g;
const RUST_USE_START_RE = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/g;
const RUST_INLINE_PATH_RE = /(?<![A-Za-z0-9_:])(?:::)?(crate|super|self|std|core|alloc)((?:::[A-Za-z_]\w*)+)/g;
const RUST_STDLIB_ROOTS = new Set(['std', 'core', 'alloc']);
const RUST_UPPER_IDENT_RE = /^[A-Z]/;
const RUST_VIS_IN_RE = /\bin\s+$/;
const RUST_PATH_ATTR_RE = /^\s*#\[\s*path\s*=\s*"([^"]+)"\s*\]\s*$/;
const RUST_PATH_ATTR_HINT_RE = /#\[\s*path\s*=/;
const RUST_ATTRS_ONLY_RE = /^(?:\s*#\[[^\]]*\])*\s*$/;
const MAX_USE_TREE_DEPTH = 16;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectTomlStringArray(lines, startIdx, initialVal, resolver) {
  let val = initialVal;
  let idx = startIdx;
  let depth = (val.match(/\[/g)?.length ?? 0) - (val.match(/\]/g)?.length ?? 0);
  while (depth > 0 && idx + 1 < lines.length) {
    idx++;
    const next = resolver.stripHashComment(lines[idx]);
    val += ` ${next}`;
    depth += (next.match(/\[/g)?.length ?? 0) - (next.match(/\]/g)?.length ?? 0);
  }
  const items = [];
  for (const m of val.matchAll(/["']([^"']+)["']/g)) {
    if (m[1].trim()) items.push(m[1].trim());
  }
  return { items, endIdx: idx };
}

function parseCargoToml(text, resolver) {
  const lines = text.split('\n');
  let section = '';
  let packageName = null;
  let libName = null;
  let libPath = null;
  let workspaceMembers = null;

  for (let i = 0; i < lines.length; i++) {
    const clean = resolver.stripHashComment(lines[i]).trim();
    if (!clean) continue;
    const secMatch = /^\s*(?:\[\[([^\]]+)\]\]|\[([^\]]+)\])\s*$/.exec(clean);
    if (secMatch) {
      section = secMatch[1] ? `[[${secMatch[1].trim()}]]` : secMatch[2].trim();
      continue;
    }
    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) continue;
    const key = clean.slice(0, eqIdx).trim();
    const val = clean.slice(eqIdx + 1).trim();

    if (section === 'package' && key === 'name' && !packageName) {
      packageName = /^["']([^"']+)["']/.exec(val)?.[1] ?? null;
    } else if (section === 'lib' && key === 'name' && !libName) {
      libName = /^["']([^"']+)["']/.exec(val)?.[1] ?? null;
    } else if (section === 'lib' && key === 'path' && !libPath) {
      libPath = /^["']([^"']+)["']/.exec(val)?.[1] ?? null;
    } else if (section === 'workspace' && key === 'members') {
      const res = collectTomlStringArray(lines, i, val, resolver);
      workspaceMembers = res.items;
      i = res.endIdx;
    }
  }
  return { packageName, libName, libPath, workspaceMembers };
}

function buildCrateInfo(resolver, crateDirRel, parsed) {
  const libFileRel = parsed.libPath
    ? resolver.normalizePosix(
      crateDirRel === '.' ? parsed.libPath : path.posix.join(crateDirRel, parsed.libPath)
    )
    : null;
  const srcRootRel = libFileRel
    ? resolver.normalizePosix(path.posix.dirname(libFileRel))
    : (crateDirRel === '.' ? 'src' : `${crateDirRel}/src`);
  const identName = parsed.packageName.replace(/-/g, '_');
  const rawLibIdent = parsed.libName ? parsed.libName.replace(/-/g, '_') : null;
  return {
    crateName: parsed.packageName,
    identName,
    libIdentName: rawLibIdent && rawLibIdent !== identName ? rawLibIdent : null,
    crateDirRel,
    srcRootRel: srcRootRel || '.',
    libFileRel,
  };
}

function registerWorkspaceCrate(map, info) {
  if (info.identName) map.set(info.identName, info);
  if (info.libIdentName && info.libIdentName !== info.identName) {
    map.set(info.libIdentName, info);
  }
}

function expandWorkspaceMemberDirs(resolver, baseDirRel, memberPattern) {
  const norm = resolver.normalizePosix(
    baseDirRel === '.' ? memberPattern : path.posix.join(baseDirRel, memberPattern)
  );
  if (!norm || norm.startsWith('..')) return [];
  if (!norm.includes('*')) return [norm];
  const starIdx = norm.indexOf('*');
  const parentRel = norm.slice(0, starIdx).replace(/\/$/, '') || '.';
  const suffix = norm.slice(starIdx + 1).replace(/^\//, '');
  const parentAbs = parentRel === '.' ? resolver.root : path.join(resolver.root, parentRel);
  if (!resolver.isDir(parentAbs)) return [];
  try {
    const out = [];
    for (const ent of fs.readdirSync(parentAbs, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const cand = parentRel === '.' ? ent.name : `${parentRel}/${ent.name}`;
      out.push(suffix ? `${cand}/${suffix}` : cand);
    }
    return out;
  } catch {
    return [];
  }
}

function getWorkspaceCrates(resolver) {
  if (resolver.cache.rustWorkspace !== undefined) return resolver.cache.rustWorkspace;
  const map = new Map();
  const txt = resolver.readText(path.join(resolver.root, 'Cargo.toml'));
  if (txt !== null) {
    const parsed = parseCargoToml(txt, resolver);
    if (parsed.workspaceMembers) {
      if (parsed.packageName) registerWorkspaceCrate(map, buildCrateInfo(resolver, '.', parsed));
      for (const pat of parsed.workspaceMembers) {
        for (const memberDir of expandWorkspaceMemberDirs(resolver, '.', pat)) {
          const memberTxt = resolver.readText(path.join(resolver.root, memberDir, 'Cargo.toml'));
          if (memberTxt === null) continue;
          const mParsed = parseCargoToml(memberTxt, resolver);
          if (!mParsed.packageName) continue;
          registerWorkspaceCrate(map, buildCrateInfo(resolver, memberDir, mParsed));
        }
      }
    }
  }
  resolver.cache.rustWorkspace = map;
  return map;
}

function getWorkspaceInlineRe(resolver, wsCrates) {
  if (resolver.cache.rustWsPathRe !== undefined) return resolver.cache.rustWsPathRe;
  const names = [...wsCrates.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  const re = names.length > 0
    ? new RegExp(`(?<![A-Za-z0-9_:])(?:::)?(${names.map(escapeRegex).join('|')})((?:::[A-Za-z_]\\w*)+)`, 'g')
    : null;
  resolver.cache.rustWsPathRe = re;
  return re;
}

function inferFallbackCrate(rel) {
  const parts = rel.split('/');
  const srcIdx = parts.lastIndexOf('src');
  const srcRootRel = srcIdx !== -1 ? parts.slice(0, srcIdx + 1).join('/') : '.';
  return {
    crateName: '',
    identName: '',
    libIdentName: null,
    crateDirRel: srcIdx > 0 ? parts.slice(0, srcIdx).join('/') : '.',
    srcRootRel,
    libFileRel: null,
  };
}

function getRustCrateForDir(resolver, rel) {
  const fromDirRel = path.posix.dirname(rel);
  const cache = resolver.cache.rust;
  if (cache.has(fromDirRel)) return cache.get(fromDirRel);

  const visited = [];
  let cur = fromDirRel;
  let found = null;
  while (true) {
    const cached = cache.get(cur);
    if (cached && cached.crateName) { found = cached; break; }
    visited.push(cur);
    const cargoAbs = cur === '.' ? path.join(resolver.root, 'Cargo.toml') : path.join(resolver.root, cur, 'Cargo.toml');
    const txt = resolver.readText(cargoAbs);
    if (txt !== null) {
      const parsed = parseCargoToml(txt, resolver);
      if (parsed.packageName) { found = buildCrateInfo(resolver, cur, parsed); break; }
    }
    if (cur === '.') break;
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (found) {
    for (const d of visited) cache.set(d, found);
    return found;
  }
  const fallback = inferFallbackCrate(rel);
  cache.set(fromDirRel, fallback);
  return fallback;
}

function getRustSelfDir(rel) {
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel);
  const isDirRoot = base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs';
  return isDirRoot ? dir : (dir === '.' ? base.slice(0, -3) : `${dir}/${base.slice(0, -3)}`);
}

function resolveExistingRustMod(resolver, baseDirRel, segs) {
  if (segs.length === 0) return null;
  const sub = segs.join('/');
  const base = baseDirRel === '.' ? sub : `${baseDirRel}/${sub}`;
  if (resolver.isFile(`${base}.rs`)) return `${base}.rs`;
  if (resolver.isFile(`${base}/mod.rs`)) return `${base}/mod.rs`;
  return null;
}

function resolveRustParentModFile(resolver, baseDirRel) {
  const prefix = baseDirRel === '.' ? '' : `${baseDirRel}/`;
  if (resolver.isFile(`${prefix}mod.rs`)) return `${prefix}mod.rs`;
  if (baseDirRel !== '.' && resolver.isFile(`${baseDirRel}.rs`)) return `${baseDirRel}.rs`;
  if (resolver.isFile(`${prefix}lib.rs`)) return `${prefix}lib.rs`;
  if (resolver.isFile(`${prefix}main.rs`)) return `${prefix}main.rs`;
  return null;
}

function resolveRustModulePath(resolver, baseDirRel, rawSegs, parentFallbackMode, crateRootFile = null) {
  const segs = rawSegs.filter(s => s && s !== '*');
  const findParentFile = () => (
    (crateRootFile && resolver.isFile(crateRootFile) ? crateRootFile : null)
    ?? resolveRustParentModFile(resolver, baseDirRel)
  );
  if (segs.length === 0) {
    return findParentFile()
      ?? (baseDirRel === '.' ? 'lib.rs' : `${baseDirRel}/lib.rs`);
  }

  for (let len = segs.length; len >= 1; len--) {
    const hit = resolveExistingRustMod(resolver, baseDirRel, segs.slice(0, len));
    if (hit) return hit;
  }

  const allowParent = parentFallbackMode === 'any'
    ? (segs.length === 1 || RUST_UPPER_IDENT_RE.test(segs[0]))
    : (parentFallbackMode === 'upper' && RUST_UPPER_IDENT_RE.test(segs[0]));
  if (allowParent) {
    const parentFile = findParentFile();
    if (parentFile) return parentFile;
  }

  const upperIdx = segs.findIndex(s => RUST_UPPER_IDENT_RE.test(s));
  const guessSegs = upperIdx > 0 ? segs.slice(0, upperIdx) : segs;
  const sub = guessSegs.join('/');
  return resolver.normalizePosix(baseDirRel === '.' ? `${sub}.rs` : `${baseDirRel}/${sub}.rs`);
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function expandRustUseTree(expr, prefix, out, depth) {
  if (depth > MAX_USE_TREE_DEPTH) return;
  const trimmed = expr.trim().replace(/^::/, '');
  if (!trimmed) return;

  const braceIdx = trimmed.indexOf('{');
  if (braceIdx === -1) {
    const noAlias = trimmed.split(/\s+as\s+/)[0].trim();
    if (!noAlias) return;
    if (noAlias === 'self') {
      if (prefix.length > 0) out.push([...prefix]);
      return;
    }
    const segs = noAlias.split('::').map(s => s.trim()).filter(Boolean);
    if (segs.length > 0) out.push([...prefix, ...segs]);
    return;
  }

  const closeIdx = trimmed.lastIndexOf('}');
  if (closeIdx <= braceIdx) return;
  const head = trimmed.slice(0, braceIdx).trim().replace(/::$/, '').trim();
  const headSegs = head ? head.split('::').map(s => s.trim()).filter(Boolean) : [];
  const nextPrefix = [...prefix, ...headSegs];
  for (const part of splitTopLevelCommas(trimmed.slice(braceIdx + 1, closeIdx))) {
    expandRustUseTree(part, nextPrefix, out, depth + 1);
  }
}

function resolveRustModDecl(resolver, rel, modName) {
  const parentDir = getRustSelfDir(rel);
  const hit = resolveExistingRustMod(resolver, parentDir, [modName]);
  return hit ?? resolver.normalizePosix(parentDir === '.' ? `${modName}.rs` : `${parentDir}/${modName}.rs`);
}

function resolveRustSuperDir(rel, superCount) {
  const dir = path.posix.dirname(rel);
  const base = path.posix.basename(rel);
  const isDirRoot = base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs';
  const ups = isDirRoot ? superCount : superCount - 1;
  let cur = dir;
  for (let u = 0; u < ups; u++) {
    if (cur === '.' || cur === '') return null;
    cur = path.posix.dirname(cur);
  }
  return cur;
}

function resolveRustSelfPath(resolver, rel, segs, ctx) {
  const selfDir = getRustSelfDir(rel);
  const rest = segs.slice(1).filter(s => s && s !== '*');
  if (rest.length === 0) {
    return ctx.isInline ? null : { raw: segs.join('::'), kind: 'internal', target: rel };
  }
  for (let len = rest.length; len >= 1; len--) {
    const hit = resolveExistingRustMod(resolver, selfDir, rest.slice(0, len));
    if (hit) return { raw: segs.join('::'), kind: 'internal', target: hit };
  }
  if (ctx.modTargets.has(rest[0])) {
    return { raw: segs.join('::'), kind: 'internal', target: ctx.modTargets.get(rest[0]) };
  }
  if (!ctx.declaredMods.has(rest[0]) && (ctx.isInline || RUST_UPPER_IDENT_RE.test(rest[0]))) {
    return null;
  }
  const target = resolveRustModulePath(resolver, selfDir, rest, 'none');
  return { raw: segs.join('::'), kind: 'internal', target };
}

function collectRustPathModDecls(content, dirRel, resolver) {
  const { codeLines, codeWithStringsLines: strLines } = scanFileLex(content, '.rs');
  const out = [];
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i] ?? '';
    if (!line.includes('mod')) continue;
    RUST_MOD_DECL_RE.lastIndex = 0;
    let m;
    while ((m = RUST_MOD_DECL_RE.exec(line)) !== null) {
      const pathAttr = findPrecedingPathAttr(codeLines, strLines, i, m.index, m[1]);
      if (!pathAttr) continue;
      const target = resolver.normalizePosix(dirRel === '.' ? pathAttr : path.posix.join(dirRel, pathAttr));
      if (target && !target.startsWith('..')) out.push({ name: m[1], target });
    }
  }
  return out;
}

function getRustPathParentsForDir(resolver, dirRel) {
  let byDir = resolver.cache.rustPathParentsByDir;
  if (!byDir) {
    byDir = new Map();
    resolver.cache.rustPathParentsByDir = byDir;
  }
  if (byDir.has(dirRel)) return byDir.get(dirRel);

  const dirMap = new Map();
  byDir.set(dirRel, dirMap);
  const dirAbs = dirRel === '.' ? resolver.root : path.join(resolver.root, dirRel);
  if (!resolver.isDir(dirAbs)) return dirMap;

  let entries;
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return dirMap;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.rs')) continue;
    const parentRel = dirRel === '.' ? ent.name : `${dirRel}/${ent.name}`;
    const content = resolver.readText(path.join(dirAbs, ent.name));
    if (!content || !RUST_PATH_ATTR_HINT_RE.test(content)) continue;
    const decls = collectRustPathModDecls(content, dirRel, resolver);
    if (decls.length === 0) continue;
    const siblingModTargets = new Map();
    for (const d of decls) siblingModTargets.set(d.name, d.target);
    for (const d of decls) {
      if (d.target !== parentRel && !dirMap.has(d.target)) {
        dirMap.set(d.target, { parentRel, siblingModTargets });
      }
    }
  }
  return dirMap;
}

function resolveRustSuperPath(resolver, rel, segs) {
  const raw = segs.join('::');
  let superCount = 0;
  while (segs[superCount] === 'super') superCount++;

  let curRel = rel;
  let remaining = superCount;
  let landed = null;
  while (remaining > 0) {
    const link = getRustPathParentsForDir(resolver, path.posix.dirname(curRel)).get(curRel);
    if (!link) break;
    curRel = link.parentRel;
    landed = link;
    remaining--;
  }

  if (remaining === 0 && landed) {
    const rest = segs.slice(superCount).filter(s => s && s !== '*');
    if (rest.length === 0) return { raw, kind: 'internal', target: landed.parentRel };
    if (landed.siblingModTargets.has(rest[0])) {
      return { raw, kind: 'internal', target: landed.siblingModTargets.get(rest[0]) };
    }
    const parentSelfDir = getRustSelfDir(landed.parentRel);
    for (let len = rest.length; len >= 1; len--) {
      const hit = resolveExistingRustMod(resolver, parentSelfDir, rest.slice(0, len));
      if (hit) return { raw, kind: 'internal', target: hit };
    }
    return { raw, kind: 'internal', target: landed.parentRel };
  }

  const baseDir = resolveRustSuperDir(curRel, remaining);
  if (baseDir === null) return { raw, kind: 'external', target: raw };
  return { raw, kind: 'internal', target: resolveRustModulePath(resolver, baseDir, segs.slice(superCount), 'any') };
}

function resolveRustUseLeaf(resolver, rel, crateInfo, segs, ctx) {
  const root = segs[0];
  const raw = segs.join('::');

  if (RUST_STDLIB_ROOTS.has(root)) {
    const clean = segs.filter(s => s !== '*').join('::');
    return { raw, kind: 'stdlib', target: clean || root };
  }
  if (root === 'crate') {
    const target = resolveRustModulePath(resolver, crateInfo.srcRootRel, segs.slice(1), 'upper', crateInfo.libFileRel);
    return { raw, kind: 'internal', target };
  }
  if (root === 'super') return resolveRustSuperPath(resolver, rel, segs);
  if (root === 'self') return resolveRustSelfPath(resolver, rel, segs, ctx);

  const member = ctx.wsCrates.get(root);
  if (member) {
    const target = resolveRustModulePath(resolver, member.srcRootRel, segs.slice(1), 'upper', member.libFileRel);
    return { raw, kind: 'internal', target };
  }
  if (!ctx.isInline) {
    if (ctx.modTargets.has(root)) {
      return { raw, kind: 'internal', target: ctx.modTargets.get(root) };
    }
    const childDir = getRustSelfDir(rel);
    if (ctx.declaredMods.has(root) || resolveExistingRustMod(resolver, childDir, [root]) !== null) {
      return { raw, kind: 'internal', target: resolveRustModulePath(resolver, childDir, segs, 'none') };
    }
  }
  const aliasMapped = resolver.resolveAlias(raw);
  if (aliasMapped) return { raw, kind: 'internal', target: aliasMapped };

  const clean = segs.filter(s => s !== '*').join('::');
  return { raw, kind: 'external', target: clean || root };
}

function blankSpan(str, start, end) {
  return str.slice(0, start) + ' '.repeat(Math.max(0, end - start)) + str.slice(end);
}

function consumeMultilineUse(codeLines, inlineLines, startIdx, startCol, stopLimit) {
  let rest = (codeLines[startIdx] ?? '').slice(startCol);
  let semiIdx = rest.indexOf(';');
  let endIdx = startIdx;
  while (semiIdx === -1 && endIdx + 1 < stopLimit) {
    endIdx++;
    rest += ` ${codeLines[endIdx] ?? ''}`;
    semiIdx = rest.indexOf(';');
  }
  if (semiIdx === -1) return null;
  if (endIdx === startIdx) {
    inlineLines[startIdx] = blankSpan(inlineLines[startIdx], startCol, startCol + semiIdx + 1);
  } else {
    inlineLines[startIdx] = blankSpan(inlineLines[startIdx], startCol, inlineLines[startIdx].length);
    for (let k = startIdx + 1; k < endIdx; k++) inlineLines[k] = '';
    const lastSemi = (codeLines[endIdx] ?? '').indexOf(';');
    inlineLines[endIdx] = lastSemi !== -1 ? blankSpan(inlineLines[endIdx], 0, lastSemi + 1) : '';
  }
  return { expr: rest.slice(0, semiIdx), endIdx };
}

function findPrecedingPathAttr(codeLines, strLines, lineIdx, matchIdx, modName) {
  const strLine = strLines[lineIdx] ?? '';
  if (RUST_PATH_ATTR_HINT_RE.test(strLine)) {
    const inlineRe = new RegExp(
      `#\\[\\s*path\\s*=\\s*"([^"]+)"\\s*\\](?:\\s*#\\[[^\\]]*\\])*\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+${modName}\\s*;`
    );
    const inlineHit = inlineRe.exec(strLine);
    if (inlineHit) return inlineHit[1].trim();
  }

  const codeLine = codeLines[lineIdx] ?? '';
  const beforeMod = codeLine.slice(0, matchIdx) + (codeLine[matchIdx] === ']' ? ']' : '');
  if (!RUST_ATTRS_ONLY_RE.test(beforeMod)) return null;

  for (let k = lineIdx - 1; k >= 0; k--) {
    const t = (strLines[k] ?? '').trim();
    if (!t) continue;
    const m = RUST_PATH_ATTR_RE.exec(t);
    if (m) return m[1].trim();
    if (!t.startsWith('#[')) break;
  }
  return null;
}

function collectRustStatements(codeLines, strLines) {
  let stopLimit = codeLines.length;
  for (let i = 0; i < codeLines.length; i++) {
    if (RUST_TEST_STOP_RE.test(codeLines[i] ?? '')) { stopLimit = i; break; }
  }
  const inlineLines = codeLines.slice(0, stopLimit);
  const modDecls = [];
  const useStmts = [];

  for (let i = 0; i < stopLimit; i++) {
    const line = codeLines[i] ?? '';
    if (!line.trim()) continue;
    RUST_MOD_DECL_RE.lastIndex = 0;
    let m;
    while ((m = RUST_MOD_DECL_RE.exec(line)) !== null) {
      modDecls.push({ line: i + 1, name: m[1], pathAttr: findPrecedingPathAttr(codeLines, strLines, i, m.index, m[1]) });
      inlineLines[i] = blankSpan(inlineLines[i], m.index, m.index + m[0].length);
    }
    RUST_USE_START_RE.lastIndex = 0;
    while ((m = RUST_USE_START_RE.exec(line)) !== null) {
      const res = consumeMultilineUse(codeLines, inlineLines, i, m.index + m[0].length, stopLimit);
      if (!res) continue;
      useStmts.push({ line: i + 1, expr: res.expr });
      if (res.endIdx > i) { i = res.endIdx; break; }
    }
  }
  return { modDecls, useStmts, inlineLines };
}

function scanInlineRegex(line, lineNum, re, out) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    if (RUST_VIS_IN_RE.test(line.slice(0, m.index))) continue;
    const segs = [m[1], ...m[2].slice(2).split('::')];
    out.push({ line: lineNum, segs });
  }
}

function collectInlineRustPaths(inlineLines, wsRe) {
  const out = [];
  for (let i = 0; i < inlineLines.length; i++) {
    const line = inlineLines[i];
    if (!line || !line.includes('::')) continue;
    scanInlineRegex(line, i + 1, RUST_INLINE_PATH_RE, out);
    if (wsRe) scanInlineRegex(line, i + 1, wsRe, out);
  }
  return out;
}

export function extractRustImports(content, rel, ext, resolver, precomputedLex) {
  const lex = precomputedLex ?? scanFileLex(content, ext);
  const { modDecls, useStmts, inlineLines } = collectRustStatements(lex.codeLines, lex.codeWithStringsLines);
  const wsCrates = getWorkspaceCrates(resolver);
  const inlinePaths = collectInlineRustPaths(inlineLines, getWorkspaceInlineRe(resolver, wsCrates));
  if (modDecls.length === 0 && useStmts.length === 0 && inlinePaths.length === 0) return [];

  const crateInfo = getRustCrateForDir(resolver, rel);
  const declaredMods = new Set(modDecls.map(d => d.name));
  const modTargets = new Map();
  const dirRel = path.posix.dirname(rel);
  const edges = [];
  const seen = new Set();
  const pushEdge = (line, raw, kind, target, importKind) => {
    const key = `${line}|${target}|${importKind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ line, raw, kind, target, importKind });
  };

  for (const decl of modDecls) {
    const target = decl.pathAttr
      ? resolver.normalizePosix(dirRel === '.' ? decl.pathAttr : path.posix.join(dirRel, decl.pathAttr))
      : resolveRustModDecl(resolver, rel, decl.name);
    modTargets.set(decl.name, target);
    pushEdge(decl.line, decl.name, 'internal', target, 'mod');
  }
  const useCtx = { declaredMods, modTargets, wsCrates, isInline: false };
  for (const stmt of useStmts) {
    const leaves = [];
    expandRustUseTree(stmt.expr, [], leaves, 0);
    for (const segs of leaves) {
      const res = resolveRustUseLeaf(resolver, rel, crateInfo, segs, useCtx);
      if (res) pushEdge(stmt.line, res.raw, res.kind, res.target, 'value');
    }
  }
  const inlineCtx = { declaredMods, modTargets, wsCrates, isInline: true };
  for (const item of inlinePaths) {
    const res = resolveRustUseLeaf(resolver, rel, crateInfo, item.segs, inlineCtx);
    if (res) pushEdge(item.line, res.raw, res.kind, res.target, 'value');
  }
  return edges;
}
