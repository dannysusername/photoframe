#!/bin/bash
# Desktop launcher: open the management UI in an ordinary resizable window,
# so the Pi desktop can be used normally alongside it.
set -u
export DISPLAY="${DISPLAY:-:0}"
ROOT="${PHOTOFRAME_ROOT:-/home/dannibar/photoframe}"
PROFILE="$ROOT/data/chromium-window"
URL="http://localhost/"

# One window only: raise the existing one instead of spawning a second.
if pgrep -f -- "--user-data-dir=$PROFILE" >/dev/null 2>&1; then
    xdotool search --class chromium windowactivate %@ >/dev/null 2>&1
    exit 0
fi

# Wait briefly for the server, so double-clicking right after boot works.
for i in $(seq 1 30); do
    curl -fsS --max-time 2 http://localhost/api/health >/dev/null 2>&1 && break
    sleep 1
done

mkdir -p "$PROFILE"
exec chromium \
    --app="$URL" \
    --user-data-dir="$PROFILE" \
    --window-size=1280,860 \
    --window-position=200,80 \
    --no-first-run \
    --no-default-browser-check \
    --disable-features=Translate,TranslateUI \
    --password-store=basic \
    --disable-background-networking \
    --disable-component-update \
    >>"$ROOT/logs/window.log" 2>&1
