import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_CHURN_WINDOW_DAYS = 30;
const CHURN_HOT_MIN_COMMITS = 4;
const CHURN_WARM_MIN_COMMITS = 2;

function classifyChurnHeat(commits) {
  if (commits >= CHURN_HOT_MIN_COMMITS) return 'HOT';
  if (commits >= CHURN_WARM_MIN_COMMITS) return 'WARM';
  return 'COLD';
}

export function churnHeatRank(heat) {
  if (heat === 'HOT') return 0;
  if (heat === 'WARM') return 1;
  return 2;
}

export function measureGitChurn(root, options = {}) {
  const windowDays = options.windowDays ?? DEFAULT_CHURN_WINDOW_DAYS;
  const counts = new Map();
  if (!fs.existsSync(path.join(root, '.git'))) {
    return { available: false, windowDays, counts };
  }
  try {
    const out = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'log', `--since=${windowDays} days ago`, '--name-only', '--format='],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: options.timeoutMs ?? 3000,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    for (const raw of out.split('\n')) {
      const rel = raw.trim().split(path.sep).join('/');
      if (!rel) continue;
      counts.set(rel, (counts.get(rel) ?? 0) + 1);
    }
    return { available: true, windowDays, counts };
  } catch {
    return { available: false, windowDays, counts };
  }
}

export function getFileChurnMeta(churn, rel) {
  if (!churn?.available) return null;
  const commits = churn.counts.get(rel) ?? 0;
  return {
    commits,
    windowDays: churn.windowDays,
    heat: classifyChurnHeat(commits),
  };
}
