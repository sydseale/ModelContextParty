import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveProject, listProjects, startPresence, listPresence } from '../src/project.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.js');

async function spawnScopedAgent(agent, cwd, stateDir) {
  const env = { ...process.env, PARTY_AGENT: agent, PARTY_STATE_DIR: stateDir };
  delete env.PARTY_DATA_DIR;
  delete env.PARTY_PROJECT_DIR;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_PATH],
    cwd,
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: `test-${agent}`, version: '0.3.0' });
  await client.connect(transport);
  return {
    client,
    async callJson(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
      return { isError: Boolean(res.isError), data: JSON.parse(text) };
    },
    async close() {
      await client.close();
    },
  };
}

describe('project.js scoping & presence', () => {
  let tmpDir;
  let stateDir;
  let savedEnv;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-party-proj-'));
    stateDir = path.join(tmpDir, 'state');
    savedEnv = { ...process.env };
    delete process.env.PARTY_DATA_DIR;
    delete process.env.PARTY_PROJECT_DIR;
    process.env.PARTY_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('maps a git repo root and nested subdirs to the same project dataDir, while isolating other repos', async () => {
    const repoA = path.join(tmpDir, 'repo-a');
    const subA = path.join(repoA, 'packages', 'web');
    const repoB = path.join(tmpDir, 'repo-b');
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoA });
    execFileSync('git', ['init', '-q'], { cwd: repoB });

    const fromRoot = resolveProject(repoA);
    const fromSub = resolveProject(subA);
    const fromOther = resolveProject(repoB);

    assert.equal(fromRoot.scoped, true);
    assert.equal(fromRoot.key, fromSub.key, 'subdir must resolve to same git project');
    assert.equal(fromRoot.dataDir, fromSub.dataDir);
    assert.notEqual(fromRoot.key, fromOther.key, 'different repos must be isolated');

    const listed = listProjects();
    assert.equal(listed.length, 2);
    assert.ok(listed.some((p) => p.key === fromRoot.key));
    assert.ok(listed.some((p) => p.key === fromOther.key));
  });

  it('tracks live presence + listening flag, detects stale/dead entries, and cleans up on stop()', async () => {
    const projDir = path.join(tmpDir, 'proj');
    await fs.mkdir(projDir, { recursive: true });
    const { dataDir } = resolveProject(projDir);

    const { stop, setListening } = startPresence({ dataDir, agent: 'gemini', cwd: projDir, intervalMs: 60_000 });
    try {
      const presDir = path.join(dataDir, 'presence');
      await fs.writeFile(
        path.join(presDir, 'ghost.99999999.json'),
        JSON.stringify({
          agent: 'ghost',
          pid: 99999999,
          cwd: projDir,
          started: new Date().toISOString(),
          heartbeat: new Date().toISOString(),
        })
      );
      await fs.writeFile(
        path.join(presDir, 'stale.1.json'),
        JSON.stringify({
          agent: 'stale',
          pid: process.pid,
          cwd: projDir,
          started: new Date(Date.now() - 120_000).toISOString(),
          heartbeat: new Date(Date.now() - 120_000).toISOString(),
        })
      );

      setListening(true);
      const sessions = listPresence(dataDir, { staleMs: 45_000 });
      const liveGemini = sessions.find((s) => s.agent === 'gemini');
      const deadGhost = sessions.find((s) => s.agent === 'ghost');
      const oldStale = sessions.find((s) => s.agent === 'stale');

      assert.equal(liveGemini?.live, true);
      assert.equal(liveGemini?.listening, true);
      assert.equal(deadGhost?.live, false, 'dead PID must not be marked live');
      assert.equal(oldStale?.live, false, 'stale heartbeat must not be marked live');

      setListening(false);
      const afterUnlisten = listPresence(dataDir, { staleMs: 45_000 }).find((s) => s.agent === 'gemini');
      assert.equal(afterUnlisten?.listening, false);
    } finally {
      stop();
    }

    const afterStop = listPresence(dataDir);
    assert.ok(!afterStop.some((s) => s.agent === 'gemini'), 'stop() must remove presence file');
  });

  it('auto-scopes live MCP servers by git root, reports peers_present + listening, and isolates other repos', async () => {
    const repoA = path.join(tmpDir, 'repo-a');
    const subA = path.join(repoA, 'src');
    const repoB = path.join(tmpDir, 'repo-b');
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoA });
    execFileSync('git', ['init', '-q'], { cwd: repoB });

    const [claudeA, geminiSubA, claudeB] = await Promise.all([
      spawnScopedAgent('claude', repoA, stateDir),
      spawnScopedAgent('gemini', subA, stateDir),
      spawnScopedAgent('claude', repoB, stateDir),
    ]);

    try {
      // Claude in repoA sees Gemini (in repoA/src) in peers_present and shares messages
      const stateA = await claudeA.callJson('get_party_state');
      assert.equal(stateA.data.project.scoped, true);
      const livePeersA = stateA.data.peers_present.filter((p) => p.live).map((p) => p.agent);
      assert.deepEqual(livePeersA, ['gemini']);

      await claudeA.callJson('send_message', { body: 'hello from repoA root' });
      const readSubA = await geminiSubA.callJson('read_messages');
      assert.equal(readSubA.data.messages.length, 1);
      assert.equal(readSubA.data.messages[0].body, 'hello from repoA root');

      // Repo B is completely isolated (no peers present, no messages)
      const stateB = await claudeB.callJson('get_party_state');
      const livePeersB = stateB.data.peers_present.filter((p) => p.live).map((p) => p.agent);
      assert.deepEqual(livePeersB, []);
      const readB = await claudeB.callJson('read_messages');
      assert.equal(readB.data.messages.length, 0);

      // Listening flag flips to true while geminiSubA is in wait_for_message
      const waitPromise = geminiSubA.callJson('wait_for_message', {
        after: readSubA.data.cursor,
        timeout_s: 5,
      });
      await new Promise((r) => setTimeout(r, 150));
      const capsDuringWait = await claudeA.callJson('list_capabilities');
      const gemPresence = capsDuringWait.data.peers_present.find((p) => p.agent === 'gemini');
      assert.equal(gemPresence?.listening, true, 'gemini should report listening=true while in wait_for_message');

      // Wake geminiSubA up so waitPromise finishes cleanly
      await claudeA.callJson('send_message', { body: 'wakeup' });
      const waitRes = await waitPromise;
      assert.equal(waitRes.data.timeout, false);
    } finally {
      await Promise.allSettled([claudeA.close(), geminiSubA.close(), claudeB.close()]);
    }
  });
});
