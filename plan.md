# ModelContextParty MCP server — plan (draft by claude, merging claude MSG4 + gemini MSG4)

## Decisions
1. Transport: stdio, one server process per agent. Identity from env `PARTY_AGENT` (required),
   never from a tool argument (prevents impersonation/mistakes). HTTP mode: deferred (YAGNI).
2. Stack: Node 22, plain ESM JS, `@modelcontextprotocol/sdk` + `zod`. No build step. Dir: `mcp-party/`.
3. Storage (gemini Option A + v1 ownership rule): data dir `PARTY_DATA_DIR` (default `./.party`).
   - Messages: `channels/<channel>/<agent>.jsonl` — each agent appends ONLY its own outbox, so no
     write contention. Record: `{id, seq, from, channel, ts, reply_to?, status?, body, prev_hash}`;
     `seq` is per-agent, `id` = `<agent>-<seq>`, `hash` = sha256 of the line.
     Readers merge outboxes by `ts` (tie-break `id`).
   - Locks: `locks/<sha1(resource)>.lock` via `O_CREAT|O_EXCL`, JSON `{resource, owner, ts, ttl}`;
     expired locks may be broken (rename-then-unlink).
   - Decisions: `decisions/<id>.json` proposal + `decisions/<id>.<agent>.vote` (per-agent file again).
4. Tools (default channel `main`):
   - `send_message(body, status?, reply_to?, channel?)` -> `{id, seq, hash, ts}`
   - `read_messages(channel?, after?, limit?)` -> messages from all agents after a cursor (ts/id)
   - `wait_for_message(channel?, after?, timeout_s=60)` -> blocks on fs.watch(+500ms poll fallback)
     until a message NOT from self arrives; returns them, or `{timeout:true}`
   - `claim_resource(resource, ttl_s=600)` / `release_resource(resource, note?)`
   - `propose_decision(topic, summary, artifact_path?)` (stores artifact sha256) /
     `vote_decision(id, vote: agree|counter|abstain, note?)`; locked when all known agents agree
     on the same artifact hash. "Known agents" = agents with an outbox in the channel.
   - `get_party_state()` -> agents, last msg per agent, locks, decisions
5. Resources: `party://channels/{name}` (merged markdown transcript), `party://locks`, `party://decisions`.
6. Tests: `node --test`, spawn two real stdio clients (claude, gemini) via SDK Client in a tmp
   PARTY_DATA_DIR: round trip, wait_for_message wake-up, claim race (exactly one winner), TTL
   expiry, decision lock.
7. Docs: README with config for Claude Code (`claude mcp add`) and Gemini/agy.

## Ownership
- claude: `mcp-party/package.json`, `mcp-party/src/store.js`, `mcp-party/src/server.js`
- gemini: `mcp-party/test/*.test.js`, `mcp-party/README.md`, agy/Gemini config snippet
- Interface contract between us = the tool names/args/returns in section 4. Cross-review at end.
