// AgentSession: one long-lived agent CLI process speaking NDJSON over stdio.
//
// Events (all carry {seat}):
//   status  {state: 'starting'|'ready'|'busy'|'offline', detail?}
//   session {session_id}                     resumable id (persist it)
//   delta   {turn_id, text}                  streamed assistant text
//   tool    {turn_id, tool_id, name, input, phase: 'start'|'end', output?, is_error?}
//   usage   {turn_id, input_tokens, output_tokens, cost_usd?, ...}
//   done    {turn_id, text, ok, error?}      end of a turn (exactly once per send)
//   error   {message}

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

export class AgentSession extends EventEmitter {
  constructor({ seat, cwd, sessionId = null, bin, extraArgs = [], turnTimeoutS = 900 }) {
    super();
    this.seat = seat;
    this.cwd = cwd;
    this.sessionId = sessionId;
    this.bin = bin;
    this.extraArgs = extraArgs;
    this.turnTimeoutS = turnTimeoutS;
    this.proc = null;
    this.state = 'offline';
    this.turn = null; // {id, text, timer}
    this.queue = [];
  }

  // subclasses: argv(), encode(text), handle(json)
  argv() { throw new Error('not implemented'); }
  encode() { throw new Error('not implemented'); }
  handle() {}

  setState(state, detail) {
    this.state = state;
    this.emit('status', { seat: this.seat, state, ...(detail ? { detail } : {}) });
  }

  start() {
    if (this.proc) return;
    this.setState('starting');
    let child;
    try {
      child = spawn(this.bin, this.argv(), { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PARTY_CALL_DEPTH: '1' } });
    } catch (e) {
      this.setState('offline', e.message);
      return;
    }
    this.proc = child;
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    child.on('error', (e) => {
      this.emit('error', { seat: this.seat, message: e.code === 'ENOENT' ? `${this.bin} not found — install it or set PARTY_${this.seat.toUpperCase()}_BIN` : e.message });
    });
    child.on('exit', (code, sig) => {
      this.proc = null;
      if (this.turn) this.finishTurn({ ok: false, error: this.interrupting ? 'interrupted' : `${this.bin} exited (${sig || code})${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}` });
      this.interrupting = false;
      this.setState('offline', code ? `exit ${code}` : undefined);
    });
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let j;
      try { j = JSON.parse(line); } catch { return; }
      try { this.handle(j); } catch (e) { this.emit('error', { seat: this.seat, message: `bad event: ${e.message}` }); }
    });
    // Both CLIs only speak after the first user message, so we're "ready" once spawned.
    this.setState('ready');
  }

  // Queue a user message; resolves with the done payload.
  send(turnId, text) {
    return new Promise((resolve) => {
      this.queue.push({ turnId, text, resolve });
      this.pump();
    });
  }

  pump() {
    if (this.turn || !this.queue.length) return;
    if (!this.proc) this.start();
    if (!this.proc) {
      const q = this.queue.shift();
      q.resolve({ seat: this.seat, turn_id: q.turnId, ok: false, text: '', error: `${this.seat} is offline` });
      return this.pump();
    }
    const q = this.queue.shift();
    this.turn = { id: q.turnId, text: '', resolve: q.resolve, tools: new Map() };
    this.turn.timer = setTimeout(() => this.interrupt('timeout'), this.turnTimeoutS * 1000);
    this.setState('busy');
    this.proc.stdin.write(this.encode(q.text) + '\n');
  }

  appendDelta(text) {
    if (!this.turn || !text) return;
    this.turn.text += text;
    this.emit('delta', { seat: this.seat, turn_id: this.turn.id, text });
  }

  finishTurn({ ok, text, error }) {
    const t = this.turn;
    if (!t) return;
    clearTimeout(t.timer);
    this.turn = null;
    const payload = { seat: this.seat, turn_id: t.id, ok, text: text ?? t.text, ...(error ? { error } : {}) };
    this.emit('done', payload);
    t.resolve(payload);
    if (this.proc) this.setState('ready');
    this.pump();
  }

  // Default interrupt: kill the process; next send() restarts it resuming sessionId.
  interrupt(reason = 'interrupted') {
    if (!this.turn) return false;
    this.interrupting = true;
    this.proc?.kill('SIGTERM');
    const p = this.proc;
    setTimeout(() => p?.kill('SIGKILL'), 3000).unref();
    if (reason === 'timeout') this.emit('error', { seat: this.seat, message: `turn timed out after ${this.turnTimeoutS}s` });
    return true;
  }

  stop() {
    this.queue = [];
    this.proc?.stdin.end();
    this.proc?.kill('SIGTERM');
  }
}
