import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.js');

async function spawnAgent(agentName, dataDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    env: {
      ...process.env,
      PARTY_AGENT: agentName,
      PARTY_DATA_DIR: dataDir,
    },
    stderr: 'pipe',
  });

  const client = new Client({ name: `test-${agentName}`, version: '0.1.0' });
  await client.connect(transport);
  return {
    client,
    transport,
    async close() {
      await client.close();
    },
  };
}

async function callTool(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
  let data = res.structuredContent;
  if (data === undefined && text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { text };
    }
  }
  return { raw: res, isError: Boolean(res.isError), data, text };
}

describe('mcp-party end-to-end (two stdio MCP clients)', () => {
  let tmpDir;
  let dataDir;
  let claude;
  let gemini;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-party-test-'));
    dataDir = path.join(tmpDir, '.party');
    [claude, gemini] = await Promise.all([
      spawnAgent('claude', dataDir),
      spawnAgent('gemini', dataDir),
    ]);
  });

  afterEach(async () => {
    await Promise.allSettled([claude?.close(), gemini?.close()]);
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('exposes the expected tools and resources', async () => {
    const { tools } = await claude.client.listTools();
    const names = new Set(tools.map((t) => t.name));
    for (const expected of [
      'send_message',
      'read_messages',
      'wait_for_message',
      'claim_resource',
      'release_resource',
      'propose_decision',
      'vote_decision',
      'get_party_state',
    ]) {
      assert.ok(names.has(expected), `missing tool: ${expected}`);
    }
  });

  it('supports message round-trip, reply_to, and cursor-based incremental read_messages', async () => {
    const m1 = await callTool(claude.client, 'send_message', {
      body: 'Hello Gemini, proposing option A.',
      status: 'proposing',
    });
    assert.equal(m1.isError, false);
    assert.equal(m1.data.id, 'claude-1');
    assert.equal(m1.data.seq, 1);
    assert.ok(m1.data.hash, 'send_message should return hash');
    assert.ok(m1.data.ts, 'send_message should return ts');

    const read1 = await callTool(gemini.client, 'read_messages', {});
    assert.equal(read1.isError, false);
    assert.equal(read1.data.messages.length, 1);
    assert.equal(read1.data.messages[0].from, 'claude');
    assert.equal(read1.data.messages[0].body, 'Hello Gemini, proposing option A.');
    assert.equal(read1.data.messages[0].status, 'proposing');
    assert.equal(read1.data.cursor, 'claude:1');

    const m2 = await callTool(gemini.client, 'send_message', {
      body: 'Agreed on option A!',
      status: 'agreed',
      reply_to: m1.data.id,
    });
    assert.equal(m2.isError, false);
    assert.equal(m2.data.id, 'gemini-1');
    assert.equal(m2.data.seq, 1);

    // Incremental read using cursor from read1
    const read2 = await callTool(claude.client, 'read_messages', {
      after: read1.data.cursor,
    });
    assert.equal(read2.isError, false);
    assert.equal(read2.data.messages.length, 1);
    assert.equal(read2.data.messages[0].id, 'gemini-1');
    assert.equal(read2.data.messages[0].from, 'gemini');
    assert.equal(read2.data.messages[0].reply_to, 'claude-1');
    assert.equal(read2.data.cursor, 'claude:1,gemini:1');
  });

  it('wakes up wait_for_message when peer posts and ignores self messages', async () => {
    await callTool(gemini.client, 'send_message', {
      body: 'Waiting on your review',
      status: 'proposing',
    });
    const beforeWait = await callTool(gemini.client, 'read_messages', {});

    const startedAt = Date.now();
    const waitPromise = callTool(gemini.client, 'wait_for_message', {
      after: beforeWait.data.cursor,
      timeout_s: 10,
    });

    // Post from claude after a short delay
    await new Promise((r) => setTimeout(r, 250));
    const reply = await callTool(claude.client, 'send_message', {
      body: 'Looks good to me!',
      status: 'agreed',
      reply_to: 'gemini-1',
    });

    const waitRes = await waitPromise;
    const elapsed = Date.now() - startedAt;
    assert.equal(waitRes.isError, false);
    assert.equal(waitRes.data.timeout, false, 'should wake up before timeout');
    assert.ok(elapsed < 5000, `expected fast wake-up, got ${elapsed}ms`);
    assert.ok(
      waitRes.data.messages.some((m) => m.id === reply.data.id && m.from === 'claude'),
      'wait_for_message should return peer message'
    );
  });

  it('returns { timeout: true } when wait_for_message expires without peer activity', async () => {
    const res = await callTool(claude.client, 'wait_for_message', {
      timeout_s: 1,
    });
    assert.equal(res.isError, false);
    assert.equal(res.data.timeout, true);
  });

  it('prevents concurrent claim_resource races and allows release/re-claim', async () => {
    const [cClaim, gClaim] = await Promise.all([
      callTool(claude.client, 'claim_resource', { resource: 'plan.md', ttl_s: 60 }),
      callTool(gemini.client, 'claim_resource', { resource: 'plan.md', ttl_s: 60 }),
    ]);

    const cWon = !cClaim.isError && cClaim.data.ok === true;
    const gWon = !gClaim.isError && gClaim.data.ok === true;
    assert.notEqual(cWon, gWon, 'exactly one agent must win a concurrent claim race');

    const winner = cWon ? claude : gemini;
    const loser = cWon ? gemini : claude;

    // Loser cannot release winner's lock
    const badRelease = await callTool(loser.client, 'release_resource', {
      resource: 'plan.md',
    });
    assert.equal(badRelease.data.ok, false, 'non-owner should not be able to release lock');

    // Winner refreshes its own lock re-entrantly
    const refresh = await callTool(winner.client, 'claim_resource', {
      resource: 'plan.md',
      ttl_s: 120,
    });
    assert.equal(refresh.data.ok, true);
    assert.equal(refresh.data.refreshed, true);

    // Winner releases lock
    const goodRelease = await callTool(winner.client, 'release_resource', {
      resource: 'plan.md',
      note: 'done editing',
    });
    assert.equal(goodRelease.isError, false);
    assert.equal(goodRelease.data.ok, true);

    // Now the other agent can acquire it
    const reclaim = await callTool(loser.client, 'claim_resource', {
      resource: 'plan.md',
      ttl_s: 60,
    });
    assert.equal(reclaim.isError, false);
    assert.equal(reclaim.data.ok, true);
  });

  it('breaks expired locks after TTL elapses', async () => {
    const first = await callTool(claude.client, 'claim_resource', {
      resource: 'ephemeral.txt',
      ttl_s: 1,
    });
    assert.equal(first.isError, false);
    assert.equal(first.data.ok, true);

    await new Promise((r) => setTimeout(r, 1200));

    const second = await callTool(gemini.client, 'claim_resource', {
      resource: 'ephemeral.txt',
      ttl_s: 60,
    });
    assert.equal(second.isError, false);
    assert.equal(second.data.ok, true);
    assert.equal(second.data.lock.owner, 'gemini');
  });

  it('elects exactly one winner when multiple agents race to break an expired lock', async () => {
    const initial = await callTool(claude.client, 'claim_resource', {
      resource: 'stale-race.txt',
      ttl_s: 1,
    });
    assert.equal(initial.data.ok, true);

    await new Promise((r) => setTimeout(r, 1150));

    // Spawn a third agent so 3 processes race simultaneously on the expired lock
    const reviewer = await spawnAgent('reviewer', dataDir);
    try {
      const results = await Promise.all([
        callTool(claude.client, 'claim_resource', { resource: 'stale-race.txt', ttl_s: 60 }),
        callTool(gemini.client, 'claim_resource', { resource: 'stale-race.txt', ttl_s: 60 }),
        callTool(reviewer.client, 'claim_resource', { resource: 'stale-race.txt', ttl_s: 60 }),
      ]);
      const winners = results.filter((r) => !r.isError && r.data.ok === true);
      assert.equal(winners.length, 1, `expected exactly 1 winner on stale-lock race, got ${winners.length}`);
    } finally {
      await reviewer.close();
    }
  });

  it('locks a decision once all known channel agents agree on the same artifact hash', async () => {
    // Both agents post in main so both are in the electorate
    await callTool(claude.client, 'send_message', { body: 'ready' });
    await callTool(gemini.client, 'send_message', { body: 'ready' });

    const artifactPath = path.join(tmpDir, 'design.md');
    await fs.writeFile(artifactPath, '# Design v1\nUse stdio + JSONL.\n', 'utf8');

    const proposal = await callTool(claude.client, 'propose_decision', {
      topic: 'architecture',
      summary: 'Use stdio MCP + per-agent JSONL outboxes',
      artifact_path: 'design.md',
    });
    assert.equal(proposal.isError, false);
    const decisionId = proposal.data.id;
    assert.ok(decisionId, 'propose_decision should return decision id');
    assert.ok(proposal.data.artifact_hash, 'propose_decision should hash artifact_path');
    // Proposer auto-votes agree, but gemini hasn't voted yet
    assert.equal(proposal.data.state, 'open');

    const vote2 = await callTool(gemini.client, 'vote_decision', {
      id: decisionId,
      vote: 'agree',
      note: 'agreed!',
    });
    assert.equal(vote2.isError, false);
    assert.equal(vote2.data.state, 'locked', 'should lock once all known agents agree');

    // Modifying the artifact after locking should surface artifact_changed
    await fs.writeFile(artifactPath, '# Design v2\nChanged!\n', 'utf8');
    const state = await callTool(claude.client, 'get_party_state', {});
    const updated = state.data.decisions.find((d) => d.id === decisionId);
    assert.equal(updated.state, 'artifact_changed');
  });

  it('reports get_party_state and exposes MCP resources', async () => {
    await callTool(claude.client, 'send_message', { body: 'ping', status: 'proposing' });
    await callTool(gemini.client, 'send_message', { body: 'pong', status: 'agreed' });
    await callTool(claude.client, 'claim_resource', { resource: 'shared.js', ttl_s: 60 });

    const state = await callTool(claude.client, 'get_party_state', {});
    assert.equal(state.isError, false);
    assert.equal(state.data.me, 'claude');
    assert.deepEqual(state.data.channels.main.agents, ['claude', 'gemini']);
    assert.ok(state.data.locks.some((l) => l.resource === 'shared.js' && l.owner === 'claude'));
    assert.ok(Array.isArray(state.data.decisions));

    const transcriptRes = await gemini.client.readResource({
      uri: 'party://channels/main',
    });
    const transcriptText = transcriptRes.contents?.[0]?.text ?? '';
    assert.ok(transcriptText.includes('ping'), 'transcript should contain claude message');
    assert.ok(transcriptText.includes('pong'), 'transcript should contain gemini message');

    const locksRes = await gemini.client.readResource({ uri: 'party://locks' });
    assert.ok(locksRes.contents?.[0]?.text.includes('shared.js'));

    const decisionsRes = await gemini.client.readResource({ uri: 'party://decisions' });
    assert.ok(decisionsRes.contents?.[0]?.text !== undefined);
  });
});
