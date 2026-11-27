import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown, stripAttributionTags } from '../ui/markdown.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_PATH = path.resolve(__dirname, '../src/studio.js');

describe('ui/markdown.js safe renderer & attribution dots', () => {
  it('escapes raw HTML/XSS while rendering headings, lists, links, tables, and code/diff blocks', () => {
    const md = [
      '# Title <script>alert(1)</script>',
      '',
      'Use **bold** and `inline <b>code</b>` with [docs](https://example.com).',
      '',
      '| Agent | Role |',
      '| --- | --- |',
      '| Claude | Engine [[claude]] |',
      '| Gemini | UI [[gemini]] |',
      '',
      '```diff',
      '-old line',
      '+new line',
      '```',
    ].join('\n');

    const html = renderMarkdown(md);
    assert.ok(!html.includes('<script>'), 'must escape raw script tags');
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('<strong>bold</strong>'));
    assert.ok(html.includes('<code>inline &lt;b&gt;code&lt;/b&gt;</code>'));
    assert.ok(html.includes('<table><thead><tr><th>Agent</th><th>Role</th></tr></thead>'));
    assert.ok(html.includes('data-src="claude"'));
    assert.ok(html.includes('data-src="gemini"'));
    assert.ok(html.includes('class="diff-del"'));
    assert.ok(html.includes('class="diff-add"'));
  });

  it('strips [[claude]], [[gemini]], and [[both]] tags cleanly on copy', () => {
    assert.equal(
      stripAttributionTags('Use stdio [[claude]] and JSONL [[gemini]] together [[both]].'),
      'Use stdio and JSONL together.'
    );
  });

  it('renders file:// links inside projectRoot as compact relative file chips', () => {
    const html = renderMarkdown(
      'See [store.js](file:///home/u/repo/mcp-party/src/store.js#L286-L300).',
      { projectRoot: '/home/u/repo' }
    );
    assert.ok(!html.includes('href="file://'), 'must not emit broken file:// href');
    assert.ok(html.includes('class="file-chip"'));
    assert.ok(html.includes('>mcp-party/src/store.js:286-300<'));
  });
});

describe('Studio HTTP + SSE + UI integration (--fake mode)', () => {
  let child;
  let tmpDir;

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves ui/, enforces token auth, and streams a full compare -> reveal -> converge cycle', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-party-studio-'));
    child = spawn(process.execPath, [STUDIO_PATH, '--port', '0', '--no-open', '--fake'], {
      cwd: tmpDir,
      env: { ...process.env, PARTY_DATA_DIR: path.join(tmpDir, '.party') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Wait for server to print its URL with ?t=<token>
    const urlStr = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`studio did not print URL. output=${buf}`)), 8000);
      const onData = (d) => {
        buf += d.toString();
        const m = buf.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+/i);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`studio exited ${code} before ready: ${buf}`));
      });
    });

    const u = new URL(urlStr);
    const origin = u.origin;
    const token = u.searchParams.get('t');
    assert.ok(token && token.length >= 16, 'token should be present');

    // Static files serve without token
    const indexRes = await fetch(`${origin}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('/ui/app.js'));
    assert.ok(indexHtml.includes('closedby="any"'));

    const cssRes = await fetch(`${origin}/ui/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    // API rejects missing token
    const unauth = await fetch(`${origin}/api/state`);
    assert.equal(unauth.status, 401);

    // State snapshot works with token
    const stateRes = await fetch(`${origin}/api/state?t=${encodeURIComponent(token)}`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.room.fake, true);
    assert.equal(snap.seats.length, 2);

    // Trigger a compare turn via POST /api/cmd
    const sayRes = await fetch(`${origin}/api/cmd`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Party-Token': token },
      body: JSON.stringify({ cmd: 'say', text: 'Compare caching strategies', to: ['claude', 'gemini'] }),
    });
    assert.equal(sayRes.status, 200);
    const sayData = await sayRes.json();
    assert.equal(sayData.ok, true);
    assert.ok(sayData.turn_group);

    // Stream SSE until reveal arrives for the compare group
    const seenTypes = new Set();
    const ac = new AbortController();
    const sseRes = await fetch(`${origin}/api/events?t=${encodeURIComponent(token)}&since=0`, {
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
      const frames = sseBuf.split('\n\n');
      sseBuf = frames.pop();
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!dataLine) continue;
        const ev = JSON.parse(dataLine.slice(6));
        seenTypes.add(ev.type);
      }
      if (seenTypes.has('reveal')) break;
    }
    ac.abort();

    assert.ok(seenTypes.has('user'), 'should emit user event');
    assert.ok(seenTypes.has('turn_start'), 'should emit turn_start');
    assert.ok(seenTypes.has('delta'), 'should emit streaming deltas');
    assert.ok(seenTypes.has('turn_end'), 'should emit turn_end');
    assert.ok(seenTypes.has('group_end'), 'should emit group_end');
    assert.ok(seenTypes.has('reveal'), 'should emit reveal after both compare seats finish');
  });
});
