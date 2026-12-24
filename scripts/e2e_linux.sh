#!/usr/bin/env bash
# The real Linux app in a virtual X display, driven by xdotool as a person would use it: it
# opens a page, a click starts editing a paragraph, typing and Enter save it, and the file on
# disk changes by exactly that text. Then the file changes outside, the page follows, a second
# edit keeps the outside change, and Ctrl+Z takes back only that edit.
#
#   scripts/e2e_linux.sh [path/to/hedit]   # default: builds target/debug/hedit
#
# Needs Xvfb and xdotool (CI: .github/workflows/ci.yml); SHOTS=folder keeps screenshots
# (ImageMagick's import).
set -euo pipefail
cd "$(dirname "$0")/.."

BIN="${1:-}"
if [ -z "$BIN" ]; then
  cargo build --locked -p hedit
  BIN="${CARGO_TARGET_DIR:-target}/debug/hedit"
fi
BIN="$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")"
DIR="$(mktemp -d)"
LOG="$DIR/hedit.log"
PAGE="$DIR/page.html"
trap 'kill "${APP:-}" "${XVFB:-}" 2>/dev/null || true; rm -rf "$DIR"' EXIT

printf '%s\n' '<!doctype html>' '<html><head><meta charset="utf-8"><title>Spec</title></head>' \
  '<body style="margin:0;font:32px sans-serif">' \
  '<p id="first" style="margin:0;padding:24px">The courier arrives in 30 minutes.</p>' \
  '<p id="second" style="margin:0;padding:24px">Second &amp; last.</p>' \
  '</body></html>' > "$PAGE"

export DISPLAY=:97 LANG=C.UTF-8 LC_ALL=C.UTF-8
Xvfb "$DISPLAY" -screen 0 1400x1000x24 -nolisten tcp >/dev/null 2>&1 &
XVFB=$!
for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done

shot() { [ -n "${SHOTS:-}" ] && mkdir -p "$SHOTS" && import -window root "$SHOTS/$1.png" || true; }
fail() {
  echo "FAIL: $*" >&2
  for w in $(xdotool search --pid "${APP:-0}" 2>/dev/null); do echo "  window $w: $(xdotool getwindowname "$w")" >&2; done
  tail -40 "$LOG" >&2 || true
  shot failure
  exit 1
}
wait_for() { # seconds, what, command…
  local tries=$(($1 * 10)) what="$2"; shift 2
  for _ in $(seq "$tries"); do "$@" && return 0; sleep 0.1; done
  fail "$what"
}

"$BIN" "$PAGE" > "$LOG" 2>&1 &
APP=$!
wait_for 30 "no window for page.html" xdotool search --onlyvisible --pid "$APP" >/dev/null
WIN="$(xdotool search --onlyvisible --pid "$APP" | head -1)"
[ "$(xdotool getwindowname "$WIN")" = "page.html — hedit" ] || fail "the window is called $(xdotool getwindowname "$WIN")"
xdotool windowmove "$WIN" 0 0 windowsize "$WIN" 1200 800
sleep 3 # the page and its editing script
kill -0 "$APP" 2>/dev/null || fail "the app exited"
shot opened

edit() { # y of the paragraph, new text
  xdotool mousemove 120 "$1" click 1
  sleep 0.6
  xdotool key ctrl+a
  xdotool type --delay 20 "$2"
  xdotool key Return
}

edit 50 "The courier is early."
wait_for 10 "the first edit wasn't saved" grep -q '>The courier is early.</p>' "$PAGE"
grep -q 'Second &amp; last.' "$PAGE" || fail "the rest of the file changed"
[ "$(grep -c . "$PAGE")" = 6 ] || fail "the file has another number of lines"
shot edited

# The agent rewrites the file; the page reloads, and the next edit keeps its change.
sed -i 's|</body>|<p style="margin:0;padding:24px">Added outside.</p>\n</body>|' "$PAGE"
sleep 2
edit 140 "Second, edited."
wait_for 10 "the second edit wasn't saved" grep -q '>Second, edited.</p>' "$PAGE"
grep -q 'Added outside.' "$PAGE" || fail "the outside change was lost"
grep -q '>The courier is early.</p>' "$PAGE" || fail "the first edit was lost"
shot reloaded

# Ctrl+Z takes back the last edit only.
sleep 1
xdotool key Escape
xdotool key ctrl+z
wait_for 10 "Ctrl+Z didn't undo" grep -q 'Second &amp; last.' "$PAGE"
grep -q 'Added outside.' "$PAGE" || fail "undo lost the outside change"
grep -q '>The courier is early.</p>' "$PAGE" || fail "undo took back more than one edit"
kill -0 "$APP" 2>/dev/null || fail "the app exited"
echo "ok: the Linux app edits, saves, follows outside changes and undoes"
