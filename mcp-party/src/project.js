// Project scoping + presence.
//
// A "project" is the git toplevel of the server's cwd (each CLI spawns its stdio server in the
// directory it was launched from), else realpath(cwd). Agents launched anywhere inside the same
// project meet in the same data dir; other projects are isolated.
//
// Env:
//   PARTY_DATA_DIR     explicit data dir (skips project scoping entirely; used by tests/dev)
//   PARTY_STATE_DIR    base for per-project data (default ${XDG_STATE_HOME:-~/.local/state}/mcp-party)
//   PARTY_PROJECT_DIR  force the project root instead of detecting it from cwd

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEARTBEAT_MS = 15_000;
const STALE_MS = 45_000;

function gitToplevel(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 5000,
    }).trim();
    return out ? fs.realpathSync(out) : null;
  } catch {
    return null;
  }
}

export function stateBase() {
  if (process.env.PARTY_STATE_DIR) return path.resolve(process.env.PARTY_STATE_DIR);
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdg, 'mcp-party');
}

export function projectKey(root) {
  const base = path.basename(root).replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^[._-]+/, '').slice(0, 40) || 'root';
  return `${base}-${crypto.createHash('sha1').update(root).digest('hex').slice(0, 10)}`;
}

// -> { root, key, dataDir, scoped }
export function resolveProject(cwd = process.cwd()) {
  const root = process.env.PARTY_PROJECT_DIR
    ? fs.realpathSync(path.resolve(process.env.PARTY_PROJECT_DIR))
    : gitToplevel(cwd) ?? fs.realpathSync(cwd);
  if (process.env.PARTY_DATA_DIR) {
    return { root, key: null, dataDir: path.resolve(process.env.PARTY_DATA_DIR), scoped: false };
  }
  const key = projectKey(root);
  const dataDir = path.join(stateBase(), 'projects', key);
  fs.mkdirSync(dataDir, { recursive: true });
  const meta = path.join(dataDir, 'project.json');
  if (!fs.existsSync(meta)) fs.writeFileSync(meta, JSON.stringify({ path: root, key, created: new Date().toISOString() }, null, 2));
  return { root, key, dataDir, scoped: true };
}

export function listProjects() {
  const dir = path.join(stateBase(), 'projects');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.map((key) => {
    try {
      return { key, dataDir: path.join(dir, key), ...JSON.parse(fs.readFileSync(path.join(dir, key, 'project.json'), 'utf8')) };
    } catch {
      return { key, dataDir: path.join(dir, key) };
    }
  });
}

// ---------- presence ----------

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Writes presence/<agent>.<pid>.json now and every 15s; removes it on exit.
// Returns a stop() function that also has .stop() and .setListening(bool) — listening is true while inside wait_for_message.
export function startPresence({ dataDir, agent, cwd = process.cwd(), intervalMs = HEARTBEAT_MS }) {
  const dir = path.join(dataDir, 'presence');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${agent}.${process.pid}.json`);
  const started = new Date().toISOString();
  let waiting = 0;
  const beat = () => {
    const rec = { agent, pid: process.pid, cwd, started, heartbeat: new Date().toISOString(), listening: waiting > 0 };
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, file);
    } catch {}
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  const cleanup = () => {
    clearInterval(timer);
    try { fs.unlinkSync(file); } catch {}
  };
  process.once('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => { cleanup(); process.exit(0); });
  }
  // callable as stop(), with .stop and .setListening for clarity
  const handle = () => cleanup();
  handle.stop = cleanup;
  handle.setListening = (on) => {
    waiting = Math.max(0, waiting + (on ? 1 : -1));
    beat();
  };
  return handle;
}

// Live sessions in this project. Stale/dead entries are reported (live:false) and pruned after 10 min.
export function listPresence(dataDir, { staleMs = STALE_MS } = {}) {
  const dir = path.join(dataDir, 'presence');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const now = Date.now();
  const out = [];
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const age = now - Date.parse(rec.heartbeat);
      const live = age < staleMs && pidAlive(rec.pid);
      if (!live && age > 10 * 60_000) {
        fs.unlinkSync(path.join(dir, f));
        continue;
      }
      out.push({ ...rec, live, heartbeat_age_s: Math.round(age / 1000) });
    } catch {}
  }
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.pid - b.pid);
}
