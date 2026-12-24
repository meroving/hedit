# How hedit is built

The README has the short version. This is for changing the code.

## The parts

| Path | What it is |
|---|---|
| `src/doc.js` | The engine: parses a file with parse5, numbers its elements, and turns an edit into the smallest source patch |
| `src/session.js` | Undo and redo as patches, carried over outside changes |
| `src/engine.js` | The engine's API for the app (`load`, `apply`, `undo`, …), JSON in and out |
| `src/client.js` | The editing script that runs in the page: selection, typing, the block bar, keys |
| `app/assets/engine.js` | `src/engine.js` and parse5 in one file, made by `npm run build` and committed |
| `bin/hedit.js` | The same in a browser, from a small Node server (UTF-8 only) |
| `app/src/document.rs` | One open file: its bytes, encoding, the engine, saving, and what changed on disk |
| `app/src/engine.rs` | The engine in JavaScriptCore (Mac) or QuickJS (Windows, Linux) |
| `app/src/file.rs` | Reading, decoding and writing files: the encoding, and the save that replaces the file in one step |
| `app/src/serve.rs` | What the page's address serves, and the headers that keep page scripts away from files |
| `app/src/mac/` | The Mac app: GPUI windows, menus, the bar above the page, and the WKWebView |
| `app/src/shell/` | The Windows and Linux app: tao windows and wry web views |
| `vendor/gpui` | GPUI 0.3.0 with a few patches (`PATCHES.md`) |
| `packaging/` | Icons, the Mac `Info.plist`, the WiX source, the Linux launcher entry, the Homebrew cask |
| `scripts/` | Building the engine, the packages, and the end-to-end tests |

## A save

1. The page is the document with a `data-hedit-id` on every element, made by the engine from
   what is on disk. The editing script is added by the app, not to the page's source.
2. Enter in an edited block: the script sends the block's children as a tree of text, new HTML,
   comments and the ids of elements it kept.
3. The engine compares that with the element's source: kept children are copied as they were,
   and changed text replaces only the characters that differ. Anything it can't place (a page
   script added nodes, an edit spans two blocks) is refused, and the page shows why.
4. The app writes the patched bytes back in the file's own encoding, to a temporary file next to
   it, and puts that in the file's place in one step (`file.rs`). Before each save it takes in
   what changed on disk, so the patch goes onto the file as it is now, never onto an older copy;
   a file that was moved or deleted isn't written again.

## The page and the app

The page is served from `hedit://file/<absolute path>` (WebView2's form of a custom scheme on
Windows is `http://hedit.file/…`), so its relative links reach the files around it, as from a
`file:` address. `serve.rs` sends every page and frame with a `sandbox` policy, so the page is
its own origin: its scripts can show local images and styles but not read them. When page
scripts are off, `script-src 'none'` stops them, in frames too.

The editing script must be able to save; page scripts must not.

- **Mac**: the editing script runs in a WKContentWorld of its own. Only that world has the
  message handler that saves, and the page's scripts can't see its variables or replace its
  functions.
- **Windows, Linux**: WebView2 and WebKitGTK, through wry, have no separate world for an injected
  script, so the editing script shares the page's. `app/src/shell/channel.js` runs first, at
  document start, before any page script. It keeps the native `postMessage` and `JSON.stringify`
  in its closure, and every message it sends carries a 128-bit token made for that window.
  The app drops any message without the token, or from any address but the document's own.
  `window.hedit` and the reply functions are defined non-writable, and the editing script ignores
  events a script made (`isTrusted`). The app's own keys (Ctrl+O, W, R, Q) and Preview's links
  reach the app through the same channel.

Links in the editing view do nothing; in Preview, a link to another HTML file opens it in a new
window, and web and mail links open in the default browser. Pages never navigate away from the
document.

## The engine in the app

The app has no Node. It runs `app/assets/engine.js` in an embedded JavaScript engine and calls
it with JSON:

- **Mac**: JavaScriptCore, through its C API, with the JIT. A 2 MB page loads in well under a
  second.
- **Windows, Linux**: QuickJS (`rquickjs`). JavaScriptCore is not on Windows, and creating a
  JavaScriptCore context in the same process as WebKitGTK stops WebKitGTK from loading pages.
  QuickJS is an interpreter, so a few MB of HTML take seconds to open.

## Windows and Linux

`app/src/shell/mod.rs` is one event loop for all windows. wry asks for pages and passes
messages from handlers that may not hold a document, so both are sent to the loop as events
and answered there. A file watcher (`notify`) per window tells it when the file changes, and
the reload waits 150 ms for a writer to finish.

There is no bar above the page: the editing script shows its own corner bar for the status,
undo, redo, page scripts and Preview. Dialogs are `rfd` on Windows and GTK's on Linux.
On Windows, WebView2 keeps its data in `%LOCALAPPDATA%\hedit\WebView2`.

## Tests

- `npm test`: the engine, including round trips of every element of real documents
  (`HEDIT_SAMPLE=…`).
- `cargo test`: files, encodings, saving, serving, the engine in the app, and the shell's channel.
- `node scripts/e2e.js`: the Mac app, driven with the real mouse and keyboard.
- `scripts/e2e_linux.sh [binary]`: the Linux app in Xvfb, driven with xdotool: an edit, a save,
  an outside change and an undo.
- CI (`.github/workflows/ci.yml`) runs all of them, plus a Windows start-up check, an install of
  the `.msi`, and an install of the `.deb` on x86_64 and arm64.
