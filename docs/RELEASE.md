# Making a release

hedit ships from one commit and one version number to these places:

| Files | Built by | Where |
|---|---|---|
| `hedit-X.Y.Z.dmg` (macOS 13+, universal, signed and notarized) | `scripts/bundle.sh --notarize`, on a Mac or in the release workflow | GitHub Release |
| `hedit-X.Y.Z-x64.msi`, `hedit-X.Y.Z-windows-x64.zip` (Windows 10+) | `scripts/msi.sh`, in the release workflow | GitHub Release |
| `hedit_X.Y.Z_amd64.deb`, `_arm64.deb`, `hedit-X.Y.Z-linux-<arch>.tar.gz` | `scripts/linux.sh`, in the release workflow on Ubuntu 22.04 | GitHub Release |
| Homebrew cask | `scripts/cask.sh` from the `.dmg` | `Casks/hedit.rb` in `meroving/homebrew-tap` |

The app doesn't update itself: people download the next release, or `brew upgrade`.

## Steps

1. **Version.** Set `version` in `app/Cargo.toml` and `package.json` (the workflow refuses a tag
   that doesn't match both), add the version's section to `CHANGELOG.md`, run the checks below,
   commit.
2. **Tag.** `git tag vX.Y.Z && git push origin vX.Y.Z`. Pushing a tag runs nothing by itself.
3. **Build.** Actions → Release → Run workflow, with the tag
   (`gh workflow run release.yml -f tag=vX.Y.Z`). It drafts a GitHub Release, builds every file
   above, installs the `.deb` on both architectures and edits a page with it, and adds
   `SHA256SUMS.txt`. If the `.dmg` was built by hand on a Mac (below), create the release with it
   first and run the workflow with *No .dmg* (`-f no_dmg=true`).
4. **Publish.** Look the draft over (the notes are generated from the commits; put the
   `CHANGELOG.md` section there instead), then publish it.
5. **Homebrew.** The workflow's summary has the cask for that `.dmg`; or
   `scripts/cask.sh --release vX.Y.Z`. Put it in `Casks/hedit.rb` in `meroving/homebrew-tap` and
   push. `brew install --cask meroving/tap/hedit` works from then on.

## Checks before the tag

- [ ] `npm test`, and `HEDIT_SAMPLE=… npm test` on a few large real documents
- [ ] `npm run build` leaves `app/assets/engine.js` unchanged (it was committed with `src/`)
- [ ] CI is green on the commit: macOS, Windows and Linux, the `.msi` install and both `.deb`s
      (the package jobs run on pushes to `main`, or by hand: `gh workflow run ci.yml`)
- [ ] `node scripts/e2e.js` on a Mac
- [ ] By hand, on each system: open a file from the file manager, edit, save, undo; change it
      in another editor while it's open; Preview and a link to another page; page scripts on and off

## The .dmg

The release workflow builds it on GitHub's Mac runner from these repository secrets:

| Secret | What |
|---|---|
| `DEVELOPER_ID_P12` | base64 of a `.p12` with the *Developer ID Application* certificate and its key |
| `DEVELOPER_ID_P12_PASSWORD` | that `.p12`'s password |
| `ASC_KEY_ID`, `ASC_ISSUER_ID` | an App Store Connect API key, for notarization |
| `ASC_KEY_P8` | the key's `.p8`, as text |

On a Mac that holds the certificate it's `scripts/bundle.sh --notarize`, with a login stored once
by `xcrun notarytool store-credentials hedit-notary` (or `NOTARY_KEY_ID`, `NOTARY_ISSUER` and the
key at `NOTARY_KEY`). `scripts/check_signed.sh` checks the result: both architectures, the
signature, the notarization ticket. Then
`gh release create vX.Y.Z target/bundle/hedit-X.Y.Z.dmg --verify-tag --draft --title "hedit X.Y.Z"`.

## Not yet

- The `.msi` and `.zip` aren't signed: Windows SmartScreen says the publisher is unknown until
  there's a code-signing certificate.
- No AppImage or Flatpak: both would have to carry WebKitGTK. The `.tar.gz` uses the system's.
