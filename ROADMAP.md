# Roadmap

Open work until Session Handoff can be published. Remove items when they're done.

## 1. Verify interactive sessions

All live tests so far ran headless. Each of these is still open in an interactive session:

- [ ] Resuming a previous session with `claude --resume <id>`.
- [ ] Pressing Esc during a turn drops a pending handoff and stops the chain. So far this has only been unit tested.
- [ ] An unknown model stops the chain and shows the prompt that didn't start. So far this has only been unit tested.
- [ ] Stop messages are visible, through the log line and the terminal notification.
- [ ] Installing from the repository with `/plugin marketplace add` and `/plugin install`, which has never been tried.

## 2. Check Claude's behavior

Check each with a live run whose prompt never mentions the mod. The evidence so far is a few runs with Sonnet and Haiku.

- [ ] `clear` between two large, independent tasks, chosen without being told to. Only tiny tasks have been observed.
- [ ] Repeat the tiny-task scenario. Splitting into separate sessions succeeded in 3 of 3 runs, which is a small sample.
- [ ] Run on Opus and at other effort levels.
- [ ] No unwanted `handoff` calls in ordinary sessions that have no task list.
- [ ] Model and effort stay unchanged when the user assigned none.
- [ ] Decide whether a task list that assigns a model to its first task should still produce a nearly empty first session.

## 3. Improve the mod

- [ ] Detect a compaction that another hook vetoed. Today the follow-up prompt starts anyway, because `/compact` runs through `$.command.run`.
- [ ] Measure what the system prompt section and the per-prompt reminder cost in context, and shorten them if worthwhile.
- [ ] Decide whether the handoff limit and the reminder should be user settings through `userConfig`.
- [ ] Decide whether the `tool.call` and `prompt.submit` hooks need a `.catch` handler. `claude plugin validate` reports both as gating hooks without one.
- [ ] Translate the entire project into English. This includes user-facing messages and tool results, which are German today, and the matching rule in `CLAUDE.md`.
- [ ] Add a repeatable live test to the repository. The current scripts are one-offs in `X:\claude\mods-scratch`.

## 4. Prepare the release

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

- The interactive `claude --remote-control` process (PID 11516, 2026-10-31) wrote no transcript for any of its sessions, so the `claude --resume <id>` hint in the log line didn't work for them. `claude -p --resume` answered "No conversation found" for `8a182693-...` and `eae3d308-...`, while the same call worked for the headless session `751801bd-...`. Another interactive process without those flags kept writing its transcript. The cause is unknown: `CLAUDE_CONFIG_DIR` and the project directory are correct, and the only related log line is `updatePidFile failed: ENOENT` for `sessions\11516.json`. Whether `--remote-control`, `--debug-file`, or the mod is responsible hasn't been tested. Until this is explained, the promise that a cleared session stays resumable isn't proven for interactive sessions.
- In one run, Haiku claimed that a Write result contained instructions to create a "Claude docs" document, and that it had ignored them. The tool result in the transcript was clean, and system reminders weren't checked. It hasn't happened again, and nothing was created.
