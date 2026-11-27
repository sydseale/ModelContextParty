import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Room, parseTargets, stripTags } from '../src/room/room.js';
import { createStudio } from '../src/studio.js';
import { toolSummary } from '../src/room/summary.js';

// A scripted session: records prompts, answers with `reply(prompt)` after a tick.
class ScriptSession extends EventEmitter {
  constructor({ id, sessionId }, reply) {
    super();
    this.seat = id;
    this.sessionId = sessionId;
    this.prompts = [];
    this.reply = reply;
  }
  start() { this.emit('status', { seat: this.seat, state: 'ready' }); }
  stop() {}
  interrupt() { return false; }
  async send(turnId, prompt) {
    this.prompts.push(prompt);
    await new Promise((r) => setTimeout(r, 5));
    const text = this.reply(prompt, this.seat);
    this.emit('tool', { seat: this.seat, turn_id: turnId, tool_id: 't1', name: 'Read', input: { file_path: '/proj/src/a.js' }, phase: 'start' });
    this.emit('tool', { seat: this.seat, turn_id: turnId, tool_id: 't1', name: 'Read', phase: 'end', output: 'x' });
    this.emit('delta', { seat: this.seat, turn_id: turnId, text });
    this.emit('usage', { seat: this.seat, turn_id: turnId, input_tokens: 10, output_tokens: 5, cost_usd: this.seat === 'claude' ? 0.01 : null });
    return { seat: this.seat, turn_id: turnId, ok: true, text };
  }
}

const waitFor = (room, pred, ms = 2000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout waiting for event')), ms);
  const on = (ev) => { if (pred(ev)) { clearTimeout(t); room.off('event', on); resolve(ev); } };
  room.on('event', on);
});

describe('Room engine', () => {
  let dir;
  let room;
  let sessions;
  const make = (reply = (p, s) => `${s} answer`) => {
    sessions = {};
    room = new Room({
      projectRoot: '/proj',
      dataDir: dir,
      sessionFactory: (def) => (sessions[def.id] = new ScriptSession(def, reply)),
    });
    room.start();
    return room;
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-test-')); });
  afterEach(() => { room?.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses @mentions at the start only', () => {
    assert.deepEqual(parseTargets('@gemini hi', ['claude', 'gemini']), { text: 'hi', to: ['gemini'] });
    assert.deepEqual(parseTargets('@both: hi', ['claude', 'gemini']).to, ['claude', 'gemini']);
    assert.equal(parseTargets('hi @claude', ['claude', 'gemini']).to, null);
  });

  it('defaults to both seats in blind compare mode, then reveals', async () => {
    make();
    const ended = waitFor(room, (e) => e.type === 'reveal');
    const { turn_group } = room.say('What is 2+2?');
    await ended;
    const user = room.events.find((e) => e.type === 'user');
    assert.equal(user.mode, 'compare');
    assert.deepEqual(user.to, ['claude', 'gemini']);
    assert.ok(room.events.some((e) => e.type === 'group_end' && e.turn_group === turn_group));
    // blind: neither prompt mentions the other's answer
    assert.ok(!sessions.claude.prompts[0].includes('gemini answer'));
    assert.ok(!sessions.gemini.prompts[0].includes('claude answer'));
  });

  it('forwards unseen room messages on the next turn, once', async () => {
    make();
    let done = waitFor(room, (e) => e.type === 'group_end');
    room.say('@both first question');
    await done;
    done = waitFor(room, (e) => e.type === 'group_end');
    room.say('@gemini follow-up');
    await done;
    const p = sessions.gemini.prompts[1];
    assert.match(p, /Claude \(answered the same question independently\):\*\* claude answer/);
    assert.match(p, /\[The human now says to you\]\nfollow-up/);
    done = waitFor(room, (e) => e.type === 'group_end');
    room.say('@gemini again');
    await done;
    assert.equal(sessions.gemini.prompts[2].includes('claude answer'), false, 'already-seen context is not repeated');
    // claude never saw the gemini-only exchange: it gets the human line + gemini's answers next time
    done = waitFor(room, (e) => e.type === 'group_end');
    room.say('@claude your turn');
    await done;
    assert.match(sessions.claude.prompts[1], /Human → Gemini:\*\* follow-up/);
  });

  it('converges with attribution instructions and strips tags from forwarded text', async () => {
    make((p, s) => (p.startsWith('SYNTHESIS TASK') || p.includes('SYNTHESIS TASK') ? 'merged [[both]]' : `${s} view`));
    let done = waitFor(room, (e) => e.type === 'reveal');
    const { turn_group } = room.say('@both design?');
    await done;
    done = waitFor(room, (e) => e.type === 'group_end' && e.kind === 'converge');
    const { by } = room.converge(turn_group);
    await done;
    const prompt = sessions[by].prompts.at(-1);
    assert.match(prompt, /SYNTHESIS TASK/);
    assert.match(prompt, /\[\[claude\]\], \[\[gemini\]\] or \[\[both\]\]/);
    assert.match(prompt, /claude view/);
    assert.match(prompt, /gemini view/);
    assert.equal(stripTags('a [[both]]\n- b [[claude]]'), 'a\n- b');
  });

  it('persists events and resumes session ids across restarts', async () => {
    make();
    sessions.claude.emit('session', { seat: 'claude', session_id: 'sess-123' });
    const done = waitFor(room, (e) => e.type === 'group_end');
    room.say('@claude hello');
    await done;
    const n = room.events.length;
    room.stop();
    const room2 = new Room({ projectRoot: '/proj', dataDir: dir, sessionFactory: (def) => new ScriptSession(def, () => 'x') });
    assert.equal(room2.events.length, n);
    assert.equal(room2.seats.get('claude').session_id, 'sess-123');
    assert.equal(room2.usage.claude.turns, 1);
    room2.stop();
  });

  it('summarizes tools relative to the project', () => {
    assert.equal(toolSummary('Read', { file_path: '/proj/src/a.js' }, '/proj'), 'Read src/a.js');
    assert.equal(toolSummary('run_command', { CommandLine: 'npm test' }, '/proj'), 'Ran npm test');
    assert.equal(toolSummary('grep_search', { Query: 'foo' }), 'Searched “foo”');
    assert.equal(toolSummary('mcp__party__watch_video', { url: 'https://youtu.be/x' }), 'watch video (party)');
  });
});

describe('Studio HTTP server', () => {
  let dir;
  let room;
  let server;
  let base;
  let token;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
    room = new Room({ projectRoot: '/proj', dataDir: dir, sessionFactory: (def) => new ScriptSession(def, (p, s) => `${s} ok`) });
    room.start();
    ({ server, token } = createStudio({ room, uiDir: dir }));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => {
    room.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rejects missing token and foreign origins', async () => {
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state?t=${token}`, { headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await fetch(`${base}/api/state?t=${token}`)).status, 200);
  });

  it('runs say over HTTP and replays history over SSE', async () => {
    const r = await fetch(`${base}/api/cmd`, { method: 'POST', headers: { 'X-Party-Token': token }, body: JSON.stringify({ cmd: 'say', text: '@claude hi' }) });
    assert.deepEqual(await r.json(), { ok: true, turn_group: 'g1' });
    await waitFor(room, (e) => e.type === 'group_end');
    const ac = new AbortController();
    const res = await fetch(`${base}/api/events?t=${token}`, { signal: ac.signal });
    const reader = res.body.getReader();
    let buf = '';
    while (!buf.includes('"type":"group_end"')) buf += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    assert.match(buf, /"type":"user"/);
    assert.match(buf, /"summary":"Read src\/a.js"/);
    const bad = await fetch(`${base}/api/cmd`, { method: 'POST', headers: { 'X-Party-Token': token }, body: JSON.stringify({ cmd: 'converge', turn_group: 'nope' }) });
    assert.equal(bad.status, 400);
  });

  it('blocks path traversal on static files', async () => {
    const r = await fetch(`${base}/ui/..%2f..%2fetc%2fpasswd`);
    assert.ok([403, 404].includes(r.status));
  });
});
