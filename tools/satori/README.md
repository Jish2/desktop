# Satori tab CLI

Satori's built-in local agent lets a CLI organize tabs in the browser you are
already using. It does not start a browser, automate page content, or use a
remote debugging protocol.

## Build and enable

Follow the [signed local build pipeline](../../docs/local-build-pipeline.md).
With an existing engine, link the new modules and refresh prefs and strings
first (a fresh `npm run init` already imports the modules):

```sh
for file in src/zen/common/sys/SatoriAgent*.sys.mjs; do
  test -e "engine/${file#src/}" || ln -s "$PWD/$file" "engine/${file#src/}"
done
npm run ffprefs
python3 scripts/copy_language_pack.py en-US
make full
```

Quit Satori, run `make install`, and launch the app normally. In **Settings →
Advanced → Local agent access**, turn on **Allow agents to control Satori**.
The setting takes effect without restarting.

## Install the CLI and skill

From the checkout (Python 3.8+; no third-party libraries):

```sh
install -d "$HOME/.local/bin"
install -m 755 tools/satori/satori "$HOME/.local/bin/satori"
satori status
```

Make sure `~/.local/bin` is on `PATH`. The CLI discovers registered Zen/Satori
profiles. If you use a custom profile or more than one enabled profile, pass
`--profile DIR` or set `SATORI_PROFILE` to the **Root Directory** in
`about:profiles` (not the Local Directory).

The opt-in agent instructions live in [`skills/satori/SKILL.md`](skills/satori/SKILL.md).
Use the skill loader where managed. Otherwise copy the `skills/satori/`
directory into `~/.claude/skills/` for Claude Code or `~/.agents/skills/` for
Codex (including its `agents/openai.yaml` opt-in policy). Invoke `/satori`
(Claude Code) or `$satori` (Codex) in the chat where you want it. On a harness
that doesn't honor user-only skills, attach the file to that chat instead.

## Scope and cleanup

- `satori --help` lists commands. `--json` works before or after the command.
- `tabs` defaults to the active Space; `--all` includes all Spaces in regular
  windows. Essential tabs have no owning Space. Zen's synced copies of a tab
  share one ID. List again after browser restarts or manual reorganization.
- `open URL --space NAME` switches to that Space and opens a background tab
  there; it accepts only HTTP(S) and uses the destination's default container.
  An explicit destination overrides Space Routing for that initial load.
- Moving a selected tab follows it. Moving a tab out of a folder detaches it
  from the folder; moving does not change its Firefox container. `unessential`
  unpins into the active Space; `pin` on an Essential keeps it pinned there.
  Split-view layout changes are left to the browser UI.
- `dedupe` and `stale --older 3d` preview by default. `--close` applies the
  currently computed plan; `--dry-run` always wins. For a reviewed plan, use
  `close ID...` with the exact approved IDs instead of recomputing it. Cleanup
  ignores pinned, selected (as close candidates), grouped, and busy/media tabs.
  Duplicates match exact HTTP(S) URLs in the same window, Space, and container;
  the active or most recently accessed tab wins. Normal browser close prompts
  and undo-close behavior still apply.

## Local protocol

The server binds an OS-assigned port on `127.0.0.1` only. The profile root has
`satori-agent.json` (owner-only `0600` on Unix), containing `{version, port,
token, pid}`. Disabling access closes the listener and removes the file; each
start creates a fresh token. Keep this file out of logs, chats, and backups
shared with others. It grants access to sensitive tab titles and URLs, even
though private windows and page content are excluded.

Clients send HTTP/1.1 `POST /cmd`, `Content-Type: application/json`,
`Authorization: Bearer <token>`, and a `Content-Length`. Request JSON is
`{"cmd":"tabs","args":{"all":true}}`. Replies are `{"result":…}` or
`{"error":"…"}` with an HTTP error status. Requests with web origins, a
nonliteral Host, or missing/incorrect authorization are rejected. Clients
should not retry mutations automatically; relist after a timeout.
