#!/bin/sh
# Starts the demonstration copy of OpenCode with the plugin (see demo.ts).
#   demo.sh failed | demo.sh signed-out | demo.sh valid | demo.sh subscriptions | demo.sh no-folder | demo.sh quota-limit | demo.sh no-models | demo.sh old-config | demo.sh oauth-valid | demo.sh oauth-signed-out
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
exec "$ROOT/node_modules/.bin/bun" run "$ROOT/scripts/demo/demo.ts" "$@"
