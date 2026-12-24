#!/usr/bin/env bash
# Prints the Homebrew cask (packaging/homebrew/hedit.rb) for a release .dmg.
#
#   scripts/cask.sh [hedit-X.Y.Z.dmg]   # prints the cask; default target/bundle/hedit-<version>.dmg
#   scripts/cask.sh --release vX.Y.Z    # for that GitHub Release's .dmg, downloaded to target/cask/
#
# The checksum has to be of the very file on the release, so pass the .dmg you uploaded.
set -euo pipefail
cd "$(dirname "$0")/.."

DMG="${1:-}"
if [ "$DMG" = --release ]; then
  RELEASE="${2:?--release needs a tag}"
  [[ $RELEASE =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "release must look like vX.Y.Z" >&2; exit 1; }
  rm -rf "target/cask/$RELEASE" && mkdir -p "target/cask/$RELEASE"
  gh release download "$RELEASE" -R meroving/hedit --pattern 'hedit-*.dmg' --dir "target/cask/$RELEASE"
  DMG="$(ls "target/cask/$RELEASE"/hedit-*.dmg | head -1)"
fi
[ -n "$DMG" ] || DMG="target/bundle/hedit-$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1).dmg"
[ -f "$DMG" ] || { echo "no such .dmg: $DMG" >&2; exit 1; }
VERSION="$(basename "$DMG" | sed -n 's/^hedit-\(.*\)\.dmg$/\1/p')"
[ -n "$VERSION" ] || { echo "can't read the version from $(basename "$DMG") (want hedit-X.Y.Z.dmg)" >&2; exit 1; }
SHA="$(shasum -a 256 "$DMG" | cut -d' ' -f1)"
sed -e "s/__VERSION__/$VERSION/" -e "s/__SHA256__/$SHA/" -e "1,/^cask /{/^#/d;}" packaging/homebrew/hedit.rb
