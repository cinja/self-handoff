# Session Handoff

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview.md) that lets Claude manage its own context. When the session has grown large, Claude ends a turn at a point it chooses, clears the session and carries on in a fresh one, starting from a prompt it writes itself. A task list runs unattended, each session resumable on its own.

## How it works

1. The mod tells Claude how full the context window is.
2. Past a first threshold, it recommends a handoff at the known end of the task or task item, and at once if no end is in sight.
3. Past a second threshold, it tells Claude to hand off now.
4. Claude calls the `session-handoff` tool as the last action of a turn, with a follow-up prompt and a title. Both must be non-blank strings, or the call is refused. The tool answers that the handoff is queued and that Claude should end its turn.
5. Once the turn has ended, the mod runs `/clear`, names the new session with `/rename` and submits the follow-up prompt as its first message.

The old session stays available through `claude --resume`.

## Design

- **Claude chooses the moment.** Both thresholds are notes, not interruptions. Claude finishes the step it is in and hands off at a natural break, not at a fixed fill in the middle of an edit. The first threshold is soft on purpose, so Claude can find the best moment. The second tells Claude to hand off now; the mod still forces nothing.
- **The handoff is the prompt.** Claude writes the follow-up prompt looking ahead. It holds the current state with the findings that still matter, the next step, and the instructions from the user that still apply. Because it is the first message of the new session, the new session has all of it in context. There is no file to read, no path to pass on and nothing to clean up.
- **One model writes it.** The model that knows the task writes the handoff in its own turn, with no second model summarizing the transcript.
- **A small footprint.** The system prompt stays as it is. The tool is loaded from the start, so Claude sees its full description. The description defines what goes into the follow-up prompt: no history, nothing every session loads anyway (CLAUDE.md files, memory, system prompt), and none of Claude's own working methods.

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

A handoff can also fall inside one large task. A new session remembers nothing of the previous one, so everything it needs travels in the follow-up prompt. The mod submits that prompt unchanged as its own message. Claude Code marks it as coming from the plugin, so the new session doesn't take it for your words.

Clearing also clears your view, so results that matter should end up in files. The titles Claude gives the sessions tell the sessions of one chain apart in the session history.

## Context reports and thresholds

From an offset on, Claude gets a report each time the fill enters a further interval, for example at 20 %, 25 %, 30 %. A report names the tokens, the window, and how many times the size of a fresh session the current one is:

```text
Context window: 210k of 1000k tokens (21%). This session holds 11 times as many tokens as a fresh one, which starts at about 20k.
```

The mod measures the fill before and after every step of the main session, that is, once per response. A note becomes due when a step moves the fill across a mark, and it reaches Claude with the next request. A step that calls `session-handoff`, and every step after it until the clear, sends no note. A clear, compaction, resume or rewind drops the fill, so the reports start over by themselves.

The two thresholds:

- **Recommend handoff.** Advises Claude to hand off at the known end of the task or task item, and at once if no end is known. Without that fallback, Claude treated an interactive task as ongoing and never handed off. The note also names the interval and the force threshold.
- **Force handoff.** Tells Claude to call the tool unconditionally and end the turn.

Each threshold fires when a step moves the fill across it. It fires again only after the fill has dropped below it and crossed it anew. A step that crosses both thresholds gets the instruction alone.

Reports and thresholds wait until the context holds a minimum number of tokens. Below it, no mark counts as crossed. The first step past the minimum therefore sends the note of the highest mark the fill is past: the instruction past the force threshold, the recommendation past the recommendation threshold, otherwise the fill report.

The size of a fresh session is estimated at session start from Claude Code's context breakdown. The raw estimate comes out below what a first response reports, about 13.5k against 19k in one setup, so the mod rounds it up to the next ten thousand, here 20k. It is kept in Claude Code's plugin state, so `/reload-plugins` keeps it and doesn't estimate again.

### Delivery

The mod sends every note with `$.session.append`. Claude Code marks each note for Claude as coming from the plugin, and Claude reads it as an instruction from the harness. Notes don't show on screen. For each threshold note the mod also writes a line to the transcript, `Session handoff recommended at 22% full.` or `Session handoff urged at 41% full.`, and that line never reaches Claude. If Claude Code refuses a note, a log line says so. A note due after the last step of a turn reaches Claude with your next prompt, so a long answer stays on screen until you move on.

Each note follows from the fill alone, so the mod doesn't track which notes it has sent, and `/reload-plugins` repeats none.

## Settings

Run `/session-handoff-settings` to open a pane with these values, also while Claude is working. Enter applies a value, and the pane shows why an invalid one is refused. The force threshold must lie above the recommendation threshold. The values are kept between sessions in the plugin store. If the stored values are invalid, the defaults apply and a log line says why.

| Setting | Default | Meaning |
|---|---|---|
| Offset | 20 % | Fill from which Claude gets context reports |
| Interval | 5 points | Distance between two reports |
| Recommend handoff at | 20 % | Fill at which Claude is advised to plan a handoff; -1 turns it off |
| Force handoff at | 40 % | Fill at which Claude is told to hand off now; -1 turns it off |
| Minimum tokens | 160000 | Tokens the context must hold before reports and thresholds apply; -1 turns it off |

In a 1M window, the percentages apply: reports and the recommendation from 200k on, the instruction at 400k. The minimum tokens protect small windows. In a 200k window, the same percentages would ask for a handoff at 80k, while the session is still small. The minimum holds every note back until 160k. By then the fill is past both thresholds, so Claude gets the instruction directly.

## Safeguards

- A handoff starts as soon as Claude calls `session-handoff`. Esc in the rest of that turn may not stop it. Esc in the follow-up turn, before the next call, stops the chain.
- A chain has no length limit, and Esc stops it. Each threshold note goes out once per crossing, so the mod pushes for at most one handoff each time the fill drops below the threshold.
- If the follow-up prompt can't start, the chain stops. The follow-up prompt stays in the triggering session as the argument of its `session-handoff` call and can be reached through `claude --resume`.
- Subagents can't call `session-handoff`, and they get no notes.

## Measured savings

### A long chain

So far one chain has been measured, so treat it as a starting point rather than an average. A refactoring in a Rust project ran with Opus 5.5 and version `453e3e3` of the mod: three sessions joined by two clear handoffs, 324 API calls in total. The sessions ended at 251k, 217k and 215k tokens of context, and each new one started at about 21k.

| | Input tokens |
|---|---|
| Actual, with handoffs | 49.0 M (1.1 M of it re-reading files after a clear) |
| One continuous session, worst case for the mod | 97.4 M |
| Saving | 50 % |

The estimate assumes the continuous session takes the same steps, already has the files in context, and skips the 23 calls the new sessions spent re-reading them. It would have peaked at 542k tokens, below the auto-compact point. Every re-read counts as waste here, even though some of those files were new to the chain, so the real saving is likely higher. Output and cache writes stay the same, and the saving lies in cache reads, so the cost saving is lower, roughly 40 % at usual Opus price ratios.

Compared with clearing by hand at the same points, the mod saves no tokens; it saves you from stepping in. Runs that stay below the minimum tokens never hand off. Longer runs gain more, but the auto-compact point caps how large a continuous session can grow, so the saving levels off at roughly 70 %.

Both new sessions in this chain were back to editing after 13 and 10 calls of re-reading. Whatever the follow-up prompt leaves out is gone after a clear.

### Compared with auto-compact

The same task ran three times with the mod (`c66e128`) and three times without it, headless with Haiku 5.5 and a 200k window. The task was a Lisp interpreter in Python, built in 40 dependent tasks and checked afterwards by 134 hidden acceptance tests. With the mod, the force threshold was 45 %. Without it, `CLAUDE_CODE_AUTO_COMPACT_WINDOW=125000` set auto-compact to about the same fill, 92k to 100k.

| | With the mod | Auto-compact |
|---|---|---|
| Acceptance tests passed | 134/134 in each run | 134/134 in each run |
| Handoffs or compactions | 2, 2, 2 clears | 1, 1, 3 compactions |
| API calls | 81, 53, 57 | 24, 43, 108 |
| Input tokens | 4.65 M, 2.82 M, 2.63 M (mean 3.37 M) | 1.41 M, 2.27 M, 6.07 M (mean 3.25 M) |
| Cost | 0.16 $, 0.17 $, 0.23 $ (mean 0.19 $) | 0.10 $, 0.10 $, 0.21 $ (mean 0.14 $) |

Result quality was the same on both sides. Token use depended more on how Haiku split up the work, 24 to 108 calls for the same task, than on the handoffs. At this size the mod saved no input tokens and cost more, because each new session writes its context to the cache again and re-reads files. The saving needs sessions that grow far beyond the handoff point, and here the context never went past about 110k. One auto-compact run stopped once with a task left unticked and needed a prompt to continue. The runs with the mod went through on their own, because each clear restarts with a full task prompt.

In these runs Haiku handed off only on the instruction, never on the recommendation. In a probe that sent the recommendation as a prompt of its own, Haiku finished its current step and handed off twice. How Haiku responds to the recommendation delivered through `$.session.append` is not yet measured.

## Limitations

- **The notes are advisory.** The thresholds tell Claude when to hand off, and Claude can still put it off. The instruction goes out once per crossing.
- **A note arrives one request late.** The fill is read once the response that crossed a mark has arrived, so the note goes out with the next request. At the last step of a turn, that request is your next prompt.
- **Lowered thresholds wait for the next crossing.** A threshold set at or below the current fill sends nothing until the fill has dropped below it and crossed it again.
- **A dip at a mark repeats its note.** If the engine shrinks the context inside a session to just below a mark, for example by clearing old tool results, the next rise past the mark sends the note again.
- **Each call hands off.** Two `session-handoff` calls in one turn run two clears and two follow-up prompts.
- **Failed commands go unreported.** If `/clear`, `/rename` or the follow-up prompt fails, the mod starts nothing after it and reports nothing.
- **Follow-up prompts can repeat loaded rules.** Despite the tool description, Haiku copied CLAUDE.md rules and its own working methods into its follow-up prompts, once in a paraphrase that changed the rule.
- **The fresh-session size is an estimate.** The raw value is below the count of a first response and only the rounding makes up for it, and later changes to CLAUDE.md files, memory or plugins in the same session don't update it.
- **Auto-compact may count a cleared session twice.** In one headless Haiku run, auto-compact fired after a clear at 68k of context and reported 196k, about the old and the new session together.
- **The tool's description is in every request.** With a deferred tool, Opus treated the request to load it as an interruption, put it off and never handed off.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.

### Verified live

- Clear handoffs end to end in VS Code with Opus, and headless with Sonnet and Haiku. With Haiku also compact handoffs and the force threshold.
- Version 0.4.0 interactively in VS Code with Opus: fill reports, the recommendation, the instruction and a clear handoff at the force threshold.
- Version 0.6.0 in VS Code with Opus up to the instruction.
- The estimate at session start: about 13.5k raw, kept across `/reload-plugins`.
- Delivery and display of appended notes, with a probe mod in Claude Code 2.1.327, headless and in the CLI.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. Without asking you, this one starts prompts, appends notes to the conversation and runs `/clear` and `/rename`. The `session-handoff` tool doesn't show a permission prompt. The mod makes no network requests of its own and doesn't read your files.

Its settings are one fixed-size entry in its plugin store, and handoffs never write to it. At session start it removes entries left by earlier versions. The size of a fresh session is kept in Claude Code's plugin state, which lasts for the session.

## Development

```bash
claude plugin validate .
claude plugin test
```

## License

[MIT](LICENSE)
