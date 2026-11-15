# Session Handoff

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview.md) that lets Claude manage its own context. Claude can compact or clear its session and continue on its own, so a task list runs unattended with a separate, resumable session for each task.

## What it does

The mod gives Claude a `session-handoff` tool. Claude calls it as the last action of a turn. Once the turn has ended, the mod carries out the request and starts the follow-up prompt.

| Mode | Used for | Result |
|---|---|---|
| `clear` | The default: the follow-up prompt carries all the next session needs | New session with the title Claude gave it; the old one stays available through `claude --resume` |
| `compact` | Only when that doesn't fit into the follow-up prompt, such as long instructions that exist only in the conversation | Same session with a summary, then the work continues |

The mod adds no rules to the system prompt. The tool's description says when to use which mode and what goes into the follow-up prompt: the current state including the findings that still matter, the next step and the instructions that still apply, without history, without what every session loads anyway (CLAUDE.md files, memory, system prompt) and without Claude's own working methods. Context reports and thresholds (below) tell Claude when it's time.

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

Each handoff normally starts a new session, also within one large task. A new session remembers nothing of the previous one, so Claude passes the current state including the findings that still matter, the next step and the instructions that still apply in the handoff's follow-up prompt, without the history. The mod puts a line in front of the follow-up prompt saying that Claude wrote it, not you, and that loaded instructions such as CLAUDE.md take precedence, so the new session does not take it for your own words. Clearing also clears your view, so results that matter should end up in files too. After each clear, a log line in the new session names the previous session's ID. Claude names each new session with a short title, which the mod sets with `/rename`, so the sessions of a chain can be told apart in the session history.

### Context reports

The mod tells Claude how full the context window is: from an offset on, once per interval, for example at 20 %, 25 %, 30 %. The note goes after a tool result or with a prompt, and only Claude sees it. After a compact or clear the fill drops and the reports start over.

Two thresholds go further. At the first, Claude is advised once to plan a handoff. At the second, Claude is told once to stop the task and hand off now. Both notes travel like the reports, after a tool result or with a prompt, and nothing is interrupted. Each fires once and rearms when the fill drops below it.

Both thresholds wait until the context holds a minimum number of tokens, so a small context window isn't handed off early. If the fill is already past the second threshold by then, the mod skips the advice and tells Claude to hand off right away.

### Settings

Run `/session-handoff-settings` to open a pane with these values. They are kept between sessions.

| Setting | Default | Meaning |
|---|---|---|
| Offset | 20 % | Fill from which Claude gets context reports |
| Interval | 5 points | Distance between two reports |
| Recommend handoff at | 20 % | Fill at which Claude is advised once to plan a handoff; -1 turns it off |
| Force handoff at | 40 % | Fill at which Claude is told once to hand off now; -1 turns it off |
| Minimum tokens | 160000 | Tokens the context must hold before either threshold applies; -1 turns it off |
| Max handoffs | -1 | Consecutive handoffs before the chain stops; -1 means no limit |

### Statistics

Run `/session-handoff-stats` to open a pane with statistics, as totals over all sessions and for the current or last chain:

- handoffs by mode, and chains stopped by Esc, by the handoff limit or by an error
- the cause: Claude on its own, after the recommendation, or after the instruction to hand off
- the context fill in percent and tokens at the handoff call: average, minimum and maximum
- the delay after the first threshold note: tokens and tool calls until the handoff

The totals are kept between sessions; the chain's stats last until Claude Code exits. Press the reset button twice to clear both.

## Safeguards

- Pressing Esc during a turn drops a pending handoff and stops the chain.
- A chain has no limit by default, so only Esc stops it. Set a maximum of consecutive handoffs in `/session-handoff-settings`.
- If the follow-up prompt can't start or the handoff limit is reached, the chain stops. The message contains the prompt that didn't start.
- Subagents can't call `session-handoff`.

## Measured savings

One chain so far, so this is a starting point, not an average. A refactoring in a Rust project ran with Opus 5.5 as three sessions joined by two clear handoffs, with 324 API calls in total. The sessions ended at 251k, 217k and 215k tokens of context; each new one started at about 21k.

| | Input tokens |
|---|---|
| Actual, with handoffs | 49.0 M (1.1 M of it re-reading files after a clear) |
| One continuous session, worst case for the mod | 97.4 M |
| Saving | 50 % |

The estimate assumes the continuous session takes the same steps, without the 23 calls the new sessions spent re-reading files and with those files already in its context. It would have peaked at 542k tokens, below the auto-compact point. Every re-read counts as wasted, although some files were new to the chain, so the real saving is likely higher. Output and cache writes stay the same, and the saving lies in cache reads, so the cost saving is lower, roughly 40 % at usual Opus price ratios.

Compared with clearing by hand at the same points, the mod saves no tokens; it saves stepping in. Runs that stay below the minimum tokens never hand off and save nothing. Long runs gain more, but the auto-compact point caps the continuous session, so the saving levels off at roughly 70 %.

The handoff may also be better than an auto-compact summary, but this has not been measured yet. Auto-compact runs at a fixed fill, often in the middle of a step, and its summary looks back over the conversation without knowing what comes next. Claude hands off at the end of a turn it chooses, and the follow-up prompt looks ahead: the current state, the findings that still matter, the next step and the instructions that still apply. In compact mode, Claude also tells the summary what it must keep. In return, whatever the follow-up prompt leaves out is gone after a clear. In the chain above, both new sessions went on with edits after 13 and 10 calls of re-reading. Comparing the two needs the same task run twice, once with the mod and once with an early auto-compact point such as `/autocompact 250k`.

## Limitations

- **Guidance is advisory.** The mod adds no rules to the system prompt. Claude decides from the tool description, the context reports and the two threshold notes when to hand off and in which mode.
- **A vetoed compaction goes unnoticed.** If another mod's hook skips the compaction, the follow-up prompt still starts.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.
- **Forcing is not a guarantee.** Claude is told to hand off, but nothing makes it; the instruction comes only once per crossing.
- **Context reports lag one response.** The fill is the one the last model response was answered over, so a report can come a step late. Subagents get none.
- **A failed rename goes on untitled.** If `/rename` fails, the mod logs it and starts the follow-up prompt anyway.
- **Partly verified live.** Clear handoffs ran end to end in VS Code with Opus, and headless with Sonnet and Haiku. The force threshold and compact handoffs have not yet run in an interactive session.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. This one starts prompts and runs `/compact`, `/clear` and `/rename` without asking you, and the `session-handoff` tool doesn't show a permission prompt. It makes no network requests of its own and doesn't read your files. It keeps its settings and statistics in its plugin store as two entries of fixed size, which handoffs update in place and never add to.

## Development

```bash
claude plugin validate .
claude plugin test
```

## License

[MIT](LICENSE)
