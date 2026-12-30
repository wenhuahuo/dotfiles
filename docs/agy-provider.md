# Antigravity (`agy`) Model Provider (`extensions/agy-provider.ts`)

Registers an `agy` model provider for [Pi](https://pi.dev) backed by the official, already-authenticated Antigravity CLI (`agy`).

Instead of extracting OAuth tokens or calling private Google endpoints, it runs a persistent headless `agy` process (`agy --input-format stream-json --output-format stream-json`). `agy` executes its own tools (shell, file edits, web search, browser, MCP) inside its own agent loop and returns the final response to Pi. Because the provider returns plain assistant text with no Pi tool calls, it composes naturally with subagent extensions (such as `@gotgenes/pi-subagents`) via the `model` parameter.

## Requirements

- Official `agy` CLI installed and signed in (`agy -p "hi"` works in your terminal).
- No additional npm runtime dependencies (`@earendil-works/pi-ai` and `pi-coding-agent` are provided by Pi).

## Models and thinking levels

Pi model IDs map to bare `agy` model families, with thinking level passed through `agy --effort`:

| Model ID | Thinking levels (`--effort`) |
|---|---|
| `agy/gemini-4-neon` | `low`, `medium`, `high`, `xhigh` |
| `agy/gemini-4-carbon` | `low`, `medium`, `high`, `xhigh` |
| `agy/gemini-helium` | `low`, `medium`, `high`, `xhigh` |
| `agy/gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` |
| `agy/gemini-pro-orchestrator` | No `--effort` support in `agy` (`reasoning: false`) |
| `agy/gemini-pro-orchestrator-neon` | No `--effort` support in `agy` (`reasoning: false`) |

The model catalog refreshes from `agy models` (grouped into bare families) when Pi refreshes models. Override discovery with `AGY_MODELS` (comma-separated model IDs) if needed.

## Usage

### Main session

Pick `agy/gemini-4-neon` with `/model`, then switch thinking level normally (Shift+Tab). Or from the CLI:

```sh
pi --model agy/gemini-4-neon:high "Explain this repository"
```

When used as your main session model, `agy` runs its own tools on disk; Pi acts as the chat UI and session manager (Pi's diff preview and tool cards do not drive agy's edits).

### Subagents

No custom agent markdown files are required. Use your subagent extension's built-in agent types and pass `model` (plus optional `thinking`):

```ts
subagent({ subagent_type: "general-purpose", model: "agy/gemini-4-neon", thinking: "high", prompt: "Implement X and run tests" })
subagent({ subagent_type: "Explore", model: "agy/gemini-4-carbon", thinking: "low", prompt: "Find all auth entry points" })
subagent({ subagent_type: "Plan", model: "agy/gemini-4-neon", thinking: "xhigh", prompt: "Design the migration plan" })
```

Parallel, background, `steer_subagent`, `resume`, and worktree features provided by the subagent extension work out of the box. You can also have an existing non-Gemini orchestrator model dispatch Gemini subagents and review their reports.

## Recommended `subagents.json`

`@gotgenes/pi-subagents` can strip the parent Pi harness prompt before passing system text into another harness. Copy `subagents.json` from this repo into `~/.pi/agent/subagents.json` (merging with existing settings):

```json
{
  "promptInheritance": {
    "agy": "portable"
  }
}
```

With this set, project context (`<project_context>`) and the subagent role instructions are forwarded to `agy` without Pi's full tool/preamble text. The provider also parses `<agent_instructions>` (`append` mode) and `<active_agent ...>` (`replace` mode) sections.

## Session continuity and resilience

- **Warm reuse:** Multiple turns of one Pi session reuse the same live `agy` stdin/stdout process. Follow-up turns send only the new user messages.
- **Resume after restart / idle / abort:** The `agy` `conversation_id` is stored in `<agentDir>/agy-bridge-sessions.json` (respects `PI_CODING_AGENT_DIR`). After 10 minutes idle, an abort, or a Pi restart, the next turn resumes the conversation via `--conversation <id>`.
- **Effort switch mid-session:** Changing thinking level restarts the underlying `agy` process with the new `--effort` while keeping `--conversation` continuity.
- **Transient network retries:** `loadCodeAssist` eligibility failures (`EOF` / `TLS handshake timeout`), connection resets, and 429/5xx errors trigger up to 4 attempts with exponential backoff and a fresh `agy` process on the same conversation ID. Retries never run once partial text has streamed or after user abort.
- **Abort propagation:** Aborting in Pi (`Esc`) terminates the `agy` process tree (`taskkill /T /F` on Windows, SIGTERM elsewhere).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `AGY_BIN` | `agy` | Path to the agy executable |
| `AGY_SKIP_PERMISSIONS` | enabled | Set to `0` to omit `--dangerously-skip-permissions` (headless agy cannot prompt interactively and auto-denies permission requests, often aborting the turn with empty output) |
| `AGY_MODELS` | unset | Comma-separated model IDs to bypass `agy models` discovery |

## Notes and caveats

- **Permissions and tool governance:** Tool calls happen inside `agy`, not inside Pi's tool permission system. Use git worktrees or isolated environments for parallel write tasks if you need stronger isolation.
- **Quota and vendor policy:** This extension runs only the official `agy` binary and never touches OAuth tokens or private `cloudcode` APIs, and it does not use `--agent` (which Google once billed at a higher quota weight). Vendor terms and quota policies for third-party harnesses can still change; monitor `agy` quota (`agy usage`) and Google's policy updates. Unofficial project; not affiliated with Google.
