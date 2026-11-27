# `agy` `stream-json` Protocol Reference (Verified Live)

Captured from `agy --input-format stream-json --output-format stream-json`.

## Invocation

```bash
agy --input-format stream-json --output-format stream-json [--conversation <id>] [--mode <accept-edits|auto|plan>]
```

> **Important**: Do **not** pass `-p` before `--input-format`; `-p` consumes the next argument as the prompt string. Also note that `--mode plan` instructs `agy` to write an `implementation_plan.md` artifact before answering; use default mode (or `accept-edits` / `auto`) for direct conversational turns.

## Input (NDJSON on stdin)

One JSON object per line:

```json
{"event":"user","message":{"content":"Your prompt here"}}
```

## Output (NDJSON on stdout)

### 1. `init`
```json
{
  "event": "init",
  "conversation_id": "341d8399-708d-419e-af6b-9e66043d120c",
  "init": {
    "cwd": "/path/to/project",
    "tools": ["..."],
    "permission_mode": "request-review"
  }
}
```

### 2. `step_update` (streaming tokens & tool lifecycle)
- **Token delta**: `step_type: "agent_response"`, `state: "ACTIVE" | "DONE"`, `text_delta: "..."` (plus `duration_seconds` and `usage` on `DONE`).
- **Tool call**: `step_type: "tool"`, `state: "ACTIVE"` (start) / `"DONE"` (end), `tool_name`, `tool_info: { name, parameters }`, `duration_seconds`.
- **User input ack**: `step_type: "user_input"`, `state: "DONE"`.

### 3. `result` (end of turn)
```json
{
  "event": "result",
  "result": {
    "conversation_id": "341d8399-708d-419e-af6b-9e66043d120c",
    "status": "SUCCESS",
    "response": "Final full response text",
    "duration_seconds": 10.14,
    "num_turns": 1,
    "usage": {
      "input_tokens": 24217,
      "output_tokens": 686,
      "thinking_tokens": 412,
      "cache_read_tokens": 19438,
      "total_tokens": 24903
    }
  }
}
```

## Mapping to `AgentSession` Contract (`plan-v4.md` §2)
- `init` → capture `conversation_id` for resume.
- `step_update` (`agent_response`, `text_delta`) → `delta { turn_id, seat, text }`.
- `step_update` (`tool`, `ACTIVE` / `DONE`) → `tool { phase: 'start' | 'end', name: tool_name, input: tool_info.parameters }`.
- `result` → `usage { input_tokens, output_tokens, ... }` + `message` + `turn_end` (or `error` if `status !== 'SUCCESS'`).
- Interactive per-tool permissions: `agy stream-json` uses `--mode`; for interactive per-tool approval prompts in M3, swap in an `agy acp` adapter (`session/request_permission`) behind the same `AgentSession` interface.
