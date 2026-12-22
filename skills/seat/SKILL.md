---
name: seat
description: Read before running a model as a subagent seat, choosing a Codex model, or giving a Codex seat browser access.
---

# Run a model seat

The pane also lists Claude Code `Agent` subagents, read from Claude Code's agent list. It shows their model, effort, type, progress, and status.

## Runner contract

The `model-seats:seat` skill runs providers through Node.js. The available provider is `codex`.

```sh
"<this skill's base directory>/scripts/seat-run.mjs" <provider> <cwd> <model|default> <effort> <prompt-file> [read-only] [--agent <path>]
```

Replace `<this skill's base directory>` with the path Claude Code prints as `Base directory for this skill` when this skill loads.

- `<provider>` selects the provider. Unknown providers and invalid arguments exit 2. Usage lists the available providers.
- `<cwd>` is the seat's working directory. A writing seat beside other writers needs its own worktree.
- `<model>` selects a model. `default` uses the provider's default model.
- `<effort>` passes the requested reasoning effort to the provider.
- `<prompt-file>` contains the brief. The caller's brief carries any worker preamble. The runner adds no `worker.md` instruction.
- `read-only` requests read-only mode. Omit it to allow workspace writes.
- `--agent <path>` prepends a Markdown agent definition after stripping its YAML frontmatter. A line containing `---` separates the agent body and brief.

`read-only` and `--agent <path>` can appear in either order after the five required arguments. Brief and agent paths resolve against the caller's directory, not `<cwd>`. The calling plugin decides the mode and agent file.

The runner replaces the plugin-root placeholder in the agent body, the name `CLAUDE_PLUGIN_ROOT` wrapped in a dollar sign and curly braces. It uses the nearest ancestor of the agent file that contains `.claude-plugin/plugin.json`. If no such directory exists, the runner exits 2 and names the agent path. The brief remains verbatim.

The runner writes a combined prompt beside the brief. For `brief.md`, the output is `brief.prompt.md`, or `brief.reviewer.prompt.md` with `reviewer.md`. Each rerun overwrites the combined prompt. Use a separate brief path for each concurrent seat.

Start the runner with Bash `run_in_background: true` and the description `<Provider>: <task>`, such as `Codex: review the diff`. Send one background command per seat. End your turn and read the output file when the completion notification arrives. Stdout contains only the provider's final answer. Stdin is closed.

The runner prints `seat progress log: <path>` on stderr. The log path is `<prompt-file without its extension>.seat.log`, including with `--agent`. The runner appends provider stderr to this log. Each run adds these lifecycle lines:

```text
[seat] start provider=<id> model=<model> effort=<effort> mode=<read-only|write>
[seat] served gpt-6.2-sol=5 gpt-6.3-astra=1
[seat] end status=<completed|failed> exit=<code>
```

The optional `served` line appears when Ramp Router logs identify the models that served the Codex seat. A trailing `partial` means the lookup hit its time or pass limit before the request list settled.

The runner returns the child's exit code. When the child exits 0 with no answer, the runner logs `[seat] empty answer; retrying once` and runs it again. A second empty answer exits 3, logs `reason=empty-answer` on the end marker, and prints an error. Treat exit 3 like a failed spawn and fall back per the caller's rules. The pane reads the end marker or the background task's notification. Call `TaskStop` on the background command to stop the seat.

## Codex provider

Use an installed, authenticated `openai-codex` companion plugin. The provider selects the newest companion under `~/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs` with numeric version ordering.

```sh
"<this skill's base directory>/scripts/seat-run.mjs" codex /path/to/repo default high /path/to/brief.md read-only --agent /path/to/agent.md
```

The provider calls `node <companion> task --cwd <cwd> --effort <effort> --prompt-file <combined-prompt>`. A named model adds `--model <model>`. Write mode adds `--write`.

### Model and effort

The plugin root's `models.md` provides six optional `role: value` lines. flatpaper-stack's setup offers these lines when model-seats is installed. Installing the plugin does not change routing automatically.

A `codex/<model>` routing value passes `<model>` to the runner. `codex/default` passes `default`, which uses Codex's default model.

For `codex/matched`, use the Codex model at the parent's tier:

| Parent tier | Codex model |
|---|---|
| Fable | `gpt-6-astra` |
| Opus | `gpt-6.1-sol` |
| Sonnet | `gpt-6.1-terra` |
| Haiku | `gpt-6-luna` |

If the matched model is unavailable, use `codex/default`.

Always pass the routing role's effort, or `medium` when the role omits effort. If the log reports `Unsupported reasoning effort`, rerun at the companion's highest accepted effort and report the change. The stock companion accepts up to `xhigh`.

A Codex seat runs as a background Bash command. Claude Agent options, including `subagent_type`, `model`, `effort`, and `isolation`, do not configure it. Codex seats do not have Claude subagent MCP tools, `SendMessage`, or their own Claude wake-ups. Use an available Claude seat when the task requires those capabilities.

### Codex sandbox

The runner passes `--write` unless you add `read-only`. On macOS, the read-only sandbox refuses git and temporary file writes. For a reviewer that needs those operations, use write mode with a throwaway detached worktree at the reviewed head as `<cwd>`.

Write mode still refuses localhost servers and the network unless `~/.codex/config.toml` sets `network_access = true` under `[sandbox_workspace_write]`. Claude Code's sandbox also limits outbound hosts to its allowlist. Without that setting, use a Claude reviewer for checks that need the network or localhost. If the user required Codex, report the blocked checks and leave the review pending. Never run Codex with full access.

### Browser for a Codex seat

On macOS, the Codex sandbox refuses to launch Chromium. The browser helper refuses `start` inside a Codex sandbox because launch attempts can crash Chrome and raise a macOS crash dialog.

Start Chrome from the calling session:

```sh
"<this skill's base directory>/scripts/browser-for-seat.sh" start <dir>
```

Put the printed `port=<number>` and the page server's URL in the seat's brief. Tell the seat to connect with Node's built-in WebSocket or a CDP client and never launch a browser. The seat needs `network_access = true`. Without it, use a Claude reviewer for browser checks.

After the seat reports, close Chrome through DevTools:

```sh
"<this skill's base directory>/scripts/browser-for-seat.sh" stop <dir>
```

`start` refuses a profile locked by another Chrome. `stop` keeps the directory when it cannot confirm Chrome has stopped. Set `CHROME` to an executable path if automatic Chrome discovery fails.
