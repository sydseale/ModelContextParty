#!/usr/bin/env node
// `npm run install:global`: install a real copy of this checkout (not a symlink) as global bins.
// If npm's global prefix isn't writable (e.g. distro Node with prefix /usr/local), fall back to
// ~/.local instead of failing with EACCES. An explicit `npm_config_prefix=...` always wins.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const win = process.platform === 'win32';
const npm = win ? 'npm.cmd' : 'npm';
const run = (args, opts = {}) => execFileSync(npm, args, { cwd: pkgDir, encoding: 'utf8', shell: win, ...opts });

function writable(dir) {
  // Walk up to the nearest existing ancestor; that's where mkdir would have to succeed.
  let d = path.resolve(dir);
  while (!fs.existsSync(d)) d = path.dirname(d);
  try { fs.accessSync(d, fs.constants.W_OK); return true; } catch { return false; }
}

const defaultPrefix = run(['prefix', '-g']).trim();
const modulesDir = win ? path.join(defaultPrefix, 'node_modules') : path.join(defaultPrefix, 'lib', 'node_modules');
let prefix = defaultPrefix;
if (!writable(modulesDir)) {
  prefix = path.join(os.homedir(), '.local');
  console.log(`npm's global prefix (${defaultPrefix}) isn't writable by you; installing to ${prefix} instead (no sudo needed).`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-party-pack-'));
try {
  const tarball = run(['pack', '--silent', '--pack-destination', tmp]).trim().split('\n').pop();
  run(['install', '-g', '--prefix', prefix, path.join(tmp, tarball)], { stdio: 'inherit' });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const binDir = win ? prefix : path.join(prefix, 'bin');
console.log(`\nInstalled mcp-party, mcp-party-studio, mcp-party-watch -> ${binDir}`);
const onPath = (process.env.PATH || '').split(path.delimiter).some((p) => path.resolve(p) === path.resolve(binDir));
if (!onPath) console.log(`NOTE: ${binDir} is not on your PATH. Add it, e.g.:\n  echo 'export PATH="${binDir}:$PATH"' >> ~/.bashrc && source ~/.bashrc`);
