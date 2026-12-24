# Contributing

Thanks for wanting to help. Bug reports, fixes and small improvements are all welcome. For
anything bigger (a new kind of edit, a change to how files are saved, a new system), open an
issue first so we can agree on the shape before you write the code.

## Build and test

You need [rustup](https://rustup.rs) and Node 18 or later, on macOS 13 or later, Windows 10 or
later (with the MSVC build tools) or Linux. `rust-toolchain.toml` pins the compiler, so the first
build installs the right one. On Linux, also WebKitGTK's build packages:

```sh
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libxdo-dev
```

```sh
npm install && npm test                            # the engine (src/)
npm run build                                      # src/ → app/assets/engine.js, after changing src/
cargo run -- page.html                             # the app
cargo test                                         # its tests
cargo clippy --all-targets -- -D warnings          # must be clean (on a Mac add --features drive)
cargo fmt -p hedit -- --check                      # only the app: --all would rewrite vendor/gpui
node scripts/e2e.js                                # Mac: the real app, driven by mouse and keyboard
scripts/e2e_linux.sh                               # Linux: the same in Xvfb (xvfb, xdotool, x11-utils)
```

CI runs all of these on every pull request (`.github/workflows/ci.yml`), on all three systems.
What each file does, and why the odd parts are the way they are, is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Rules that matter here

- **The file is the user's.** A save changes only the characters the person changed; everything
  else stays byte for byte. Changes to the engine or to saving come with a test that shows the
  exact bytes before and after. `HEDIT_SAMPLE=path/to/doc.html npm test` checks that every
  element of a real document round-trips unchanged; run it on a few large ones.
- **Page scripts stay away from the app.** The page's own scripts must not be able to save, read
  local files they couldn't in a browser, or drive the editing script
  ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-page-and-the-app)). A change to serving, to
  the channel or to the client's event handling says in its pull request how it keeps that.
- **`app/assets/engine.js` is built.** Change `src/`, run `npm run build`, and commit both.
- **No network.** The app makes no requests of its own: no update check, no telemetry.
- **All three systems.** The Mac app and the Windows/Linux shell share `document.rs`, `engine.rs`,
  `file.rs` and `serve.rs`. A change there builds and passes on all three; CI will tell you.

## Working with a coding agent

Patches written with Claude Code, Codex, Cursor or any other agent are welcome; much of this
codebase was written that way. The rules are the same as for any patch.

- [AGENTS.md](AGENTS.md) is the agent's briefing: the commands, the layout and the conventions.
  Claude Code reads it through `CLAUDE.md`, a link to the same file.
- Have it run the tests itself, including the end-to-end test on your system. If a test fails,
  the code is wrong until shown otherwise: don't let it loosen an assertion or delete a test.
- New behaviour comes with a test that fails without it. Bugs come with a test that reproduces
  them.
- No new dependencies without a reason in the pull request; `cargo deny check` must pass. Leave
  `vendor/` alone unless the change is about GPUI itself.
- Read the whole diff yourself before you send it, and write the description in your own words:
  what changed, why, and how you checked it. Say that an agent helped, and which one.

## Pull requests

- One change each, with a message that says what changed, in plain words, as the history does.
- Add or update tests.
- By sending a pull request you agree to license your work under the project's
  [MIT license](LICENSE).

## Reporting bugs

Use the bug template. The most useful reports have the system and its version, the steps, and,
if a file came back wrong, a copy of it before and after (strip anything private). Security
problems go through [SECURITY.md](SECURITY.md), not public issues.
