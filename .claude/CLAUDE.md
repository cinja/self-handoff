# Self Handoff

Claude Code mod; all logic is in `hooks/register.ts`, tests are in `tests/`.

- Run `claude plugin validate . --strict` and `claude plugin test` before every commit.
- Mod API facts come from the `.d.ts` Claude Code generates in `.claude-plugin/types/` (gitignored), which outranks the online docs.
- Declare every `$.state` key in `types/self-handoff.d.ts`, the contract `plugin.json` names under `types`.
- Start the clear outside the `tool.call` hook, through `$.clock.after`; the engine refuses `command.run` inside it.
- Keep the plugin `name` stable, because changing it breaks installs; bump `version` in `plugin.json` for each release.
- Ship no `marketplace.json`; users install the plugin by its git address with `/plugin install cinja/self-handoff`.
- Update the README's limitations when behavior changes.
- Write code, docs, and messages shown to users in English; this is an English project.
- Conventional Commits; branch names `<type>/<short-description>`; LF line endings.
