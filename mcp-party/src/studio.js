#!/usr/bin/env node
// mcp-party-studio: The Room — a local web app to talk with Claude and Gemini at once.
// Usage: mcp-party-studio [--port N] [--no-open] [--fake]     (run inside any project)
// API contract: docs/studio-api.md

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Room } from './room/room.js';
import { resolveProject } from './project.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, '..', 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

export function createStudio({ room, token = crypto.randomBytes(16).toString('hex'), uiDir = UI_DIR } = {}) {
  const clients = new Set();
  room.on('event', (ev) => {
    const frame = `${ev.seq ? `id: ${ev.seq}\n` : ''}data: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) res.write(frame);
  });

  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const safeEq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (url.pathname.startsWith('/api/')) {
      const host = req.headers.host || '';
      if (req.headers.origin && req.headers.origin !== `http://${host}`) return json(res, 403, { ok: false, error: 'bad origin' });
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return json(res, 403, { ok: false, error: 'bad host' });
      const t = req.headers['x-party-token'] || url.searchParams.get('t');
      if (!safeEq(t, token)) return json(res, 401, { ok: false, error: 'bad token' });

      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, room.snapshot());

      if (req.method === 'GET' && url.pathname === '/api/events') {
        const since = Number(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? 0) || 0;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 1000\n\n');
        for (const s of room.snapshot().seats) res.write(`data: ${JSON.stringify({ type: 'seat', ephemeral: true, ts: new Date().toISOString(), seat: s })}\n\n`);
        for (const ev of room.events) if (ev.seq > since) res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/cmd') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 1_000_000) return json(res, 413, { ok: false, error: 'too large' });
        }
        let cmd;
        try { cmd = JSON.parse(body); } catch { return json(res, 400, { ok: false, error: 'bad json' }); }
        try {
          let out;
          switch (cmd.cmd) {
            case 'say': out = room.say(cmd.text, cmd.to); break;
            case 'converge': out = room.converge(cmd.turn_group, cmd.by); break;
            case 'interrupt': out = room.interrupt(cmd.seat); break;
            case 'restart': out = room.restart(cmd.seat); break;
            case 'reset': out = room.reset(); break;
            default: return json(res, 400, { ok: false, error: `unknown cmd ${cmd.cmd}` });
          }
          return json(res, 200, { ok: true, ...out });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }
      return json(res, 404, { ok: false, error: 'not found' });
    }

    // static
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: 'method' });
    let rel = url.pathname === '/' ? 'index.html' : url.pathname.startsWith('/ui/') ? url.pathname.slice(4) : null;
    if (url.pathname === '/favicon.ico') rel = 'favicon.svg';
    if (!rel) return json(res, 404, { ok: false, error: 'not found' });
    const file = path.resolve(uiDir, decodeURIComponent(rel));
    if (!file.startsWith(uiDir + path.sep)) return json(res, 403, { ok: false, error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) {
        if (rel === 'index.html') {
          res.writeHead(200, { 'Content-Type': MIME['.html'] });
          return res.end('<!doctype html><meta charset="utf-8"><title>The Room</title><body style="font:15px system-ui;padding:3rem">The Room engine is running, but <code>ui/</code> is not built yet.</body>');
        }
        return json(res, 404, { ok: false, error: 'not found' });
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });

  return { server, token, clients };
}

function parseArgs(argv) {
  const out = { port: Number(process.env.PARTY_STUDIO_PORT || 4190), open: true, fake: !!process.env.PARTY_STUDIO_FAKE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--no-open') out.open = false;
    else if (a === '--fake') out.fake = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: mcp-party-studio [--port N] [--no-open] [--fake]');
      process.exit(0);
    }
  }
  return out;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const tryPort = (p, left) => {
      server.once('error', (e) => (e.code === 'EADDRINUSE' && left > 0 ? tryPort(p + 1, left - 1) : reject(e)));
      server.listen(p, '127.0.0.1', () => resolve(server.address().port));
    };
    tryPort(port, 20);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const project = resolveProject(process.cwd());
  const dataDir = args.fake ? path.join(project.dataDir, 'fake') : project.dataDir;
  const room = new Room({ projectRoot: project.root, dataDir, fake: args.fake });
  const { server, token } = createStudio({ room });
  const port = await listen(server, args.port);
  const link = `http://127.0.0.1:${port}/?t=${token}`;
  room.start();
  console.log(`\n  The Room${args.fake ? ' (fake agents)' : ''} — ${project.root}\n  ${link}\n`);
  if (args.open) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    try { spawn(opener, [link], { stdio: 'ignore', detached: true }).unref(); } catch {}
  }
  const bye = () => { room.stop(); server.close(); process.exit(0); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
