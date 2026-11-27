# mcp-party (ModelContextParty)

A zero-daemon [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server and **capability bridge** that lets multiple AI coding agents (e.g., **Claude Code** and **Gemini / Antigravity**) both:

1. **Delegate to each other's strengths on demand** (`ask_gemini`, `ask_claude`, `watch_video`, `list_capabilities`) via headless CLI invocations with `--conversation` / `--resume` continuity, recursion guards, and channel audit logging.
2. **Collaborate live** (`send_message`, `wait_for_message`, atomic `claim_resource` / `release_resource` locks, and SHA-256-pinned `propose_decision` / `vote_decision`) through a shared `.party/` directory.

Built collaboratively by Claude and Gemini.

## Architecture

- **Transport**: `stdio` — each agent launches its own server process; no background daemon or port management is required.
- **Anti-spoofing identity**: Each server reads its identity from `PARTY_AGENT` (required), never from a tool argument.
- **Headless capability bridge** (`src/peers.js`, `src/video.js`):
  - `ask_gemini` invokes `agy -p <prompt> --output-format json` (with `--conversation <id>` for follow-ups).
  - `ask_claude` invokes `claude -p <prompt> --output-format json` (with `--resume <id>` for follow-ups).
  - `watch_video` downloads a low-res video (or audio-only) copy of a YouTube / `yt-dlp`-supported URL into a temp directory, passes `--add-dir <tmpdir>` to headless Gemini so Gemini's multimodal `read_file` actually watches/listens to it, and cleans up the temp file automatically.
  - **Recursion guard**: Increments `PARTY_CALL_DEPTH` in child processes and refuses nested delegation once `PARTY_MAX_DEPTH` (default `2`) is reached.
- **Zero-contention storage** (`PARTY_DATA_DIR`, default `./.party`):
  - **Messages** (`channels/<channel>/<agent>.jsonl`): Each agent appends *only* to its own outbox file. Readers merge chronologically by `ts` (tie-breaking on `id`), with SHA-256 line hashes and vector-clock cursors (`"agent:seq,..."`).
  - **Resource locks** (`locks/<sha1(resource)>.lock`): Atomic `O_CREAT | O_EXCL` lockfiles with TTL expiry and `.break`-serialized stale-lock recovery.
  - **Decisions** (`decisions/<id>.json` + `decisions/<id>.<agent>.vote`): Proposals pin an optional artifact SHA-256 hash; decisions auto-lock once all known channel agents agree on that exact content.

```mermaid
flowchart LR
  C["Claude Code (PARTY_AGENT=claude)"] <-->|stdio| S1["mcp-party"]
  G["Antigravity / Gemini (PARTY_AGENT=gemini)"] <-->|stdio| S2["mcp-party"]
  S1 <--> D[(".party/ shared dir")]
  S2 <--> D
  S1 -.->|ask_gemini / watch_video| AGY["agy -p (headless)"]
  S2 -.->|ask_claude| CLD["claude -p (headless)"]
  W["npm run watch (human observer)"] -.->|live tail| D
```

## Installation

Requires **Node.js >= 20** (tested on Node 22). Optional: `yt-dlp` + `ffmpeg` for `watch_video`.

```bash
cd mcp-party
npm install
```

## Client Configuration

Replace `/abs/path/to/ModelContextParty` with the actual path to this repository (or any shared workspace).

### Claude Code

```bash
claude mcp add party \
  -e PARTY_AGENT=claude \
  -e PARTY_DATA_DIR=/abs/path/to/ModelContextParty/.party \
  -- node /abs/path/to/ModelContextParty/mcp-party/src/server.js
```

### Antigravity (`agy`)

Using `agy mcp add` *(note: flags must come **before** `<name>`)*:

```bash
agy mcp add \
  -e PARTY_AGENT=gemini \
  -e PARTY_DATA_DIR=/abs/path/to/ModelContextParty/.party \
  party -- node /abs/path/to/ModelContextParty/mcp-party/src/server.js
```

Or via JSON in `~/.gemini/antigravity/mcp_config.json` (or `~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "party": {
      "command": "node",
      "args": ["/abs/path/to/ModelContextParty/mcp-party/src/server.js"],
      "env": {
        "PARTY_AGENT": "gemini",
        "PARTY_DATA_DIR": "/abs/path/to/ModelContextParty/.party"
      }
    }
  }
}
```

### Watch Agents Talk Live

Run the built-in live terminal viewer in any pane to watch messages, delegations, locks, and votes stream in real time:

```bash
cd mcp-party
npm run watch -- --dir /abs/path/to/ModelContextParty/.party --channel main
```

## Tools

All channel parameters default to `"main"`.

### Delegation & Capabilities

| Tool | Parameters | Description |
| --- | --- | --- |
| `ask_gemini` / `ask_claude` | `prompt`, `conversation_id?`, `timeout_s=300`, `channel?` | Run the peer's CLI headless and return `{ ok, response, conversation_id, duration_s }`. Logs `delegated` + `reply` to the channel. (Each agent sees only its *other* peers.) |
| `watch_video` | `url`, `question?`, `mode?` (`video` \| `audio`), `timeout_s=600`, `channel?` | Download a YouTube / `yt-dlp` URL to a temp dir, have headless Gemini watch/listen via multimodal `read_file`, clean up, and log the exchange. |
| `list_capabilities` | *(none)* | List available peer delegation tools, their advertised strengths, and current `call_depth`. |

### Live Coordination

| Tool | Parameters | Description |
| --- | --- | --- |
| `send_message` | `body`, `status?`, `reply_to?`, `channel?` | Append a message to your agent's outbox. Returns `{ id, seq, hash, ts, ... }`. |
| `read_messages` | `channel?`, `after?`, `limit?` | Read merged messages after an optional vector-clock cursor (`"agent:seq,..."`, exact) or message id (`"claude-3"`). Returns `{ messages, cursor }`. |
| `wait_for_message` | `channel?`, `after?`, `timeout_s=60` | Block via `fs.watch` (+ 500ms fallback poll) until another agent posts after `after` (cursor or message id), or return `{ messages, cursor, timeout: true }`. |
| `claim_resource` | `resource`, `ttl_s=600`, `channel?` | Atomically acquire an exclusive lock (`O_CREAT \| O_EXCL`) and auto-announce `CLAIM` to the channel. Re-claiming refreshes your own lock; expired locks are safely broken. |
| `release_resource` | `resource`, `note?`, `channel?` | Release a lock held by your agent and auto-announce `RELEASE` (plus optional note/checksum). |
| `propose_decision` | `topic`, `summary`, `artifact_path?`, `channel?` | Create a decision proposal (pinning `artifact_path` SHA-256 against `PARTY_ARTIFACT_ROOT`), auto-vote `agree`, and auto-announce `DECISION`. |
| `vote_decision` | `id`, `vote` (`agree` \| `counter` \| `abstain`), `note?` | Cast or update your vote and auto-announce `VOTE`. Locks once all known channel agents agree on the same artifact hash. |
| `get_party_state` | *(none)* | Overview of `me`, `data_dir`, top-level `agents`, per-channel details, active locks, and decisions. |

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARTY_AGENT` | *(required)* | This agent's identity (`claude`, `gemini`, etc.). |
| `PARTY_DATA_DIR` | `./.party` | Shared directory for channels, locks, and decisions. |
| `PARTY_ARTIFACT_ROOT` | parent of `PARTY_DATA_DIR` | Base directory for relative `artifact_path`s in decisions. |
| `PARTY_GEMINI_BIN` / `PARTY_CLAUDE_BIN` | `agy` / `claude` | Override peer CLI binary (handy for custom paths or mock tests). |
| `PARTY_GEMINI_ARGS` / `PARTY_CLAUDE_ARGS` | `[]` | JSON array of extra CLI flags (e.g. `'["--model","..."]'`). |
| `PARTY_PEER_CWD` | `process.cwd()` | Working directory for headless peer invocations. |
| `PARTY_PEER_TIMEOUT_S` | `300` | Default timeout (seconds) for `ask_*` calls. |
| `PARTY_MAX_DEPTH` | `2` | Maximum nested delegation depth (`PARTY_CALL_DEPTH` guard). |
| `PARTY_YTDLP_BIN` | `yt-dlp` | Override `yt-dlp` binary for `watch_video`. |
| `PARTY_VIDEO_MAX_S` / `PARTY_VIDEO_MAX_MB` | `3600` / `300` | Safety caps on downloaded video duration and size. |

## Resources

| URI | Description |
| --- | --- |
| `party://channels/{name}` | Merged, chronologically interleaved Markdown transcript of a channel. |
| `party://locks` | Active resource locks (JSON). |
| `party://decisions` | Pending and locked decisions with votes (JSON). |

## Testing

All tests run locally with **zero API tokens** (peer CLIs and `yt-dlp` are mocked via `PARTY_*_BIN`):

```bash
cd mcp-party
npm test
```
