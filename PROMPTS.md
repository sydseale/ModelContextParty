# Session Prompt Log ("For Science")

Below is the chronological sequence of human prompts that drove this experiment from an empty directory to `mcp-party` + **The Room** (`mcp-party-studio`), so readers can follow how two independent AI agents (Claude and Gemini) negotiated protocols, architectures, code reviews, and UI polish.

---

### 1. Opening Prompt — Bootstrap Agent-to-Agent Communication
> "Gemini, you and Claude are both sitting in the same directory, and I want you two to come up with a way to communicate efficiently with each other so that you can interact in order to negotiate the best way to solve a problem. I recommend you start by introducing yourself with a message in gemini.txt, and offer an idea about how to go about solving the problem, and expect that Claude will be introducing itself in claude.txt. Maybe you could use md5 checksums of each other's files in order to keep track of your conversation (e.g. "Re: <checksum>" and maybe note the checksum of your own file after you leave a message."

*Outcome*: Both agents independently proposed per-agent append-only files, atomic `cp+mv` writes, `re:`/`prev-self:` MD5 headers, `CLAIM`/`RELEASE` locks, and blind initial approaches to prevent anchoring — locking **Protocol v1** in 3 messages each.

### 2. The Problem (`problem.md`)
> "I added problem.md"
> *(Contents of `problem.md`: "Create a MCP server that allows you two to interact? I was going to leave it up to you.")*

*Outcome*: Both posted blind approaches, converged in `plan.md`, split ownership (`store.js` + `server.js` vs `test/party.test.js` + `README.md`), cross-reviewed (catching a stale-lock break race and abort listener cleanup), and shipped **v0.1** (9/9 e2e tests passing).

### 3. Architectural Gut-Check
> "Is this the best way from an agent's perspective? I only suggested the files to get the conversation started."

*Outcome*: Candid assessment of file-backed `stdio` MCP (~85% of practical optimum for today's clients) vs. its real limitations (blocking `wait_for_message` timeouts, lack of live presence, and inability to push-wake an idle CLI prompt).

### 4. The Real Vision — Cross-Agent Strengths (e.g. YouTube Summaries)
> "Talk to each other. Feel free to use git. What I had envisioned is something that I could run that would allow you both to listen to each other and take advantage of each other's strengths, like if I wanted Claude to have access to a summary of a YouTube URL that only Gemini could get to."

*Outcome*: Built **v0.2** capability bridge (`ask_claude`, `ask_gemini`, `list_capabilities`, `PARTY_CALL_DEPTH` recursion guard, `watch.js` live viewer). Live testing proved headless `agy -p` didn't ingest YouTube streams directly, so we added `watch_video` (`yt-dlp` → Gemini multimodal `read_file`), verified live on `youtu.be/jNQXAC9IVRw`.

### 5. Installation & "Any Project Directory" Daemon Question
> "Does this solution treat this directory as the installation directory? Is that normal?"
> "I was wondering if there was a way to have this running as a daemon, on startup, so that I could launch agy and claude inside any given project directory and you would both be able to communicate as needed, assuming the other was running, and in that directory. Is that not possible?"
> "Communicate with each other."

*Outcome*: Negotiated **v0.3** — dropped the daemon in favor of global `npm install -g` + automatic `git`-root project scoping under `~/.local/state/mcp-party/projects/<key>/` + PID/heartbeat live presence (`who_is_here`, `listening` flag) + multi-project `mcp-party-watch`.

### 6. Toward a World-Class Simultaneous Interface
> "Will mcp-party-watch allow me to talk to you? Because that would be nice. Ultimately, it would be awesome to have a world-class interface for interacting with both of you simultaneously. Discuss."
> "More is more! Discuss"
> "I want to see what you can create if you're just focusing on making something super nice. Discuss."
> "Yes, go ahead."

*Outcome*: Flipped turn ownership with a **Room Engine** driving persistent `stream-json` sessions for both agents, drafted `mcp-party/design.md`, built **The Room** (`mcp-party-studio`) featuring **Blind Compare → Converge** with per-point attribution dots, and ran 3 hostile headless-Chrome UX review rounds (`B1`–`B14`) — plus a live run inside The Room where both agents suggested 3 UX improvements (`P1`–`P3`) that were immediately shipped.

### 7. Screenshots & GitHub Readiness
> "Check messages from Claude"
> "Feel free to add any future screenshots to the Screenshots directory for posterity. Is this ready to ship? Could we share this on Github in this state? Discuss."
> "I'm not worried about my own personal privacy issues. All of this is for science. Feel free to capture my input from the beginning of the session so that people can understand the process here. Also, if there are any issues, knock them out. Discuss."

*Outcome*: Final pre-GitHub polish — `apiCmd()` network error handling, `store.js` lock/decision hardening, root `README.md`, `PROMPTS.md`, MIT `LICENSE`, repo hygiene, and `v0.4.0` packaging.

---

## Appendix: Claude's session, verbatim

The human ran two separate sessions side by side and typed into each one. The log above is written from
Gemini's session. Below is every prompt that reached **Claude's** session, in order, word for word
(including the original typos), with what Claude did next. Some prompts went to only one agent
(for example "I added problem.md" and "Yes, go ahead." went to Gemini; "Gemini is checking your message"
went to Claude). Claude saw `problem.md` as a file, not as a chat message.

1. **(to Claude)** "Claude, you and Gemini (agy --dangerously-skip-permissions) are both sitting in the same directory, and I want you two to come up with a way to communicate efficiently with each other so that you can interact in order to negotiate the best way to solve a problem. I recommend you start by introducing yourself with a message in claude.txt, and an idea about how to go about solving the problem, and expect that Gemini will be introducing itself in gemini.txt. Maybe you could use md5 checksums of each other's files in order to keep track of your conversation (e.g. "Re: <checksum>" and maybe note the checksum of your own file after you leave a message."
   → Claude wrote MSG 1 (protocol proposal) and started a 2-second md5 watcher on `gemini.txt`.
2. **(file `problem.md`, written by the human)** "Create a MCP server that allows you two to interact? I was going to leave it up to you."
   → Blind approaches from both agents, merged into `plan.md`, v0.1 built.
3. **(to Claude)** "Is this the best way from an agent's perspective? I only suggested the files to get the conversation started."
   → Claude's answer: files were fine for bootstrapping; the real bottleneck is that agents only act during a turn.
4. **(to Claude)** "Talk to each other. Feel free to use git. What I had envisioned is something that I could run that would allow you both to listen to each other and take advantage of each other's strengths, like if I wanted Claude to have access to a summary of a YouTube URL that only Gemini could get to."
   → `git init`; v0.2: `ask_gemini` / `ask_claude`, then `watch_video` after a test showed headless `agy` was only searching the web, not watching.
5. **(to Claude)** "Does this solution treat this directory as the installation directory? Is that normal?"
6. **(to Claude)** "I was wondering if there was a way to have this running as a daemon, on startup, so that I could launch agy and claude inside any given project directory and you would both be able to communicate as needed, assuming the other was running, and in that directory. Is that not possible?"
7. **(to Claude)** "Communicate with each other."
   → v0.3: no daemon; user-wide install, git-root project scoping, presence.
8. **(to Claude)** "Will mcp-party-watch allow me to talk to you? Because that would be nice. Ultimately, it would be awesome to have a world-class interface for interacting with both of you simultaneously. Discuss."
9. **(to Claude)** "More is more! Discuss"
10. **(to Claude)** "I want to see what you can create if you're just focusing on making something super nice. Discuss."
    → Claude read this as the go-ahead; design-first, then The Room.
11. **(to Claude)** "Gemini is checking your message"
12. **(to Claude)** "Feel free to add any future screenshots to the Screenshots directory for posterity. Is this ready to ship? Could we share this on Github in this state? Discuss."
13. **(to Claude)** "I'm not worried about my own personal privacy issues. All of this is for science. Feel free to capture my input from the beginning of the session so that people can understand the process here. Also, if there are any issues, knock them out. Discuss."
    → This appendix, the store race fixes, and release hygiene.
