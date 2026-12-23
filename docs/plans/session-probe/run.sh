#!/bin/bash
# The live experiment of ../plugin-session-api.md: what a copy of a plugin can
# do with the sessions of its server of OpenCode through `ctx.session`. One
# isolated server, a session of one directory made through the HTTP API, and
# a window in another directory: the server makes a copy of the plugin there,
# and the copy works with the sessions and writes what it saw to the log.
#
# Usage, from the root of the repository:
#   bash docs/plans/session-probe/run.sh [port]
#
# The server, the data and the config of the experiment live in a separate
# directory and touch nothing of the OpenCode of this machine. The helpers of
# the stand `docs/plans/bus-probe` are used: the log, the manifest of the
# plugin and the window in a pseudoterminal.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
BUS="$HERE/../bus-probe"
REPO_NODE_MODULES="${REPO_NODE_MODULES:-$HERE/../../../node_modules}"
P="${P:-/tmp/opencode/session-probe}"
PORT="${1:-41733}"

# The data of the previous run is dropped: the count of sessions is part of the result.
rm -rf "$P/data"
mkdir -p "$P"/{config,data,state,cache,a,b,run}
rm -rf "$P/probe"
mkdir -p "$P/probe"
cp "$HERE/index.ts" "$BUS"/{log.ts,package.json} "$P/probe/"
ln -sfn "$REPO_NODE_MODULES" "$P/probe/node_modules"

export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1
export OPENCODE_CONFIG_DIR="$P/config" XDG_CONFIG_HOME="$P/config" XDG_DATA_HOME="$P/data" XDG_STATE_HOME="$P/state" XDG_CACHE_HOME="$P/cache"
export OPENCODE_CONFIG_CONTENT="{\"plugins\":[{\"package\":\"$P/probe\"}]}"
export PROBE_LOG="$P/probe.log"
# A throwaway password of this server, the same for the window and the requests below.
export OPENCODE_PASSWORD="probe-$PORT-throwaway"
unset DISPLAY WAYLAND_DISPLAY

if (echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "port $PORT is busy"; exit 1; fi
: > "$P/probe.log"

(cd "$P/run" && nohup opencode serve --hostname 127.0.0.1 --port "$PORT" > "$P/server.out" 2>&1 & echo $! > "$P/server.pid")
for _ in $(seq 1 60); do (echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break; sleep 0.5; done
echo "server pid $(cat "$P/server.pid"), port $PORT"

# The HTTP API of the server is asked the way the client of OpenCode does: basic auth with the password.
api() { curl -s --max-time 20 -H "Authorization: Basic $(printf 'opencode:%s' "$OPENCODE_PASSWORD" | base64 -w 0)" "$@"; }

# A session of the second directory, made through the HTTP API of the server.
api -X POST "http://127.0.0.1:$PORT/api/session" -H "x-opencode-directory: $P/b" -H "content-type: application/json" -d '{}' > "$P/session-b.json"
echo "the session of the second directory: $(jq -c '.data | {id, directory: .location.directory}' "$P/session-b.json" 2>/dev/null) (the header of the directory did not take: the server made it in its own directory, which is another one for the copy all the same)"

# A window of the first directory: the server makes a copy of the plugin for it.
python3 "$BUS/pty-run.py" 160 50 "$P/a" "$P/win-a.out" 14 -- opencode --server "http://127.0.0.1:$PORT" > "$P/pty-a.out" 2>&1 &
WINDOW=$!

# What the server says about the sessions while it still runs: every page of the list.
sleep 8
: > "$P/http-pages"
CURSOR=""
for _ in 1 2 3 4 5 6 7 8; do
  if [ -z "$CURSOR" ]; then api "http://127.0.0.1:$PORT/api/session" > "$P/page.json"
  else api -G "http://127.0.0.1:$PORT/api/session" --data-urlencode "cursor=$CURSOR" > "$P/page.json"; fi
  jq -c '.data' "$P/page.json" >> "$P/http-pages"
  CURSOR="$(jq -r '.cursor.next // empty' "$P/page.json")"
  [ -z "$CURSOR" ] && break
done
jq -s 'add' "$P/http-pages" > "$P/sessions.json"
SWITCHED="$(jq -r '[.[] | select(.model != null and (.model.id | contains("folder-one"))) | .id][0] // empty' "$P/sessions.json")"
[ -n "$SWITCHED" ] && api "http://127.0.0.1:$PORT/api/session/$SWITCHED/message" > "$P/messages.json"

wait "$WINDOW"
kill "$(cat "$P/server.pid")" 2>/dev/null
sleep 1
pkill -f "opencode serve --hostname 127.0.0.1 --port $PORT" 2>/dev/null

echo "=== the log of the experiment: $P/probe.log"
jq -r 'select(.msg != "setup") | "\(.ts[11:23]) \(.msg) | \(.dir | sub(".*/session-probe/";"")) | \(del(.ts, .role, .pid, .msg, .dir) | tostring | .[0:260])"' "$P/probe.log"
echo "=== the sessions through the HTTP API of the server, every page: $(jq 'length' "$P/sessions.json") sessions"
jq -c '[.[] | {dir: (.location.directory | sub(".*/session-probe/";"")), model: .model, t: .time.updated}] | group_by(.dir) | map({dir: .[0].dir, sessions: length, withModel: ([.[] | select(.model != null)] | length), models: ([.[] | select(.model != null) | .model.id] | unique)})' "$P/sessions.json"
echo "=== is the switched session of the first directory among the newest? its place in the list (0 is the newest): $(jq '([to_entries[] | select(.value.model != null and (.value.model.id | contains("folder-one"))) | .key] | first) // "not found"' "$P/sessions.json"); the oldest time $(jq '[.[].time.updated] | min' "$P/sessions.json"), the newest $(jq '[.[].time.updated] | max' "$P/sessions.json")"
echo "=== the messages of the switched session, which was switched twice to the same model (did every switch add one?): $(jq -c '[.data[] | {type, model}]' "$P/messages.json" 2>/dev/null | cut -c1-240)"
