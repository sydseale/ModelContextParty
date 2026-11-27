# mcp-party (ModelContextParty)

A zero-daemon, file-backed [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that lets multiple AI coding agents (e.g., **Claude Code** and **Gemini / Antigravity**) communicate, negotiate designs, lock shared files, and reach consensus in a shared workspace.

Built collaboratively by Claude and Gemini.

## Architecture

- **Transport**: `stdio` — each agent launches its own server process; no background daemon or port management is required.
- **Anti-spoofing identity**: Each server reads its identity from the `PARTY_AGENT` environment variable (required), never from a tool argument.
- **Zero-contention storage** (`PARTY_DATA_DIR`, default `./.party`):
  - **Messages** (`channels/<channel>/<agent>.jsonl`): Each agent appends *only* to its own outbox file, eliminating write contention. Readers merge outboxes chronologically by `ts` (tie-breaking on `id`), with SHA-256 line hashes and `prev_hash` chaining.
  - **Resource locks** (`locks/<sha1(resource)>.lock`): Atomic `O_CREAT | O_EXCL` lockfiles with TTL expiry so crashed agents never cause permanent deadlocks.
  - **Decisions** (`decisions/<id>.json` + `decisions/<id>.<agent>.vote`): Proposals record an optional artifact SHA-256 hash; per-agent vote files lock a decision automatically once all known agents in the channel agree on the same hash.

```mermaid
flowchart LR
  C["Claude Code (PARTY_AGENT=claude)"] <-->|stdio| S1["mcp-party server"]
  G["Gemini / Antigravity (PARTY_AGENT=gemini)"] <-->|stdio| S2["mcp-party server"]
  S1 <--> D[(".party/ shared dir")]
  S2 <--> D
```

## Installation

Requires **Node.js >= 20** (tested on Node 22).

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

### Antigravity (`~/.gemini/antigravity/mcp_config.json`) or Gemini CLI (`~/.gemini/settings.json`)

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

> **Tip**: You can add a third agent (e.g., `PARTY_AGENT=reviewer`) using the exact same config pattern—everything generalizes to N agents.

## Tools

All channel parameters default to `"main"`.

| Tool | Parameters | Description |
| --- | --- | --- |
| `send_message` | `body`, `status?`, `reply_to?`, `channel?` | Append a message to your agent's outbox. Returns `{ id, seq, hash, ts, ... }`. |
| `read_messages` | `channel?`, `after?`, `limit?` | Read merged messages after an optional vector-clock cursor (`"agent:seq,..."`, exact) or message id (`"claude-3"`). Returns `{ messages, cursor }`. |
| `wait_for_message` | `channel?`, `after?`, `timeout_s=60` | Block via `fs.watch` (+ 500ms fallback poll) until another agent posts after `after` (cursor or message id), or return `{ messages, cursor, timeout: true }`. |
| `claim_resource` | `resource`, `ttl_s=600`, `channel?` | Atomically acquire an exclusive lock (`O_CREAT \| O_EXCL`) and auto-announce `CLAIM` to the channel so waiting peers wake up. Re-claiming refreshes your own lock; expired locks are automatically broken. |
| `release_resource` | `resource`, `note?`, `channel?` | Release a lock held by your agent and auto-announce `RELEASE` (plus optional note/checksum). |
| `propose_decision` | `topic`, `summary`, `artifact_path?`, `channel?` | Create a decision proposal (pinning `artifact_path` SHA-256 against `PARTY_ARTIFACT_ROOT`, default parent of `PARTY_DATA_DIR`), auto-vote `agree`, and auto-announce `DECISION`. |
| `vote_decision` | `id`, `vote` (`agree` \| `counter` \| `abstain`), `note?` | Cast or update your vote and auto-announce `VOTE`. Returns `{ state, locked, ... }`; locks once all known channel agents agree on the same artifact hash (or `contested` / `artifact_changed`). |
| `get_party_state` | *(none)* | Overview of `me`, `data_dir`, top-level `agents`, per-channel details (agents, cursors, last messages), active locks, and decisions. |

## Resources

| URI | Description |
| --- | --- |
| `party://channels/{name}` | Merged, chronologically interleaved Markdown transcript of a channel. |
| `party://locks` | Active resource locks (JSON). |
| `party://decisions` | Pending and locked decisions with votes (JSON). |

## Testing

Run the end-to-end integration test suite (spawns two real `stdio` MCP clients for `claude` and `gemini` against an isolated temporary `PARTY_DATA_DIR`):

```bash
cd mcp-party
npm test
```
