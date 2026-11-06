#!/bin/bash
# The name the frame answers to on the wi-fi.
#
#   sudo ./scripts/set-frame-name.sh [name]        (run this ON the Pi)
#
# With no argument it uses "photoframe", which makes the frame reachable at
#
#     http://photoframe.local/
#
# from any phone, tablet or computer on the same wi-fi, with no address to
# remember and nothing typed into a router.
#
# HOW IT WORKS. avahi already answers mDNS queries for this machine - that is
# how <hostname>.local works out of the box on a Raspberry Pi. All this does is
# tell avahi to answer to a friendlier name than the system hostname, with
# host-name= in avahi-daemon.conf. The SYSTEM hostname is deliberately left
# alone: the shell prompt, /etc/hosts, ssh and the user's home directory all
# stay exactly as they were.
#
# WHY NOT /etc/avahi/hosts. That file looks like the obvious place for an alias
# and is not: avahi refuses to publish a second name for an address it already
# owns, and logs "avahi_server_add_address failure: Local name collision". It is
# for publishing OTHER machines, not for renaming yourself.
#
# The name is resolved by each device rather than by the router, so it needs no
# DNS server, no router configuration, and no internet - but a device whose
# browser cannot do mDNS will not see it. The frame therefore always shows its
# IP address as well, and never relies on the name alone.
set -euo pipefail

NAME="${1:-photoframe}"
CONF=/etc/avahi/avahi-daemon.conf

if ! [[ "$NAME" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; then
    echo "error: '$NAME' is not a usable name. Letters, digits and hyphens only," >&2
    echo "       starting and ending with a letter or digit, 63 characters at most." >&2
    exit 2
fi
if [ ! -f "$CONF" ]; then
    echo "error: $CONF not found - is avahi-daemon installed?" >&2
    exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
    echo "error: run this with sudo." >&2
    exit 1
fi

say() { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }

say "Backing up $CONF"
BACKUP="$CONF.bak-$(date +%Y%m%d-%H%M%S)"
cp "$CONF" "$BACKUP"
echo "  $BACKUP"

say "Setting the advertised name to '$NAME'"
# Idempotent: drop any host-name line we or anyone else left, then add ours
# directly under [server]. Everything else in the file is preserved.
awk -v name="$NAME" '
  /^[ \t]*host-name[ \t]*=/ { next }                       # drop the old one
  /^[ \t]*#[ \t]*The name this frame answers to/ { next }  # and our comment
  /^[ \t]*#[ \t]*Set by scripts\/set-frame-name\.sh/ { next }
  { print }
  /^\[server\]/ {
      print "# The name this frame answers to on the wi-fi: http://" name ".local/"
      print "# Set by scripts/set-frame-name.sh. The system hostname is unchanged."
      print "host-name=" name
  }
' "$CONF" > "$CONF.new"

# Never leave a half-written config behind: check the section survived.
if ! grep -q "^host-name=$NAME\$" "$CONF.new"; then
    rm -f "$CONF.new"
    echo "error: could not place host-name= under a [server] section in $CONF." >&2
    echo "       The file is untouched. Add 'host-name=$NAME' under [server] by hand." >&2
    exit 1
fi
mv "$CONF.new" "$CONF"
chmod 644 "$CONF"

say "Restarting avahi (this touches nothing the photo frame is doing)"
systemctl restart avahi-daemon
sleep 2

say "Checking the name actually resolves"
if getent hosts "$NAME.local" >/dev/null 2>&1; then
    echo "  $(getent hosts "$NAME.local")"
    echo
    echo "  The frame is now at:  http://$NAME.local/"
else
    echo "  WARNING: $NAME.local did not resolve from the Pi itself." >&2
    echo "  Check: journalctl -u avahi-daemon -n 20" >&2
    echo "  To undo: sudo cp $BACKUP $CONF && sudo systemctl restart avahi-daemon" >&2
    exit 1
fi
