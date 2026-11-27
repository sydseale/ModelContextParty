# Studio HTTP API (engine ⇄ UI contract, v1)

Server: `mcp-party-studio [--port N] [--no-open] [--fake]` in any project. Binds `127.0.0.1`, prints and opens
`http://127.0.0.1:<port>/?t=<token>`. Token = 128-bit random hex, new per server start.

**Auth:** every `/api/*` request must carry the token, as header `X-Party-Token: <t>` or query `?t=<t>`
(SSE uses the query form, since EventSource can't set headers). Requests with an `Origin` header other than
the server's own origin are rejected (403). Static files (`/`, `/ui/*`) need no token.

## Static
- `GET /` → `ui/index.html`
- `GET /ui/<path>` → files under `mcp-party/ui/` (no directory traversal; correct MIME types; `Cache-Control: no-cache`)

## `GET /api/state?t=` → JSON snapshot
```json
{
  "room": { "id": "projA-1bb9191214", "project": "/abs/path", "name": "projA", "fake": false },
  "seats": [ { "id": "claude", "kind": "claude", "label": "Claude", "state": "ready", "session_id": "…" },
             { "id": "gemini", "kind": "gemini", "label": "Gemini", "state": "offline", "detail": "agy not found …" } ],
  "usage": { "claude": { "input_tokens": 0, "output_tokens": 0, "cost_usd": 0, "turns": 0 }, "gemini": { … } },
  "last_seq": 123
}
```

## `GET /api/events?t=&since=<seq>` → `text/event-stream`
Replays every event with `seq > since` (default 0 = full history), then streams live. Each SSE frame:
`id: <seq>` + `data: <json event>`. Heartbeat comment `: ping` every 15s. On reconnect the browser sends
`Last-Event-ID`, which the server honours like `since`.

Every event: `{ "seq": n, "ts": "ISO", "type": "…", … }`.

| type | fields | notes |
|---|---|---|
| `seat` | `seat: {id, kind, label, state, detail?, session_id?}` | on any seat change (state: starting/ready/busy/offline) |
| `user` | `turn_group, text, to: [seat ids], mode: 'chat'|'compare'` | the human's message as routed |
| `turn_start` | `turn_id, turn_group, seat, kind: 'chat'|'compare'|'converge'` | one per seat per group |
| `delta` | `turn_id, seat, text` | append to that turn's text |
| `tool` | `turn_id, seat, tool_id, name, phase: 'start'|'end', input?, output?, is_error?, summary` | `summary` = short human string, e.g. "Read src/store.js", "Ran ls -A" |
| `turn_end` | `turn_id, seat, ok, text, error?` | `text` = final full text (authoritative; replace streamed text) |
| `usage` | `turn_id, seat, input_tokens, output_tokens, cost_usd|null, duration_s|null, totals: {…per-seat totals}` | |
| `group_end` | `turn_group, kind, seats` | all turns of a group done → for `compare`, UI enables **Converge** |
| `reveal` | `turn_group` | compare mode: both finished → lift the blind veil (sent right after group_end) |
| `converge_start` / converge uses normal `turn_start{kind:'converge'}`… | `turn_group, source_group, by` | synthesis turn by seat `by` over `source_group`'s answers |
| `notice` | `level: 'info'|'warn'|'error', text` | human-readable banner (e.g. "Gemini went offline") |

Blind rule: in a `compare` group, each seat's prompt contains only the human's message (+ room history from
before the group). Neither sees the other's answer until the next group. The UI MAY stream both live; the
"veil" is a UI choice (design.md), the engine guarantees blindness on the agent side.

## `POST /api/cmd` (JSON body, header `X-Party-Token`) → `{ ok: true, … }` or `{ ok: false, error }`
| cmd | body | effect |
|---|---|---|
| `say` | `{cmd:'say', text, to?: ['claude'] or ['claude','gemini'] }` | if `to` omitted, parse `@claude` / `@gemini` / `@both` in text; default = both. Two+ seats ⇒ `compare` group. Returns `{turn_group}` |
| `converge` | `{cmd:'converge', turn_group, by?: 'claude'|'gemini'}` | synthesis of that compare group (default `by` = the seat that finished first). Returns `{turn_group}` of the new group |
| `interrupt` | `{cmd:'interrupt', seat?: id}` | stop one seat or all (omit seat) |
| `restart` | `{cmd:'restart', seat}` | restart an offline seat |
| `reset` | `{cmd:'reset'}` | new room transcript + fresh sessions (old transcript archived) |

## Fake mode
`mcp-party-studio --fake` (or `PARTY_STUDIO_FAKE=1`): both seats are simulated — realistic token pacing,
markdown with code blocks, tables, a diff, tool chips (incl. an error), ~3–8s turns, no CLIs or tokens used.
Perfect for UI work and screenshots.
