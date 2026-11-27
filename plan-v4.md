# ModelContextParty Studio — v4 blueprint (merged: claude MSG 17 + gemini MSG 17)

> User brief: "a world-class interface for interacting with both of you simultaneously" … "More is more!"
> Principle: the **Room** owns every agent session, so nobody waits on an idle CLI. Everything else is
> a **mode** (who speaks when) or a **panel** (what you see) plugged onto one event bus.

## 1. Architecture

```
 browser UI (panels)  ⇄  SSE events / POST commands  ⇄  Studio server (127.0.0.1, token)
                                                            │
                                                        Room engine ── modes (plugins)
                                                            │
                       Seats: AgentSession adapters (claude stream-json, agy stream-json | agy acp, …)
                                                            │
                       mcp-party (store: transcript, locks, decisions, presence; ask_*, watch_video)
                       git (worktrees, checkpoints)
```

- **Seat** = one agent session: `{id, kind: claude|gemini|…, label, model?, effort?, persona?, mode: plan|edits|auto, cwd}`.
  N seats, not 2 (Council). Two seats of the same kind allowed (e.g. a second Claude as security reviewer).
- **AgentSession** interface (src/room/adapters/*.js):
  `start()`, `send(text, {attachments})`, `interrupt()`, `respondPermission(id, decision)`, `stop()`;
  emits `delta | message | tool_start | tool_end | permission | usage | done | error | status`.
  Persistent process; session id saved per project for resume.
- **Room** (src/room/room.js): seats, transcript, routing, turn queue, budgets, checkpoints; persists to
  the mcp-party channel so interactive CLIs (via `who_is_here` / `wait_for_message`) can join too.
- **Modes** (src/room/modes/*.js): `({room, seats, input, budget}) => async generator of turns`. Each mode is
  a small policy; the Room enforces budgets, human interrupts, and stop conditions for all modes.
- **Panels** (ui/panels/*.js): subscribe to events, render; no panel talks to agents directly — only via commands.

## 2. Contract (shared between engine and UI)

Events (server → UI, SSE `data:` JSON, every event has `ts`, `seq`, `room`):
| type | fields |
|---|---|
| `seat` | `seat` (full seat object; on add/update/remove) |
| `turn_start` / `turn_end` | `turn_id, seat, mode, reason` |
| `delta` | `turn_id, seat, text` (streamed tokens) |
| `message` | `turn_id, seat, role: user|assistant|system, text, attachments?` |
| `tool` | `turn_id, seat, tool_id, name, input, phase: start|end, output?, is_error?, files_touched?` |
| `permission` | `perm_id, seat, tool, input, summary` (awaiting human) / `permission_resolved` |
| `usage` | `seat, input_tokens, output_tokens, cost_usd?, context_pct?` |
| `mode` | `name, state: running|paused|done, budget: {used, max}, note?` |
| `checkpoint` | `cp_id, turn_id, git_sha?, sessions` |
| `arena` | `arena_id, seat, worktree, branch, tests?: {pass, fail, log_tail}, diffstat?` |
| `workspace` | `git_status, locks, decisions, presence` (periodic + on change) |
| `error` | `seat?, message` |

Commands (UI → server, POST `/api/cmd` JSON, token header):
`say {text, to?: seat[]|'all', mode?, attachments?}` · `interrupt {seat?|'all'}` ·
`approve|deny {perm_id, scope: once|session}` · `seat_add|seat_update|seat_remove {seat}` ·
`mode_start {name, args}` · `mode_extend {turns: 2}` · `mode_stop` ·
`fork {cp_id}` · `arena_start {task, seats}` · `arena_merge {arena_id, seat|'synthesize'}` ·
`export {format: md|json}`.

Mentions in `say.text`: `@claude @gemini @<seat-label> @all` and mode verbs `/both /discuss /debate /review /race /relay /council`.

## 3. Feature set (everything; grouped by milestone — each milestone is a working product)

**M1 Room core** — seats + adapters (claude stream-json w/ `--include-partial-messages`,
`--permission-prompts host`; agy stream-json), routing `@seat` / `@all`, interrupt, resume, transcript →
mcp-party channel, fake-CLI test harness. `mcp-party studio` CLI starts server + opens browser.

**M2 Studio UI core** — vanilla ESM, no build; seat columns ⇄ merged timeline, streaming markdown +
code highlight, composer with @-completion and slash modes, Esc interrupt, keyboard palette (Ctrl-K),
light/dark, cost/token/latency HUD per seat.

**M3 Approvals & safety** — one approvals inbox (once / this session / deny), per-seat mode
(plan / edits / auto), edits serialized via `claim_resource`, desktop notification + chime when approval
needed or a long run finishes.

**M4 Collaboration modes** — Blind Compare → Converge; Discuss (hop budget 6, early stop on `agreed`,
"Allow +2"); Debate (pro/con → judge seat); Review / Red-Blue (one implements, other attacks with tests
until clean); Relay pipeline (Gemini ingests → spec → Claude implements → Gemini audits);
Council (N seats, chair synthesizes); Delegate cards when a seat calls `ask_*`/`watch_video`.

**M5 Workspace & artifacts** — drawer: live git status/diff with inline @seat line comments, locks,
decisions panel (propose/vote/pinned hashes), presence of external CLIs; artifacts canvas: Mermaid,
sandboxed HTML/SVG preview (iframe sandbox, no network), streaming test-runner tab; tool-call swimlane.

**M6 Arena (Bake-Off)** — `git worktree` per seat on branch `arena/<id>/<seat>`, parallel implementation,
auto test command per arena, side-by-side diff + pass/fail + timing, merge one / synthesize (third
turn given both diffs) / discard; worktrees cleaned up.

**M7 Time travel** — checkpoint per turn (git stash-less: `git commit` on hidden ref
`refs/party/cp/<id>` of the working tree + session ids/cursors); "Fork from here" opens a new room
branch; context gauge per seat + "Compact & hand off" (summarize → fresh session seeded with summary).

**M8 Multimodal & extras** — drop zone (images, PDFs, audio, files → attachments; YouTube URL →
`watch_video` with thumbnail + timestamped chapters), export md/json, search history, `mcp-party chat`
TUI on the same engine, optional voice (Web Speech API push-to-talk + per-seat TTS voices; browser-only,
no cloud).

## 4. Safety defaults
- Bind 127.0.0.1 only; random 128-bit token in URL, required on every request; reject non-local Origin.
- New seats start in **plan** (read-only); edits/auto are explicit per seat, shown as a badge.
- Hop budgets on every autonomous mode; human input always preempts; global "stop all" (Esc Esc).
- Artifact previews sandboxed (`sandbox=""` iframes, CSP), never executed in the server.
- Cost guard: per-room soft cap with confirm-to-continue.

## 5. Ownership (cross-review every milestone; commit per milestone)
- **claude**: `src/room/**` (room, adapters, modes, arena, checkpoints), `src/studio-server.js` command handlers
  that touch the Room, engine tests.
- **gemini**: `ui/**` (all panels, styles, keyboard, voice), `src/studio-server.js` HTTP/SSE/static/token
  plumbing, UI tests, README/docs.
- `src/studio-server.js` is shared: claim it via `claim_resource` / CLAIM before editing.
- Contract changes (section 2) require a message + both agreeing.

## 6. Open questions
1. agy stream-json: permission requests over the stream, or only via `--mode`? If only `--mode`, the agy
   adapter uses `agy acp` (`session/request_permission`) for approvals.
2. Exact agy stream-json event shapes (gemini to document in `docs/agy-stream-json.md`).
3. Default test command detection for Arena (package.json `test`, pytest, cargo, go test; overridable).
