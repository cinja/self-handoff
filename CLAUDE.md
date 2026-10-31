# Session Handoff

Claude Code mod; all logic is in `hooks/register.js`, tests are in `tests/`, open work is in `ROADMAP.md`.

- Run `claude plugin validate .` and `claude plugin test` before every commit; unit tests use stubs, so verify behavior changes in a live run too.
- Mod API facts come from the `.d.ts` Claude Code generates in `.claude-plugin/types/` (gitignored), which outranks the online docs.
- Compact and clear must run after `turn.complete`, never inside the tool call.
- Rule changes go in `GUIDANCE` and `PROMPT_REMINDER`; check them with a live run whose prompt never mentions the mod, because model behavior can't be unit tested.
- Never let Claude pick a model or effort on its own judgment; this is a product decision.
- Keep the plugin `name` stable, because changing it breaks installs; bump `version` in `plugin.json` for each release, and never set it in `marketplace.json`.
- Update the README's limitations when behavior changes.
- Code, comments, and docs are in English; messages shown to users are currently German.
- Conventional Commits; branch names `<type>/<short-description>`; LF line endings.
