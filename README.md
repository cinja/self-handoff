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

Each handoff normally starts a new session, also within one large task. A new session remembers nothing of the previous one, so Claude passes the current state including the findings that still matter, the next step and the instructions that still apply in the handoff's follow-up prompt, without the history. The mod sends the follow-up prompt as its own message, which Claude Code frames as coming from the plugin, and puts a line in front of it saying that Claude wrote it, not you, and that loaded instructions such as CLAUDE.md take precedence, so the new session does not take it for your own words. Clearing also clears your view, so results that matter should end up in files too. After each clear, a log line in the new session names the previous session's ID. Claude names each new session with a short title, which the mod sets with `/rename`, so the sessions of a chain can be told apart in the session history.

### Context reports

The mod tells Claude how full the context window is: from an offset on, once per interval, for example at 20 %, 25 %, 30 %. The note follows a tool result, and only Claude sees it. A prompt gets none, because the fill is the last response's and a prompt can't change it. After a compact or clear the fill drops and the reports start over. Each report and each threshold note also names the session's cost so far, as `/cost` totals it; a clear starts the cost over.

Two thresholds go further. At the first, Claude is advised once to plan a handoff. At the second, Claude is told once to stop the task and hand off now. Each fires once and rearms after a clear, a compaction or a resume, whether typed, automatic or the mod's own. Claude picks the moment to hand off; from the advice to the instruction only the tone sharpens. The advice names the force threshold.

Both thresholds wait until the context holds a minimum number of tokens, so a small context window isn't handed off early. If the fill is already past the second threshold by then, the mod skips the advice and tells Claude to hand off right away.

The mod sends every note with `$.session.append`. Claude Code marks it for Claude as the plugin's note, not yours, and Claude follows it as an instruction from the harness. A note reaches Claude with its next request; when the turn has already ended, it comes with your next prompt, so a long answer stays on screen until you move on. Claude Code shows none of these notes. For each threshold note the mod also appends a line such as `Session handoff recommended at 22% full.`, which shows in the transcript view (Ctrl+O) and never reaches Claude. The fill reports have no such line.

### Settings

Run `/session-handoff-settings` to open a pane with these values. They are kept between sessions.

| Setting | Default | Meaning |
|---|---|---|
| Offset | 20 % | Fill from which Claude gets context reports |
| Interval | 5 points | Distance between two reports |
| Recommend handoff at | 20 % | Fill at which Claude is advised once to plan a handoff; -1 turns it off |
| Force handoff at | 40 % | Fill at which Claude is told once to hand off now; -1 turns it off |
| Minimum tokens | 160000 | Tokens the context must hold before either threshold applies; -1 turns it off |

## Safeguards

- A handoff starts as soon as Claude calls `session-handoff`; Esc in the rest of that turn may not stop it. Esc in the follow-up turn, before the next call, stops the chain.
- A chain has no limit; Esc stops it. Each threshold note goes out once until the next clear, compact or resume, so the mod itself pushes for one handoff per clear or compact at most.
- If the follow-up prompt can't start, the chain stops. The message contains the prompt that didn't start.
- Subagents can't call `session-handoff`.

## Measured savings

One chain so far, so this is a starting point, not an average. A refactoring in a Rust project ran with Opus 5.5 and an earlier version of the mod (`453e3e3`, before session titles, statistics and the findings in the follow-up prompt) as three sessions joined by two clear handoffs, with 324 API calls in total. The sessions ended at 251k, 217k and 215k tokens of context; each new one started at about 21k.

| | Input tokens |
|---|---|
| Actual, with handoffs | 49.0 M (1.1 M of it re-reading files after a clear) |
| One continuous session, worst case for the mod | 97.4 M |
| Saving | 50 % |

The estimate assumes the continuous session takes the same steps, without the 23 calls the new sessions spent re-reading files and with those files already in its context. It would have peaked at 542k tokens, below the auto-compact point. Every re-read counts as wasted, although some files were new to the chain, so the real saving is likely higher. Output and cache writes stay the same, and the saving lies in cache reads, so the cost saving is lower, roughly 40 % at usual Opus price ratios.

Compared with clearing by hand at the same points, the mod saves no tokens; it saves stepping in. Runs that stay below the minimum tokens never hand off and save nothing. Long runs gain more, but the auto-compact point caps the continuous session, so the saving levels off at roughly 70 %.

The handoff may also be better than an auto-compact summary. Auto-compact runs at a fixed fill, often in the middle of a step, and its summary looks back over the conversation without knowing what comes next. Claude hands off at the end of a turn it chooses, and the follow-up prompt looks ahead: the current state, the findings that still matter, the next step and the instructions that still apply. In compact mode, Claude also tells the summary what it must keep. In return, whatever the follow-up prompt leaves out is gone after a clear. In the chain above, both new sessions went on with edits after 13 and 10 calls of re-reading.

### Compared with auto-compact

The same task ran three times with the mod (`c66e128`) and three times without it, headless with Haiku 5.5 and a 200k window: a Lisp interpreter in Python, built in 40 dependent tasks and checked afterwards by 134 hidden acceptance tests. With the mod, the force threshold was 45 %; without it, `CLAUDE_CODE_AUTO_COMPACT_WINDOW=125000` put auto-compact at about the same fill, 92k to 100k.

| | With the mod | Auto-compact |
|---|---|---|
| Acceptance tests passed | 134/134 in each run | 134/134 in each run |
| Handoffs or compactions | 2, 2, 2 clears | 1, 1, 3 compactions |
| API calls | 81, 53, 57 | 24, 43, 108 |
| Input tokens | 4.65 M, 2.82 M, 2.63 M (mean 3.37 M) | 1.41 M, 2.27 M, 6.07 M (mean 3.25 M) |
| Cost | 0.16 $, 0.17 $, 0.23 $ (mean 0.19 $) | 0.10 $, 0.10 $, 0.21 $ (mean 0.14 $) |

Result quality showed no difference. Token use depended more on how Haiku split the work, 24 to 108 calls for the same task, than on the handoffs. At this size neither side used fewer input tokens, and the mod cost more, because each new session writes its context to the cache again and re-reads files. The saving above needs sessions that grow far beyond the handoff point; here the work never got past about 110k of context. One auto-compact run stopped once with a task left unticked and needed a prompt to continue; the runs with the mod went through on their own, since each clear restarts with a full task prompt.

In these runs, Haiku handed off only when the force threshold told it to, never on the recommendation. A later version sent the threshold notes as a prompt of its own; in a probe with the recommendation sent that way, Haiku finished its current step and handed off twice. The notes have since moved to `$.session.append`, which has not been measured this way.

## Limitations

- **Guidance is advisory.** The mod adds no rules to the system prompt. Claude decides from the tool description, the context reports and the two threshold notes when to hand off and in which mode.
- **A vetoed compaction goes unnoticed.** If another mod's hook skips the compaction, the follow-up prompt still starts.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.
- **Forcing is not a guarantee.** Claude is told to hand off, but nothing makes it; the instruction comes only once until the next clear, compact or resume.
- **A note can wait for your next prompt.** A threshold note due at the last step of a turn reaches Claude only with your next prompt, and nothing stops the turn before that.
- **The notes are hidden in the normal view.** What Claude reads shows nowhere on screen; for the threshold notes, a line in the transcript view (Ctrl+O) stands for it. Verified in the CLI; the VS Code extension is untested.
- **Context reports lag one response.** The fill is the one the last model response was answered over, so a report can come a step late. Subagents get none.
- **A compact that leaves the context past a threshold triggers its note again.** The notes rearm on the compaction, not on the fill, so Claude is told again at its next step.
- **Each call hands off.** The mod doesn't guard against a second `session-handoff` call in one turn; each call runs its own clear or compact and follow-up prompt.
- **A failed rename goes on untitled.** If `/rename` fails, the mod logs it and starts the follow-up prompt anyway.
- **Follow-up prompts can still repeat loaded rules.** Despite the tool description, Haiku copied CLAUDE.md rules and its own working methods into its follow-up prompts, once in a paraphrase that changed the rule. The prefix line puts the loaded instructions ahead of such copies.
- **Auto-compact may still count a cleared session.** In one headless Haiku run, auto-compact fired after a clear at 68k of context and reported 196k, about the old and the new session together.
- **Partly verified live.** Earlier versions ran clear handoffs end to end in VS Code with Opus, and headless with Sonnet and Haiku, with Haiku also compact handoffs and the force threshold. The version before this one ran clear handoffs at the force threshold headless with Haiku; a prototype of the threshold notes as prompts ran clear handoffs after the recommendation. It has not yet run in an interactive session. How Claude Code delivers and shows the appended notes was checked with a probe mod in Claude Code 2.1.327, headless and in the CLI.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. This one starts prompts, appends notes to the conversation and runs `/compact`, `/clear` and `/rename` without asking you, and the `session-handoff` tool doesn't show a permission prompt. It makes no network requests of its own and doesn't read your files. It keeps its settings in its plugin store as one entry of fixed size, which handoffs never write to.

## Development

```bash
claude plugin validate .
claude plugin test
```

## License

[MIT](LICENSE)
