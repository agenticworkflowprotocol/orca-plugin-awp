# Run against a real Orca

The automated tests use fakes: `test/*.spec.ts` a fake host, `src/*.test.ts*` Orca's mock host.
This folder holds what was used to run the plugin once in a real Orca desktop app (1.4.323, Linux
x64, under Xvfb), with a separate `HOME` so nothing of the user's own Orca or agent setup is touched.

`stand-in-agent.py` takes the place of the `claude` CLI. It makes no model call. It runs the hooks
Orca installs in `~/.claude/settings.json` (SessionStart, UserPromptSubmit, Stop), sets the idle
terminal title Orca waits for before it pastes a prompt, and writes the output files that
`agent-script.json` names for a prompt. So Orca's real path is exercised (launch in a terminal,
prompt paste, status events, follow-up text), but no model and no real agent CLI.

Steps, with an isolated `HOME=$H`:

1. Extract the Orca AppImage (`--appimage-extract`) and start `squashfs-root/orca-ide` with
   `HOME=$H`. On a server: under `Xvfb`, with `--no-sandbox --disable-gpu`.
2. Put the stand-in on the PATH of login shells as `claude`: copy it to `$H/bin/claude`, add
   `export PATH="$HOME/bin:$PATH"` to `$H/.bash_profile`, and copy `agent-script.json` to
   `$H/fake-agent-script.json`.
3. `orca-ide repo add --path <a git repository with the examples in .awp/>`, then
   `orca-ide plugin dev load <this repository>` and approve the printed fingerprint.
4. Drive the worker the way the panel does, for example
   `orca-ide plugin dev request local.awp awp.run --data '{"workspaceId":"…","file":".awp/release-gate.workflow.yaml","inputs":"{\"component\":\"billing-api\"}"}'`,
   then `awp.overview`, `awp.answer`, `awp.decide`, `awp.cancel`, `awp.resume`.

What this run showed, and what it did not cover, is in the main README under "How this was tested".
