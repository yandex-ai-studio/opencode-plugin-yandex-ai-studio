#!/bin/sh
# Re-records the AI Studio responses that the fake server and the unit tests
# use as fixtures (see README.md next to this script).
#
#   RECORD_PROFILE=<yc profile name> ./record.sh
#
# The script needs a logged-in `yc` and network access. The IAM token stays in
# this shell process: it is sent to AI Studio only and is never written to disk.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
profile=${RECORD_PROFILE:?set RECORD_PROFILE to a yc profile name}
base=${RECORD_BASE_URL:-https://apps.ai.api.cloud.yandex.net/v1}
slug=${RECORD_MODEL_SLUG:-aliceai-llm-flash}

token=$(yc iam create-token --profile "$profile" 2>/dev/null)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

get() {
  curl -sSf -m 30 \
    -H "Authorization: Bearer $token" \
    -H "accept: application/json" \
    ${3:+-H "$3"} \
    "$base/$2" -o "$tmp/$1.json"
}

get subscriptions subscriptions
folder=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["subscriptions"][0]["folder_id"])' "$tmp/subscriptions.json")
get models-codex models-codex "x-folder-id: $folder"
get models models "OpenAI-Project: $folder"
get usage api/codex/usage "x-folder-id: $folder"

body=$(printf '{"model":"gpt://%s/%s/latest","messages":[{"role":"user","content":"Reply with exactly one word: pong"}],"stream":true,"max_tokens":16}' \
  "$folder" "$slug")
curl -sSf -N -m 60 -o "$tmp/chat.txt" \
  -H "Authorization: Bearer $token" \
  -H "Content-Type: application/json" \
  -H "OpenAI-Project: $folder" \
  -d "$body" \
  "$base/chat/completions"
unset token

# Replace account identifiers with stable placeholders, the same ones in
# every file, so the fixtures keep the real response shapes only.
python3 - "$tmp" "$here" <<'PY'
import json
import pathlib
import re
import sys

raw, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
text = {name: (raw / name).read_text(encoding="utf-8")
        for name in ["subscriptions.json", "models-codex.json", "models.json", "usage.json", "chat.txt"]}

sub = json.loads(text["subscriptions.json"])["subscriptions"][0]
replacements = {
    sub["folder_id"]: "b1gfixtures000000000",
    sub["id"]: "assfixturesubscription",
    sub["cloud_id"]: "yc.fixtures.cloud",
    sub["organization_id"]: "yc.organization-manager.fixtures",
    sub.get("tariff_id", ""): "assfixturestariff0000",
}
for key in ["id", "folder_id", "cloud_id", "organization_id", "tariff_id"]:
    sub[key] = replacements[sub[key]]
sub["created_at"] = "2026-01-01T00:00:00.000000Z"
text["subscriptions.json"] = json.dumps({"subscriptions": [sub]}, indent=2) + "\n"

for old, new in replacements.items():
    if old:
        for name in ["models-codex.json", "models.json", "usage.json", "chat.txt"]:
            text[name] = text[name].replace(old, new)

# Chat chunks carry a random completion id; make it stable.
text["chat.txt"] = re.sub(r"chatcmpl-[0-9a-f-]+", "chatcmpl-fixtures00000000000000000000", text["chat.txt"])

(out / "generated").mkdir(exist_ok=True)
for name, body in text.items():
    (out / "generated" / name).write_text(body, encoding="utf-8")
PY

echo "written to $here/generated"
