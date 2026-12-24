#!/usr/bin/env bash
# Builds target/bundle/hedit.app.
#
#   scripts/bundle.sh             # for this Mac: its processor only, signed ad hoc
#   scripts/bundle.sh --install   # and copies it to /Applications
#   scripts/bundle.sh --signed    # for others: arm64 + x86_64, Developer ID, in a .dmg
#   scripts/bundle.sh --notarize  # and notarized by Apple, so it opens without warnings
#
# --signed finds the Developer ID certificate in the keychain; SIGN_IDENTITY names another.
# --notarize needs a login, kept in the keychain by
#   xcrun notarytool store-credentials hedit-notary
# (NOTARY_PROFILE names another), or an Apple API key: NOTARY_KEY_ID=… NOTARY_ISSUER=…, with
# the key in ~/.appstoreconnect/private_keys/AuthKey_<id>.p8 or at NOTARY_KEY.
# ARCHS="aarch64" builds one architecture only.
set -euo pipefail
cd "$(dirname "$0")/.."

INSTALL= SIGNED= NOTARIZE=
case "${1:-}" in
  "") ;;
  --install) INSTALL=1 ;;
  --signed) SIGNED=1 ;;
  --notarize) SIGNED=1 NOTARIZE=1 ;;
  *) echo "usage: scripts/bundle.sh [--install | --signed | --notarize]" >&2; exit 2 ;;
esac

# What a release needs is checked first, not after minutes of building.
if [ -n "$SIGNED" ]; then
  ARCHS="${ARCHS:-aarch64 x86_64}"
  if [ -z "${SIGN_IDENTITY:-}" ]; then
    found="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' | sort -u)"
    case "$(printf '%s' "$found" | grep -c '')" in
      1) SIGN_IDENTITY="$found" ;;
      0) echo "no Developer ID Application certificate in the keychain" >&2; exit 1 ;;
      *) printf 'several Developer ID certificates; choose one with SIGN_IDENTITY:\n%s\n' "$found" >&2; exit 1 ;;
    esac
  fi
  command -v cargo-about >/dev/null || { echo "cargo-about is needed for a release (brew install cargo-about)" >&2; exit 1; }
else
  ARCHS="${ARCHS:-$(uname -m | sed s/arm64/aarch64/)}"
fi
if [ -n "$NOTARIZE" ]; then
  if [ -n "${NOTARY_KEY_ID:-}" ]; then
    notary=(--key "${NOTARY_KEY:-$HOME/.appstoreconnect/private_keys/AuthKey_$NOTARY_KEY_ID.p8}"
            --key-id "$NOTARY_KEY_ID" --issuer "${NOTARY_ISSUER:?NOTARY_KEY_ID needs NOTARY_ISSUER}")
  else
    notary=(--keychain-profile "${NOTARY_PROFILE:-hedit-notary}")
  fi
  if ! xcrun notarytool history "${notary[@]}" >/dev/null; then
    echo "Apple's notary service can't be used with this login; see the top of scripts/bundle.sh" >&2
    exit 1
  fi
fi

VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)"
IDENTITY="${SIGN_IDENTITY:--}"
OUT=target/bundle
APP="$OUT/hedit.app"

bins=()
for arch in $ARCHS; do
  triple="$arch-apple-darwin"
  rustup target add "$triple" >/dev/null 2>&1 || true
  MACOSX_DEPLOYMENT_TARGET=13.0 cargo build --release --locked -p hedit --target "$triple"
  bins+=("target/$triple/release/hedit")
done

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
lipo -create -output "$APP/Contents/MacOS/hedit" "${bins[@]}"
cp packaging/hedit.icns "$APP/Contents/Resources/"
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$(git rev-list --count HEAD)/" packaging/Info.plist > "$APP/Contents/Info.plist"
if [ -n "$SIGNED" ]; then
  # The licenses of what is inside ask for their texts to travel with it.
  cargo fetch --locked --quiet
  cargo about generate --frozen --manifest-path app/Cargo.toml -c about.toml packaging/about.hbs \
    -o "$APP/Contents/Resources/THIRD-PARTY-LICENSES.txt"
  cat app/assets/engine-licenses.txt >> "$APP/Contents/Resources/THIRD-PARTY-LICENSES.txt"
fi

# Notarization wants a secure timestamp; an ad hoc signature can't have one.
STAMP=--timestamp; [ "$IDENTITY" = - ] && STAMP=--timestamp=none
codesign --force --options runtime "$STAMP" --entitlements packaging/entitlements.plist --sign "$IDENTITY" "$APP"
codesign --verify --strict "$APP"
echo "Built $APP $VERSION ($(lipo -archs "$APP/Contents/MacOS/hedit"), $(du -sh "$APP" | cut -f1 | tr -d ' '))"

if [ -n "$INSTALL" ]; then
  LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
  rm -rf /Applications/hedit.app
  cp -R "$APP" /Applications/
  # Finder's Open With lists the installed copy, not also the one it came from.
  "$LSREGISTER" -u "$PWD/$APP" || true
  "$LSREGISTER" -f /Applications/hedit.app
  echo "Installed /Applications/hedit.app"
fi
[ -n "$SIGNED" ] || exit 0

# The app beside an Applications link: installed by dragging one onto the other.
DMG="$OUT/hedit-$VERSION.dmg"
STAGE="$OUT/dmg"
rm -rf "$STAGE" "$DMG"
mkdir -p "$STAGE"
if [ -n "$NOTARIZE" ]; then
  # The app is notarized by itself first, so that the copy in the .dmg carries its ticket and
  # opens offline too.
  ditto -c -k --keepParent "$APP" "$OUT/hedit.zip"
  xcrun notarytool submit "$OUT/hedit.zip" "${notary[@]}" --wait
  xcrun stapler staple "$APP"
  rm "$OUT/hedit.zip"
fi
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname hedit -srcfolder "$STAGE" -ov -format UDZO "$DMG"
rm -rf "$STAGE"
codesign --force --timestamp --sign "$IDENTITY" "$DMG"
if [ -n "$NOTARIZE" ]; then
  xcrun notarytool submit "$DMG" "${notary[@]}" --wait
  xcrun stapler staple "$DMG"
fi
echo "Built $DMG"
scripts/check_signed.sh ${NOTARIZE:+--notarized}
