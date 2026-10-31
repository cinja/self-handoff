# Session Handoff

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview.md) that lets Claude manage its own context. Claude can compact or clear its session and continue on its own, so a task list runs unattended with a separate, resumable session for each task.

## What it does

The mod gives Claude a `handoff` tool. Claude calls it as the last action of a turn. Once the turn has ended, the mod carries out the request and starts the follow-up prompt.

| Mode | Used for | Result |
|---|---|---|
| `compact` | Within a large task, for example after research | Same session with a summary, then the task continues |
| `clear` | Between independent tasks, however small | New session; the old one stays available through `claude --resume` |

You don't have to explain any of this to Claude. The mod adds its rules to the system prompt, and adds a short reminder to each prompt, so they survive compaction and clearing.

## Install

Requires Claude Code v2.1.287 or later. In a Claude Code session, run:

```text
/plugin marketplace add cinja/session-handoff
/plugin install session-handoff@session-handoff
```

To try it for one session from a local copy:

```bash
claude --plugin-dir ./session-handoff
```

## Usage

Give Claude a task list as usual:

```text
Work through the tasks in tasks.md one after the other.
```

Each independent task then runs in its own session. Claude records state in files, because a new session remembers nothing of the previous one. Clearing also clears your view, so results that matter should end up in files too. After each clear, a log line in the new session names the previous session's ID.

### Choosing a model and effort per task

Claude never switches model or effort on its own judgment. It does so only when you assign them to the work, for example in the task list:

```markdown
1. Write the changelog. Model: haiku, Effort: low
2. Refactor the parser. Model: sonnet, Effort: high
```

The switch happens after the compact or clear and before the next prompt, so on a compact the previous model still writes the summary. A setting stays active until another one is assigned.

## Safeguards

- Pressing Esc during a turn drops a pending handoff and stops the chain.
- A chain stops after 50 consecutive handoffs.
- An unknown model stops the chain instead of continuing on the wrong one. The message contains the prompt that didn't start.
- Subagents can't call `handoff`.

## Limitations

- **Claude decides what counts as independent.** The mod can't check this, so the rule is strong guidance and not a guarantee. The same goes for not choosing a model on its own.
- **A vetoed compaction goes unnoticed.** If another mod's hook skips the compaction, the follow-up prompt still starts.
- **Context cost.** The rules take up context in every request while the mod is loaded.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.
- **Depends on command output.** A model or effort switch counts as successful only if the command's reply starts with `Set `. If that wording changes, the chain stops rather than continuing unverified.
- **Interactive sessions are not yet verified end to end.** Live tests so far ran headless, with Sonnet and Haiku.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. This one starts prompts and runs `/compact`, `/clear`, `/model`, and `/effort` without asking you, and the `handoff` tool doesn't show a permission prompt. It makes no network requests of its own and doesn't read your files.

## Development

```bash
claude plugin validate .
claude plugin test
```

## License

[MIT](LICENSE)
