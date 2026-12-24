#!/bin/sh
# Starts as root only to take ownership of the data folder, then runs everything
# as PUID:PGID.
set -e

echo "Starting web2rtsp $APP_VERSION"

PUID=${PUID:-99}
PGID=${PGID:-100}

mkdir -p /config /tmp/web2rtsp /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix
rm -f /tmp/.X11-unix/X* /tmp/.X*-lock
# Only files with the wrong owner are touched. Just looking at the thousands of files in the browser
# profiles takes minutes on a slow disk, so there the owner of the folder speaks for all of them.
# It belongs to root until chown -R changes it last, so when that is cut short, the next start does it again.
# shellcheck disable=SC2016
find /config \
  -path '/config/streams/*/profile' -prune \( ! -user "$PUID" -o ! -group "$PGID" \) -exec sh -c '
    echo "Changing the owner of the browser profiles. This can take minutes on a slow disk."
    chown -h 0:0 "$@" && chown -hR "$0" "$@"' "$PUID:$PGID" {} + \
  -o \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} + \
  || echo "Could not change the owner of some files in /config. Check the folder's permissions if saving fails."
chown "$PUID:$PGID" /tmp/web2rtsp

# The optional backup folder. Docker makes a missing one for root only. It can be on
# another computer that does not answer, so nothing waits for this.
{
  if [ -d /backup ] && ! setpriv --reuid "$PUID" --regid "$PGID" --clear-groups test -w /backup; then
    chown "$PUID:$PGID" /backup || echo "Could not change the owner of /backup. Give user $PUID permission to write there."
  fi
} &

# A graphics device belongs to a group whose number differs per server.
groups=$PGID
for device in /dev/dri/renderD*; do
  [ -c "$device" ] && groups="$groups,$(stat -c %g "$device")"
done

# NET_ADMIN is optional. It lets a stream have its own address on the network.
caps=
if setpriv --inh-caps=+net_admin --ambient-caps=+net_admin true 2>/dev/null; then
  caps="--inh-caps=+net_admin --ambient-caps=+net_admin"
fi

export HOME=/tmp/web2rtsp
# tini runs as the same user as the app. A root tini could not pass the stop
# signal on, because the container has no permission to signal other users.
# shellcheck disable=SC2086
exec setpriv --reuid "$PUID" --regid "$PGID" --groups "$groups" $caps -- tini -- node server/index.js
