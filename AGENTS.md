# Zen / Satori: what goes where

Zen Browser work spans two stores. Pick by the kind of change:

- **This repo (zen-browser/desktop fork)**: engine/source changes —
  C++, `src/` front-end, patches, build scripts, anything that ships in
  the app bundle. Debugging notes for mod/app work live in
  `docs/zen-mods-debugging.md`.
- **yadm dotfiles (`yadm add` / `yadm commit` from `$HOME`)**: user
  configuration — Sine mods in the profile
  (`Library/Application Support/zen/Profiles/.../chrome/sine-mods/...`),
  `~/.config/zen/*`, prefs. Check with `yadm list -a | grep sine-mods`
  before creating any new repo for these files.

When a fix touches both (e.g. a mod workaround plus a real engine fix),
commit each half in its own store and cross-reference the commits.

# Before you build, sync, or debug

Read the doc for the task, not just the code. These exist because the
corresponding mistakes were made and cost hours:

- **Syncing to a newer Firefox/Zen** → `docs/ff-sync-runbook.md`.
  Patches apply to `engine/` with fuzzy matching and can silently keep
  part of a change; a regenerated patch can drop a rule the old build
  had. Never merge with an unexplained test failure.
- **Building or installing a local app you will actually use** →
  `docs/local-build-pipeline.md`. `npm run build` + `npm run package`
  is ad hoc signed with no entitlements, which breaks passkeys and
  Touch ID. Use `scripts/build-satori-local.sh`.
- **Debugging a Sine mod** → `docs/zen-mods-debugging.md`, and run
  `sine-mod-doctor` against the installed app first. A copied profile
  does not load `.uc.js` mods unless the window URL matches the mod's
  `include` patterns.
- **Writing or fixing browser-chrome tests** →
  `.cursor/skills/zen-feature-testing/SKILL.md`. Assert what is
  visible (computed style, layout height), not only that state was
  produced. To run several test dirs at once, use
  ordinary `make test-parallel` in the shared checkout (see
  `docs/parallel-testing.md`), or `auto test` for independent `src/zen`
  threads; the shared runner needs the
  harness patch in `src/testing/mochitest/port-base.patch`.
- **Editing or browser-testing `src/zen` in T3 Code** → read
  `.cursor/skills/zen-feature-testing/SKILL.md` before source edits. In T3
  worktree threads, `auto checkout` binds the existing worktree to this
  thread's named, private test runtime automatically. Shared-main T3 calls
  receive an internal source-snapshot fallback. Read
  `docs/thread-isolated-testing.md` for lifecycle, scope, and diagnostics;
  keep ordinary builds in the main checkout and keep irrelevant shared
  binaries, native code, and app installations unchanged.
- **Signing, entitlements, passkeys** → `docs/macos-fork-passkeys.md`.

Verify a change in the **installed** bundle, not only in
`engine/obj-*/dist/`; the packaged app lays resources out differently.
Passkeys work only in a Developer ID signed build, so a local test
install that skips signing cannot validate them.

## Desktop automation rules

When an agent drives this browser through `computer_windows`, `computer_screenshot`,
`computer_click`, or `computer_type`, Satori is almost always the wrong target. Satori
is your daily driver, so an agent mutating it can close a Space, reorder tabs, or type
into a live page you are using.

- **`open <url>` is not automation.** Handing a URL to the OS at your request — including
  into your running Satori — goes through the normal browser handler and involves no
  agent input into the session. Do not refuse it on automation grounds, and do not go
  hunting for a "safe" browser instead; that wastes the request and is what happens when
  this rule is misread.
- **Screenshot capture is observational and always allowed**, including of the active
  window. This is how an agent reads state without touching it.
- **Input mutation requires the separate test app.** The Tau `computer-use` extension
  only permits input when the target is an exact `PID:nnnn`, is not the active window,
  and its executable is `/tmp/Satori-UITest-Signed.app/Contents/MacOS/zen` (override with
  `TAU_SATORI_TEST_EXECUTABLE`). Those checks live in the global extension, which is the
  correct place for the mechanism.
- **Never disable the guard to make a test pass.** `TAU_COMPUTER_GUARD_SATORI=false` and
  a test executable pointed at `/Applications/Satori.app` are the two ways this protection
  silently stops protecting your live browser. Both are process-wide env vars, so a
  parallel test session that sets them affects every agent process that inherits them.

# Pull requests

Create pull requests from this checkout against the personal fork, `Jish2/desktop`. Use `dev` as the base branch unless the user names another branch.

Before creating a PR, pass `--repo Jish2/desktop` explicitly and verify that the resulting URL starts with `https://github.com/Jish2/desktop/pull/`.

Create a PR against `zen-browser/desktop` only when the user explicitly requests an upstream Zen Browser PR in the current message.
