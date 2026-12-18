#!/bin/sh
# Starts the demonstration copy of OpenCode with the plugin (see demo.ts).
#   demo.sh failed | demo.sh signed-out | demo.sh valid
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
exec "$ROOT/node_modules/.bin/bun" run "$ROOT/scripts/auth_demo/demo.ts" "$@"
