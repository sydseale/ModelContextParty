// FakeSession: a token-free stand-in for an agent CLI, for UI work, screenshots and tests.
// Same events as AgentSession. Realistic pacing: thinking pause, tool calls, chunked streaming.

import { EventEmitter } from 'node:events';

const ANSWERS = {
  claude: [
    `Short version: put the cache **behind the store interface**, not in front of it.

The store already has a single choke point for reads (\`readOutbox\`), so a cache there is invisible to callers:

\`\`\`js
const cache = new Map(); // path -> { mtimeMs, records }
async function readOutbox(file) {
  const st = await fsp.stat(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.records;
  const records = parse(await fsp.readFile(file, 'utf8'));
  cache.set(file, { mtimeMs: st.mtimeMs, records });
  return records;
}
\`\`\`

Three things I'd be careful about:

1. **mtime granularity** — two appends inside the same millisecond would look unchanged. Key on \`size\` as well.
2. **Memory** — outboxes only grow. Cap the cache, or keep a byte offset and parse only the tail.
3. **Correctness first** — the tail-parse version is faster but has to handle a half-written last line, which the current code already does by dropping it.

| Option | Speed | Complexity |
|---|---|---|
| mtime+size cache | good | low |
| tail offset | best | medium |

I'd ship the first one today and measure before doing the second.`,
    `I looked at how the lock code behaves under contention, and it's in good shape. One edge case is worth a test:

- A lock that expires **while** its owner is refreshing it. The refresh now runs under the \`.break\` mutex, so that's covered.
- A crashed breaker leaves \`.break\` behind. It's cleared after 10s, which is fine, but nothing tests it.

\`\`\`diff
- if (st && Date.now() - st.mtimeMs > 10_000) await fsp.unlink(breaker)
+ if (st && Date.now() - st.mtimeMs > BREAKER_STALE_MS) await fsp.unlink(breaker)
\`\`\`

Making the constant injectable lets a test cover it in milliseconds instead of 10 seconds.`,
  ],
  gemini: [
    `I'd approach this from the **read pattern** side first.

Looking at the repo, reads massively outnumber writes: every \`wait_for_message\` poll re-reads every outbox. So the win is avoiding re-parsing, not avoiding I/O.

### Recommendation
- Keep a per-file **byte offset** and only parse newly appended bytes.
- Invalidate when the file shrinks (it never should, but cheap to check).
- Expose \`read({after})\` exactly as today, so nothing upstream changes.

\`\`\`js
const tails = new Map(); // file -> { offset, records }
\`\`\`

This scales with *new* data rather than total history, which matters once a busy room has a few thousand messages. An mtime cache still re-parses the whole file on every change.`,
    `Two observations from scanning the tests:

1. The stale-lock race test runs 3 agents; the stress script ran 12 × 200. Folding a smaller version of that loop into the suite (say 6 × 20) would keep it under a second and catch regressions.
2. \`wait_for_message\` is tested for wake-up and timeout, but not for **abort**. A client that cancels should free the watcher immediately.

Both are cheap and would make the concurrency story airtight.`,
  ],
};

const TOOLS = {
  claude: [
    { name: 'Read', input: { file_path: 'src/store.js' } },
    { name: 'Grep', input: { pattern: 'readOutbox' } },
  ],
  gemini: [
    { name: 'list_dir', input: { DirectoryPath: '.' } },
    { name: 'view_file', input: { AbsolutePath: 'src/store.js' } },
    { name: 'run_command', input: { CommandLine: 'npm test --silent' }, error: true },
  ],
};

const sleep = (ms, signal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});

export class FakeSession extends EventEmitter {
  constructor({ seat, kind }) {
    super();
    this.seat = seat;
    this.kind = kind || seat;
    this.sessionId = `fake-${seat}-${Date.now().toString(36)}`;
    this.state = 'offline';
    this.n = 0;
    this.busy = Promise.resolve();
  }

  start() {
    if (this.state !== 'offline') return;
    this.state = 'ready';
    this.emit('session', { seat: this.seat, session_id: this.sessionId });
    this.emit('status', { seat: this.seat, state: 'ready' });
  }

  send(turnId, text) {
    const run = this.busy.then(() => this.runTurn(turnId, text));
    this.busy = run.catch(() => {});
    return run;
  }

  async runTurn(turnId, text) {
    this.start();
    const ac = new AbortController();
    this.abort = ac;
    this.state = 'busy';
    this.emit('status', { seat: this.seat, state: 'busy' });
    const k = this.kind === 'gemini' ? 'gemini' : 'claude';
    const converge = /SYNTHESIS TASK/.test(text);
    let answer;
    if (converge) {
      answer = `Both answers agree the cache belongs **behind the store's read path**, so nothing upstream changes. [[both]]

- Start with an **mtime + size** keyed cache: one small change, easy to verify, and it removes most re-parsing. [[claude]]
- Then move to a **byte-offset tail reader**, so cost scales with new messages rather than total history. [[gemini]]
- Either way, keep dropping a half-written last line, and add a test for it. [[claude]]
- Measure with a room of a few thousand messages before choosing; the tail reader only pays off at that size. [[both]]

**Recommendation:** ship the mtime+size cache now, with the tail reader as a follow-up behind the same interface. [[both]]`;
    } else {
      const list = ANSWERS[k];
      answer = list[this.n % list.length];
    }
    this.n++;
    let out = '';
    try {
      await sleep(900 + Math.random() * 1600, ac.signal);
      if (!converge) {
        for (const [i, t] of TOOLS[k].entries()) {
          if (ac.signal.aborted) break;
          const id = `${turnId}-t${i}`;
          this.emit('tool', { seat: this.seat, turn_id: turnId, tool_id: id, name: t.name, input: t.input, phase: 'start' });
          await sleep(350 + Math.random() * 700, ac.signal);
          this.emit('tool', {
            seat: this.seat, turn_id: turnId, tool_id: id, name: t.name, phase: 'end', is_error: !!t.error,
            output: t.error ? 'npm ERR! missing script: test --silent' : '(fake output)',
          });
        }
      }
      const chunks = answer.match(/[\s\S]{1,7}/g) || [];
      for (const c of chunks) {
        if (ac.signal.aborted) break;
        out += c;
        this.emit('delta', { seat: this.seat, turn_id: turnId, text: c });
        await sleep(12 + Math.random() * 30, ac.signal);
      }
    } finally {
      this.abort = null;
    }
    const interrupted = ac.signal.aborted;
    this.emit('usage', {
      seat: this.seat, turn_id: turnId,
      input_tokens: 18000 + Math.round(Math.random() * 6000), output_tokens: Math.round(out.length / 4),
      cost_usd: k === 'claude' ? +(0.04 + Math.random() * 0.08).toFixed(4) : null, duration_s: null,
    });
    const done = { seat: this.seat, turn_id: turnId, ok: !interrupted, text: out, ...(interrupted ? { error: 'interrupted' } : {}) };
    this.state = 'ready';
    this.emit('status', { seat: this.seat, state: 'ready' });
    this.emit('done', done);
    return done;
  }

  interrupt() {
    if (!this.abort) return false;
    this.abort.abort();
    return true;
  }

  stop() {
    this.interrupt();
    this.state = 'offline';
  }
}
