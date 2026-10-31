# Roadmap

Open work until Session Handoff can be published. Remove items when they're done.

## 1. Finish the rename

- [ ] Push the branch and merge it into `main`. On GitHub, `main` still contains the old name `compact-relay`.

## 2. Verify interactive sessions

All live tests so far ran headless. Each of these is still open in an interactive session:

- [ ] `compact`: the summary is written, and the follow-up prompt starts without input.
- [ ] `clear`: a new session starts, the follow-up prompt runs, and the log line names the previous session.
- [ ] Resuming a previous session with `claude --resume <id>`.
- [ ] Pressing Esc during a turn drops a pending handoff and stops the chain. So far this has only been unit tested.
- [ ] An unknown model stops the chain and shows the prompt that didn't start. So far this has only been unit tested.
- [ ] Stop messages are visible, through the log line and the terminal notification.
- [ ] Installing from the repository with `/plugin marketplace add` and `/plugin install`, which has never been tried.

## 3. Check Claude's behavior

Check each with a live run whose prompt never mentions the mod. The evidence so far is a few runs with Sonnet and Haiku.

- [ ] `clear` between two large, independent tasks, chosen without being told to. Only tiny tasks have been observed.
- [ ] Repeat the tiny-task scenario. Splitting into separate sessions succeeded in 3 of 3 runs, which is a small sample.
- [ ] Run on Opus and at other effort levels.
- [ ] No unwanted `handoff` calls in ordinary sessions that have no task list.
- [ ] Model and effort stay unchanged when the user assigned none.
- [ ] Decide whether a task list that assigns a model to its first task should still produce a nearly empty first session.

## 4. Improve the mod

- [ ] Detect a compaction that another hook vetoed. Today the follow-up prompt starts anyway, because `/compact` runs through `$.command.run`.
- [ ] Measure what the system prompt section and the per-prompt reminder cost in context, and shorten them if worthwhile.
- [ ] Decide whether the handoff limit and the reminder should be user settings through `userConfig`.
- [ ] Decide whether the `tool.call` and `prompt.submit` hooks need a `.catch` handler. `claude plugin validate` reports both as gating hooks without one.
- [ ] Translate the entire project into English. This includes user-facing messages and tool results, which are German today, and the matching rule in `CLAUDE.md`.
- [ ] Add a repeatable live test to the repository. The current scripts are one-offs in `X:\claude\mods-scratch`.

## 5. Prepare the release

- [ ] Research whether a plugin, mod, or built-in feature already lets Claude compact or clear its own session and continue automatically.
- [ ] Check that `session-handoff` is free in the plugin directory and on GitHub as a public name.
- [ ] Remove the `Claude-Session` line from the commit history if it shouldn't become public. This means rewriting history, so do it before anyone else clones the repository.
- [ ] Clean up the Git repository so the old name `compact-relay` no longer appears anywhere in its history, including commit messages, file contents, file paths, and branches. This also means rewriting history, so do it together with the `Claude-Session` cleanup.
- [ ] Check that GitHub detects the MIT license, which it didn't show right after the first push.
- [ ] Add an icon: a square PNG at `.claude-plugin/icon.png`, 512 to 2048 px, under 2 MB. It can be set only once through the developer portal.
- [ ] Update the limitations in the README to match the test results.
- [ ] Decide on the version number for the first public release.
- [ ] Make the repository public.
- [ ] Optionally submit to the plugin directory, after running `claude plugin validate . --profile directory`. The directory has additional rules for hooks modules that local checks don't cover.

## Unexplained

- In one run, Haiku claimed that a Write result contained instructions to create a "Claude docs" document, and that it had ignored them. The tool result in the transcript was clean, and system reminders weren't checked. It hasn't happened again, and nothing was created.
