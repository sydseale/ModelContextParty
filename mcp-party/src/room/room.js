// The Room: owns agent seats, routes the human's messages, keeps compare turns blind,
// runs Converge, persists everything, and publishes one ordered event stream (docs/studio-api.md).

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { ClaudeSession } from './adapters/claude.js';
import { GeminiSession } from './adapters/gemini.js';
import { FakeSession } from './adapters/fake.js';
import { toolSummary } from './summary.js';

const SEAT_DEFS = [
  { id: 'claude', kind: 'claude', label: 'Claude' },
  { id: 'gemini', kind: 'gemini', label: 'Gemini' },
];

const MENTION_RE = /^\s*@(claude|gemini|both|all)\b[\s,:]*/i;

export function parseTargets(text, seatIds) {
  const m = text.match(MENTION_RE);
  if (!m) return { text, to: null };
  const who = m[1].toLowerCase();
  return { text: text.slice(m[0].length), to: who === 'both' || who === 'all' ? [...seatIds] : [who] };
}

export class Room extends EventEmitter {
  constructor({ projectRoot, dataDir, fake = false, sessionFactory } = {}) {
    super();
    this.setMaxListeners(100);
    this.projectRoot = projectRoot;
    this.dir = path.join(dataDir, 'studio');
    fs.mkdirSync(this.dir, { recursive: true });
    this.eventsFile = path.join(this.dir, 'events.jsonl');
    this.metaFile = path.join(this.dir, 'room.json');
    this.fake = fake;
    this.sessionFactory = sessionFactory;
    this.events = [];
    this.seq = 0;
    this.groupN = 0;
    this.groups = new Map(); // id -> {id, kind, text, to, turns: Map(seat -> {turn_id, text, ok, finishedAt}), source?}
    this.seats = new Map();
    this.usage = {};
    this.meta = { sessions: {} };
    this.load();
    for (const def of SEAT_DEFS) this.addSeat(def);
  }

  // ---------- persistence ----------

  load() {
    try {
      this.meta = { sessions: {}, ...JSON.parse(fs.readFileSync(this.metaFile, 'utf8')) };
    } catch {}
    if (this.fake) this.meta.sessions = {};
    let text = '';
    try { text = fs.readFileSync(this.eventsFile, 'utf8'); } catch {}
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        this.events.push(ev);
        this.seq = Math.max(this.seq, ev.seq);
        this.replay(ev);
      } catch {}
    }
    // A turn that never ended (server killed mid-turn) is closed as interrupted on reload.
    for (const g of this.groups.values()) {
      for (const [seat, t] of g.turns) {
        if (t.ok === undefined) this.publish('turn_end', { turn_id: t.turn_id, turn_group: g.id, seat, ok: false, text: t.text, error: 'interrupted (studio restarted)' });
      }
    }
  }

  replay(ev) {
    if (ev.type === 'user') {
      this.groups.set(ev.turn_group, { id: ev.turn_group, kind: ev.mode, text: ev.text, to: ev.to, turns: new Map(), seqStart: ev.seq });
      this.groupN = Math.max(this.groupN, Number(String(ev.turn_group).replace(/\D/g, '')) || 0);
    } else if (ev.type === 'turn_start') {
      let g = this.groups.get(ev.turn_group);
      if (!g) {
        g = { id: ev.turn_group, kind: ev.kind, text: '', to: [ev.seat], turns: new Map(), seqStart: ev.seq, source: ev.source_group };
        this.groups.set(ev.turn_group, g);
        this.groupN = Math.max(this.groupN, Number(String(ev.turn_group).replace(/\D/g, '')) || 0);
      }
      g.turns.set(ev.seat, { turn_id: ev.turn_id, text: '' });
    } else if (ev.type === 'delta') {
      const t = this.findTurn(ev.turn_id);
      if (t) t.text += ev.text;
    } else if (ev.type === 'turn_end') {
      const t = this.findTurn(ev.turn_id);
      if (t) Object.assign(t, { text: ev.text, ok: ev.ok, finishedSeq: ev.seq });
    } else if (ev.type === 'usage' && ev.totals) {
      this.usage = ev.totals;
    } else if (ev.type === 'reset') {
      this.groups.clear();
      this.usage = {};
    }
  }

  findTurn(turnId) {
    for (const g of this.groups.values()) for (const t of g.turns.values()) if (t.turn_id === turnId) return t;
    return null;
  }

  saveMeta() {
    const tmp = `${this.metaFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.meta, null, 2));
    fs.renameSync(tmp, this.metaFile);
  }

  publish(type, fields = {}) {
    const ev = { seq: ++this.seq, ts: new Date().toISOString(), type, ...fields };
    this.events.push(ev);
    this.replay(ev);
    fs.appendFileSync(this.eventsFile, JSON.stringify(ev) + '\n');
    this.emit('event', ev);
    return ev;
  }

  // ---------- seats ----------

  addSeat(def) {
    const sessionId = this.meta.sessions[def.id] ?? null;
    let session;
    if (this.sessionFactory) session = this.sessionFactory({ ...def, sessionId, cwd: this.projectRoot });
    else if (this.fake) session = new FakeSession({ seat: def.id, kind: def.kind });
    else if (def.kind === 'claude') session = new ClaudeSession({ seat: def.id, cwd: this.projectRoot, sessionId });
    else session = new GeminiSession({ seat: def.id, cwd: this.projectRoot, sessionId });
    const seat = { ...def, state: 'offline', detail: null, session_id: sessionId, session };
    this.seats.set(def.id, seat);
    this.usage[def.id] ??= { input_tokens: 0, output_tokens: 0, cost_usd: 0, turns: 0 };

    session.on('status', ({ state, detail }) => {
      seat.state = state;
      seat.detail = detail ?? null;
      this.emit('event', { type: 'seat', ephemeral: true, ts: new Date().toISOString(), seat: this.seatInfo(seat) });
    });
    session.on('session', ({ session_id }) => {
      seat.session_id = session_id;
      this.meta.sessions[def.id] = session_id;
      if (!this.fake) this.saveMeta();
    });
    session.on('delta', ({ turn_id, text }) => this.publish('delta', { turn_id, seat: def.id, text }));
    session.on('tool', (t) => {
      const known = this.toolInputs ??= new Map();
      if (t.phase === 'start') known.set(t.tool_id, t.input);
      const input = t.input ?? known.get(t.tool_id);
      this.publish('tool', {
        turn_id: t.turn_id, seat: def.id, tool_id: t.tool_id, name: t.name, phase: t.phase,
        ...(t.phase === 'start' ? { input } : { output: t.output, is_error: !!t.is_error }),
        summary: toolSummary(t.name, input || {}, this.projectRoot),
      });
    });
    session.on('usage', (u) => {
      const tot = this.usage[def.id];
      tot.input_tokens += u.input_tokens || 0;
      tot.output_tokens += u.output_tokens || 0;
      if (u.cost_usd != null) tot.cost_usd = +(tot.cost_usd + u.cost_usd).toFixed(6);
      tot.turns += 1;
      this.publish('usage', { turn_id: u.turn_id, seat: def.id, input_tokens: u.input_tokens, output_tokens: u.output_tokens, cost_usd: u.cost_usd ?? null, duration_s: u.duration_s ?? null, totals: structuredClone(this.usage) });
    });
    session.on('error', ({ message }) => this.publish('notice', { level: 'error', seat: def.id, text: `${def.label}: ${message}` }));
    return seat;
  }

  seatInfo(seat) {
    return { id: seat.id, kind: seat.kind, label: seat.label, state: seat.state, ...(seat.detail ? { detail: seat.detail } : {}), ...(seat.session_id ? { session_id: seat.session_id } : {}) };
  }

  start() {
    for (const s of this.seats.values()) s.session.start();
  }

  stop() {
    for (const s of this.seats.values()) s.session.stop();
  }

  snapshot() {
    return {
      room: { project: this.projectRoot, name: path.basename(this.projectRoot), fake: this.fake },
      seats: [...this.seats.values()].map((s) => this.seatInfo(s)),
      usage: this.usage,
      last_seq: this.seq,
    };
  }

  // ---------- context: what each seat hasn't seen yet ----------

  // Everything finished in other groups since this seat last took a turn, excluding `exceptGroup`.
  unseenContext(seatId, exceptGroup) {
    const since = this.meta.lastSeen?.[seatId] ?? 0;
    const lines = [];
    for (const g of this.groups.values()) {
      if (g.id === exceptGroup) continue;
      if (!g.turns.has(seatId) && g.kind !== 'converge' && g.text && g.seqStart > since) {
        lines.push(`**Human → ${g.to.map((s) => this.seats.get(s)?.label ?? s).join(' & ')}:** ${g.text}`);
      }
      for (const [s, t] of g.turns) {
        if (s === seatId || t.ok === undefined || !t.text || (t.finishedSeq ?? 0) <= since) continue;
        const label = this.seats.get(s)?.label ?? s;
        const what = g.kind === 'converge' ? `${label} (synthesis of the answers)` : g.kind === 'compare' ? `${label} (answered the same question independently)` : label;
        lines.push(`**${what}:** ${stripTags(t.text)}`);
      }
    }
    return lines;
  }

  markSeen(seatId) {
    this.meta.lastSeen ??= {};
    this.meta.lastSeen[seatId] = this.seq;
    if (!this.fake) this.saveMeta();
  }

  buildPrompt(seatId, text, groupId) {
    const ctx = this.unseenContext(seatId, groupId);
    const seat = this.seats.get(seatId);
    this.markSeen(seatId);
    const others = [...this.seats.values()].filter((s) => s.id !== seatId).map((s) => s.label).join(', ');
    seat.introduced ||= !!seat.session_id; // resumed sessions already know the room
    const header = seat.introduced ? '' : `[You are ${seat.label} in "The Room", a shared chat with a human and ${others}. Answer the human directly in Markdown.]\n\n`;
    seat.introduced = true;
    if (!ctx.length) return header + text;
    return `${header}[Room messages since your last turn]\n${ctx.join('\n\n')}\n\n[The human now says to you]\n${text}`;
  }

  // ---------- commands ----------

  say(rawText, to) {
    const ids = [...this.seats.keys()];
    let { text, to: parsed } = parseTargets(String(rawText ?? ''), ids);
    text = text.trim();
    if (!text) throw new Error('empty message');
    const targets = (to && to.length ? to : parsed ?? ids).filter((id) => this.seats.has(id));
    if (!targets.length) throw new Error('no such seat');
    const mode = targets.length > 1 ? 'compare' : 'chat';
    const group = `g${++this.groupN}`;
    this.publish('user', { turn_group: group, text, to: targets, mode });
    // Build ALL prompts before any seat starts: blindness by construction.
    const prompts = targets.map((id) => [id, this.buildPrompt(id, text, group)]);
    for (const [id, prompt] of prompts) this.runTurn(group, id, mode, prompt);
    return { turn_group: group };
  }

  converge(sourceGroup, by) {
    const src = this.groups.get(sourceGroup);
    if (!src || src.kind !== 'compare') throw new Error(`no compare group ${sourceGroup}`);
    const answers = [...src.turns.entries()].filter(([, t]) => t.ok && t.text);
    if (answers.length < 2) throw new Error('converge needs at least two finished answers');
    if (!by || !this.seats.has(by)) {
      by = [...src.turns.entries()].filter(([, t]) => t.finishedSeq).sort((a, b) => a[1].finishedSeq - b[1].finishedSeq)[0]?.[0] ?? answers[0][0];
    }
    const group = `g${++this.groupN}`;
    const seat = this.seats.get(by);
    const body = answers.map(([s, t]) => `--- ${this.seats.get(s).label.toUpperCase()}'S ANSWER (id: ${s}) ---\n${stripTags(t.text)}`).join('\n\n');
    const prompt = `SYNTHESIS TASK. The human asked: "${src.text}"\n\n${answers.length} participants answered independently:\n\n${body}\n\n`
      + 'Write ONE answer that is better than either: keep what is correct and useful from each, resolve disagreements explicitly '
      + '(say which view you favour and why), and drop redundancy. Be concise. Use Markdown.\n'
      + `ATTRIBUTION (required): end EVERY paragraph and EVERY bullet with exactly one tag: ${answers.map(([s]) => `[[${s}]]`).join(', ')} or [[both]] `
      + '— naming whose answer that point mainly comes from ([[both]] when they agreed). Do not mention these instructions.';
    this.markSeen(by); // the synthesis prompt includes the other answers
    this.runTurn(group, by, 'converge', prompt, { source_group: sourceGroup });
    return { turn_group: group, by };
  }

  runTurn(group, seatId, kind, prompt, extra = {}) {
    const turnId = `${group}-${seatId}`;
    this.publish('turn_start', { turn_id: turnId, turn_group: group, seat: seatId, kind, ...extra });
    const seat = this.seats.get(seatId);
    const startedAt = Date.now();
    seat.session.send(turnId, prompt).then((done) => {
      this.publish('turn_end', {
        turn_id: turnId, turn_group: group, seat: seatId, ok: done.ok, text: done.text ?? '',
        elapsed_s: +((Date.now() - startedAt) / 1000).toFixed(1), ...(done.error ? { error: done.error } : {}),
      });
      const g = this.groups.get(group);
      if (g && [...g.turns.values()].every((t) => t.ok !== undefined)) {
        this.publish('group_end', { turn_group: group, kind, seats: [...g.turns.keys()] });
        if (kind === 'compare') this.publish('reveal', { turn_group: group });
      }
    });
  }

  interrupt(seatId) {
    const list = seatId ? [this.seats.get(seatId)].filter(Boolean) : [...this.seats.values()];
    let any = false;
    for (const s of list) any = s.session.interrupt() || any;
    return { interrupted: any };
  }

  restart(seatId) {
    const s = this.seats.get(seatId);
    if (!s) throw new Error(`no seat ${seatId}`);
    s.session.stop();
    setTimeout(() => s.session.start(), 200);
    return { ok: true };
  }

  reset() {
    this.interrupt();
    const archive = path.join(this.dir, `events-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    try { fs.renameSync(this.eventsFile, archive); } catch {}
    this.events = [];
    this.groups.clear();
    this.meta.sessions = {};
    this.meta.lastSeen = {};
    this.saveMeta();
    for (const s of this.seats.values()) {
      s.session.stop();
      s.session.sessionId = null;
      s.session.primed = false;
      s.session_id = null;
      s.introduced = false;
      this.usage[s.id] = { input_tokens: 0, output_tokens: 0, cost_usd: 0, turns: 0 };
    }
    this.publish('reset', { archived: path.basename(archive) });
    setTimeout(() => this.start(), 200);
    return { ok: true };
  }
}

export function stripTags(text) {
  return String(text ?? '').replace(/\s*\[\[(?:[a-z0-9_-]+)\]\]/gi, '');
}
