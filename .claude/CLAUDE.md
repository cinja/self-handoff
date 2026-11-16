# Session Handoff

Claude Code mod; all logic is in `hooks/register.js`, tests are in `tests/`.

- Run `claude plugin validate .` and `claude plugin test` before every commit.
- Mod API facts come from the `.d.ts` Claude Code generates in `.claude-plugin/types/` (gitignored), which outranks the online docs.
- Compact and clear must run after `turn.complete`, never inside the tool call.
- Keep the plugin `name` stable, because changing it breaks installs; bump `version` in `plugin.json` for each release, and never set it in `marketplace.json`.
- Update the README's limitations when behavior changes.
- Write code, docs, and messages shown to users in English; this is an English project.
- Conventional Commits; branch names `<type>/<short-description>`; LF line endings.
