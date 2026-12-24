# Changelog

## 0.3.0

The first public release.

- Windows and Linux: hedit runs there too, as an `.msi`, a `.zip`, `.deb`s for x86_64 and arm64,
  and a `.tar.gz`, with the same editing as on a Mac.
- Several blocks: Cmd/Ctrl+click, Shift+click and a lasso select them; they move, duplicate and
  delete together, in one undo step.
- Pages inside `<iframe srcdoc>` show while page scripts are off.
- Frames' own scripts stay off while page scripts are off, as the page's do.
