# pi-config — Personal Pi Coding Agent Configuration

[![pi-package](https://img.shields.io/badge/pi-package-blue)](https://github.com/earendil-works/pi)

My personal [Pi coding agent](https://pi.dev) setup, designed to work consistently across **macOS and Windows**.

- **Self-developed extensions, prompt templates, and themes** live in this repo as a standard Pi package.
- **Third-party extensions** are not vendored here — they are referenced in [`settings.example.json`](settings.example.json) and listed below, and Pi installs them from npm automatically.

## Repository layout

```text
.
├── package.json              # Pi package manifest (extensions/, prompts/, themes/ auto-discovered)
├── extensions/
│   ├── agy-provider.ts       # Google Antigravity (agy) model provider — self-hosted code
│   ├── pi-notify-sound.ts     # Cross-platform sound notifications — self-hosted code
│   └── retry.ts              # /retry command: clean retry after network errors — self-hosted code
├── prompts/
│   ├── analysis.md           # /analysis — fact-driven, concise analysis
│   └── dev.md                # /dev — minimal-change development workflow
├── themes/                   # Custom theme .json files (synced from other devices)
├── settings.example.json     # Example ~/.pi/agent/settings.json (package declarations)
├── subagents.json            # Example ~/.pi/agent/subagents.json (promptInheritance for agy)
├── models.example.json       # Sanitized ~/.pi/agent/models.json (uses env vars, no secrets)
└── docs/
    └── agy-provider.md       # Detailed Antigravity provider documentation
```

## Quick start (macOS & Windows)

### 1. Install this repository as a Pi package

```bash
pi install git:github.com/wenhuahuo/dotfiles
```

This installs and auto-loads everything in `extensions/`, `prompts/`, and `themes/` on both platforms. Pi handles package updates with:

```bash
pi update git:github.com/wenhuahuo/dotfiles
```

> **Note for machines that previously copied files manually:** if `~/.pi/agent/extensions/` still contains loose copies of `agy-provider.ts` or `retry.ts`, remove them before installing the package so the same extension is not loaded twice.

### 2. Install third-party extensions

Either merge the `"packages"` array from [`settings.example.json`](settings.example.json) into `~/.pi/agent/settings.json` (Windows: `%USERPROFILE%\.pi\agent\settings.json`) and restart Pi, or install them individually:

```bash
pi install npm:pi-ask-user
pi install npm:@ff-labs/pi-fff
pi install npm:pi-undo-redo
pi install npm:pi-compact-ui
pi install npm:@gotgenes/pi-subagents
```

### 3. Merge config templates (optional, recommended for `agy`)

- **`subagents.json`**: merge into `~/.pi/agent/subagents.json` (sets `promptInheritance: { "agy": "portable" }` so Pi's harness prompt is not injected into `agy`).
- **`models.example.json`**: reference only. It defines a custom OpenAI-compatible provider whose key is read from the `WOKEY_API_KEY` environment variable (`"$WOKEY_API_KEY"`), so **no plaintext API keys are stored in config**. Never commit a real `~/.pi/agent/models.json` containing literal `sk-...` keys (it is covered by `.gitignore`).
- **`settings.json`**: merge fields like `defaultThinkingLevel` and `theme` into your own `settings.json`; choose your default model interactively via `/model`.

## Self-developed extensions

### `agy-provider.ts` — Google Antigravity as a native Pi model / subagent

Bridges official `agy` headless stream-json sessions into Pi's model registry. Pick `agy/gemini-4-neon` in `/model`, or pass `model: "agy/gemini-4-neon"` to built-in subagent types (`general-purpose`, `Explore`, `Plan`) with Pi's native `thinking` levels (`low` / `medium` / `high` / `xhigh`).

See **[docs/agy-provider.md](docs/agy-provider.md)** for setup, thinking levels, session resume behavior, permission flags, and Antigravity vendor-policy notes.

### `retry.ts` — `/retry` clean retry after network failures

When a turn fails with a retryable network/connection error, Pi's built-in retry or manual prompting usually appends extra user messages into context. `/retry`:

- Finds retryable failed assistant messages at the end of the current branch.
- Triggers a fresh model turn while filtering out the trigger message and failed responses from the LLM context.
- Persists that omission via native `context_edit` entries after the run settles, so future turns and resumed sessions never see the failed attempts.

Just run `/retry` after a network error stops a turn.

### `pi-notify-sound.ts` — cross-platform sound notifications

Plays native alert sounds asynchronously when the agent settles (distinct sound for errors) and when `ask_user` prompts for input:

- **macOS**: `afplay` with built-in sounds (Glass for completion, Ping for error, Hero for `ask_user`).
- **Windows & WSL**: `powershell.exe` with `System.Media.SystemSounds` (Asterisk / Hand / Question), spawned with `windowsHide` so no console window flashes.
- **Linux**: `paplay` with freedesktop sound theme files.

## Prompt templates

| Template | Usage | Summary |
|---|---|---|
| `/analysis` | `/analysis <topic>` | Independent, evidence-driven analysis; checks false premises; avoids sycophancy and unnecessary alternatives. |
| `/dev` | `/dev <task>` | Minimal-necessary-change implementation; asks before uncertain decisions; keeps git commits clean. |

## Third-party extensions referenced

| Package | What it provides | Source |
|---|---|---|
| `@gotgenes/pi-subagents` | In-process `subagent` tool with `model`/`thinking` overrides, parallel/background runs, `resume`, `steer_subagent` | [npm](https://www.npmjs.com/package/@gotgenes/pi-subagents) |
| `pi-ask-user` | Interactive structured question prompts (`ask_user` tool) for clarification | [npm](https://www.npmjs.com/package/pi-ask-user) |
| `@ff-labs/pi-fff` | Fuzzy path search (`fffind`) and fast content grep (`ffgrep`) | [npm](https://www.npmjs.com/package/@ff-labs/pi-fff) |
| `pi-undo-redo` | Undo/redo support for Pi sessions | [npm](https://www.npmjs.com/package/pi-undo-redo) |
| `pi-compact-ui` | More compact TUI message/tool rendering | [npm](https://www.npmjs.com/package/pi-compact-ui) |

## Syncing prompts and themes from other devices

To add prompt templates or themes from another machine:

1. Copy `.md` prompt templates into `prompts/` and `.json` theme files into `themes/` (or `.md` skill directories into `skills/` if you add skills later).
2. Commit and push to `main`.
3. On other devices run `pi update git:github.com/wenhuahuo/dotfiles` and `/reload` (or restart Pi).

## Security hygiene

`.gitignore` explicitly blocks `auth.json`, `models.json`, `models-store.json`, `sessions/`, `agy-bridge-sessions.json` (contains conversation IDs), backups, and npm install caches. Only curated templates (`*.example.json`) and source code belong in this repository.

## License

[MITNC-1.0](LICENSE)
