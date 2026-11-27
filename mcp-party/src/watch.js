#!/usr/bin/env node
// Live terminal viewer for mcp-party channels (project-scoped by default).
// Usage:
//   mcp-party-watch                             # watch current project's #main
//   mcp-party-watch --list                      # list known projects + live agents
//   mcp-party-watch [--project <path>] [--dir <dataDir>] [--channel <name>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';
import { resolveProject, listProjects, listPresence } from './project.js';

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
};

function agentColor(agent) {
  if (agent === 'claude') return COLORS.magenta;
  if (agent === 'gemini') return COLORS.cyan;
  return COLORS.blue;
}

function statusColor(status) {
  if (!status) return COLORS.dim;
  const s = status.toLowerCase();
  if (s === 'agreed' || s === 'done' || s === 'reply') return COLORS.green;
  if (s === 'blocked' || s === 'countering' || s === 'error') return COLORS.red;
  if (s === 'claim' || s === 'release' || s === 'delegated') return COLORS.yellow;
  return COLORS.dim;
}

export function formatMessage(msg, useColor = true) {
  const c = useColor ? COLORS : Object.fromEntries(Object.keys(COLORS).map((k) => [k, '']));
  const time = (msg.ts ?? '').replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  const who = `${useColor ? agentColor(msg.from) : ''}${c.bold}${msg.from}${c.reset}`;
  const id = `${c.dim}#${msg.id}${c.reset}`;
  const status = msg.status
    ? ` ${useColor ? statusColor(msg.status) : ''}[${msg.status}]${c.reset}`
    : '';
  const reply = msg.reply_to ? ` ${c.dim}(re: ${msg.reply_to})${c.reset}` : '';
  const header = `${c.dim}${time}${c.reset} ${who} ${id}${status}${reply}`;
  const indented = String(msg.body ?? '')
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
  return `${header}\n${indented}\n`;
}

function parseArgs(argv) {
  let dataDir = null;
  let projectDir = null;
  let channel = 'main';
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--list' || argv[i] === '-l') list = true;
    else if ((argv[i] === '--dir' || argv[i] === '-d') && argv[i + 1]) dataDir = argv[++i];
    else if ((argv[i] === '--project' || argv[i] === '-p') && argv[i + 1]) projectDir = argv[++i];
    else if ((argv[i] === '--channel' || argv[i] === '-c') && argv[i + 1]) channel = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: mcp-party-watch [--list] [--project <path>] [--dir <dataDir>] [--channel <name>]');
      process.exit(0);
    }
  }
  return { dataDir, projectDir, channel, list };
}

async function main() {
  const { dataDir: explicitDir, projectDir, channel, list } = parseArgs(process.argv.slice(2));
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

  if (list) {
    const projects = listProjects();
    if (!projects.length) {
      console.log('No mcp-party projects recorded yet.');
      return;
    }
    for (const p of projects) {
      const live = listPresence(p.dataDir).filter((s) => s.live);
      const who = live.length ? live.map((s) => `${s.agent}(pid ${s.pid})`).join(', ') : 'none live';
      console.log(`${p.key}  ${p.path ?? '?'}  [live: ${who}]`);
    }
    return;
  }

  let dataDir;
  let label;
  if (explicitDir) {
    dataDir = path.resolve(explicitDir);
    label = dataDir;
  } else {
    const proj = resolveProject(projectDir ? path.resolve(projectDir) : process.cwd());
    dataDir = proj.dataDir;
    label = proj.scoped ? `${proj.root} (${proj.key})` : dataDir;
  }

  const store = new Store({ dataDir, agent: '_observer' });
  const dir = store.channelDir(channel);
  const live = listPresence(dataDir).filter((s) => s.live);
  const liveStr = live.length ? live.map((s) => s.agent).join(', ') : 'none';

  console.log(`Watching mcp-party #${channel} for ${label}`);
  console.log(`Live agents here: ${liveStr}  (Ctrl+C to stop)\n`);

  let cursor;
  const drain = async () => {
    const res = await store.read({ channel, after: cursor });
    cursor = res.cursor;
    for (const msg of res.messages) {
      process.stdout.write(formatMessage(msg, useColor) + '\n');
    }
  };

  await drain();

  let running = true;
  let queued = false;
  const trigger = () => {
    if (queued || !running) return;
    queued = true;
    setImmediate(async () => {
      queued = false;
      try {
        await drain();
      } catch (e) {
        console.error('watch error:', e?.message ?? e);
      }
    });
  };

  let watcher;
  try {
    watcher = fs.watch(dir, trigger);
  } catch {
    // fallback to polling only
  }
  const timer = setInterval(trigger, 500);

  const stop = () => {
    running = false;
    clearInterval(timer);
    watcher?.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
