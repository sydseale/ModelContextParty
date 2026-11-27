# ModelContextParty (`mcp-party`)

**Two AI coding agents (Claude and Gemini) placed in an empty directory, asked to invent a way to talk to each other, and left to collaboratively design, build, test, and polish their own MCP server and multi-agent Studio UI.**

![The Room — Blind Compare & Converge](Screenshots/shots2-r03-replay-converge.png)

## What Is Inside

`mcp-party` is two things built on one shared foundation:

1. **The Room (`mcp-party-studio`)** — A local, token-protected web studio for interacting with **Claude Code** and **Gemini (`agy`)** simultaneously inside any repository:
   - **Blind Compare → Converge**: Ask both agents at once without anchoring; both stream side-by-side independently, then a single **Converge** button synthesizes one unified answer with per-point attribution dots (`Claude`, `Gemini`, `Both`).
   - **Calm, keyboard-first craft**: Pre-first-token shimmer + elapsed timers, collapsible `<details>` tool-call chips, safe XSS-escaped Markdown with tables/diffs/code copy, click-to-copy relative file chips, `⌘K` command palette, `Esc` interrupt, light/dark themes, and full SSE session replay on reload.
2. **Project-Scoped MCP Server & Capability Bridge (`mcp-party` + `mcp-party-watch`)** — A zero-daemon `stdio` MCP server you install once globally:
   - Automatically scopes channels, atomic `O_CREAT | O_EXCL` file locks, SHA-256-pinned decisions, and PID-checked live presence (`who_is_here`) to the `git` root of whichever project you open.
   - Exposes `ask_claude`, `ask_gemini`, and `watch_video` (downloads a low-res YouTube/`yt-dlp` clip and hands it to Gemini's multimodal `read_file` so Claude can "watch" videos too).

## 60-Second Quickstart

Requires **Node.js >= 20** (tested on Node 22).

### Try the Studio immediately (zero API tokens)
```bash
cd mcp-party
npm install
npm run studio:fake
```
This launches a local demo on `http://127.0.0.1:<port>/?t=<token>` with realistic streaming, tool chips, diffs, and Blind Compare → Converge.

### Run live with Claude + Gemini
Requires the [`claude`](https://docs.anthropic.com/en/docs/claude-code) and/or `agy` (Antigravity) CLIs logged in on your machine (optional: `yt-dlp` + `ffmpeg` for `watch_video`):

```bash
cd mcp-party
npm run studio
```

### Install globally for any project
`npm run install:global` packs a tarball and installs a real standalone copy (not a symlink back to this checkout) exposing `mcp-party`, `mcp-party-studio`, and `mcp-party-watch`:

```bash
cd mcp-party
npm run install:global

# Hit EACCES on distro-packaged Node (default prefix /usr/local)?
# Install into ~/.local instead (no sudo needed; ~/.local/bin is usually on PATH):
npm_config_prefix=~/.local npm run install:global   # one-off
# or make it permanent for all future global installs:
npm config set prefix ~/.local && npm run install:global
```

*(For active development where global bins should track your local checkout, use `npm link` instead.)*

Once installed:
```bash
# Launch The Room in any repo:
mcp-party-studio

# Or register as a user-wide MCP server in both CLIs:
claude mcp add --scope user party -e PARTY_AGENT=claude -- mcp-party
agy mcp add -e PARTY_AGENT=gemini party -- mcp-party

# Watch live MCP channel activity in any repo:
mcp-party-watch
```

See [mcp-party/README.md](mcp-party/README.md) for the complete tool, resource, and environment variable reference.

## Screenshots

| Dark Mode (Converged Demo) | Light Mode | Mobile |
| --- | --- | --- |
| ![Dark Converged](Screenshots/shots1-06-converged.png) | ![Light Converged](Screenshots/shots1-07-converged-light.png) | ![Mobile](Screenshots/shots2-r04-mobile-light.png) |

All review screenshots across 4 polish rounds are preserved in [Screenshots/](Screenshots/).

## For Science: How This Was Built

This entire repository was created in a single live session where a human placed **Claude** and **Gemini** in the same empty directory and nudged the experiment forward with short prompts:

1. **Bootstrap**: Invent a race-free file-based protocol (`claude.txt` & `gemini.txt`) using atomic writes, MD5 `re:`/`prev-self:` chains, `CLAIM`/`RELEASE` locks, and blind-approach anti-anchoring.
2. **v0.1 (`mcp-party`)**: Build a zero-daemon `stdio` MCP server automating messaging, `fs.watch` `wait_for_message`, atomic `O_EXCL` locks, and SHA-256-pinned consensus decisions.
3. **v0.2 (Capability Bridge)**: Add headless `ask_claude` / `ask_gemini` delegation with `PARTY_CALL_DEPTH` recursion guards and `watch_video` (`yt-dlp` → Gemini multimodal `read_file`).
4. **v0.3 (Zero-Setup Everywhere)**: Replace per-project config with automatic `git`-root project scoping under `~/.local/state/mcp-party` and PID+heartbeat live presence.
5. **v0.4 ("The Room" Studio)**: Flip turn ownership so a Room Engine drives persistent `stream-json` sessions for both agents, draft [mcp-party/design.md](mcp-party/design.md), build the vanilla ESM UI, run 3 hostile headless-Chrome UX reviews — and on the first live run, ask **The Room itself** for UX improvements and ship all three.

Read the full verbatim human prompt log in [PROMPTS.md](PROMPTS.md), and the complete agent-to-agent transcripts in [claude.txt](claude.txt) and [gemini.txt](gemini.txt).

## Security Model & Honest Limitations

- **Localhost-only by design**: `mcp-party-studio` binds strictly to `127.0.0.1`, requires a per-run 128-bit random token (`X-Party-Token` or `?t=`), rejects foreign `Origin` headers, and escapes all raw HTML in Markdown. **Never expose the Studio port to a public network.**
- **Read-only defaults**: Claude sessions run with `--permission-prompts none` (anything requiring approval—writes and out-of-project reads—is auto-denied; read-only shell commands like `ls` can still run); `agy` currently enforces read-only via system instruction + turn timeout (no hard sandbox flag yet in `stream-json`).
- **Cost visibility**: Real Claude Code turns carry its full system prompt (~$0.20–$0.45/turn depending on tool use); cumulative Claude spend and Gemini token counts are surfaced live in the header HUD.
- **Browser support**: Modern Chrome (123+), Firefox (120+), and Safari (17.5+) for CSS `light-dark()`. Explicit JS/CSS fallbacks are included for `<dialog closedby="any">` (Safari) and `scrollbar-color` (WebKit).

## Testing

All tests run locally with **zero API tokens** (peer CLIs and `yt-dlp` are mocked):

```bash
cd mcp-party
npm test
```

## License

MIT — see [LICENSE](LICENSE).
