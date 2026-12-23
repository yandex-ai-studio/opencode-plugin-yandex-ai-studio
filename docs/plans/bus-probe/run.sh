#!/bin/bash
# The live experiment of ../plugin-bus-cross-window-events.md: one isolated
# server with the probe plugin and three windows in three directories. Every
# copy of the plugin writes to one log: when it starts, what it receives.
#
# Usage, from the root of the repository:
#   bash docs/plans/bus-probe/run.sh [port] [seconds]
#
# The server, the data and the config of the experiment live in a separate
# directory and touch nothing of the OpenCode of this machine.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_NODE_MODULES="${REPO_NODE_MODULES:-$HERE/../../../node_modules}"
P="${P:-/tmp/opencode/bus-probe}"
PORT="${1:-41731}"
SECONDS_TO_RUN="${2:-24}"
WINDOWS=3

mkdir -p "$P"/{config,data,state,cache,a,b,c,run}
rm -rf "$P/probe"
mkdir -p "$P/probe"
cp "$HERE"/{index.ts,tui.tsx,rpc.ts,log.ts,package.json} "$P/probe/"
ln -sfn "$REPO_NODE_MODULES" "$P/probe/node_modules"

export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1
export OPENCODE_CONFIG_DIR="$P/config" XDG_CONFIG_HOME="$P/config" XDG_DATA_HOME="$P/data" XDG_STATE_HOME="$P/state" XDG_CACHE_HOME="$P/cache"
export OPENCODE_CONFIG_CONTENT="{\"plugins\":[{\"package\":\"$P/probe\"}]}"
export PROBE_LOG="$P/probe.log"
# A throwaway password of this server, the same for the windows (the server refuses clients without it).
export OPENCODE_PASSWORD="probe-$PORT-throwaway"
unset DISPLAY WAYLAND_DISPLAY

if (echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "port $PORT is busy"; exit 1; fi
: > "$P/probe.log"

(cd "$P/run" && nohup opencode serve --hostname 127.0.0.1 --port "$PORT" > "$P/server.out" 2>&1 & echo $! > "$P/server.pid")
for _ in $(seq 1 60); do (echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break; sleep 0.5; done
echo "server pid $(cat "$P/server.pid"), port $PORT"

: > "$P/windows.pid"
for d in a b c; do
  nohup python3 "$HERE/pty-run.py" 160 50 "$P/$d" "$P/win-$d.out" "$((SECONDS_TO_RUN + 20))" -- opencode --server "http://127.0.0.1:$PORT" > "$P/pty-$d.out" 2>&1 &
  echo $! >> "$P/windows.pid"
  sleep 1
done

sleep "$SECONDS_TO_RUN"

kill $(cat "$P/windows.pid" | tr '\n' ' ') 2>/dev/null
kill "$(cat "$P/server.pid")" 2>/dev/null
sleep 1
pkill -f "opencode --server http://127.0.0.1:$PORT" 2>/dev/null
pkill -f "opencode serve --hostname 127.0.0.1 --port $PORT" 2>/dev/null
rm -f "$P/windows.pid"

echo "=== the log of the experiment: $P/probe.log"
echo "--- the copies the server made"
jq -r 'select(.msg=="setup" and .role=="server") | "\(.ts[11:23]) copy for \(.dir|sub(".*/bus-probe/";""))"' "$P/probe.log"
echo "--- which copy answers the windows"
jq -r 'select(.role=="tui" and (.msg=="method hello answered" or .msg=="method hello failed")) | "\(.ts[11:23]) window \(.dir|sub(".*/bus-probe/";"")) <- \(.answeredBy // .error|tostring|sub(".*/bus-probe/";""))"' "$P/probe.log"
echo "--- for every event (by the directory of the sender): which copies received it"
jq -r 'select(.role=="server" and .msg=="RECEIVED through ctx.event.subscribe") | "\(.event.location.directory|sub(".*/bus-probe/";"")) -> \(.dir|sub(".*/bus-probe/";""))"' "$P/probe.log" | sort | uniq -c
