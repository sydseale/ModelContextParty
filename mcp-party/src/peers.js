// Peer adapters: run another agent's CLI headless and return its answer.
// Each adapter turns (prompt, conversation_id) into argv and parses the CLI's JSON output.
//
// Env knobs (per peer, NAME upper-cased):
//   PARTY_<NAME>_BIN        executable (default: agy / claude)
//   PARTY_<NAME>_ARGS       extra argv as a JSON array, e.g. '["--model","gemini-3-pro"]'
//   PARTY_PEER_CWD          working dir for headless peers (default: process.cwd())
//   PARTY_PEER_TIMEOUT_S    default timeout (default 300)
//   PARTY_MAX_DEPTH         max nested delegation depth (default 2); PARTY_CALL_DEPTH is set in children

import { spawn } from 'node:child_process';

export const ADAPTERS = {
  gemini: {
    cmd: 'agy',
    strengths: [
      'Watch/summarize YouTube videos and other video or audio URLs',
      'Google Search grounding for fresh web facts',
      'Very large context (whole repos, long PDFs)',
      'Image understanding and generation',
    ],
    args: ({ prompt, conversation_id, timeout_s, add_dirs = [] }) => [
      '-p', prompt,
      '--output-format', 'json',
      '--print-timeout', `${timeout_s}s`,
      ...(conversation_id ? ['--conversation', conversation_id] : []),
      ...add_dirs.flatMap((d) => ['--add-dir', d]),
    ],
    parse: (j) => ({
      ok: j.status === 'SUCCESS',
      response: j.response ?? '',
      conversation_id: j.conversation_id ?? null,
      usage: j.usage,
      raw_status: j.status,
    }),
  },
  claude: {
    cmd: 'claude',
    strengths: [
      'Careful code editing, refactoring and code review',
      'Debugging and reasoning over a local codebase with tools',
      'Long-form writing and precise instruction following',
    ],
    args: ({ prompt, conversation_id, add_dirs = [] }) => [
      '-p', prompt,
      '--output-format', 'json',
      ...(conversation_id ? ['--resume', conversation_id] : []),
      ...add_dirs.flatMap((d) => ['--add-dir', d]),
    ],
    parse: (j) => ({
      ok: !j.is_error,
      response: j.result ?? '',
      conversation_id: j.session_id ?? null,
      usage: j.usage,
      cost_usd: j.total_cost_usd,
    }),
  },
};

function envJSON(name) {
  const v = process.env[name];
  if (!v) return [];
  const parsed = JSON.parse(v);
  if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
    throw new Error(`${name} must be a JSON array of strings`);
  }
  return parsed;
}

export function depth() {
  return Number(process.env.PARTY_CALL_DEPTH || 0);
}

export function availablePeers(self) {
  return Object.keys(ADAPTERS).filter((p) => p !== self);
}

// Run a peer CLI. Resolves {ok, response, conversation_id, ...}; never rejects on CLI failure.
export function askPeer({ peer, prompt, conversation_id, timeout_s, cwd, signal, add_dirs }) {
  const ad = ADAPTERS[peer];
  if (!ad) throw new Error(`unknown peer ${JSON.stringify(peer)}; known: ${Object.keys(ADAPTERS).join(', ')}`);
  const maxDepth = Number(process.env.PARTY_MAX_DEPTH ?? 2);
  if (depth() >= maxDepth) {
    throw new Error(`delegation depth ${depth()} reached PARTY_MAX_DEPTH=${maxDepth}; refusing to delegate again (prevents ping-pong loops)`);
  }
  const NAME = peer.toUpperCase();
  timeout_s = timeout_s ?? Number(process.env.PARTY_PEER_TIMEOUT_S || 300);
  const cmd = process.env[`PARTY_${NAME}_BIN`] || ad.cmd;
  const argv = [...ad.args({ prompt, conversation_id, timeout_s, add_dirs }), ...envJSON(`PARTY_${NAME}_ARGS`)];

  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, argv, {
      cwd: cwd || process.env.PARTY_PEER_CWD || process.cwd(),
      env: { ...process.env, PARTY_CALL_DEPTH: String(depth() + 1) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const cap = 8 * 1024 * 1024;
    child.stdout.on('data', (d) => { if (out.length < cap) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    const kill = () => child.kill('SIGTERM');
    const timer = setTimeout(kill, (timeout_s + 15) * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    const finish = (res) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve({ peer, duration_s: (Date.now() - started) / 1000, ...res });
    };
    child.on('error', (e) => finish({ ok: false, error: `failed to start ${cmd}: ${e.message}` }));
    child.on('close', (code, sig) => {
      const text = out.trim();
      // CLIs may print a banner before the JSON: take the last JSON object in stdout.
      const start = text.lastIndexOf('\n{') >= 0 ? text.lastIndexOf('\n{') + 1 : text.indexOf('{');
      try {
        const parsed = ad.parse(JSON.parse(text.slice(start)));
        finish({ ...parsed, exit_code: code });
      } catch {
        finish({
          ok: false,
          error: sig ? `${cmd} killed by ${sig} (timeout ${timeout_s}s?)` : `${cmd} exited ${code} without parseable JSON`,
          stdout_tail: text.slice(-2000),
          stderr_tail: err.trim().slice(-2000),
        });
      }
    });
  });
}
