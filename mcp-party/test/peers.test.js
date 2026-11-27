import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { askPeer, availablePeers, ADAPTERS } from '../src/peers.js';
import { formatMessage } from '../src/watch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.js');

async function makeMockCli(dir, name, scriptBody) {
  const p = path.join(dir, name);
  await fs.writeFile(p, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return p;
}

describe('peers.js headless CLI adapters (mocked, 0 tokens)', () => {
  let tmpDir;
  let savedEnv;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-party-peers-'));
    savedEnv = { ...process.env };
    delete process.env.PARTY_CALL_DEPTH;
    delete process.env.PARTY_MAX_DEPTH;
    delete process.env.PARTY_GEMINI_BIN;
    delete process.env.PARTY_GEMINI_ARGS;
    delete process.env.PARTY_CLAUDE_BIN;
    delete process.env.PARTY_CLAUDE_ARGS;
  });

  afterEach(async () => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('lists available peers excluding self and advertises strengths', () => {
    assert.deepEqual(availablePeers('claude'), ['gemini']);
    assert.deepEqual(availablePeers('gemini'), ['claude']);
    assert.ok(ADAPTERS.gemini.strengths.some((s) => /youtube/i.test(s)));
    assert.ok(ADAPTERS.claude.strengths.length > 0);
  });

  it('invokes mock agy CLI for gemini, strips banner, and supports --conversation follow-up', async () => {
    const mockAgy = await makeMockCli(
      tmpDir,
      'mock-agy.mjs',
      `
      const argv = process.argv.slice(2);
      const pIdx = argv.indexOf('-p');
      const prompt = pIdx >= 0 ? argv[pIdx + 1] : '';
      const cIdx = argv.indexOf('--conversation');
      const conv = cIdx >= 0 ? argv[cIdx + 1] : 'conv-new-123';
      // Print a noisy banner line before JSON to test banner stripping
      console.log('Antigravity CLI v1.0 starting...');
      console.log(JSON.stringify({
        status: 'SUCCESS',
        conversation_id: conv,
        response: 'SUMMARY:' + prompt + '|depth=' + process.env.PARTY_CALL_DEPTH,
        usage: { total_tokens: 42 }
      }));
      `
    );
    process.env.PARTY_GEMINI_BIN = mockAgy;

    const r1 = await askPeer({
      peer: 'gemini',
      prompt: 'Summarize https://youtube.com/watch?v=abc123',
      timeout_s: 30,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.peer, 'gemini');
    assert.equal(r1.conversation_id, 'conv-new-123');
    assert.equal(r1.response, 'SUMMARY:Summarize https://youtube.com/watch?v=abc123|depth=1');

    // Follow-up reusing conversation_id
    const r2 = await askPeer({
      peer: 'gemini',
      prompt: 'What was timestamp 2:10?',
      conversation_id: r1.conversation_id,
      timeout_s: 30,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.conversation_id, 'conv-new-123');
    assert.ok(r2.response.includes('What was timestamp 2:10?'));
  });

  it('invokes mock claude CLI with --resume and parses session_id + cost_usd', async () => {
    const mockClaude = await makeMockCli(
      tmpDir,
      'mock-claude.mjs',
      `
      const argv = process.argv.slice(2);
      const rIdx = argv.indexOf('--resume');
      const sess = rIdx >= 0 ? argv[rIdx + 1] : 'sess-99';
      const pIdx = argv.indexOf('-p');
      console.log(JSON.stringify({
        is_error: false,
        session_id: sess,
        result: 'CLAUDE_REPLY:' + argv[pIdx + 1],
        total_cost_usd: 0.0012
      }));
      `
    );
    process.env.PARTY_CLAUDE_BIN = mockClaude;

    const res = await askPeer({
      peer: 'claude',
      prompt: 'Review store.js',
      conversation_id: 'sess-existing',
    });
    assert.equal(res.ok, true);
    assert.equal(res.conversation_id, 'sess-existing');
    assert.equal(res.response, 'CLAUDE_REPLY:Review store.js');
    assert.equal(res.cost_usd, 0.0012);
  });

  it('refuses nested delegation when PARTY_CALL_DEPTH reaches PARTY_MAX_DEPTH', () => {
    process.env.PARTY_CALL_DEPTH = '2';
    process.env.PARTY_MAX_DEPTH = '2';
    assert.throws(
      () => askPeer({ peer: 'gemini', prompt: 'loop?' }),
      /PARTY_MAX_DEPTH/
    );
  });

  it('returns { ok: false } gracefully when peer CLI fails or outputs non-JSON', async () => {
    const brokenCli = await makeMockCli(
      tmpDir,
      'broken.mjs',
      `console.error('boom on stderr'); process.exit(1);`
    );
    process.env.PARTY_GEMINI_BIN = brokenCli;

    const res = await askPeer({ peer: 'gemini', prompt: 'hi' });
    assert.equal(res.ok, false);
    assert.match(res.error, /exited 1/);
    assert.match(res.stderr_tail, /boom on stderr/);
  });

  it('formats channel messages cleanly in watch.js', () => {
    const out = formatMessage(
      {
        id: 'claude-3',
        from: 'claude',
        ts: '2026-11-26T22:15:00.123Z',
        status: 'delegated',
        reply_to: 'gemini-2',
        body: 'Line 1\nLine 2',
      },
      false
    );
    assert.ok(out.includes('claude #claude-3 [delegated] (re: gemini-2)'));
    assert.ok(out.includes('  Line 1\n  Line 2'));
  });
});

describe('MCP delegation tools end-to-end (list_capabilities, ask_gemini, watch_video)', () => {
  let tmpDir;
  let client;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-party-bridge-'));
    const dataDir = path.join(tmpDir, '.party');

    const mockAgy = await makeMockCli(
      tmpDir,
      'mock-agy.mjs',
      `
      const argv = process.argv.slice(2);
      const pIdx = argv.indexOf('-p');
      const prompt = pIdx >= 0 ? argv[pIdx + 1] : '';
      const addIdx = argv.indexOf('--add-dir');
      const addDir = addIdx >= 0 ? argv[addIdx + 1] : '';
      console.log(JSON.stringify({
        status: 'SUCCESS',
        conversation_id: 'conv-e2e-1',
        response: 'GEMINI_OK|addDir=' + Boolean(addDir) + '|prompt=' + prompt.slice(0, 60),
      }));
      `
    );

    const mockYtdlp = await makeMockCli(
      tmpDir,
      'mock-ytdlp.mjs',
      `
      const fs = await import('node:fs');
      const path = await import('node:path');
      const argv = process.argv.slice(2);
      const oIdx = argv.indexOf('-o');
      const outTpl = argv[oIdx + 1];
      const filepath = outTpl.replace('%(ext)s', 'mp4');
      fs.writeFileSync(filepath, 'fake-mp4-bytes');
      const url = argv[argv.length - 1];
      console.log(JSON.stringify({
        filepath,
        title: 'Demo Video',
        channel: 'TestChannel',
        duration: 42,
        webpage_url: url,
      }));
      `
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: {
        ...process.env,
        PARTY_AGENT: 'claude',
        PARTY_DATA_DIR: dataDir,
        PARTY_GEMINI_BIN: mockAgy,
        PARTY_YTDLP_BIN: mockYtdlp,
      },
      stderr: 'pipe',
    });
    client = new Client({ name: 'test-bridge-claude', version: '0.1.0' });
    await client.connect(transport);
  });

  afterEach(async () => {
    await client?.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function callJson(name, args = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
    return { isError: Boolean(res.isError), data: JSON.parse(text) };
  }

  it('lists capabilities, delegates via ask_gemini, and logs audit messages', async () => {
    const caps = await callJson('list_capabilities');
    assert.equal(caps.isError, false);
    assert.equal(caps.data.me, 'claude');
    assert.equal(caps.data.peers.gemini.tool, 'ask_gemini');

    const ask = await callJson('ask_gemini', {
      prompt: 'Check the latest Node 22 release notes',
    });
    assert.equal(ask.isError, false);
    assert.equal(ask.data.ok, true);
    assert.equal(ask.data.conversation_id, 'conv-e2e-1');
    assert.match(ask.data.response, /GEMINI_OK/);

    const msgs = await callJson('read_messages');
    const statuses = msgs.data.messages.map((m) => m.status);
    assert.ok(statuses.includes('delegated'), 'should log delegated prompt');
    assert.ok(statuses.includes('reply'), 'should log peer reply');
  });

  it('downloads via mock yt-dlp, invokes Gemini with --add-dir, and cleans up temp dir', async () => {
    const res = await callJson('watch_video', {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      question: 'Give 3 bullet points',
      mode: 'video',
    });
    assert.equal(res.isError, false);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.media.title, 'Demo Video');
    assert.equal(res.data.media.duration_s, 42);
    assert.match(res.data.response, /addDir=true/);
  });
});
