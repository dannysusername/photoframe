#!/bin/bash
# Launch the full-screen Chromium that IS the photo frame.
#
# Run by photoframe-kiosk.service. Everything about the way it exits matters:
#   - systemd stopping this unit  -> intentional "Exit to Desktop", no restart
#   - Chromium dying on its own   -> a crash, Restart=on-failure brings it back
# so this script must exec Chromium rather than wrapping it in a loop.
set -u

ROOT="${PHOTOFRAME_ROOT:-/home/dannibar/photoframe}"
URL="${PHOTOFRAME_URL:-http://localhost/?role=display}"
HEALTH="${PHOTOFRAME_HEALTH:-http://localhost/api/health}"
PROFILE="$ROOT/data/chromium-kiosk"
LOG="$ROOT/logs/kiosk.log"

export DISPLAY="${DISPLAY:-:0}"
export XAUTHORITY="${XAUTHORITY:-/home/dannibar/.Xauthority}"

mkdir -p "$ROOT/logs" "$PROFILE"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S') kiosk: $*" | tee -a "$LOG"; }

# --- 1. wait for the X server ------------------------------------------------
# graphical.target is reached before lightdm has a usable display, so poll.
for i in $(seq 1 90); do
    if xdpyinfo >/dev/null 2>&1; then
        log "X display $DISPLAY ready after ${i}s"
        break
    fi
    if [ "$i" -eq 90 ]; then log "ERROR: no X display after 90s"; exit 1; fi
    sleep 1
done

# --- 2. wait for the server ---------------------------------------------------
# Never race the server: a kiosk that loads before the API is up shows an error
# page and stays there. Poll the health endpoint instead.
for i in $(seq 1 180); do
    if curl -fsS --max-time 2 "$HEALTH" >/dev/null 2>&1; then
        log "server healthy after ${i}s"
        break
    fi
    if [ "$i" -eq 180 ]; then log "ERROR: server never became healthy"; exit 1; fi
    sleep 1
done

# --- 3. the screen must never go dark or show a screensaver -------------------
xset s off        2>/dev/null
xset s noblank    2>/dev/null
xset -dpms        2>/dev/null

# --- 4. hide the mouse pointer while the frame owns the screen ----------------
# Only for the kiosk's lifetime: the desktop keeps a usable pointer afterwards.
pkill -f 'unclutter -idle 1 -root' 2>/dev/null
unclutter -idle 1 -root >/dev/null 2>&1 &
UNCLUTTER_PID=$!
cleanup() { kill "$UNCLUTTER_PID" 2>/dev/null; }
trap cleanup EXIT INT TERM

# --- 5. never show "Chromium didn't shut down correctly" ----------------------
# A power cut leaves exit_type=Crashed in the profile, which paints a restore
# bubble over the photos on the next boot.
PREFS="$PROFILE/Default/Preferences"
if [ -f "$PREFS" ]; then
    sed -i 's/"exit_type":"[^"]*"/"exit_type":"Normal"/; s/"exited_cleanly":false/"exited_cleanly":true/' "$PREFS" 2>/dev/null
fi

# --- 6. optional: the on-hardware test hook ----------------------------------
# Headless Chromium cannot reach the network on this Pi - any HTTP navigation
# never commits, while data: URLs load instantly - so the hardware tests drive
# THIS browser instead, over the DevTools protocol. Off unless asked for, and
# bound to the loopback interface when it is on.
CDP=()
if [ -n "${PHOTOFRAME_CDP_PORT:-}" ]; then
    CDP=(--remote-debugging-port="$PHOTOFRAME_CDP_PORT"
         --remote-debugging-address=127.0.0.1
         --remote-allow-origins=*)
    log "DevTools protocol enabled on 127.0.0.1:$PHOTOFRAME_CDP_PORT"
fi

log "starting chromium -> $URL"

# --- 7. go ---------------------------------------------------------------------
exec chromium \
    --kiosk \
    --app="$URL" \
    "${CDP[@]}" \
    --user-data-dir="$PROFILE" \
    --window-position=0,0 \
    --start-fullscreen \
    --noerrdialogs \
    --disable-infobars \
    --disable-session-crashed-bubble \
    --disable-features=Translate,TranslateUI,AutofillServerCommunication,OptimizationHints \
    --no-first-run \
    --no-default-browser-check \
    --disable-translate \
    --disable-sync \
    --disable-background-networking \
    --disable-component-update \
    --check-for-update-interval=31536000 \
    --password-store=basic \
    --overscroll-history-navigation=0 \
    --disable-pinch \
    --force-device-scale-factor=1 \
    --autoplay-policy=no-user-gesture-required \
    --enable-gpu-rasterization \
    --ignore-gpu-blocklist \
    >>"$LOG" 2>&1
