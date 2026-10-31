# Roadmap

Open work until Session Handoff can be published. Remove items when they're done.

## How to work this list

Cinja assigned the whole list. Reply in German.

- Take the first item below that isn't blocked. Do one item per session, remove it when it's really verified, commit, then hand off with `clear`. Keep state and findings here, not in the prompt.
- New commits go on a branch `<type>/<short-description>` from `main`. Fast-forward merging into `main` and pushing are covered by the assignment.
- Stop and ask Cinja about: history rewrites, publishing the repository, submitting to the plugin directory, the icon upload, and every product decision (items starting with "Decide", including the version number).
- Scripted runs don't count as evidence for section 1. Don't check off anything you haven't verified.
- Long runs go in the background with output to a file; try one run before repeating it. Live test tasks must not be able to touch the machine: `--allowedTools` alone doesn't restrict anything, so block `Bash` and `PowerShell` with `--disallowedTools`.
- Test on Opus first. Workarounds for Sonnet and Haiku come later.
- When only blocked items remain, trigger the unknown model as the very last step, because it stops the chain. Then report what's done, what stayed open, and why. Also report that no `session.start` fires after `/clear`, which is intended according to `SessionEndInput.reason`; the tool stays registered.

## 1. Verify interactive sessions

All live tests so far ran headless, except for compact and clear. Each of these is still open in an interactive session:

- [ ] Resuming a previous session with `claude --resume <id>`. Blocked: needs Cinja, and currently fails for the process under "Unexplained". Suggested check: start `claude` without `--remote-control` and `--debug-file`, trigger a clear, then resume the previous ID.
- [ ] Pressing Esc during a turn drops a pending handoff and stops the chain. So far this has only been unit tested. Blocked: needs Cinja's Esc key during a turn.
- [ ] An unknown model stops the chain and shows the prompt that didn't start. So far this has only been unit tested. Blocked: stops the chain, so it comes last.
- [ ] Stop messages are visible, through the log line and the terminal notification. Blocked: depends on the same stop.
- [ ] Installing from the repository with `/plugin marketplace add` and `/plugin install`, which has never been tried. Blocked: Cinja has to enter the `/plugin` commands.

## 2. Check Claude's behavior

Check each with a live run whose prompt never mentions the mod. The evidence so far is a few runs with Sonnet and Haiku.

- [ ] `clear` between two large, independent tasks, chosen without being told to. Only tiny tasks have been observed. Script: `X:\claude\mods-scratch\large_live.py opus`. A Sonnet run with Bash available peaked at 26k tokens, which isn't large and doesn't count.
- [ ] Repeat the tiny-task scenario. Splitting into separate sessions succeeded in 3 of 3 runs, which is a small sample.
- [ ] Run on Opus at other effort levels. On the default effort, Opus split a list of 5 items in 3 of 3 runs, and "next" stayed at 147 to 355 characters without growing.
- [ ] Get Sonnet to split task lists again. With the "keep next short" sentence in `PROMPT_REMINDER`, it split only 1 of 7 runs (without that sentence 4 of 5, old rules 6 of 7), and "next" still lists finished items. Haiku is untested.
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
