#!/bin/bash
# Desktop launcher: put the photo frame back on the screen full-screen.
# Starting the systemd unit is what prevents duplicates - systemd will not
# start a unit that is already running.
set -u
export DISPLAY="${DISPLAY:-:0}"
if sudo -n /usr/bin/systemctl is-active photoframe-kiosk.service >/dev/null 2>&1; then
    # Already up: just make sure it is the window in front.
    xdotool search --class chromium windowactivate %@ >/dev/null 2>&1
    exit 0
fi
sudo -n /usr/bin/systemctl start photoframe-kiosk.service
