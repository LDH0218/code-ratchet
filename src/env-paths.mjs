import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isValidGitDir(dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    if (!fs.statSync(path.join(dirPath, 'HEAD')).isFile()) return false;
    try {
      if (fs.statSync(path.join(dirPath, 'objects')).isDirectory()) return true;
    } catch {
      /* fallback to commondir check for worktrees */
    }
    try {
      if (fs.statSync(path.join(dirPath, 'commondir')).isFile()) return true;
    } catch {
      /* neither objects nor commondir exists */
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return isValidGitDir(dotGit) ? dotGit : null;
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim();
      const match = text.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolved = path.resolve(root, match[1].trim());
        if (isValidGitDir(resolved)) return resolved;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function isEphemeralTmpRepo(root) {
  const norm = path.resolve(root);
  const tmp = path.resolve(os.tmpdir());
  const posixNorm = norm.split(path.sep).join('/');
  return norm === tmp || norm.startsWith(`${tmp}${path.sep}`) ||
    norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/') || norm.startsWith('/private/var/folders/') ||
    posixNorm.includes('/.gemini/antigravity/worktrees/');
}

export function hasExplicitCodeRatchetHome(homeDir) {
  return Boolean(homeDir || process.env.CODE_RATCHET_HOME);
}

export function resolveCodeRatchetHomeDir(homeDir) {
  const baseHome = homeDir || process.env.CODE_RATCHET_HOME || os.homedir();
  return path.join(baseHome, '.code-ratchet');
}
