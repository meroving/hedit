#!/usr/bin/env bash
# hedit for Windows (x64), in Git Bash on Windows (CI: .github/workflows/ci.yml, release.yml):
#
#   scripts/msi.sh   # target/bundle/hedit-<version>-x64.msi: packaging/windows/hedit.wxs says what it installs
#                    # target/bundle/hedit-<version>-windows-x64.zip: hedit.exe and the licenses, to run as is
#
# Needs WiX 5 (dotnet tool install --global wix --version 5.0.2) and cargo-about for the
# third-party licenses (cargo install --locked cargo-about --features cli). Not signed yet: Windows shows its unknown
# publisher warning until a code-signing certificate is set up.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)"
OUT=target/bundle
WORK=target/msi
MSI="$OUT/hedit-$VERSION-x64.msi"
ZIP="$OUT/hedit-$VERSION-windows-x64.zip"

command -v wix >/dev/null || { echo "WiX is needed: dotnet tool install --global wix --version 5.0.2" >&2; exit 1; }
command -v cargo-about >/dev/null || { echo "cargo-about is needed (cargo install --locked cargo-about --features cli)" >&2; exit 1; }

cargo build --release --locked -p hedit

rm -rf "$WORK"
mkdir -p "$WORK/licenses" "$OUT"
cp LICENSE "$WORK/licenses/LICENSE.txt"
# MIT, Apache and BSD ask for their notices to travel with the binary. The list covers every
# system's crates (about.toml), which a build for one doesn't download.
cargo fetch --locked --quiet
cargo about generate --frozen --manifest-path app/Cargo.toml -c about.toml packaging/about.hbs \
  -o "$WORK/licenses/THIRD-PARTY-LICENSES.txt"
cat app/assets/engine-licenses.txt >> "$WORK/licenses/THIRD-PARTY-LICENSES.txt"

# WiX reads a harvest path from the .wxs's folder: give it a whole one (Windows' form in Git Bash).
licenses="$(cd "$WORK/licenses" && { pwd -W 2>/dev/null || pwd; })"
rm -f "$MSI"
wix build packaging/windows/hedit.wxs -arch x64 \
  -d Version="$VERSION" \
  -d Exe=target/release/hedit.exe \
  -d Icon=packaging/windows/hedit.ico \
  -d Licenses="$licenses" \
  -o "$MSI"
echo "$MSI"

# The same program without installing: unzip anywhere and run hedit.exe.
STAGE="$WORK/hedit-$VERSION"
mkdir -p "$STAGE"
cp target/release/hedit.exe "$STAGE/"
cp -R "$WORK/licenses" "$STAGE/"
rm -f "$ZIP"
(cd "$WORK" && powershell.exe -NoProfile -Command "Compress-Archive -Path 'hedit-$VERSION' -DestinationPath 'hedit.zip'")
mv "$WORK/hedit.zip" "$ZIP"
echo "$ZIP"
