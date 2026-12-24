<p align="center"><img src="docs/icon.png" width="128" height="128" alt="hedit's app icon"></p>

<h1 align="center">hedit</h1>

Make small fixes to AI-generated HTML documents (specs, PRDs, mockups, reports) right on the
page, without asking the agent for every typo. For Mac, Windows and Linux.

Open an HTML file and it shows the page with a thin editing layer. Click any text and type,
Enter saves. The change is written back to the **source file as a minimal patch**: only the
characters you changed are replaced. Formatting, entities, comments, self-closing SVG tags and
everything else stay byte-for-byte as the agent wrote them, so a one-word fix is a one-line
`git diff`, and the agent keeps working on the same file afterwards.

Free and open source, under the [MIT license](LICENSE).

## Get it

Every file is on the [latest release](https://github.com/meroving/hedit/releases/latest).

- **Mac**: the `.dmg`, universal (Apple silicon and Intel), macOS 13 or later, signed and
  notarized. Or `brew install --cask meroving/tap/hedit`.
- **Windows**: the `.msi`, Windows 10 or later, 64-bit. It installs for you alone (no
  administrator) and adds hedit to **Open with** for `.html` files. The `.zip` has the same
  program to run without installing. Neither is signed yet, so Windows says the publisher is
  unknown: choose *More info* → *Run anyway*. hedit needs the WebView2 runtime, which comes with
  Windows 11 and current Windows 10.
- **Linux**: the `.deb` for Debian, Ubuntu 22.04 or later and the like (x86_64 or arm64):
  `sudo apt install ./hedit_*.deb`. For other systems, the `.tar.gz` runs on any with WebKitGTK
  4.1 and GTK 3; its `install.sh` adds it to your apps in `~/.local`.
- Or build it yourself: see [Build](#build).

To open HTML files in hedit on a double click: on a Mac, select one in Finder, press Cmd+I,
choose hedit under "Open with", then **Change All**. On Windows, *Open with* → *Choose another
app* → hedit, *Always*. On Linux, your file manager's *Open With* → hedit, set as default.

## What you can do

| Action | How |
|---|---|
| Edit text | Click text, type. **Enter** saves, **Esc** cancels, **Shift+Enter** line break. Cmd/Ctrl+B and Cmd/Ctrl+I work. Paste is plain text. |
| Select a block | Click it (blocks without text just get selected). **Parent** / Shift+Enter selects the enclosing element. **Cmd/Ctrl+click** adds a block to the selection or takes it out, **Shift+click** selects the blocks from the last one to this one (e.g. list items), and dragging draws a lasso over the blocks it touches. |
| Move | ↑ ↓ buttons or **Alt+↑ / Alt+↓** (swaps with the sibling). Several blocks next to each other move together. |
| Duplicate | Button or **Cmd/Ctrl+D** (copy on the next line, same indent). Several blocks next to each other are copied as a whole after themselves. |
| Delete | Button or **Delete** (removes the whole line). With several blocks selected, all go at once, in one undo step. |
| Note for AI | Button or **N**: writes `<!-- TODO(agent): … -->` above the element. Then tell the agent "apply the TODO(agent) notes". |
| Undo / Redo | **Cmd/Ctrl+Z**, **Cmd/Ctrl+Shift+Z** (for as long as the window is open) |
| Use the page normally | **Preview** button or **Cmd/Ctrl+E** |
| Run the page's own scripts | **Page scripts** in the toolbar on a Mac, **Scripts** in the corner bar on Windows and Linux; off at first |
| Open, close | **Cmd/Ctrl+O**, **Cmd/Ctrl+W**; **Cmd/Ctrl+R** reloads the file |

If the file changes on disk (e.g. the agent edited it), the page reloads by itself. Undo steps
and text you are still typing are carried over to the new version. If the agent rewrote the very
block you are typing in, your text stays on screen and nothing is saved.

Files in other encodings (windows-1251, UTF-16) keep them.

## How it works

1. The engine (`src/doc.js`) parses the file with [parse5](https://github.com/inikulin/parse5)
   with source locations and makes a copy where every element has a `data-hedit-id`. That copy
   and the editing script only exist in the window.
2. On save the editing script (`src/client.js`) sends the edited element's children as a tree of
   text, comments, new HTML and references to existing elements by id.
3. The engine rebuilds only that element: unchanged children are copied from the source, and
   changed text replaces only the characters that differ, so entities and line endings around it
   stay. Browsers and parse5 implement the same HTML parsing algorithm, so the page matches the
   engine's tree; where it doesn't (a script changed it), the edit is refused.
4. `src/session.js` keeps undo as patches, and moves them over outside changes.

Block operations (move, duplicate, delete, note) are plain splices of source ranges.

The app (`app/`) is Rust. It runs the engine in an embedded JavaScript engine, so there is no
Node in it, and does the files, encodings and windows. On a Mac it's a
[GPUI](https://www.gpui.rs) window around a WKWebView, with the engine in JavaScriptCore; on
Windows and Linux a [tao](https://github.com/tauri-apps/tao) window around
[wry](https://github.com/tauri-apps/wry) (WebView2, WebKitGTK), with the engine in QuickJS. The
page is served from a `hedit:` address as a sandboxed origin: it can show local images and styles,
but its scripts can't read local files or reach the editor, even when they are on.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the details.

## Limits

- Static HTML. Content created by the page's own JavaScript isn't in the source and can't be
  edited (it is read as an unknown element).
- No attribute/style/SVG editing: ask the agent for those, via a note.
- Edits that join two blocks (selecting across paragraphs) aren't supported; edit one block at
  a time.
- Ids are positional: after a structural change the page reloads.
- With page scripts off, a block that has a `<script>` directly inside it can't be edited.
- Pages in frames are shown but can't be edited. With page scripts off, an `<iframe srcdoc>`
  inside another frame stays empty.
- On Windows and Linux, very large pages (a few MB) open more slowly than on a Mac: QuickJS is an
  interpreter, where JavaScriptCore compiles.
- macOS 13, Windows 10 (with WebView2) or a Linux with WebKitGTK 4.1, or later.

## Build

You need [rustup](https://rustup.rs) and Node 18 or later. `rust-toolchain.toml` pins the
compiler, so the first build installs the right one. On Linux, also WebKitGTK's build packages:

```sh
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev libxdo-dev   # Debian, Ubuntu
```

Then:

```sh
npm install && npm test                    # the engine
npm run build                              # src/ → app/assets/engine.js, after changing src/ (committed)
HEDIT_SAMPLE=path/to/doc.html npm test     # + check every element of a real doc round-trips unchanged
cargo run -- page.html                     # the app
cargo test && cargo clippy --all-targets   # its tests
node scripts/e2e.js [--shots dir] [--only words]  # Mac: the real app, driven by mouse and keyboard; takes the front for ~15 s
scripts/e2e_linux.sh                       # Linux: the same, in a virtual X display (Xvfb, xdotool)
```

On a Mac, all of these are tasks in Zed (`task: spawn`; `.zed/tasks.json`).

Packages, each in `target/bundle/` (they need `cargo install --locked cargo-about --features cli`, for the third-party
licenses):

```sh
scripts/bundle.sh --install    # Mac: builds hedit.app for this Mac and copies it to /Applications
scripts/bundle.sh --notarize   # Mac: a universal .dmg, Developer ID signed and notarized
scripts/msi.sh                 # Windows (Git Bash, WiX 5): the .msi and the .zip
scripts/linux.sh               # Linux: the .deb and the .tar.gz
```

[docs/RELEASE.md](docs/RELEASE.md) says how a release is made.

`node bin/hedit.js <file.html>` does the same as the app in your browser, from a small local
server. It handles UTF-8 only, and files outside the document's folder (`../`) don't load.

`vendor/gpui` is a patched copy of GPUI 0.3.0 (Apache-2.0): see its `PATCHES.md`.

## Contributing

Bug reports, fixes and small improvements are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
Security problems go through [SECURITY.md](SECURITY.md).
