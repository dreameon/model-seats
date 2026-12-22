# model-seats

A Claude Code plugin that runs models as subagent seats and shows them in a side pane. A model seat is a run of this plugin's `skills/seat/scripts/seat-run.mjs`. The pane lists each seat with its task, provider, model, effort, read-only or write, agent, elapsed time, status, and the latest line of its log.

The pane also lists Claude Code `Agent` subagents, read from Claude Code's agent list. It shows their model, effort, type, progress, and status.

The pane opens by itself when a seat starts. It keeps up to 20 rows by dropping the oldest finished rows. Running rows stay visible even when there are more than 20.

While seats run, each row shows a yellow dot, the elapsed time, the model, and the latest progress line.

![Seats pane with a Haiku Explore subagent and a Codex seat running](docs/images/pane-running.png)

A finished row shows its outcome: a green check for completed, a red cross for failed.

![Seats pane with two completed rows and one failed Codex seat](docs/images/pane-finished.png)

## Install

At the prompt of a terminal session:

```
/plugin marketplace add FlatPaper/model-seats
/plugin install model-seats@model-seats
```

Pick an installation scope when prompted.

From a shell:

```
claude plugin marketplace add FlatPaper/model-seats
claude plugin install model-seats@model-seats
```

## Use

- `/model-seats` opens the pane.
- `/model-seats clear` drops finished seats from the list.

Cleared or dropped Agent rows stay hidden while finished. An Agent that resumes under the same id returns to the pane. Agent elapsed time uses its recorded start time. The pane polls every 1.5 seconds and refreshes elapsed time while rows are running. Unchanged idle polls do not redraw the pane.

An Agent that leaves Claude Code's agent list without a reported outcome shows as `ended`, with a gray circle.

The pane reads a seat from any Bash call whose command runs `seat-run.mjs <provider> <cwd> <model> <effort> <prompt-file>`. The pane follows the seat's log at `<prompt-file without its extension>.seat.log`. The seat ends when the log contains `[seat] end status=<completed|failed> exit=<code>` or the background task's notification arrives.

```text
[seat] start provider=<id> model=<model> effort=<effort> mode=<read-only|write>
[seat] served gpt-6.2-sol=5 gpt-6.3-astra=1
[seat] end status=<completed|failed> exit=<code>
```

The optional `served` line appears when Ramp Router logs identify the models that served the Codex seat. The pane lists those models next to the outcome, the most-used first, and marks a lookup that ran out of time as partial.

The same Bash command can write the brief with a heredoc before starting the seat.

Read the [seat skill](skills/seat/SKILL.md) before starting a seat. The runner needs Node.js. Its `codex` provider needs the installed, authenticated `openai-codex` companion plugin. The provider discovers the newest companion under `~/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs`.

```sh
"<this skill's base directory>/scripts/seat-run.mjs" codex /path/to/repo default high /path/to/brief.md read-only --agent /path/to/agent.md
```

Replace `<this skill's base directory>` with the path Claude Code prints when the seat skill loads. Omit `read-only` to allow workspace writes. Omit `--agent` to send the brief alone. The caller's brief carries any worker preamble. `--agent` takes a Markdown file path, strips its YAML frontmatter, and prepends its body to the brief. Placeholders `${CLAUDE_PLUGIN_ROOT}` in that body resolve to the nearest ancestor directory of the agent file that contains `.claude-plugin/plugin.json`. If no such directory exists, the runner exits 2 and names the agent path. The brief stays verbatim.

[`models.md`](models.md) is an optional routing preset with six `role: value` lines in the format of `~/.claude/flatpaper-stack/models.md`. flatpaper-stack's setup offers these lines when model-seats is installed. The roles cover reviews, arena runners and judges, and interrogate reviewers. Installing the plugin does not change routing automatically.

## Codex plugin watch

The startup hook runs only if your `openai-codex` marketplace uses `FlatPaper/codex-plugin-cc`. It warns if the installed Codex plugin loses the `max` and `ultra` effort patch. It checks `openai/codex-plugin-cc` for new commits at startup. After a successful check, it waits six hours before checking again.

To reapply the patch on macOS, run the command shown in the warning. You can also run `./hooks/codex-plugin-patch-effort.sh` from the installed model-seats plugin directory.

## Develop

```
claude --plugin-dir .
claude plugin validate .
claude plugin test .
npm install
node --test tests/*.test.mjs
npx -y -p typescript tsc --noEmit -p .
for script in skills/seat/scripts/*.sh hooks/*.sh; do bash -n "$script" || exit; done
npm run lint
```

The runner owns shared prompt preparation and lifecycle logging. `skills/seat/scripts/providers/index.mjs` registers providers. Each provider module returns a command, arguments, and a final-answer decoder. The pane reads provider names from commands and does not import the registry. Codex is the only provider in this release.

The plugin uses Claude Code's plugin API, which is in early access and can change between releases.
