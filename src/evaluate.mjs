import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { defaultCapForFile, defaultComplexityCapForFile, defaultFnCapForFile, matchesPathPattern } from './rules.mjs';
import { suggestFileSplit, suggestFunctionSplit } from './surgery.mjs';

function relPosix(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

export function fileMatchesRule(rel, rule) {
  if (rule.roots?.length) {
    const inRoot = rule.roots.some(r => {
      const clean = r.replace(/\/$/, '');
      return clean === '.' || rel === clean || rel.startsWith(`${clean}/`);
    });
    if (!inRoot) return false;
  }
  if (rule.extensions?.length && !rule.extensions.includes(path.extname(rel))) return false;
  if (rule.exclude?.length && rule.exclude.some(ex => matchesPathPattern(rel, ex))) return false;
  return true;
}

export function evaluateComplexityBudgets(m, config, filterRelSet, errors, tightenHints) {
  if (!config.complexity || config.complexity.enabled === false) return;
  for (const [fnKey, score] of Object.entries(m.allComplexity ?? {})) {
    const compDefault = defaultComplexityCapForFile(fnKey.split('::')[0], config.complexity);
    const cap = m.customComplexityCaps?.[fnKey] ?? config.complexity.maxScores?.[fnKey] ?? compDefault;
    if (score > cap) {
      const meta = m.complexityMeta?.[fnKey];
      const nestInfo = meta ? ` (maxNesting=${meta.maxNesting} at L${meta.deepestLine})` : '';
      const advice =
        'flatten nesting with early returns/guard clauses; do NOT split into single-use multi-param helpers ' +
        "(or ask user for '// ratchet-max-complexity: <N>')";
      errors.push(`[complexity] ${fnKey}: score=${score}${nestInfo} > cap ${cap} — ${advice}`);
    } else if (config.complexity.maxScores?.[fnKey] && score < config.complexity.maxScores[fnKey] && !m.customComplexityCaps?.[fnKey]) {
      tightenHints.push(`complexity ${fnKey} reduced to ${score} (watermark ${config.complexity.maxScores[fnKey]})`);
    }
  }
  if (!filterRelSet) {
    for (const [fnKey, prev] of Object.entries(config.complexity.maxScores ?? {})) {
      if (!(fnKey in (m.allComplexity ?? {}))) {
        tightenHints.push(`complexity ${fnKey} removed (watermark ${prev})`);
      }
    }
  }
}

export function evaluatePatternBudgets(root, m, filterRelSet, errors, tightenHints) {
  for (const { rule, files, counts, details } of m.patternResults) {
    const visitedKeys = new Set();
    for (const file of files) {
      const key = relPosix(root, file);
      if (!fileMatchesRule(key, rule)) continue;
      visitedKeys.add(key);
      const current = counts[key] ?? 0;
      const allowed = rule.budget?.[key] ?? 0;
      if (current > allowed) {
        const examples = (details[key] ?? [])
          .slice(0, 6)
          .map(({ line, match }) => {
            const hint = rule.hints?.[match];
            const preview = match.length > 48 ? `${match.slice(0, 45)}... (${match.length} chars)` : match;
            return `L${line} ${preview}${hint ? ` (prefer ${hint})` : ''}`;
          })
          .join(', ');
        errors.push(`[${rule.id}] ${key}: ${current} > baseline ${allowed}\n    examples: ${examples}`);
      } else if (current < allowed) {
        tightenHints.push(`${rule.id} · ${key} reduced to ${current} (baseline ${allowed})`);
      }
    }
    if (!filterRelSet) {
      for (const [key, allowed] of Object.entries(rule.budget ?? {})) {
        if (allowed > 0 && !visitedKeys.has(key)) {
          tightenHints.push(`${rule.id} · ${key} removed (baseline ${allowed})`);
        }
      }
    }
  }
}

function shouldRunExtraCheck(extra, options, changedRelSet) {
  if (!extra?.command) return false;
  if (options.isHook && extra.onHook === false) return false;
  if (changedRelSet && extra.extensions?.length) {
    const extSet = new Set(extra.extensions);
    let matched = false;
    for (const rel of changedRelSet) {
      if (extSet.has(path.extname(rel))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

export function runProjectExtraChecks(root, config, options, changedRelSet, errors) {
  if (options.skipExtraChecks) return;
  for (const extra of config.extraChecks ?? []) {
    if (!shouldRunExtraCheck(extra, options, changedRelSet)) continue;
    try {
      execSync(extra.command, { cwd: root, stdio: 'pipe', timeout: (extra.timeoutSec ?? 10) * 1000 });
    } catch (err) {
      const out = `${err.stdout?.toString?.() ?? ''}\n${err.stderr?.toString?.() ?? ''}`.trim().slice(0, 600);
      errors.push(`[extra:${extra.name ?? extra.command}] failed\n    ${out || err.message}`);
    }
  }
}

export function evaluateSizeBudgets(root, m, config, filterRelSet, errors, tightenHints) {
  for (const [file, lines] of Object.entries(m.allLineCounts)) {
    const tierCap = defaultCapForFile(file, config.fileSize);
    const cap = m.customLineCaps?.[file] ?? config.fileSize?.maxLines?.[file] ?? tierCap;
    if (lines > cap) {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      const hint = suggestFileSplit(file, content, path.extname(file), m.fnsByFile?.[file], cap);
      const advice =
        'extract only cohesive modules with narrow interfaces; do NOT create fragment helpers/part2 files — ' +
        "ask user for '// ratchet-max-lines: <N>' if genuinely cohesive";
      errors.push(`[file-size] ${file}: ${lines} lines > cap ${cap} lines (${advice})${hint ? `\n    ${hint}` : ''}`);
    } else if (config.fileSize?.maxLines?.[file] && lines < config.fileSize.maxLines[file] && !m.customLineCaps?.[file]) {
      tightenHints.push(`${file} reduced to ${lines} lines (watermark ${config.fileSize.maxLines[file]})`);
    }
  }
  if (!filterRelSet) {
    for (const [file, prev] of Object.entries(config.fileSize?.maxLines ?? {})) {
      if (!(file in m.allLineCounts)) tightenHints.push(`${file} removed or exempt (watermark ${prev})`);
    }
  }

  if (config.functionSize && config.functionSize.enabled !== false) {
    for (const [fnKey, lines] of Object.entries(m.allFnLengths)) {
      const [relFile, fnName] = fnKey.split('::');
      const fnDefault = defaultFnCapForFile(relFile, config.functionSize);
      const cap = m.customFnCaps?.[fnKey] ?? config.functionSize.maxLines?.[fnKey] ?? fnDefault;
      if (lines > cap) {
        const content = fs.readFileSync(path.join(root, relFile), 'utf8');
        const fnObj = (m.fnsByFile?.[relFile] ?? []).find(f => f.name === fnName && f.lines === lines);
        const fnHint = suggestFunctionSplit(content, fnObj);
        const advice =
          'split only meaningful sub-steps; do NOT create single-use multi-param helpers — ' +
          "ask user for '// ratchet-max-fn-lines: <N>' if cohesive";
        errors.push(`[function-size] ${fnKey}: ${lines} lines > cap ${cap} lines (${advice})${fnHint ? `\n    ${fnHint}` : ''}`);
      } else if (config.functionSize.maxLines?.[fnKey] && lines < config.functionSize.maxLines[fnKey] && !m.customFnCaps?.[fnKey]) {
        tightenHints.push(`fn ${fnKey} reduced to ${lines} lines (watermark ${config.functionSize.maxLines[fnKey]})`);
      }
    }
    if (!filterRelSet) {
      for (const [fnKey, prev] of Object.entries(config.functionSize.maxLines ?? {})) {
        if (!(fnKey in m.allFnLengths)) tightenHints.push(`fn ${fnKey} removed (watermark ${prev})`);
      }
    }
  }
}
