// Claude Code via `claude -p --input-format stream-json --output-format stream-json`.
// Read-only by default: --permission-prompts none denies anything that would need approval
// (writes, shell, reads outside cwd) without hanging the turn.

import { AgentSession } from './base.js';

export class ClaudeSession extends AgentSession {
  constructor(opts) {
    super({ bin: process.env.PARTY_CLAUDE_BIN || 'claude', ...opts });
  }

  argv() {
    return [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompts', 'none',
      ...(this.sessionId ? ['--resume', this.sessionId] : []),
      ...this.extraArgs,
    ];
  }

  encode(text) {
    return JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  }

  handle(j) {
    const tid = this.turn?.id;
    switch (j.type) {
      case 'system':
        if (j.subtype === 'init' && j.session_id && j.session_id !== this.sessionId) {
          this.sessionId = j.session_id;
          this.emit('session', { seat: this.seat, session_id: j.session_id });
        }
        break;
      case 'stream_event': {
        const ev = j.event || {};
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') this.appendDelta(ev.delta.text);
        // a new assistant message after tool use: separate paragraphs visually
        if (ev.type === 'message_start' && this.turn?.text && !this.turn.text.endsWith('\n\n')) this.appendDelta('\n\n');
        break;
      }
      case 'assistant':
        for (const b of j.message?.content || []) {
          if (b.type === 'tool_use' && this.turn && !this.turn.tools.has(b.id)) {
            this.turn.tools.set(b.id, b.name);
            this.emit('tool', { seat: this.seat, turn_id: tid, tool_id: b.id, name: b.name, input: b.input, phase: 'start' });
          }
        }
        break;
      case 'user':
        for (const b of Array.isArray(j.message?.content) ? j.message.content : []) {
          if (b.type === 'tool_result' && this.turn) {
            const out = Array.isArray(b.content) ? b.content.map((c) => c.text ?? '').join('') : String(b.content ?? '');
            this.emit('tool', {
              seat: this.seat, turn_id: tid, tool_id: b.tool_use_id, name: this.turn.tools.get(b.tool_use_id) || 'tool',
              phase: 'end', is_error: !!b.is_error, output: out.slice(0, 4000),
            });
          }
        }
        break;
      case 'result':
        if (j.session_id && j.session_id !== this.sessionId) {
          this.sessionId = j.session_id;
          this.emit('session', { seat: this.seat, session_id: j.session_id });
        }
        this.emit('usage', {
          seat: this.seat, turn_id: tid,
          input_tokens: (j.usage?.input_tokens ?? 0) + (j.usage?.cache_read_input_tokens ?? 0) + (j.usage?.cache_creation_input_tokens ?? 0),
          output_tokens: j.usage?.output_tokens ?? 0,
          cost_usd: j.total_cost_usd ?? null,
          duration_s: j.duration_ms ? j.duration_ms / 1000 : null,
        });
        this.finishTurn({ ok: !j.is_error, text: j.result ?? this.turn?.text, ...(j.is_error ? { error: String(j.result || j.subtype) } : {}) });
        break;
      default:
    }
  }
}
