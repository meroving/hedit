#!/usr/bin/env bash
# Checks target/bundle/hedit.app and its .dmg as another Mac would.
#
#   scripts/check_signed.sh               # says what is still missing
#   scripts/check_signed.sh --notarized   # fails unless both are notarized
set -uo pipefail
cd "$(dirname "$0")/.."
APP=target/bundle/hedit.app
DMG="target/bundle/hedit-$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1).dmg"
failed=0
check() { # what, command…
  local what="$1" out; shift
  if out="$("$@" 2>&1)"; then echo "ok    $what"; else echo "FAIL  $what"; echo "$out" | sed 's/^/      /'; failed=1; fi
}
info="$(codesign -dvv "$APP" 2>&1)"
has() { grep -q "$1" <<< "$info"; }
check "the app's signature is whole" codesign --verify --deep --strict "$APP"
check "signed with a Developer ID" has "^Authority=Developer ID Application"
check "with the hardened runtime" has "flags=.*runtime"
check "with a secure timestamp" has "^Timestamp="
check "for Apple silicon and Intel" lipo "$APP/Contents/MacOS/hedit" -verify_arch arm64 x86_64
check "the .dmg's signature is whole" codesign --verify "$DMG"
if [ "${1:-}" = --notarized ]; then
  check "the app is notarized" spctl --assess --type execute "$APP"
  check "the app carries its ticket" xcrun stapler validate -q "$APP"
  check "the .dmg is notarized" spctl --assess --type open --context context:primary-signature "$DMG"
  check "the .dmg carries its ticket" xcrun stapler validate -q "$DMG"
elif spctl --assess --type execute "$APP" 2>/dev/null; then
  echo "ok    the app is notarized"
else
  echo "note  not notarized: other Macs will refuse to open it (scripts/bundle.sh --notarize)"
fi
exit $failed
