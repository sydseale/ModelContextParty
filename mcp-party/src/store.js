// Storage engine for mcp-party. Pure filesystem, no native deps.
//
// Layout under dataDir:
//   channels/<channel>/<agent>.jsonl   append-only outbox; only <agent> writes it
//   locks/<sha1(resource)>.lock        O_CREAT|O_EXCL lock file, JSON {resource, owner, ts, ttl_s}
//   decisions/<id>.json                proposal (written once, O_EXCL)
//   decisions/<id>.<agent>.vote        that agent's latest vote; only <agent> writes it
//
// Cursors: read/wait take an opaque `after` cursor of the form "agentA:3,agentB:5"
// (last seen seq per agent). This is exact even if clocks or ts ties disagree.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const BUSY = Symbol('busy');

// Remove a lock-ish file only if it is still stale at the moment we take it: rename it aside first
// (atomic, one winner), then re-check; if it turned out fresh, put it back.
async function clearStale(file, staleMs) {
  const st = await fsp.stat(file).catch(() => null);
  if (!st || Date.now() - st.mtimeMs <= staleMs) return;
  const aside = `${file}.stale.${crypto.randomUUID()}`;
  try {
    await fsp.rename(file, aside);
  } catch {
    return; // someone else got it
  }
  const st2 = await fsp.stat(aside).catch(() => null);
  if (st2 && Date.now() - st2.mtimeMs <= staleMs) await fsp.link(aside, file).catch(() => {}); // fresh: restore
  await fsp.unlink(aside).catch(() => {});
}

// Cross-process mutex on an O_EXCL file. Stale holders (crashed) are cleared after staleMs.
async function mutex(file, fn, { staleMs = 5000, timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fsp.writeFile(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
      await clearStale(file, staleMs);
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 20));
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.unlink(file).catch(() => {});
  }
}
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validName(kind, name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.includes('..')) {
    throw new Error(`invalid ${kind} name ${JSON.stringify(name)} (use [A-Za-z0-9_.-], max 64 chars)`);
  }
  return name;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

export function parseCursor(cursor) {
  const out = {};
  if (!cursor) return out;
  for (const part of String(cursor).split(',')) {
    const m = part.trim().match(/^([^:]+):(\d+)$/);
    if (!m) throw new Error(`invalid cursor ${JSON.stringify(cursor)}; expected "agent:seq,agent:seq"`);
    out[m[1]] = Number(m[2]);
  }
  return out;
}

export function formatCursor(map) {
  return Object.keys(map).sort().map((k) => `${k}:${map[k]}`).join(',');
}

async function fileHash(p) {
  try {
    return sha256(await fsp.readFile(p));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export class Store {
  constructor({ dataDir, agent, artifactRoot }) {
    this.agent = validName('agent', agent);
    this.dataDir = path.resolve(dataDir);
    // relative artifact paths in decisions resolve against this (default: parent of dataDir)
    this.artifactRoot = path.resolve(artifactRoot ?? path.dirname(this.dataDir));
    for (const d of ['channels', 'locks', 'decisions']) {
      fs.mkdirSync(path.join(this.dataDir, d), { recursive: true });
    }
  }

  channelDir(channel) {
    const dir = path.join(this.dataDir, 'channels', validName('channel', channel));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // ---------- messages ----------

  async readOutbox(channel, agent) {
    const file = path.join(this.channelDir(channel), `${agent}.jsonl`);
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const lines = text.split('\n');
    lines.pop(); // last element is '' or a partially written line: ignore either way
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        rec.hash = sha256(line);
        out.push(rec);
      } catch {
        // corrupt line: skip rather than poison the whole channel
      }
    }
    return out;
  }

  async listAgents(channel) {
    const files = await fsp.readdir(this.channelDir(channel));
    return files.filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort();
  }

  async listChannels() {
    const dirs = await fsp.readdir(path.join(this.dataDir, 'channels'), { withFileTypes: true });
    return dirs.filter((d) => d.isDirectory()).map((d) => d.name).sort();
  }

  async send({ channel = 'main', body, status, reply_to }) {
    if (typeof body !== 'string' || !body.length) throw new Error('body must be a non-empty string');
    const dir = this.channelDir(channel);
    // Two sessions may run under the same PARTY_AGENT: serialize read-seq-then-append per outbox.
    return mutex(path.join(dir, `${this.agent}.jsonl.lock`), () => this.sendLocked({ channel, dir, body, status, reply_to }));
  }

  async sendLocked({ channel, dir, body, status, reply_to }) {
    const own = await this.readOutbox(channel, this.agent);
    const last = own[own.length - 1];
    const rec = {
      id: `${this.agent}-${(last?.seq ?? 0) + 1}`,
      seq: (last?.seq ?? 0) + 1,
      from: this.agent,
      channel,
      ts: new Date().toISOString(),
      ...(reply_to ? { reply_to } : {}),
      ...(status ? { status } : {}),
      body,
      prev_hash: last?.hash ?? null,
    };
    const line = JSON.stringify(rec);
    // Single O_APPEND write of one line, under this outbox's mutex.
    await fsp.appendFile(path.join(dir, `${this.agent}.jsonl`), line + '\n', { flag: 'a' });
    return { ...rec, hash: sha256(line) };
  }

  // All messages in channel, merged by ts then id, plus a cursor covering everything seen.
  async allMessages(channel = 'main') {
    const agents = await this.listAgents(channel);
    const lists = await Promise.all(agents.map((a) => this.readOutbox(channel, a)));
    const msgs = lists.flat().sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : 1));
    const cursor = {};
    agents.forEach((a, i) => {
      cursor[a] = lists[i].length ? lists[i][lists[i].length - 1].seq : 0;
    });
    return { msgs, cursor };
  }

  // `after` may be a cursor ("agent:seq,...") or a message id ("agent-seq"), meaning
  // "everything after that message in merged order" (from each agent's perspective of seq).
  async read({ channel = 'main', after, limit } = {}) {
    const { msgs, cursor } = await this.allMessages(channel);
    let seen;
    if (after && !String(after).includes(':')) {
      const idx = msgs.findIndex((m) => m.id === after);
      if (idx < 0) throw new Error(`unknown message id ${JSON.stringify(after)} in channel ${channel}`);
      seen = {};
      for (const m of msgs.slice(0, idx + 1)) seen[m.from] = Math.max(seen[m.from] ?? 0, m.seq);
    } else {
      seen = parseCursor(after);
    }
    let fresh = msgs.filter((m) => m.seq > (seen[m.from] ?? 0));
    let next = cursor;
    if (limit && fresh.length > limit) {
      fresh = fresh.slice(0, limit);
      next = { ...seen };
      for (const m of fresh) next[m.from] = Math.max(next[m.from] ?? 0, m.seq);
      for (const a of Object.keys(cursor)) next[a] ??= 0;
    }
    return { messages: fresh, cursor: formatCursor(next) };
  }

  // Block until a message from another agent appears after `after`, or timeout.
  // If `after` is omitted, waits for anything from others that arrives from now on.
  async wait({ channel = 'main', after, timeout_s = 60, signal } = {}) {
    if (after == null) after = (await this.read({ channel })).cursor;
    const dir = this.channelDir(channel);
    const deadline = Date.now() + Math.max(0, timeout_s) * 1000;
    let watcher;
    let wake = () => {};
    try {
      try {
        watcher = fs.watch(dir, () => wake());
      } catch {
        // fs.watch unsupported (some network fs): rely on polling
      }
      while (true) {
        const res = await this.read({ channel, after });
        if (res.messages.some((m) => m.from !== this.agent)) return { ...res, timeout: false };
        const left = deadline - Date.now();
        if (left <= 0 || signal?.aborted) return { ...res, timeout: true };
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(t);
            signal?.removeEventListener('abort', done);
            wake = () => {};
            resolve();
          };
          const t = setTimeout(done, Math.min(500, left));
          wake = done;
          signal?.addEventListener('abort', done, { once: true });
        });
      }
    } finally {
      watcher?.close();
    }
  }

  // ---------- locks ----------

  lockPath(resource) {
    if (typeof resource !== 'string' || !resource.length) throw new Error('resource must be a non-empty string');
    return path.join(this.dataDir, 'locks', `${sha1(resource)}.lock`);
  }

  async readLock(p) {
    try {
      return JSON.parse(await fsp.readFile(p, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (e instanceof SyntaxError) return { corrupt: true, ts: new Date(0).toISOString(), ttl_s: 0 };
      throw e;
    }
  }

  static expired(lock, now = Date.now()) {
    return Date.parse(lock.ts) + lock.ttl_s * 1000 <= now;
  }

  async claim(resource, ttl_s = 600) {
    const p = this.lockPath(resource);
    const lock = { resource, owner: this.agent, ts: new Date().toISOString(), ttl_s };
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await fsp.writeFile(p, JSON.stringify(lock), { flag: 'wx' });
        return { ok: true, lock };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const cur = await this.readLock(p);
      if (!cur) continue; // released between our attempts
      if (cur.owner === this.agent && !Store.expired(cur)) {
        // re-entrant refresh, under the breaker so nobody can break+reacquire mid-replace
        const refreshed = await this.withBreaker(p, async () => {
          const again = await this.readLock(p);
          if (!again || again.owner !== this.agent || Store.expired(again)) return false;
          const tmp = `${p}.${process.pid}.${crypto.randomUUID()}.tmp`;
          await fsp.writeFile(tmp, JSON.stringify(lock));
          await fsp.rename(tmp, p);
          return true;
        });
        if (refreshed === true) return { ok: true, lock, refreshed: true };
        continue; // breaker busy or lock changed under us: re-evaluate
      }
      if (!Store.expired(cur)) return { ok: false, held_by: cur };
      await this.breakStale(p);
    }
    const cur = await this.readLock(p);
    return { ok: false, held_by: cur };
  }

  // Remove an expired lock without clobbering a fresh one. Breakers serialize on a
  // `.break` file (O_EXCL); the holder re-checks expiry before unlinking, so if another
  // agent already broke and re-acquired the lock, we see the fresh lock and leave it.
  async breakStale(p) {
    await this.withBreaker(p, async () => {
      const cur = await this.readLock(p);
      if (cur && Store.expired(cur)) await fsp.unlink(p).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    });
  }

  // Run fn while holding '<lock>.break' (O_EXCL). Returns fn's result, or BUSY if another
  // agent holds the breaker (after a short backoff so callers can simply retry).
  async withBreaker(p, fn) {
    const breaker = `${p}.break`;
    try {
      await fsp.writeFile(breaker, String(process.pid), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // a crashed breaker must not wedge the lock forever
      await clearStale(breaker, 10_000);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
      return BUSY;
    }
    try {
      return await fn();
    } finally {
      await fsp.unlink(breaker).catch(() => {});
    }
  }

  // Release runs under the breaker mutex: the ownership check and the unlink are one step,
  // so we can never delete a lock that expired and was re-acquired by someone else meanwhile.
  async release(resource) {
    const p = this.lockPath(resource);
    for (let attempt = 0; attempt < 40; attempt++) {
      const r = await this.withBreaker(p, async () => {
        const cur = await this.readLock(p);
        if (!cur) return { ok: false, reason: 'not locked' };
        if (cur.owner !== this.agent) return { ok: false, reason: `held by ${cur.owner}`, held_by: cur };
        await fsp.unlink(p).catch((e) => { if (e.code !== 'ENOENT') throw e; });
        return { ok: true, released: cur, ...(Store.expired(cur) ? { expired: true } : {}) };
      });
      if (r !== BUSY) return r;
    }
    return { ok: false, reason: 'lock busy, try again' };
  }

  async listLocks() {
    const dir = path.join(this.dataDir, 'locks');
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.lock'));
    const locks = await Promise.all(files.map((f) => this.readLock(path.join(dir, f))));
    return locks.filter(Boolean).map((l) => ({ ...l, expired: Store.expired(l) }));
  }

  // ---------- decisions ----------

  resolveArtifact(artifact_path) {
    return path.resolve(this.artifactRoot, artifact_path);
  }

  async propose({ topic, summary, artifact_path, channel = 'main' }) {
    validName('channel', channel);
    const id = `d-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    let artifact_hash = null;
    if (artifact_path) {
      artifact_hash = await fileHash(this.resolveArtifact(artifact_path));
      if (!artifact_hash) throw new Error(`artifact not found: ${artifact_path}`);
    }
    const proposal = {
      id, topic, summary, channel, proposer: this.agent, ts: new Date().toISOString(),
      artifact_path: artifact_path ?? null, artifact_hash,
    };
    await fsp.writeFile(path.join(this.dataDir, 'decisions', `${id}.json`), JSON.stringify(proposal, null, 2), { flag: 'wx' });
    await this.vote({ id, vote: 'agree', note: 'proposer' });
    return this.getDecision(id);
  }

  async vote({ id, vote, note }) {
    validName('decision id', id);
    if (!['agree', 'counter', 'abstain'].includes(vote)) throw new Error('vote must be agree|counter|abstain');
    const proposal = await this.readProposal(id);
    const artifact_hash = proposal.artifact_path ? await fileHash(this.resolveArtifact(proposal.artifact_path)) : null;
    const rec = { agent: this.agent, vote, note: note ?? null, ts: new Date().toISOString(), artifact_hash };
    const p = path.join(this.dataDir, 'decisions', `${id}.${this.agent}.vote`);
    const tmp = `${p}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(rec));
    await fsp.rename(tmp, p);
    return this.getDecision(id);
  }

  async readProposal(id) {
    try {
      return JSON.parse(await fsp.readFile(path.join(this.dataDir, 'decisions', `${id}.json`), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`no such decision: ${id}`);
      throw e;
    }
  }

  async getDecision(id) {
    const proposal = await this.readProposal(id);
    const dir = path.join(this.dataDir, 'decisions');
    const prefix = `${id}.`;
    const voteFiles = (await fsp.readdir(dir)).filter((f) => f.startsWith(prefix) && f.endsWith('.vote'));
    const votes = {};
    for (const f of voteFiles) {
      try {
        const v = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
        votes[v.agent] = v;
      } catch {}
    }
    // Electorate: everyone who has spoken in the decision's channel, plus proposer and voters.
    const electorate = new Set([...(await this.listAgents(proposal.channel)), proposal.proposer, ...Object.keys(votes)]);
    const current_artifact_hash = proposal.artifact_path ? await fileHash(this.resolveArtifact(proposal.artifact_path)) : null;
    const hashOk = (v) => v.artifact_hash === proposal.artifact_hash;
    const agreeing = [...electorate].filter((a) => votes[a]?.vote === 'agree' && hashOk(votes[a]));
    const pending = [...electorate].filter((a) => !votes[a]);
    const stale = Object.values(votes).filter((v) => v.vote === 'agree' && !hashOk(v)).map((v) => v.agent);
    // Once locked, a decision stays locked: the lock record freezes the electorate and artifact hash,
    // so a new agent joining the channel later cannot silently re-open it.
    const lockFile = path.join(dir, `${id}.locked.json`);
    let lockRec = null;
    try { lockRec = JSON.parse(await fsp.readFile(lockFile, 'utf8')); } catch {}
    let state = 'open';
    if (lockRec) state = current_artifact_hash !== lockRec.artifact_hash ? 'artifact_changed' : 'locked';
    else if (Object.values(votes).some((v) => v.vote === 'counter')) state = 'contested';
    else if (stale.length || current_artifact_hash !== proposal.artifact_hash) state = 'artifact_changed';
    else if (electorate.size >= 2 && agreeing.length === electorate.size) {
      state = 'locked';
      lockRec = { locked_at: new Date().toISOString(), electorate: [...electorate].sort(), artifact_hash: proposal.artifact_hash, votes };
      await fsp.writeFile(lockFile, JSON.stringify(lockRec, null, 2), { flag: 'wx' }).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
    }
    return {
      ...proposal, state, locked: state === 'locked',
      ...(lockRec ? { locked_at: lockRec.locked_at, locked_electorate: lockRec.electorate } : {}),
      votes, electorate: [...electorate].sort(), pending,
      ...(stale.length ? { stale_votes: stale } : {}),
      ...(proposal.artifact_path ? { current_artifact_hash } : {}),
    };
  }

  async listDecisions() {
    const files = (await fsp.readdir(path.join(this.dataDir, 'decisions'))).filter((f) => /^d-[^.]+\.json$/.test(f));
    const ds = await Promise.all(files.map((f) => this.getDecision(f.slice(0, -5))));
    return ds.sort((a, b) => (a.ts < b.ts ? -1 : 1));
  }

  // ---------- overview ----------

  async state() {
    const channels = {};
    for (const ch of await this.listChannels()) {
      const agents = await this.listAgents(ch);
      const { cursor } = await this.allMessages(ch);
      const last = {};
      for (const a of agents) {
        const ob = await this.readOutbox(ch, a);
        const m = ob[ob.length - 1];
        if (m) last[a] = { id: m.id, ts: m.ts, status: m.status ?? null };
      }
      channels[ch] = { agents, cursor: formatCursor(cursor), last };
    }
    const agents = [...new Set(Object.values(channels).flatMap((c) => c.agents))].sort();
    return { me: this.agent, data_dir: this.dataDir, agents, channels, locks: await this.listLocks(), decisions: await this.listDecisions() };
  }

  async transcript(channel = 'main') {
    const { msgs } = await this.allMessages(channel);
    const lines = [`# Channel: ${channel}`, ''];
    for (const m of msgs) {
      const meta = [m.ts, m.status && `status: ${m.status}`, m.reply_to && `re: ${m.reply_to}`].filter(Boolean).join(' | ');
      lines.push(`## ${m.id} (${meta})`, '', m.body, '');
    }
    return lines.join('\n');
  }
}
