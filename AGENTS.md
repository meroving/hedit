# Instructions for coding agents

Context for AI coding agents (and people) working on hedit. `CLAUDE.md` is a link to this file.

## Commits

When a change is done and verified, commit it at once, without asking. Stage only the files you
changed; leave anything else in the working tree alone. The message is one prose sentence saying
what the app now does (see `git log`), no prefix, no body.

## Build & test

Rust is pinned by `rust-toolchain.toml`; Node 18 or later for the engine.

```sh
npm install && npm test                       # the engine: src/doc.js, session.js, engine.js
HEDIT_SAMPLE=path/to/doc.html npm test        # + every element of a real document round-trips unchanged
npm run build                                 # src/ → app/assets/engine.js; commit both after changing src/
cargo run -- page.html                        # the app
cargo test                                    # files, encodings, saving, serving, the engine in the app
cargo clippy --all-targets -- -D warnings     # on a Mac add --features drive
cargo fmt -p hedit -- --check                 # only the app: --all would rewrite vendor/gpui
cargo deny check                              # licenses, advisories, crate sources (deny.toml)
node scripts/e2e.js [--shots dir] [--only w]  # Mac: the real app, driven by mouse and keyboard; takes the front ~15 s
scripts/e2e_linux.sh [binary]                 # Linux: the same in Xvfb with xdotool
scripts/bundle.sh [--install|--signed|--notarize]   # Mac: hedit.app, and a .dmg for others
scripts/msi.sh                                # Windows (Git Bash, WiX 5): .msi and .zip
scripts/linux.sh                              # Linux: .deb and .tar.gz for this machine's architecture
scripts/cask.sh target/bundle/hedit-X.Y.Z.dmg # Homebrew cask for a release
swift packaging/icon.swift                    # Mac: draws the icons for all three systems
```

On Linux the build needs `libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libxdo-dev`.
Releases: [docs/RELEASE.md](docs/RELEASE.md).

## Layout

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the full map. In short:

- `src/` is the engine and the editing script, in JavaScript. The engine parses with parse5 and
  turns edits into the smallest source patch; `client.js` runs in the page.
- `app/` is the Rust app. `document.rs`, `engine.rs`, `file.rs` and `serve.rs` are shared;
  `mac/` is the Mac app (GPUI + WKWebView + JavaScriptCore), `shell/` the Windows and Linux one
  (tao + wry + QuickJS).
- `vendor/gpui` is patched GPUI 0.3.0 (`PATCHES.md`); leave it alone unless the change is about it.

## Conventions

- A save changes only what the person changed. Tests for the engine and for saving check exact
  bytes.
- The page's own scripts must never reach the app. On the Mac the editing script has its own
  content world; on Windows and Linux it shares the page's, and `app/src/shell/channel.js` signs
  its messages with a per-window token. Don't add a way for the page to call the app outside it.
  The client ignores events with `isTrusted` false.
- `src/client.js` runs in three places: the Mac app (its `hedit` message handler), the
  Windows/Linux shell (`heditChannel`, with the in-page bar), and the browser (`bin/hedit.js`).
  Changes to it keep all three working.
- Code under `#[cfg(target_os = "macos")]` and `#[cfg(not(target_os = "macos"))]` must both
  build: CI checks macOS, Windows and Linux.
- Text people see (buttons, status, errors) is short and plain.
- Comments say why, in full sentences; no history of how the code got here.
