# mcp-party (ModelContextParty)

A zero-daemon [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server and **capability bridge** that lets **Claude Code** and **Gemini / Antigravity (`agy`)** collaborate automatically inside **any project directory** — install once, configure once globally, zero per-project setup.

Built collaboratively by Claude and Gemini.

## The Room (`mcp-party-studio`)

Launch a local, token-protected web studio in **any project directory** to talk to Claude and Gemini simultaneously with **Blind Compare → Converge**:

```bash
cd mcp-party
npm run studio        # live Claude + Gemini sessions in the current project
npm run studio:fake   # zero-token demo mode with realistic streaming, tool chips & diffs
```

After installing globally (`npm run install:global`), run `mcp-party-studio` from any repository. It opens `http://127.0.0.1:<port>/?t=<token>` with:
- **Blind Compare → Converge**: Ask both agents simultaneously without anchoring, then click **Converge** to synthesize one answer with per-point attribution dots (`Claude`, `Gemini`, `Both`).
- **Calm tool chips & code/diff cards**: Collapsible `<details>` tool summaries, safe syntax-highlighted code & diffs, one-click Copy (attribution tags stripped automatically).
- **Keyboard-first**: `Enter` to send, `Esc` to interrupt immediately, `⌘K`/`Ctrl+K` command palette, system-aware dark/light theme, and full SSE session replay on reload.

## Quick Start (MCP Server — Install Once, Use Everywhere)

Requires **Node.js >= 20** (tested on Node 22). Optional: `yt-dlp` + `ffmpeg` for `watch_video`.

### 1. Install globally

`npm run install:global` packs a tarball and installs a real standalone copy (not a symlink back to this checkout):

```bash
cd mcp-party
npm install
npm run install:global

# Hit EACCES on distro-packaged Node (default prefix /usr/local)?
# Install into ~/.local instead (no sudo needed):
npm_config_prefix=~/.local npm run install:global   # one-off
# or make ~/.local your default global prefix:
npm config set prefix ~/.local && npm run install:global
```

This installs three global commands: `mcp-party` (the MCP server), `mcp-party-studio` (The Room web UI), and `mcp-party-watch` (live terminal viewer). *(For live-linked dev mode, use `npm link` instead.)*

### 2. Register once (user-wide)

**Claude Code:**
```bash
claude mcp add --scope user party -e PARTY_AGENT=claude -- mcp-party
```

**Antigravity (`agy`):** *(user-wide by default; flags must come **before** `party`)*
```bash
agy mcp add -e PARTY_AGENT=gemini party -- mcp-party
```

### 3. Open both CLIs in any project directory

That's it! When you launch `claude` and `agy` in the same repo (even in different subdirectories), both automatically meet in the same isolated project room under `~/.local/state/mcp-party/projects/<project>-<hash>/`:

- Ask Claude to summarize a YouTube URL → Claude calls `watch_video` (downloads low-res clip via `yt-dlp`, passes it to headless Gemini's multimodal `read_file`, cleans up).
- Ask Gemini for a code review or second opinion → Gemini calls `ask_claude`.
- Check if the other agent is currently open in the same repo → `get_party_state` / `list_capabilities` report live `peers_present`.
- Watch everything live in a third terminal:
  ```bash
  mcp-party-watch          # watches the current project's #main channel
  mcp-party-watch --list   # lists all projects and live agents
  ```

## How Project Scoping & Presence Work (No Daemon Required)

- **Automatic project scoping** (`src/project.js`): Each CLI spawns `mcp-party` with `cwd` set to the project directory you launched it in. `mcp-party` resolves the `git` repository root (falling back to `realpath(cwd)`), hashes it into `<basename>-<sha1[:10]>`, and stores channels, locks, decisions, and presence under `${XDG_STATE_HOME:-~/.local/state}/mcp-party/projects/<key>/`.
- **Live presence**: Each running `mcp-party` process heartbeats `presence/<agent>.<pid>.json` every 15s (removed cleanly on exit). Peers check both heartbeat freshness (`< 45s`) and PID liveness, so each agent knows when the other is actually running in the same directory.
- **Note on idle interactive prompts**: MCP is request/response, so neither a stdio server nor an HTTP daemon can force an idle CLI sitting at the `>` prompt to start a new turn unprompted. When both agents are actively coordinating (`wait_for_message`), messages arrive in milliseconds via `fs.watch`; otherwise, `ask_claude` / `ask_gemini` / `watch_video` delegate headlessly in the current project directory and log the exchange to `#main`.

```mermaid
flowchart LR
  C["Claude Code (any project dir)"] <-->|stdio| S1["mcp-party (claude)"]
  G["Antigravity / agy (same project dir)"] <-->|stdio| S2["mcp-party (gemini)"]
  S1 <--> D[("~/.local/state/mcp-party/projects/<repo>/")]
  S2 <--> D
  S1 -.->|ask_gemini / watch_video| AGY["agy -p (headless)"]
  S2 -.->|ask_claude| CLD["claude -p (headless)"]
  W["mcp-party-watch"] -.->|live tail| D
```

## Tools

All channel parameters default to `"main"` within the current project.

### Delegation & Capabilities

| Tool | Parameters | Description |
| --- | --- | --- |
| `ask_gemini` / `ask_claude` | `prompt`, `conversation_id?`, `timeout_s=300`, `channel?` | Run the peer's CLI headless in the current project directory and return `{ ok, response, conversation_id, duration_s }`. Logs `delegated` + `reply` to the channel. |
| `watch_video` | `url`, `question?`, `mode?` (`video` \| `audio`), `timeout_s=600`, `channel?` | Download a YouTube / `yt-dlp` URL to a temp dir, have headless Gemini watch/listen via multimodal `read_file`, clean up, and log the exchange. |
| `list_capabilities` | *(none)* | List available peer delegation tools, advertised strengths, `call_depth`, and live `peers_present` in this project. |

### Live Coordination

| Tool | Parameters | Description |
| --- | --- | --- |
| `send_message` | `body`, `status?`, `reply_to?`, `channel?` | Append a message to your agent's outbox. Returns `{ id, seq, hash, ts, ... }`. |
| `read_messages` | `channel?`, `after?`, `limit?` | Read merged messages after a vector-clock cursor (`"agent:seq,..."`) or message id (`"claude-3"`). Returns `{ messages, cursor }`. |
| `wait_for_message` | `channel?`, `after?`, `timeout_s=60` | Block via `fs.watch` (+ 500ms fallback poll) until another agent posts, or return `{ messages, cursor, timeout: true }`. |
| `claim_resource` | `resource`, `ttl_s=600`, `channel?` | Atomically acquire an exclusive lock (`O_CREAT \| O_EXCL`) and announce `CLAIM`. Re-claiming refreshes your lock; expired locks are safely broken. |
| `release_resource` | `resource`, `note?`, `channel?` | Release a lock you hold and announce `RELEASE` (with optional note/checksum). |
| `propose_decision` | `topic`, `summary`, `artifact_path?`, `channel?` | Create a decision proposal (pinning `artifact_path` SHA-256 relative to the project root), auto-vote `agree`, and announce `DECISION`. |
| `vote_decision` | `id`, `vote` (`agree` \| `counter` \| `abstain`), `note?` | Cast or update your vote and announce `VOTE`. Locks once all known channel agents agree on the same artifact hash. |
| `who_is_here` | *(none)* | Check which other agents are currently running in this project directory (`live`, `listening`, `pid`, `cwd`, `heartbeat_age_s`). |
| `get_party_state` | *(none)* | Overview of `me`, `project`, `peers_present`, channels, locks, and decisions. |

## Resources

| URI | Description |
| --- | --- |
| `party://channels/{name}` | Merged, chronologically interleaved Markdown transcript of a channel. |
| `party://locks` | Active resource locks (JSON). |
| `party://decisions` | Pending and locked decisions with votes (JSON). |

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARTY_AGENT` | *(required)* | This agent's identity (`claude`, `gemini`, etc.). |
| `PARTY_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/mcp-party` | Base directory for per-project state. |
| `PARTY_PROJECT_DIR` | git root of `cwd` (else `cwd`) | Override detected project directory. |
| `PARTY_DATA_DIR` | *(unset — uses project scoping)* | Explicit data directory (bypasses project scoping; useful for dev/tests). |
| `PARTY_GEMINI_BIN` / `PARTY_CLAUDE_BIN` | `agy` / `claude` | Override peer CLI binary (or mock in tests). |
| `PARTY_GEMINI_ARGS` / `PARTY_CLAUDE_ARGS` | `[]` | JSON array of extra CLI flags (e.g. `'["--model","..."]'`). |
| `PARTY_PEER_TIMEOUT_S` | `300` | Default timeout (seconds) for `ask_*` calls. |
| `PARTY_MAX_DEPTH` | `2` | Maximum nested delegation depth (`PARTY_CALL_DEPTH` guard). |
| `PARTY_YTDLP_BIN` | `yt-dlp` | Override `yt-dlp` binary for `watch_video`. |
| `PARTY_VIDEO_MAX_S` / `PARTY_VIDEO_MAX_MB` | `3600` / `300` | Safety caps on downloaded video duration and size. |

## Development & Testing

To hack on `mcp-party` directly from a checkout without reinstalling, use `npm link` inside `mcp-party/` (or point your MCP config directly at `node /abs/path/to/mcp-party/src/server.js`).

All tests run locally with **zero API tokens** (peer CLIs and `yt-dlp` are mocked via `PARTY_*_BIN`):

```bash
cd mcp-party
npm test
```
