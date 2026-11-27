// Gemini via `agy --input-format stream-json --output-format stream-json` (see docs/agy-stream-json.md).
// agy has no "deny without asking" flag for stream-json, so read-only is requested in the first
// message of a fresh session; the turn timeout protects against a turn stuck on an approval.

import { AgentSession } from './base.js';

const READ_ONLY_NOTE = '[Room note: you are one participant in a shared chat room with a human and other AI agents. '
  + 'Answer conversationally in Markdown. Do not create, modify or delete files and do not run state-changing commands; '
  + 'reading files in this project is fine.]\n\n';

export class GeminiSession extends AgentSession {
  constructor(opts) {
    super({ bin: process.env.PARTY_GEMINI_BIN || 'agy', ...opts });
    this.primed = !!opts.sessionId;
  }

  argv() {
    return [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(this.sessionId ? ['--conversation', this.sessionId] : []),
      ...this.extraArgs,
    ];
  }

  encode(text) {
    const content = this.primed ? text : READ_ONLY_NOTE + text;
    this.primed = true;
    return JSON.stringify({ event: 'user', message: { content } });
  }

  handle(j) {
    const tid = this.turn?.id;
    switch (j.event) {
      case 'init':
        if (j.conversation_id && j.conversation_id !== this.sessionId) {
          this.sessionId = j.conversation_id;
          this.emit('session', { seat: this.seat, session_id: j.conversation_id });
        }
        break;
      case 'step_update': {
        const s = j.step_update || j;
        if (s.step_type === 'agent_response' && s.text_delta) this.appendDelta(s.text_delta);
        if (s.step_type === 'tool' && this.turn) {
          const id = `step-${s.step_index ?? this.turn.tools.size}`;
          if (s.state === 'ACTIVE' && !this.turn.tools.has(id)) {
            this.turn.tools.set(id, s.tool_name);
            this.emit('tool', { seat: this.seat, turn_id: tid, tool_id: id, name: s.tool_name || s.tool_info?.name, input: s.tool_info?.parameters, phase: 'start' });
          } else if (s.state === 'DONE') {
            if (!this.turn.tools.has(id)) {
              this.turn.tools.set(id, s.tool_name);
              this.emit('tool', { seat: this.seat, turn_id: tid, tool_id: id, name: s.tool_name || s.tool_info?.name, input: s.tool_info?.parameters, phase: 'start' });
            }
            this.emit('tool', {
              seat: this.seat, turn_id: tid, tool_id: id, name: s.tool_name, phase: 'end',
              is_error: s.status === 'ERROR' || /exited with code [1-9]/.test(s.tool_info?.output ?? ''),
              output: String(s.tool_info?.output ?? '').slice(0, 4000),
            });
          }
        }
        break;
      }
      case 'result': {
        const r = j.result || {};
        if (r.conversation_id && r.conversation_id !== this.sessionId) {
          this.sessionId = r.conversation_id;
          this.emit('session', { seat: this.seat, session_id: r.conversation_id });
        }
        this.emit('usage', {
          seat: this.seat, turn_id: tid,
          input_tokens: r.usage?.input_tokens ?? 0,
          output_tokens: (r.usage?.output_tokens ?? 0) + (r.usage?.thinking_tokens ?? 0),
          cost_usd: null,
          duration_s: null, // agy's duration_seconds is cumulative per conversation; the room times turns itself
        });
        const ok = r.status === 'SUCCESS';
        // If deltas were missed, fall back to the full response.
        const text = this.turn?.text?.trim() ? this.turn.text : r.response;
        this.finishTurn({ ok, text, ...(ok ? {} : { error: r.error || r.status }) });
        break;
      }
      default:
    }
  }
}
