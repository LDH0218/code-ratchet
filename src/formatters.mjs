import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execSync } from 'node:child_process';

export function runProjectFormatters(root, config) {
  const formattedWith = [];
  const rootCargo = path.join(root, 'Cargo.toml');
  const tauriCargo = path.join(root, 'src-tauri', 'Cargo.toml');
  if (fs.existsSync(rootCargo)) {
    execSync('cargo fmt', { cwd: root, stdio: 'pipe', timeout: 30000 });
    formattedWith.push('cargo fmt');
  } else if (fs.existsSync(tauriCargo)) {
    execSync('cargo fmt --manifest-path src-tauri/Cargo.toml', { cwd: root, stdio: 'pipe', timeout: 30000 });
    formattedWith.push('cargo fmt');
  }

  const prettierBin = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'prettier.cmd' : 'prettier'
  );
  const prettierConfigs = [
    '.prettierrc',
    '.prettierrc.json',
    '.prettierrc.js',
    '.prettierrc.cjs',
    '.prettierrc.mjs',
    '.prettierrc.yaml',
    '.prettierrc.yml',
    'prettier.config.js',
    '.prettierrc.toml',
    'prettier.config.mjs',
    '.prettierrc.cjs',
  ];
  const pkgPath = path.join(root, 'package.json');
  const hasPkgPrettier =
    fs.existsSync(pkgPath) && Boolean(JSON.parse(fs.readFileSync(pkgPath, 'utf8'))?.prettier);
  if (fs.existsSync(prettierBin) && (hasPkgPrettier || prettierConfigs.some(f => fs.existsSync(path.join(root, f))))) {
    const roots = (config.roots ?? ['src']).filter(r => fs.existsSync(path.join(root, r)));
    if (roots.length > 0) {
      const quoted = roots.map(r => `"${r.replace(/"/g, '\\"')}"`).join(' ');
      execSync(`"${prettierBin}" --write ${quoted}`, { cwd: root, stdio: 'pipe', timeout: 30000 });
      formattedWith.push('prettier');
    }
  }
  return formattedWith;
}
