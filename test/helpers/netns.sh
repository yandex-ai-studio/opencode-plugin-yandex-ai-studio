#!/bin/sh
# Runs a command with the network cut down to loopback. Used for the tests
# that start the real `opencode`: the fake AI Studio listens on 127.0.0.1 and
# is reachable, everything else is not.
#
# Linux: a network namespace of its own. The command runs in it together with
# its children, and a connection to any address outside fails at once.
# Other systems run the command as is; the isolation test reports that.
#
# Usage: sh test/helpers/netns.sh <command> [args...]

if [ "$(uname -s)" != "Linux" ]; then
  exec "$@"
fi

# Already inside a network namespace with loopback only (a container).
interfaces=$(ls /sys/class/net 2>/dev/null)
if [ "$interfaces" = "lo" ]; then
  exec "$@"
fi

if ! error=$(unshare --map-root-user --net true 2>&1); then
  echo "netns.sh: cannot create a network namespace; the tests would reach the network." >&2
  echo "netns.sh: unshare: $error" >&2
  echo "netns.sh: unprivileged user namespaces must be allowed (sysctl kernel.unprivileged_userns_clone, or AppArmor on Ubuntu 24.04)." >&2
  exit 70
fi

exec unshare --map-root-user --net sh -c 'ip link set lo up || exit 70; exec "$@"' sh "$@"
