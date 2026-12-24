# Security

Please don't report security problems in public issues.

Report them privately through GitHub: on the repository page, open **Security → Report a
vulnerability**. You'll get a reply within a week. Once a fix is out, we'll credit you in the
release notes unless you'd rather we didn't.

## What's in scope

hedit opens HTML files that an AI agent, or anyone else, wrote. A page should never be able to do
more than it could in a browser, and saving should never touch more than the person changed.

- Anything that writes outside the opened file, or changes bytes in it that the person didn't edit.
- A page reaching local files it could not read from a `file:` address in a browser, or any of the
  app's own functions, through its address (`hedit:`), its frames or its links.
- A page's own scripts running while **Page scripts** is off.
- A page's own scripts (with Page scripts on) sending editing operations to the app. On the Mac
  the editing script lives in a script world of its own; on Windows and Linux it shares the page's
  world, and its messages are signed with a token no page script should be able to read
  ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-page-and-the-app)). A way around either is in scope.
- Crashes or hangs from parsing untrusted HTML, in the engine or the app.

The app makes no network requests of its own: no update check, no telemetry. A page can load
images, styles and frames from the web, as it would in a browser.

## Supported versions

Only the latest release gets fixes.
