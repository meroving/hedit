#!/usr/bin/env bash
# hedit for Linux, for the machine's own architecture (x86_64 or aarch64):
#
#   scripts/linux.sh   # target/bundle/hedit_<version>_<amd64|arm64>.deb
#                      # target/bundle/hedit-<version>-linux-<x86_64|aarch64>.tar.gz
#
# The .deb is for Debian, Ubuntu and the like: apt installs WebKitGTK with it. The .tar.gz holds
# the same files for any other system that has WebKitGTK 4.1 (webkit2gtk4.1 on Fedora,
# webkit2gtk-4.1 on Arch): its install.sh copies them into ~/.local.
#
# Needs WebKitGTK's build packages (CONTRIBUTING.md lists them), dpkg-dev, and cargo-about for the
# third-party licenses (cargo install --locked cargo-about --features cli). CI builds both architectures on Ubuntu 22.04,
# so they run on systems with its glibc (2.35) or newer.
set -euo pipefail
cd "$(dirname "$0")/.."

ID=app.hedit.hedit
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64) DEB_ARCH=amd64 ;;
  aarch64) DEB_ARCH=arm64 ;;
  *) echo "only x86_64 and aarch64 so far" >&2; exit 1 ;;
esac
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' app/Cargo.toml | head -1)"
OUT=target/bundle
WORK=target/linux
ROOT="$WORK/root"

command -v cargo-about >/dev/null || { echo "cargo-about is needed (cargo install --locked cargo-about --features cli)" >&2; exit 1; }
command -v dpkg-shlibdeps >/dev/null || { echo "dpkg-dev is needed (apt install dpkg-dev)" >&2; exit 1; }

cargo build --release --locked -p hedit
BIN="${CARGO_TARGET_DIR:-target}/release/hedit"

rm -rf "$WORK"
mkdir -p "$ROOT/usr/bin" "$ROOT/usr/share/applications" "$ROOT/usr/share/metainfo" "$ROOT/usr/share/doc/hedit" "$OUT"
install -m 755 "$BIN" "$ROOT/usr/bin/hedit"
strip "$ROOT/usr/bin/hedit"
install -m 644 "packaging/linux/$ID.desktop" "$ROOT/usr/share/applications/"
sed -e "s/__VERSION__/$VERSION/" -e "s/__DATE__/$(date -u +%Y-%m-%d)/" \
  "packaging/linux/$ID.metainfo.xml" > "$ROOT/usr/share/metainfo/$ID.metainfo.xml"
for px in 256 512; do
  mkdir -p "$ROOT/usr/share/icons/hicolor/${px}x${px}/apps"
  install -m 644 "packaging/linux/icon-$px.png" "$ROOT/usr/share/icons/hicolor/${px}x${px}/apps/$ID.png"
done
# MIT, Apache and BSD ask for their notices to travel with the binary. The list covers every
# system's crates (about.toml), which a build for one doesn't download.
cargo fetch --locked --quiet
cargo about generate --frozen --manifest-path app/Cargo.toml -c about.toml packaging/about.hbs \
  -o "$ROOT/usr/share/doc/hedit/THIRD-PARTY-LICENSES.txt"
cat app/assets/engine-licenses.txt >> "$ROOT/usr/share/doc/hedit/THIRD-PARTY-LICENSES.txt"
install -m 644 LICENSE "$ROOT/usr/share/doc/hedit/copyright"
find "$ROOT" -type d -exec chmod 755 {} +

# The .deb: what it needs is what the binary links, as dpkg-shlibdeps finds it.
mkdir -p "$WORK/debian" "$ROOT/DEBIAN"
printf 'Source: hedit\n\nPackage: hedit\nArchitecture: any\n' > "$WORK/debian/control"
depends="$(cd "$WORK" && dpkg-shlibdeps -O -e root/usr/bin/hedit 2>/dev/null | sed -n 's/^shlibs:Depends=//p')"
[ -n "$depends" ] || { echo "dpkg-shlibdeps found no dependencies" >&2; exit 1; }
cat > "$ROOT/DEBIAN/control" <<CONTROL
Package: hedit
Version: $VERSION
Architecture: $DEB_ARCH
Maintainer: Dmitry Eibozhenko <noreply@github.com>
Installed-Size: $(du -sk --exclude=DEBIAN "$ROOT" | cut -f1)
Depends: $depends
Section: editors
Priority: optional
Homepage: https://github.com/meroving/hedit
Description: Fix AI-generated HTML documents in place
 Click any text in an HTML page and type; Enter saves. Each change is written
 back to the source file as a minimal patch, so a one-word fix is a one-line
 diff and the agent that wrote the file keeps working on it.
CONTROL
DEB="$OUT/hedit_${VERSION}_$DEB_ARCH.deb"
rm -f "$DEB"
dpkg-deb --root-owner-group --build "$ROOT" "$DEB" >/dev/null
rm -rf "$ROOT/DEBIAN"
echo "$DEB (depends: $depends)"

# The .tar.gz: the same files, with an installer for the person's own account.
NAME="hedit-$VERSION-linux-$ARCH"
STAGE="$WORK/$NAME"
mkdir -p "$STAGE"
cp -R "$ROOT/usr/." "$STAGE/"
cat > "$STAGE/install.sh" <<'INSTALL'
#!/bin/sh
# Installs hedit for this account: ~/.local/bin/hedit, its launcher entry and icons.
# Needs WebKitGTK 4.1 (libwebkit2gtk-4.1 or webkit2gtk4.1 from the system's packages).
set -e
here="$(cd "$(dirname "$0")" && pwd)"
dest="${PREFIX:-$HOME/.local}"
mkdir -p "$dest/bin" "$dest/share"
cp "$here/bin/hedit" "$dest/bin/hedit"
cp -R "$here/share/." "$dest/share/"
sed -i "s|^Exec=hedit|Exec=$dest/bin/hedit|" "$dest/share/applications/app.hedit.hedit.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$dest/share/applications" 2>/dev/null || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q "$dest/share/icons/hicolor" 2>/dev/null || true
echo "Installed $dest/bin/hedit"
INSTALL
chmod 755 "$STAGE/install.sh"
TARBALL="$OUT/$NAME.tar.gz"
tar -C "$WORK" -czf "$TARBALL" "$NAME"
echo "$TARBALL"
