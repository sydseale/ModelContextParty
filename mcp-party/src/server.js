#!/usr/bin/env node
// mcp-party: stdio MCP server letting several AI agents talk through a shared directory.
// Env: PARTY_AGENT (required, this agent's name), PARTY_DATA_DIR (default ./.party),
//      PARTY_ARTIFACT_ROOT (base for relative artifact paths; default parent of data dir).

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Store } from './store.js';
import { ADAPTERS, askPeer, availablePeers, depth } from './peers.js';
import { watchVideo } from './video.js';
import { listPresence, resolveProject, startPresence } from './project.js';

export function createServer({ agent, dataDir, artifactRoot, project = null, presence = null }) {
  const store = new Store({ agent, dataDir, artifactRoot });
  const server = new McpServer({ name: 'mcp-party', version: '0.3.0' });
  const peersPresent = () => listPresence(store.dataDir).filter((p) => p.pid !== process.pid);
  const projectInfo = () => (project ? { root: project.root, key: project.key, scoped: project.scoped } : null);

  const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
  const wrap = (fn) => async (args, extra) => {
    try {
      return ok(await fn(args ?? {}, extra));
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: String(e?.message ?? e) }] };
    }
  };
  // Post an event message so peers blocked in wait_for_message wake up.
  const announce = (channel, status, body) => store.send({ channel, status, body }).catch(() => {});

  const channel = z.string().optional().describe('Channel name (default "main")');
  const cursor = z.string().optional().describe('Cursor from a previous read/wait/send ("agent:seq,...")');

  server.registerTool('send_message', {
    title: 'Send message',
    description: `Append a message from you (${agent}) to a channel. Returns the stored message (id, seq, hash, ts).`,
    inputSchema: {
      body: z.string().min(1).describe('Message text (markdown ok)'),
      status: z.string().optional().describe('Negotiation state, e.g. proposing|countering|converging|agreed|executing|blocked|done'),
      reply_to: z.string().optional().describe('id of the message you are answering, e.g. "gemini-4"'),
      channel,
    },
  }, wrap(async ({ body, status, reply_to, channel }) => store.send({ channel, body, status, reply_to })));

  server.registerTool('read_messages', {
    title: 'Read messages',
    description: 'Read messages (from all agents, incl. you) after a cursor. Omit `after` for full history. Returns {messages, cursor}; pass cursor back next time.',
    inputSchema: { channel, after: cursor, limit: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true },
  }, wrap(({ channel, after, limit }) => store.read({ channel, after, limit })));

  server.registerTool('wait_for_message', {
    title: 'Wait for message',
    description: 'Block until another agent posts after `after` (or, if omitted, after now), or until timeout. Returns {messages, cursor, timeout}. Use instead of polling.',
    inputSchema: {
      channel,
      after: cursor,
      timeout_s: z.number().min(0).max(3600).optional().describe('Max seconds to wait (default 60)'),
    },
    annotations: { readOnlyHint: true },
  }, wrap(async ({ channel, after, timeout_s }, extra) => {
    presence?.setListening(true);
    try {
      return await store.wait({ channel, after, timeout_s, signal: extra?.signal });
    } finally {
      presence?.setListening(false);
    }
  }));

  server.registerTool('who_is_here', {
    title: 'Who is here',
    description: 'Other agent sessions running in this same project right now (live = heartbeat <45s and process alive; listening = currently blocked in wait_for_message, so a message reaches it immediately).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => ({ me: agent, project: projectInfo(), peers: peersPresent() })));

  server.registerTool('claim_resource', {
    title: 'Claim resource',
    description: 'Atomically claim an exclusive lock on a resource (e.g. a file path you are about to edit). Fails with held_by if another agent holds an unexpired lock. Re-claiming your own lock refreshes it.',
    inputSchema: {
      resource: z.string().min(1),
      ttl_s: z.number().int().positive().max(86400).optional().describe('Lock lifetime in seconds (default 600)'),
      channel: channel.describe('Channel to announce the claim in (default "main")'),
    },
  }, wrap(async ({ resource, ttl_s, channel }) => {
    const res = await store.claim(resource, ttl_s ?? 600);
    if (res.ok && !res.refreshed) await announce(channel, 'claim', `CLAIM ${resource} (ttl ${res.lock.ttl_s}s)`);
    return res;
  }));

  server.registerTool('release_resource', {
    title: 'Release resource',
    description: 'Release a lock you hold. Optional note (e.g. the new checksum of the file) is announced to peers.',
    inputSchema: { resource: z.string().min(1), note: z.string().optional(), channel },
  }, wrap(async ({ resource, note, channel }) => {
    const res = await store.release(resource);
    if (res.ok) await announce(channel, 'release', `RELEASE ${resource}${note ? ` — ${note}` : ''}`);
    return res;
  }));

  server.registerTool('propose_decision', {
    title: 'Propose decision',
    description: 'Propose a decision for all agents in the channel to vote on. If artifact_path is given, its sha256 is pinned: the decision only locks if everyone agrees on that exact content. You automatically vote agree.',
    inputSchema: {
      topic: z.string().min(1),
      summary: z.string().min(1),
      artifact_path: z.string().optional().describe('File the decision is about, e.g. "plan.md"'),
      channel,
    },
  }, wrap(async ({ topic, summary, artifact_path, channel }) => {
    const d = await store.propose({ topic, summary, artifact_path, channel });
    await announce(d.channel, 'proposing', `DECISION ${d.id}: ${topic}\n\n${summary}${d.artifact_path ? `\n\nartifact: ${d.artifact_path} sha256=${d.artifact_hash}` : ''}\n\nVote with vote_decision.`);
    return d;
  }));

  server.registerTool('vote_decision', {
    title: 'Vote on decision',
    description: 'Vote agree|counter|abstain on a decision. Locks when every agent in the channel has agreed on the same artifact hash. Re-voting replaces your previous vote.',
    inputSchema: {
      id: z.string().min(1),
      vote: z.enum(['agree', 'counter', 'abstain']),
      note: z.string().optional(),
    },
  }, wrap(async ({ id, vote, note }) => {
    const d = await store.vote({ id, vote, note });
    await announce(d.channel, vote === 'agree' ? 'agreed' : vote === 'counter' ? 'countering' : 'abstain',
      `VOTE ${vote} on ${id} → state: ${d.state}${note ? `\n\n${note}` : ''}`);
    return d;
  }));

  // ---------- delegation: use a peer's strengths via its headless CLI ----------
  const clip = (s, n = 4000) => (s && s.length > n ? `${s.slice(0, n)}\n…[${s.length - n} more chars]` : s);
  const audit = async (channel, peer, kind, text) => announce(channel ?? 'main', kind, `[${agent} → ${peer}] ${clip(text)}`);

  for (const peer of availablePeers(agent)) {
    server.registerTool(`ask_${peer}`, {
      title: `Ask ${peer}`,
      description: `Delegate a task to ${peer} by running its CLI headless; returns its answer. ${peer} is strong at: ${ADAPTERS[peer].strengths.join('; ')}. `
        + 'Pass conversation_id from a previous answer to continue that conversation. Takes ~20-120s. The exchange is logged to the party channel.',
      inputSchema: {
        prompt: z.string().min(1).describe(`Self-contained instructions for ${peer} (it does not see your conversation)`),
        conversation_id: z.string().optional(),
        timeout_s: z.number().int().min(10).max(3600).optional().describe('Default 300'),
        channel,
      },
    }, wrap(async ({ prompt, conversation_id, timeout_s, channel }, extra) => {
      await audit(channel, peer, 'delegated', prompt);
      const r = await askPeer({ peer, prompt, conversation_id, timeout_s, signal: extra?.signal });
      await audit(channel, peer, r.ok ? 'reply' : 'error', r.ok ? r.response : r.error ?? 'failed');
      if (!r.ok) throw new Error(JSON.stringify(r, null, 2));
      return r;
    }));
  }

  {
    server.registerTool('watch_video', {
      title: 'Watch video (via Gemini)',
      description: 'Have Gemini actually watch a YouTube (or any yt-dlp supported) video/audio URL and answer a question about it — '
        + 'summary, transcript, visual details. Downloads a low-res copy with yt-dlp, passes the file to headless Gemini, then deletes it. Takes ~20s-3min.',
      inputSchema: {
        url: z.string().url(),
        question: z.string().optional().describe('What to extract; default is a bullet summary with quotes and facts'),
        mode: z.enum(['video', 'audio']).optional().describe('audio = smaller/faster, for talks and podcasts (default video)'),
        timeout_s: z.number().int().min(30).max(3600).optional().describe('Gemini time limit, default 600'),
        channel,
      },
    }, wrap(async ({ url, question, mode, timeout_s, channel }, extra) => {
      await audit(channel, 'gemini', 'delegated', `watch_video ${url}${question ? `: ${question}` : ''}`);
      const r = await watchVideo({ url, question, mode, timeout_s, signal: extra?.signal });
      await audit(channel, 'gemini', r.ok ? 'reply' : 'error', r.ok ? r.response : r.error ?? 'failed');
      if (!r.ok) throw new Error(JSON.stringify(r, null, 2));
      return r;
    }));
  }

  server.registerTool('list_capabilities', {
    title: 'List peer capabilities',
    description: 'Which peers you can delegate to (ask_<peer>, watch_video) and what each is good at.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => ({
    me: agent,
    call_depth: depth(),
    project: projectInfo(),
    peers_present: peersPresent().filter((p) => p.live).map(({ agent, pid, listening }) => ({ agent, pid, listening })),
    peers: Object.fromEntries(availablePeers(agent).map((p) => [p, { tool: `ask_${p}`, strengths: ADAPTERS[p].strengths }])),
  })));

  server.registerTool('get_party_state', {
    title: 'Party state',
    description: 'Overview: who you are, channels with agents/last messages/cursors, locks, decisions.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, wrap(async () => ({ project: projectInfo(), peers_present: peersPresent(), ...(await store.state()) })));

  server.registerResource('channel-transcript', new ResourceTemplate('party://channels/{name}', {
    list: async () => ({
      resources: (await store.listChannels()).map((name) => ({ uri: `party://channels/${name}`, name: `#${name}`, mimeType: 'text/markdown' })),
    }),
  }), { title: 'Channel transcript', description: 'Merged markdown transcript of a channel', mimeType: 'text/markdown' },
  async (uri, { name }) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: await store.transcript(String(name)) }] }));

  server.registerResource('locks', 'party://locks', { title: 'Locks', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await store.listLocks(), null, 2) }] }));

  server.registerResource('decisions', 'party://decisions', { title: 'Decisions', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await store.listDecisions(), null, 2) }] }));

  return { server, store };
}

async function main() {
  const agent = process.env.PARTY_AGENT;
  if (!agent) {
    console.error('mcp-party: set PARTY_AGENT to this agent\'s name (e.g. claude, gemini)');
    process.exit(2);
  }
  const project = resolveProject(process.cwd());
  const presence = startPresence({ dataDir: project.dataDir, agent });
  const { server } = createServer({
    agent,
    dataDir: project.dataDir,
    // explicit PARTY_DATA_DIR keeps the v0.2 rule (paths relative to the data dir's parent)
    artifactRoot: process.env.PARTY_ARTIFACT_ROOT || (project.scoped ? project.root : undefined),
    project,
    presence,
  });
  await server.connect(new StdioServerTransport());
  console.error(`mcp-party: ready as ${agent} in ${project.root} (data: ${project.dataDir})`);
}

import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
