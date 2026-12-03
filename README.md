# Session Handoff

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview.md) that lets Claude manage its own context. Claude can clear its session and continue on its own, so a task list runs unattended with a separate, resumable session for each task.

## What it does

The mod gives Claude a `session-handoff` tool. Claude calls it as the last action of a turn, with a follow-up prompt and a title. Once the turn has ended, the mod clears the session, gives the new one the title and starts the follow-up prompt. The old session stays available through `claude --resume`.

The mod adds no rules to the system prompt. The tool is not deferred, so Claude sees its full description from the start. The tool's description says what goes into the follow-up prompt: the current state including the findings that still matter, the next step and the instructions that still apply, without history, without what every session loads anyway (CLAUDE.md files, memory, system prompt) and without Claude's own working methods. Context reports and thresholds (below) tell Claude when it's time.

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

Each handoff normally starts a new session, also within one large task. A new session remembers nothing of the previous one, so Claude passes the current state including the findings that still matter, the next step and the instructions that still apply in the handoff's follow-up prompt, without the history. The mod sends the follow-up prompt unchanged as its own message, which Claude Code frames as coming from the plugin, so the new session does not take it for your own words. Clearing also clears your view, so results that matter should end up in files too. After each clear, a log line in the new session names the previous session's ID. Claude names each new session with a short title, which the mod sets with `/rename`, so the sessions of a chain can be told apart in the session history.

### Context reports

The mod tells Claude how full the context window is: from an offset on, once per interval, for example at 20 %, 25 %, 30 %. A percentage alone told Claude little about how much the session carries, so the report names the tokens, the window and how many times a fresh start the session holds, for example `Context window: 210k of 1000k tokens (21%). This session holds 11 times as many tokens as a fresh one, which starts at about 20k.` The mod works out the factor. The mod reads the fill before and after each step, so once per response, and a report goes out when the step moved the fill into a further interval; it reaches Claude with the next request, and only Claude sees it. After a clear or compaction the fill drops and the reports start over.

Two thresholds go further. At the first, the report recommends a handoff at the known end of the task or task item, and at once when no end is known. Without that fallback, Claude counted the task as ongoing in interactive sessions and never handed off; the force threshold bounds the room the known end leaves. It names the interval and the force threshold. At the second, the report says to call the tool unconditionally and end the turn. Each fires when a step moves the fill across it, and again only once the fill has dropped below it and crossed it anew, as after a clear, a compaction, a resume or a rewind. A step that crosses both gets the instruction alone.

The tokens a fresh session starts with are estimated once, at the first session start, from Claude Code's context breakdown, and rounded up to ten thousands. The estimate comes out below what a first response reports, about 13.5k against 19k in one setup. The value is held in Claude Code's plugin state, so `/reload-plugins`, a clear, a compaction, a resume and a new process keep it.

The plugin state also holds the settings. Which notes went out is kept nowhere, because each note follows from the fill alone, so `/reload-plugins` repeats none.

Reports and thresholds wait until the context holds a minimum number of tokens, so a small context window isn't handed off early nor filled with reports. The first step past it reports the fill. If the fill is already past the second threshold by then, the mod skips the advice and tells Claude to hand off right away.

The mod sends every note with `$.session.append`. Claude Code marks it for Claude as the plugin's note, not yours, and Claude follows it as an instruction from the harness. A note reaches Claude with its next request; when the turn has already ended, it comes with your next prompt, so a long answer stays on screen until you move on. Claude Code shows none of these notes. For each threshold note the mod also appends a line such as `Session handoff recommended at 22% full.`, which stands in the transcript and never reaches Claude. The fill reports have no such line.

### Settings

Run `/session-handoff-settings` to open a pane with these values. They are kept between sessions.

| Setting | Default | Meaning |
|---|---|---|
| Offset | 20 % | Fill from which Claude gets context reports |
| Interval | 5 points | Distance between two reports |
| Recommend handoff at | 20 % | Fill whose crossing advises Claude to plan a handoff; -1 turns it off |
| Force handoff at | 40 % | Fill whose crossing tells Claude to hand off now; -1 turns it off |
| Minimum tokens | 160000 | Tokens the context must hold before reports and thresholds apply; -1 turns it off |

## Safeguards

- A handoff starts as soon as Claude calls `session-handoff`; Esc in the rest of that turn may not stop it. Esc in the follow-up turn, before the next call, stops the chain.
- A chain has no limit; Esc stops it. Each threshold note goes out once per crossing, so the mod itself pushes for one handoff per drop of the fill below the threshold at most.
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

The handoff may also be better than an auto-compact summary. Auto-compact runs at a fixed fill, often in the middle of a step, and its summary looks back over the conversation without knowing what comes next. Claude hands off at the end of a turn it chooses, and the follow-up prompt looks ahead: the current state, the findings that still matter, the next step and the instructions that still apply. In return, whatever the follow-up prompt leaves out is gone after a clear. In the chain above, both new sessions went on with edits after 13 and 10 calls of re-reading.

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

- **Guidance is advisory.** The mod adds no rules to the system prompt. The threshold notes tell Claude when to hand off, but only as notes in the conversation, which Claude can still put off.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.
- **Forcing is not a guarantee.** Claude is told to hand off, but nothing makes it; the instruction comes only once, until the fill drops below the force threshold and crosses it again.
- **A note can wait for your next prompt.** A threshold note due at the last step of a turn reaches Claude only with your next prompt, and nothing stops the turn before that.
- **The notes are hidden in the normal view.** What Claude reads shows nowhere on screen; the notes stand in the session transcript, and the threshold notes also add a line to it.
- **A note reaches Claude one request after the crossing.** The fill is read once the response that crossed a mark has arrived, so the note goes out with the next request. Subagents get none.
- **A lowered threshold waits for the next crossing.** A threshold set at or below the current fill sends nothing until the fill has dropped below it and crossed it again.
- **A dip at a mark repeats its note.** Should the engine shrink the context inside a session, say by clearing old tool results, just below a mark, the next rise past it sends the note again.
- **Each call hands off.** The mod doesn't guard against a second `session-handoff` call in one turn; each call runs its own clear and follow-up prompt.
- **A failed command stops the handoff without a report.** If `/clear`, `/rename` or the follow-up prompt fails, the mod starts nothing after it and reports nothing; after a clear, the follow-up prompt is lost.
- **Follow-up prompts can still repeat loaded rules.** Despite the tool description, Haiku copied CLAUDE.md rules and its own working methods into its follow-up prompts, once in a paraphrase that changed the rule.
- **The fresh start is an estimate, taken once.** It lies below the count of a first response, and later changes to CLAUDE.md files, memory or plugins don't reach it.
- **Auto-compact may still count a cleared session.** In one headless Haiku run, auto-compact fired after a clear at 68k of context and reported 196k, about the old and the new session together.
- **The tool's description stays in every request.** A deferred tool showed Claude only its name; Opus treated the note to load it as an interruption, put it off and never handed off, so the tool is loaded from the start.
- **Partly verified live.** Earlier versions ran clear handoffs end to end in VS Code with Opus, and headless with Sonnet and Haiku, with Haiku also compact handoffs and the force threshold. Version 0.4.0 ran interactively in VS Code with Opus, with fill reports, the recommendation, the instruction and a clear handoff at the force threshold. Version 0.6.0 ran in VS Code with Opus up to the instruction, with the deferred tool, fill reports once per step and the fresh start in the recommendation, measured at the first response after a clear. A clear measured the start again after a reload had left a wrong value, and a further `/reload-plugins` kept it. After that, the estimate at session start that replaced the measurement came out at about 13.5k and outlasted `/reload-plugins`. How Claude Code delivers and shows the appended notes was checked with a probe mod in Claude Code 2.1.327, headless and in the CLI.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. This one starts prompts, appends notes to the conversation and runs `/clear` and `/rename` without asking you, and the `session-handoff` tool doesn't show a permission prompt. It makes no network requests of its own and doesn't read your files. It keeps its settings in its plugin store as one entry of fixed size, which handoffs never write to, and removes entries that earlier versions left there. The tokens a fresh session starts with and the settings are kept in Claude Code's plugin state, which outlasts the process.

## Development

```bash
claude plugin validate .
claude plugin test
```

## License

[MIT](LICENSE)
