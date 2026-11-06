#!/bin/bash
# Deploy the photo frame from the development machine to the Pi.
#
#   ./scripts/deploy.sh              full deploy (code + system integration)
#   ./scripts/deploy.sh --code       code only, no systemd/desktop/apt work
#   ./scripts/deploy.sh --no-restart deploy without bouncing the services
#   ./scripts/deploy.sh --force      restart even if an upload is in flight
#
# The upload queue lives in the server's memory, so restarting mid-ingest loses
# whatever has not been committed yet. Unless --force is given, this waits for
# the frame to go idle (nothing arriving, nothing queued, no open batch) before
# it touches the service, and re-checks afterwards that ingest still works.
#
# Never run this ON the Pi. It is an ssh/rsync push from the repo.
set -euo pipefail

PI="${PI_HOST:-pi}"
REMOTE_ROOT="${PI_ROOT:-/home/dannibar/photoframe}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

CODE_ONLY=0
RESTART=1
FORCE=0
UPLOAD_WAIT_SECS="${UPLOAD_WAIT_SECS:-900}"
for a in "$@"; do
    case "$a" in
        --code)       CODE_ONLY=1 ;;
        --no-restart) RESTART=0 ;;
        --force)      FORCE=1 ;;
        *) echo "unknown option: $a"; exit 2 ;;
    esac
done

say() { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }

# Read one field out of /api/health on the Pi.
health() { ssh "$PI" "curl -fsS --max-time 5 http://localhost/api/health" 2>/dev/null || echo '{}'; }
health_field() { health | sed -n "s/.*\"$1\":\([^,}]*\).*/\1/p"; }

# Block until the frame has no upload arriving, queued or processing. Requires
# two consecutive idle samples: a batch can go briefly quiet between the chunks
# of one folder drop, and restarting in that gap would still lose files.
wait_for_idle() {
    [ "$FORCE" -eq 1 ] && { echo "  --force: not waiting for uploads"; return 0; }
    local deadline=$(( SECONDS + UPLOAD_WAIT_SECS ))
    local streak=0 idle q recv batches reported=0
    while [ "$SECONDS" -lt "$deadline" ]; do
        idle=$(health_field idle)
        # A server from before this field existed still reports its queue depth;
        # fall back to that so the first deploy of this change is not stuck.
        if [ -z "$idle" ]; then
            q=$(health_field queue)
            [ "${q:-1}" = "0" ] && idle=true || idle=false
        fi
        if [ "$idle" = "true" ]; then
            streak=$(( streak + 1 ))
            [ "$streak" -ge 2 ] && { echo "  no uploads in flight"; return 0; }
        else
            streak=0
            if [ "$reported" -eq 0 ]; then
                q=$(health_field queue); recv=$(health_field receiving); batches=$(health_field activeBatches)
                echo "  an upload is in progress (receiving=${recv:-?} queued=${q:-?} open batches=${batches:-?})"
                echo "  waiting for it to finish before restarting - photos would be lost otherwise"
                reported=1
            fi
        fi
        sleep 2
    done
    echo "  still busy after ${UPLOAD_WAIT_SECS}s. Not restarting." >&2
    echo "  Re-run when the upload has finished, or pass --force to restart anyway." >&2
    exit 3
}

say "Checking the Pi is reachable"
ssh -o ConnectTimeout=10 "$PI" 'echo "  connected to $(hostname) ($(uname -m))"'

# ---------------------------------------------------------------- system deps
if [ "$CODE_ONLY" -eq 0 ]; then
    say "Making sure the build and runtime packages are present"
    ssh "$PI" 'set -e
      need=""
      for p in build-essential python3 pkg-config libvips-dev libvips42 libheif1 libde265-0 \
               chromium unclutter x11-utils xdotool scrot curl; do
        dpkg -s "$p" >/dev/null 2>&1 || need="$need $p"
      done
      if [ -n "$need" ]; then
        echo "  installing:$need"
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q $need
      else
        echo "  all present"
      fi'
fi

# --------------------------------------------------------------------- code
say "Creating the directory layout"
ssh "$PI" "mkdir -p $REMOTE_ROOT/{app,data/{originals,derived,thumbs,staging},logs,scripts,systemd,desktop}"

say "Syncing application code"
rsync -a --delete --info=stats1 \
    --exclude 'node_modules' \
    --exclude '*.log' \
    "$HERE/app/" "$PI:$REMOTE_ROOT/app/"

say "Syncing scripts, units and desktop files"
rsync -a --info=stats0 "$HERE/scripts/"  "$PI:$REMOTE_ROOT/scripts/"
rsync -a --info=stats0 "$HERE/systemd/"  "$PI:$REMOTE_ROOT/systemd/"
rsync -a --info=stats0 "$HERE/desktop/"  "$PI:$REMOTE_ROOT/desktop/"
for f in README.md AUDIT.md ARCHITECTURE.md TESTING.md; do
    [ -f "$HERE/$f" ] && rsync -a "$HERE/$f" "$PI:$REMOTE_ROOT/$f"
done
[ -d "$HERE/docs" ] && rsync -a --delete "$HERE/docs/" "$PI:$REMOTE_ROOT/docs/"
ssh "$PI" "chmod +x $REMOTE_ROOT/scripts/*.sh"

say "Installing node modules on the Pi (native, built against Debian libvips)"
ssh "$PI" "cd $REMOTE_ROOT/app && SHARP_FORCE_GLOBAL_LIBVIPS=1 npm install --omit=dev --no-audit --no-fund 2>&1 | tail -4
  node -e \"const s=require('sharp');console.log('  sharp',require('sharp/package.json').version,'/ libvips',s.versions.vips);
            console.log('  better-sqlite3',require('better-sqlite3/package.json').version)\""

# --------------------------------------------------------- system integration
if [ "$CODE_ONLY" -eq 0 ]; then
    say "Installing systemd units, sudoers rule, log rotation"
    ssh "$PI" "set -e
      sudo install -m644 $REMOTE_ROOT/systemd/photoframe-server.service /etc/systemd/system/
      sudo install -m644 $REMOTE_ROOT/systemd/photoframe-kiosk.service  /etc/systemd/system/
      sudo install -m440 $REMOTE_ROOT/systemd/photoframe-sudoers        /etc/sudoers.d/photoframe
      sudo visudo -cf /etc/sudoers.d/photoframe
      sudo install -m644 $REMOTE_ROOT/systemd/photoframe-logrotate      /etc/logrotate.d/photoframe
      sudo mkdir -p /etc/systemd/journald.conf.d
      sudo install -m644 $REMOTE_ROOT/systemd/journald-photoframe.conf  /etc/systemd/journald.conf.d/photoframe.conf
      sudo systemctl daemon-reload
      sudo systemctl restart systemd-journald
      sudo systemctl enable photoframe-server.service photoframe-kiosk.service"

    say "Installing desktop launchers and icons"
    ssh "$PI" "set -e
      mkdir -p ~/Desktop ~/.local/share/applications
      for s in 16 24 32 48 64 128 256; do
        sudo mkdir -p /usr/share/icons/hicolor/\${s}x\${s}/apps
        sudo install -m644 $REMOTE_ROOT/desktop/icons/photoframe-\${s}.png \
             /usr/share/icons/hicolor/\${s}x\${s}/apps/photoframe.png
        sudo install -m644 $REMOTE_ROOT/desktop/icons/photoframe-window-\${s}.png \
             /usr/share/icons/hicolor/\${s}x\${s}/apps/photoframe-window.png
      done
      sudo gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
      install -m755 $REMOTE_ROOT/desktop/photoframe.desktop        ~/Desktop/photoframe.desktop
      install -m755 $REMOTE_ROOT/desktop/photoframe-window.desktop ~/Desktop/photoframe-window.desktop
      install -m644 $REMOTE_ROOT/desktop/photoframe.desktop        ~/.local/share/applications/
      install -m644 $REMOTE_ROOT/desktop/photoframe-window.desktop ~/.local/share/applications/
      # PCManFM only offers to run a desktop launcher it trusts.
      gio set ~/Desktop/photoframe.desktop        metadata::trusted true 2>/dev/null || true
      gio set ~/Desktop/photoframe-window.desktop metadata::trusted true 2>/dev/null || true
      update-desktop-database ~/.local/share/applications 2>/dev/null || true"
fi

# ------------------------------------------------------------------- restart
if [ "$RESTART" -eq 1 ]; then
    say "Waiting for the upload queue to drain"
    PHOTOS_BEFORE=$(health_field photos)
    wait_for_idle

    say "Restarting the server"
    ssh "$PI" "sudo systemctl restart photoframe-server.service
      for i in \$(seq 1 40); do
        curl -fsS --max-time 2 http://localhost/api/health >/dev/null 2>&1 && break
        sleep 0.5
      done
      curl -fsS http://localhost/api/health && echo"

    say "Checking nothing was lost"
    PHOTOS_AFTER=$(health_field photos)
    echo "  photos before: ${PHOTOS_BEFORE:-?}   after: ${PHOTOS_AFTER:-?}"
    if [ -n "${PHOTOS_BEFORE:-}" ] && [ -n "${PHOTOS_AFTER:-}" ] && [ "$PHOTOS_AFTER" -lt "$PHOTOS_BEFORE" ]; then
        echo "  WARNING: the library shrank across the restart" >&2
    fi

    say "Restarting the kiosk"
    ssh "$PI" "sudo systemctl restart photoframe-kiosk.service || true"
fi

say "Status"
ssh "$PI" "systemctl is-active photoframe-server.service photoframe-kiosk.service | paste -sd' ' -
  echo '  http://'\$(hostname -I | awk '{print \$1}')'/'"
say "Done"
