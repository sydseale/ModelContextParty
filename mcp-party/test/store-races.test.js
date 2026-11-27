// Regression tests for the three store bugs the Room found in its first live run.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

describe('store race fixes', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-races-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('K1: a late release() never deletes a lock someone else re-acquired', async () => {
    const a = new Store({ dataDir: dir, agent: 'a' });
    const b = new Store({ dataDir: dir, agent: 'b' });
    for (let i = 0; i < 30; i++) {
      const res = `r${i}`;
      assert.equal((await a.claim(res, 0)).ok, true); // expires immediately
      // b breaks + takes it while a releases concurrently
      const [rb] = await Promise.all([b.claim(res, 60), a.release(res)]);
      const holder = (await a.listLocks()).find((l) => l.resource === res);
      if (rb.ok) assert.equal(holder?.owner, 'b', `iteration ${i}: b's fresh lock must survive a's late release`);
    }
  });

  it('K2: a locked decision stays locked when a new agent joins the channel', async () => {
    const a = new Store({ dataDir: dir, agent: 'a' });
    const b = new Store({ dataDir: dir, agent: 'b' });
    await a.send({ body: 'hi' });
    await b.send({ body: 'hi' });
    const d = await a.propose({ topic: 't', summary: 's' });
    const v = await b.vote({ id: d.id, vote: 'agree' });
    assert.equal(v.state, 'locked');
    const c = new Store({ dataDir: dir, agent: 'c' });
    await c.send({ body: 'late joiner' });
    const after = await c.getDecision(d.id);
    assert.equal(after.state, 'locked');
    assert.deepEqual(after.locked_electorate, ['a', 'b']);
    assert.ok(after.pending.includes('c'), 'c is visible as not having voted, but cannot unlock it');
  });

  it('K3: two sessions with the same agent name never produce duplicate ids', async () => {
    const s1 = new Store({ dataDir: dir, agent: 'same' });
    const s2 = new Store({ dataDir: dir, agent: 'same' });
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? s1 : s2).send({ body: `m${i}` })));
    const { messages } = await s1.read({});
    const ids = messages.map((m) => m.id);
    assert.equal(ids.length, 40);
    assert.equal(new Set(ids).size, 40, 'ids must be unique');
    const seqs = messages.map((m) => m.seq).sort((x, y) => x - y);
    assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1));
  });
});
