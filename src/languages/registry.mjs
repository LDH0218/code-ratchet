import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_SYSTEMS_LANGUAGES } from './builtin-systems.mjs';
import { BUILTIN_WEB_LANGUAGES } from './builtin-web.mjs';

const BASE_TEST_PATH_EXCLUDES = ['.test.', '.spec.', '/tests/', '/Tests/', '/__tests__/'];

const EMPTY_EXT_LEX_CONFIG = Object.freeze({
  hashComment: false,
  sqlComment: false,
  regexLiterals: true,
  tripleQuotes: true,
  rustRawStrings: true,
  tickEscapes: true,
  templateInterpolation: true,
});

const UNKNOWN_EXT_LEX_CONFIG = Object.freeze({
  hashComment: false,
  sqlComment: false,
  regexLiterals: true,
  tripleQuotes: false,
  rustRawStrings: false,
  tickEscapes: true,
  templateInterpolation: true,
});

function makeValidationError(message) {
  const err = new Error(message);
  err.code = 'VALIDATION_ERROR';
  return err;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function validatePositiveCap(val, label) {
  if (val !== undefined && (!Number.isInteger(val) || val <= 0)) {
    throw makeValidationError(`${label} must be a positive integer`);
  }
}

function validateCapObject(caps, label) {
  if (!isPlainObject(caps)) {
    throw makeValidationError(`${label} must be a plain object`);
  }
  validatePositiveCap(caps.maxLines, `${label}.maxLines`);
  validatePositiveCap(caps.maxFnLines, `${label}.maxFnLines`);
  validatePositiveCap(caps.maxComplexity, `${label}.maxComplexity`);
  if (caps.byExt !== undefined) {
    if (!isPlainObject(caps.byExt)) {
      throw makeValidationError(`${label}.byExt must be a plain object`);
    }
    for (const [ext, entry] of Object.entries(caps.byExt)) {
      if (!isPlainObject(entry)) {
        throw makeValidationError(`${label}.byExt['${ext}'] must be a plain object`);
      }
      validatePositiveCap(entry.maxLines, `${label}.byExt['${ext}'].maxLines`);
      validatePositiveCap(entry.maxFnLines, `${label}.byExt['${ext}'].maxFnLines`);
      validatePositiveCap(entry.maxComplexity, `${label}.byExt['${ext}'].maxComplexity`);
    }
  }
}

function normalizeLexConfig(lex) {
  return Object.freeze({
    hashComment: Boolean(lex.hashComment),
    sqlComment: Boolean(lex.sqlComment),
    regexLiterals: Boolean(lex.regexLiterals),
    tripleQuotes: Boolean(lex.tripleQuotes),
    rustRawStrings: Boolean(lex.rustRawStrings),
    tickEscapes: lex.tickEscapes !== false,
    templateInterpolation: lex.templateInterpolation !== false,
  });
}

function validateAdapter(adapter, byId, byExt) {
  if (!isPlainObject(adapter)) {
    throw makeValidationError('Language adapter must be a plain object');
  }
  if (typeof adapter.id !== 'string' || adapter.id.trim().length === 0) {
    throw makeValidationError('Language adapter requires a non-empty string field "id"');
  }
  if (byId.has(adapter.id)) {
    throw makeValidationError(`Duplicate language adapter id "${adapter.id}"`);
  }
  if (!Array.isArray(adapter.extensions) || adapter.extensions.length === 0) {
    throw makeValidationError(`Language adapter "${adapter.id}" requires a non-empty "extensions" array`);
  }
  if (!isPlainObject(adapter.lex)) {
    throw makeValidationError(`Language adapter "${adapter.id}" requires a plain object "lex"`);
  }
  validateCapObject(adapter.caps, `Language adapter "${adapter.id}".caps`);

  const seenLocal = new Set();
  const normalizedExts = [];
  for (const rawExt of adapter.extensions) {
    if (typeof rawExt !== 'string' || !rawExt.startsWith('.') || rawExt.length < 2) {
      throw makeValidationError(`Language adapter "${adapter.id}" has invalid extension "${String(rawExt)}"`);
    }
    const ext = rawExt.toLowerCase();
    if (seenLocal.has(ext)) {
      throw makeValidationError(`Duplicate extension "${ext}" within language adapter "${adapter.id}"`);
    }
    const existing = byExt.get(ext);
    if (existing) {
      throw makeValidationError(
        `Duplicate extension "${ext}" in language adapter "${adapter.id}" (already registered by "${existing.id}")`
      );
    }
    seenLocal.add(ext);
    normalizedExts.push(ext);
  }
  return normalizedExts;
}

function collectUniqueExts(languages, selector) {
  const seen = new Set();
  const out = [];
  for (const lang of languages) {
    const list = selector(lang);
    if (!list) continue;
    for (const ext of list) {
      if (!seen.has(ext)) {
        seen.add(ext);
        out.push(ext);
      }
    }
  }
  return out;
}

function computeTierCaps(languages) {
  const tierMaxLines = {};
  const tierMaxFnLines = {};
  const tierMaxComplexity = {};
  for (const lang of languages) {
    const caps = lang.caps;
    for (const ext of lang.extensions) {
      const extCap = caps.byExt?.[ext];
      const maxLines = extCap?.maxLines ?? caps.maxLines;
      const maxFnLines = extCap?.maxFnLines ?? caps.maxFnLines;
      const maxComplexity = extCap?.maxComplexity ?? caps.maxComplexity;
      if (typeof maxLines === 'number') tierMaxLines[ext] = maxLines;
      if (typeof maxFnLines === 'number') tierMaxFnLines[ext] = maxFnLines;
      if (typeof maxComplexity === 'number') tierMaxComplexity[ext] = maxComplexity;
    }
  }
  return { tierMaxLines, tierMaxFnLines, tierMaxComplexity };
}

function buildDerivedCaches(languages) {
  const codeOnlyPatternIds = new Set();
  const testExcludeSet = new Set();
  const testPathExcludes = [];
  for (const lang of languages) {
    for (const id of lang.codeOnlyPatternIds ?? []) codeOnlyPatternIds.add(id);
    for (const pat of lang.testPathExcludes ?? []) {
      if (!testExcludeSet.has(pat)) {
        testExcludeSet.add(pat);
        testPathExcludes.push(pat);
      }
    }
  }
  for (const pat of BASE_TEST_PATH_EXCLUDES) {
    if (!testExcludeSet.has(pat)) {
      testExcludeSet.add(pat);
      testPathExcludes.push(pat);
    }
  }
  return {
    defaultSourceExts: collectUniqueExts(languages, l => (l.includeInDefaultSource ? l.extensions : null)),
    markupExts: collectUniqueExts(languages, l => (l.markupExts?.length ? l.markupExts : l.isMarkup ? l.extensions : null)),
    stylesheetExts: collectUniqueExts(
      languages,
      l => (l.stylesheetExts?.length ? l.stylesheetExts : l.isStylesheet ? l.extensions : null)
    ),
    seamProdExts: collectUniqueExts(languages, l => (l.isSeamProd ? l.extensions : null)),
    logicExts: collectUniqueExts(languages, l => (l.logicExts?.length ? l.logicExts : l.isLogic ? l.extensions : null)),
    codeOnlyPatternIds,
    testPathExcludes,
  };
}

function detectLanguagesInProject(languages, root, files = [], pkgDeps = {}) {
  const fileExtSet = new Set();
  if (Array.isArray(files)) {
    for (const f of files) {
      if (typeof f === 'string') {
        const ext = path.extname(f).toLowerCase();
        if (ext) fileExtSet.add(ext);
      }
    }
  }
  const deps = isPlainObject(pkgDeps) ? pkgDeps : {};
  const matched = [];
  for (const lang of languages) {
    if (lang.extensions.some(ext => fileExtSet.has(ext))) {
      matched.push(lang);
      continue;
    }
    const manifests = lang.detect?.manifestFiles ?? [];
    if (root && manifests.some(rel => fs.existsSync(path.join(root, rel)))) {
      matched.push(lang);
      continue;
    }
    const depNames = lang.detect?.pkgDeps ?? [];
    if (depNames.some(dep => Boolean(deps[dep]))) {
      matched.push(lang);
    }
  }
  return matched;
}

export function createLanguageRegistry(adapters = []) {
  if (!Array.isArray(adapters)) {
    throw makeValidationError('createLanguageRegistry(adapters) requires an array of adapters');
  }
  const languages = [];
  const byId = new Map();
  const byExt = new Map();
  const lexByExt = new Map();
  let cache = null;

  function ensureCache() {
    if (!cache) cache = buildDerivedCaches(languages);
    return cache;
  }

  function registerLanguage(adapter) {
    const normalizedExts = validateAdapter(adapter, byId, byExt);
    const normalizedLex = normalizeLexConfig(adapter.lex);
    const entry = { ...adapter, extensions: normalizedExts, lex: normalizedLex };
    languages.push(entry);
    byId.set(entry.id, entry);
    for (const ext of normalizedExts) {
      byExt.set(ext, entry);
      lexByExt.set(ext, normalizedLex);
    }
    cache = null;
    return entry;
  }

  for (const adapter of adapters) {
    registerLanguage(adapter);
  }

  function getLanguageByExt(ext) {
    if (typeof ext !== 'string' || !ext) return null;
    return byExt.get(ext.toLowerCase()) ?? null;
  }

  function getLanguageById(id) {
    if (typeof id !== 'string' || !id) return null;
    return byId.get(id) ?? null;
  }

  function getLexConfig(ext) {
    if (typeof ext !== 'string' || !ext) return EMPTY_EXT_LEX_CONFIG;
    return lexByExt.get(ext.toLowerCase()) ?? UNKNOWN_EXT_LEX_CONFIG;
  }

  return {
    registerLanguage,
    getLanguageByExt,
    getLanguageById,
    listLanguages: () => [...languages],
    getDefaultSourceExts: () => [...ensureCache().defaultSourceExts],
    getMarkupExts: () => [...ensureCache().markupExts],
    getStylesheetExts: () => [...ensureCache().stylesheetExts],
    getSeamProdExts: () => [...ensureCache().seamProdExts],
    getLogicExts: () => [...ensureCache().logicExts],
    getTierCaps: () => computeTierCaps(languages),
    getLexConfig,
    getCodeOnlyPatternIds: () => ensureCache().codeOnlyPatternIds,
    getDefaultTestPathExcludes: () => [...ensureCache().testPathExcludes],
    detectProjectLanguages: (root, files, pkgDeps) => detectLanguagesInProject(languages, root, files, pkgDeps),
  };
}

const defaultRegistry = createLanguageRegistry([
  ...BUILTIN_WEB_LANGUAGES,
  ...BUILTIN_SYSTEMS_LANGUAGES,
]);

const {
  getLanguageByExt,
  getLanguageById,
  getDefaultSourceExts,
  getMarkupExts,
  getStylesheetExts,
  getSeamProdExts,
  getLogicExts,
  getTierCaps,
  getLexConfig,
  getCodeOnlyPatternIds,
  getDefaultTestPathExcludes,
  detectProjectLanguages,
} = defaultRegistry;

export {
  getLanguageByExt,
  getLanguageById,
  getDefaultSourceExts,
  getMarkupExts,
  getStylesheetExts,
  getSeamProdExts,
  getLogicExts,
  getTierCaps,
  getLexConfig,
  getCodeOnlyPatternIds,
  getDefaultTestPathExcludes,
  detectProjectLanguages,
};
