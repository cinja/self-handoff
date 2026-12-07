# Self Handoff

A [Claude Code mod](https://code.claude.com/docs/en/plugins/mods/overview.md) that lets Claude manage its own context. When the session has grown large, Claude ends a turn at a point it chooses, clears the session and carries on in a fresh one, starting from a prompt it writes itself. A task list runs unattended, each session resumable on its own.

## How it works

1. When the context is 50 % short of auto-compaction, the mod tells Claude to plan a handoff at the known end of the task or task item.
2. At 40, 30 and 20 % short, it tells Claude how far auto-compaction still is.
3. At 10 % short, it tells Claude that this is the last chance to hand off before auto-compaction takes over.
4. Claude calls the `self-handoff` tool as the last action of a turn, with a follow-up prompt and a title. Both must be non-blank strings, or the call is refused. The tool answers that the handoff is queued and that Claude should end its turn.
5. Once the turn has ended, the mod runs `/clear`, names the new session with `/rename` and submits the follow-up prompt as its first message.

The old session stays available through `claude --resume`.

## Design

- **Claude chooses the moment, auto-compaction sets the limit.** The notes are notes, not interruptions. Claude finishes the step it is in and hands off at a natural break, not at a fixed fill in the middle of an edit. The hard limit is Claude Code's own auto-compaction, set through its auto-compact window, so the mod has no settings of its own.
- **The handoff is the prompt.** Claude writes the follow-up prompt looking ahead. It holds the current state with the findings that still matter, the next step, and the instructions from the user that still apply. Because it is the first message of the new session, the new session has all of it in context. There is no file to read, no path to pass on and nothing to clean up.
- **One model writes it.** The model that knows the task writes the handoff in its own turn, with no second model summarizing the transcript.
- **A small footprint.** The mod adds one short section to the main session's system prompt, which vouches for its notes and tells Claude to put what you still need to read into the follow-up prompt (see Delivery). The tool is loaded from the start, so Claude sees its full description.

## Install

Requires Claude Code v2.1.337 or later. In a Claude Code session in the terminal, run:

```text
/plugin install cinja/self-handoff
```

To install it from its marketplace instead, which works on Claude Code v2.1.275 or later, run:

```text
/plugin install self-handoff --marketplace cinja/self-handoff
```

To try it for one session from a local copy:

```bash
claude --plugin-dir ./self-handoff
```

## Usage

Give Claude a task list as usual:

```text
Work through the tasks in tasks.md one after the other.
```

A handoff can also fall inside one large task. A new session remembers nothing of the previous one, so everything it needs travels in the follow-up prompt. The mod submits that prompt unchanged as its own message. Claude Code marks it as coming from the plugin, so the new session doesn't take it for your words.

Clearing also clears your view, so results that matter should end up in files. The titles Claude gives the sessions tell the sessions of one chain apart in the session history.

## Notes

The mod counts down to the point where Claude Code compacts: the auto-compact window less its autocompact buffer, for example about 367k of a 400k window. The window is `auto` by default, which Anthropic tunes per model; on current models with a 1M context it is 400k. Set another window with `/autocompact` (for example `/autocompact 200k`), the `/config` row, the `--autocompact` flag, the `autoCompactWindow` setting or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; Claude Code caps it at the model's context window. The mod reads the window and the buffer from Claude Code's context breakdown at every step, so it follows whatever is set. With auto-compact off, it counts down to the end of the context window. A note names the tokens, the distance left, and how many times the size of a fresh session the current one is:

```text
Context: 184k. Auto-compaction at 367k is only 183k (50%) away. This session holds 9 times as many tokens as a fresh one, which starts at about 20k.
```

| Distance left | Note |
|---|---|
| 50 % | The distance, and a recommendation to plan a handoff at the known end of the task or task item, since auto-compaction summarizes the context and loses detail |
| 40, 30, 20 % | The distance |
| 10 % | The distance, and that this is the last chance to call `self-handoff` before auto-compaction takes over |

The mod measures the fill before and after every step of the main session, that is, once per response. A note becomes due when a step moves the fill across a mark, and it reaches Claude with the next request. A step across several marks gets the note of the highest one; the first note Claude gets is always the recommendation or the last chance. A step that calls `self-handoff`, and every step after it until the clear, sends no note. A clear, compaction, resume or rewind drops the fill, so the notes start over by themselves.

The size of a fresh session is estimated at session start and after a clear from Claude Code's context breakdown. The raw estimate comes out below what a first response reports, about 13.5k against 19k in one setup, so the mod rounds it up to the next ten thousand, here 20k. It is kept in Claude Code's plugin state with the transcript, so `/reload-plugins` and a resume keep it. Without an estimate, the note leaves the factor out.

### Delivery

The mod sends every note with `$.session.append`. Claude Code marks each note for Claude as coming from the plugin. Right behind a tool result, it sends the note as a system message on models that take one, and folds it into the tool result on others. Haiku 5.5 still read notes as foreign content next to tool results and often ignored them. So the mod adds a section to the system prompt of every request that offers `self-handoff`: it says that the notes come from your setup and are to be followed, and that the clear removes the closing message from your view, so whatever you still need to read belongs in the follow-up prompt. The section is fixed text after the cache boundary, so it doesn't break the prompt cache. Subagents don't get it.

Notes don't show on screen. For the recommendation and the last chance the mod also writes a line to the transcript, `Session handoff recommended, 50% before auto-compaction.` or `Last chance for a session handoff, 10% before auto-compaction.`, and that line never reaches Claude. If Claude Code refuses a note, a log line says so. A note due after the last step of a turn reaches Claude with your next prompt.

Each note follows from the fill alone, so the mod doesn't track which notes it has sent, and `/reload-plugins` repeats none.

### Auto-compaction

Without a queued handoff, auto-compaction runs as usual; it is the limit the notes count down to. Between a `self-handoff` call and the end of the turn, the first auto-compaction is skipped, since it would summarize away the tool's answer to end the turn. A second one runs, because auto-compaction also covers a prompt that has grown too long.

## Hooks

What each hook in `hooks/register.ts` does and what it changes. None of them changes Claude's replies, and none adds, removes or changes calls to other tools.

| Hook | What it does | What it changes |
|---|---|---|
| `session.start` | Removes entries earlier versions left in the plugin store, estimates the size of a fresh session and registers the `self-handoff` tool. | Adds the `self-handoff` tool to the tools Claude is offered. |
| `prompt.compose` | Adds the section `self-handoff:policy` (see Delivery) to a system prompt that offers `self-handoff`, so not to a subagent's. | Appends that fixed section to the system prompt; the rest of the request stays as it is. |
| `session.load` | After a clear, estimates the size of the fresh session; after any load, marks that no handoff is queued. | Nothing in the request or reply. |
| `session.compact` | Skips the first auto-compaction between a `self-handoff` call and the clear (see Auto-compaction). | Skips that one compaction; manual compactions and all others run. |
| `turn.step` | Reads the fill before and after each step of the main session. It passes the step on unchanged and waits for it to finish; it doesn't change the step's request, Claude's reply or its tool calls. | When the step crossed a mark, appends a note for Claude with `$.session.append`, which goes out with the next request (see Notes), and for the recommendation and the last chance a transcript line that never reaches Claude. |
| `tool.call` (`self-handoff` only) | Stands in for the `self-handoff` tool, which the mod registers itself: it checks the arguments and queues the handoff. It answers the call itself, so no permission prompt shows, and refuses it in a subagent or with a missing or blank argument. No other tool's calls pass through it. | Returns `Queued. End your turn now without further tool calls.` as the tool result, or the refusal. |

Once the turn with the `self-handoff` call has ended, the mod runs these commands and submits one prompt, in this order:

1. `/clear` through `$.command.run`, which starts a fresh session.
2. `/rename <title>` through `$.command.run`, with the `title` argument of the call.
3. The `next` argument of the call through `$.prompt.submit`, unchanged, as the first prompt of the fresh session. The mod adds nothing to it; Claude Code marks it as coming from the plugin.

It runs no other commands and submits no other prompts.

## Safeguards

- A handoff starts as soon as Claude calls `self-handoff`. Esc in the rest of that turn may not stop it. Esc in the follow-up turn, before the next call, stops the chain.
- A chain has no length limit, and Esc stops it. Each note goes out once per crossing of its mark.
- If the follow-up prompt can't start, the chain stops. The follow-up prompt stays in the triggering session as the argument of its `self-handoff` call and can be reached through `claude --resume`.
- Subagents can't call `self-handoff`, and they get no notes.

## Measurements

A synthetic task list ran unattended, headless and without any nudge, three times with the mod (A) and three times with auto-compact alone (B), per model. Each of the 30 tasks reads one data file of about 12k tokens, one file per step, and writes a value to `results.txt`. Five tasks hold a secret only in context, which the final answer must list. Both variants ran with an auto-compact window of 200k instead of the default `auto` (400k on these models), set through `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000`, so Claude Code compacts at about 167k and the mod's first note comes at about 84k. The benchmark is `bench/run.py`.

### Haiku 5.5

| | With the mod (A) | Auto-compact (B) |
|---|---|---|
| Tasks correct | 30, 30, 30 of 30 | 30, 30, 13 of 30 |
| Secrets in the final answer | 5, 5, 5 of 5 | 5, 5, 0 of 5 |
| Handoffs or compactions | 3, 5, 4 handoffs | 2, 2, 1 compactions |
| API calls | 48, 85, 64 | 33, 33, 28 |
| Input tokens | 3.24 M, 5.23 M, 4.24 M | 2.75 M, 2.75 M, 2.38 M |
| Requests above 100k tokens | 13, 13, 14 | 12, 11, 12 |
| Cost | $0.261, $0.248, $0.259 | $0.323, $0.307, $0.196 |
| Duration | 129 s, 199 s, 159 s | 107 s, 103 s, 85 s |

Every run with the mod finished all tasks with all secrets. In one run without it, Haiku stopped after the compaction with a status message naming task 14 as the next one, and the run ended there; its lower cost reflects the missing half. In an earlier series of three runs per variant, the same stop happened once more without the mod, and one compaction lost a secret, while every run with the mod was complete.

Haiku 5.5 charges five times the price for a request whose prompt exceeds 100k tokens, cache reads included. Without the mod, the context grows to the compaction point at 167k, and about 80 % of the cost falls on such requests. With the mod, the complete runs cost about 19 % less ($0.256 against $0.315 on average). Haiku mostly handed off at the second note, at 101k to 105k, sometimes at the first, at about 90k, and now and then only at the third or fourth.

### Sonnet 5.5

| | With the mod (A) | Auto-compact (B) |
|---|---|---|
| Tasks correct | 30, 30, 30 of 30 | 30, 30, 30 of 30 |
| Secrets in the final answer | 5, 5, 5 of 5 | 5, 5, 5 of 5 |
| Handoffs or compactions | 4, 4, 4 handoffs | 2, 2, 2 compactions |
| API calls | 50, 68, 60 | 38, 33, 33 |
| Input tokens | 3.14 M, 3.60 M, 3.28 M | 3.02 M, 2.75 M, 2.75 M |
| Cost | $1.998, $2.011, $1.973 | $2.048, $1.972, $1.971 |
| Duration | 91 s, 105 s, 100 s | 87 s, 87 s, 83 s |

Sonnet finished every run either way, at the same cost, since its price has no tier by prompt size. With the mod, runs took about 15 % longer. Sonnet mostly handed off at the first note, at 88k to 90k.

### What the numbers say

- **Unattended runs finish.** Each session after a handoff starts from a full task prompt, so no run stalled. After a compaction, Haiku stopped in two of six runs.
- **The cost depends on the model's pricing.** On Haiku 5.5 the mod saves money by keeping prompts near or below the 100k tier. On Sonnet 5.5 it costs the same.
- **More calls, more input.** A new session reads the task list and the results again, so a run takes about 1.5 to 2 times as many calls and more input tokens, almost all of them cheap cache reads, and takes longer.
- **A small sample.** Three runs per model and variant of one synthetic task list; real work with larger, uneven tool results may differ.

## Limitations

- **The notes are advisory.** Claude can still put the handoff off; then auto-compaction takes over as usual.
- **A note arrives one request late.** The fill is read once the response that crossed a mark has arrived, so the note goes out with the next request. At the last step of a turn, that request is your next prompt.
- **Large tool results can skip marks.** The fill is read from the last response, so a step with large tool results can carry the context past several marks, or into auto-compaction, before the next note goes out.
- **A dip at a mark repeats its note.** If the engine shrinks the context inside a session to just below a mark, for example by clearing old tool results, the next rise past the mark sends the note again.
- **Each call hands off.** Two `self-handoff` calls in one turn run two clears and two follow-up prompts.
- **Failed commands go unreported.** If `/clear`, `/rename` or the follow-up prompt fails, the mod starts nothing after it and reports nothing.
- **Follow-up prompts can repeat loaded rules.** Despite the tool description, Haiku copied CLAUDE.md rules and its own working methods into its follow-up prompts, once in a paraphrase that changed the rule.
- **The fresh-session size is an estimate.** The raw value is below the count of a first response and only the rounding makes up for it, and later changes to CLAUDE.md files, memory or plugins in the same session don't update it.
- **Auto-compact may count a cleared session twice.** In one headless Haiku run, auto-compact fired after a clear at 68k of context and reported 196k, about the old and the new session together.
- **A file can fake a note.** Because the system prompt section vouches for notes next to tool results, a file Claude reads could carry a fake note and trigger a handoff. The old session stays available through `claude --resume`.
- **A finished task list can hand off once more.** Now and then Claude handed off after the last task, with nothing left to do; the extra session costs next to nothing.
- **The tool's description is in every request.** With a deferred tool, Opus treated the request to load it as an interruption, put it off and never handed off.
- **`claude -p` needs open input.** A one-shot `claude -p` run exits after its first result. The chain continues only with `--input-format stream-json` and stdin held open. Set `--max-turns` or `--max-budget-usd` for such runs.

### Verified live

- Clear handoffs end to end in VS Code with Opus, and headless with Sonnet and Haiku. With Haiku also compact handoffs and the force threshold.
- Version 0.4.0 interactively in VS Code with Opus: fill reports, the recommendation, the instruction and a clear handoff at the force threshold.
- Version 0.6.0 in VS Code with Opus up to the instruction.
- The estimate at session start: about 13.5k raw, kept across `/reload-plugins`.
- Delivery and display of appended notes, with a probe mod in Claude Code 2.1.327, headless and in the CLI.
- The countdown notes and the system prompt section, headless with Haiku 5.5 and Sonnet 5.5 (see Measurements).
- When a note reaches Claude, with a probe mod: one appended at a step's start or in a `tool.call` hook goes out with the next request, the one that carries the step's tool results.

## Security

A mod runs inside Claude Code with your permissions and without a sandbox. Without asking you, this one starts prompts, appends notes to the conversation, adds a section to the system prompt and runs `/clear` and `/rename`. The `self-handoff` tool doesn't show a permission prompt. The mod makes no network requests of its own and doesn't read your files. A file Claude reads can fake one of its notes and so trigger a handoff (see Limitations).

It keeps nothing in its plugin store and at session start removes entries left by earlier versions, such as their settings. The size of a fresh session is kept in Claude Code's plugin state, which lasts with the transcript.

The benchmark `bench/run.py` is a development script and not part of the plugin; Claude Code never runs it. It starts `claude` with its own environment variables and reads the run's transcripts from your Claude config folder (`CLAUDE_CONFIG_DIR` or `~/.claude`). It reads no keys or secrets.

## Development

```bash
claude plugin validate . --strict
claude plugin test
```

## License

[MIT](LICENSE)
