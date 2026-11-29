#!/usr/bin/env bash
# End-to-end smoke test for the orbit-steel Browser Sandbox.
#
#   ./smoke.sh                         token is read from the VM over SSH
#   STEEL_TOKEN=... ./smoke.sh         explicit token
#   STEEL_HOST=... STEEL_PORT=...      override endpoint
#
# Checks, in order: bearer auth on REST + CDP WebSocket, session creation,
# navigation, JavaScript eval, click, screenshot, /files round-trip, release,
# file cleanup, direct-port isolation, and container memory.
set -euo pipefail

HOST=${STEEL_HOST:-192.168.211.240}
PORT=${STEEL_PORT:-8443}
SSH_TARGET=${STEEL_SSH_TARGET:-orbit@$HOST}
BASE="http://$HOST:$PORT"

if [[ -z ${STEEL_TOKEN:-} ]]; then
  STEEL_TOKEN=$(ssh -o BatchMode=yes "$SSH_TARGET" "sudo sed -n s/^STEEL_TOKEN=//p /opt/orbit-steel/.env")
fi
[[ -n $STEEL_TOKEN ]] || { echo "no token" >&2; exit 1; }
AUTH=(-H "Authorization: Bearer $STEEL_TOKEN")

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

PASS=0
step() { printf '\n[%s] %s\n' "$1" "$2"; }
ok()   { PASS=$((PASS + 1)); printf '  PASS %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; exit 1; }
expect() { [[ $1 == "$2" ]] || fail "$3 (got $1, want $2)"; ok "$3"; }

status() { curl -sS -o /dev/null -m 20 -w '%{http_code}' "$@"; }
body()   { curl -sS -m 60 "$@"; }

command_run() {
  local payload=$1
  curl -sS -m 90 "${AUTH[@]}" \
    -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $(python3 -c 'import uuid;print(uuid.uuid4())')" \
    -d "$payload" "$BASE/v1/sessions/$SESSION_ID/commands"
}

assert_command_ok() {
  local json=$1 label=$2
  python3 -c '
import json, sys
label = sys.argv[1]
data = json.load(sys.stdin)
bad = [r for r in data.get("results", []) if not r.get("ok")]
if data.get("state") != "completed" or bad:
    print(label, json.dumps({"state": data.get("state"), "stopped": data.get("stopped"), "results": data.get("results")}), file=sys.stderr)
    sys.exit(1)
' "$label" <<<"$json"
  ok "$label"
}

mem() {
  ssh -o BatchMode=yes "$SSH_TARGET" "docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' | grep -E 'orbit-steel-steel'" || true
}

step 1 "unauthenticated requests are rejected"
expect "$(status "$BASE/v1/sessions")" 401 "REST without token"
expect "$(status -X POST "$BASE/v1/sessions" -H 'Content-Type: application/json' -d '{}')" 401 "POST /sessions without token"
expect "$(status "$BASE/documentation")" 401 "/documentation without token"
ws_code=$(status -m 5 \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  "$BASE/") || true
expect "$ws_code" 401 "CDP WebSocket upgrade without token"

step 2 "authenticated baseline"
expect "$(status "${AUTH[@]}" "$BASE/v1/sessions")" 200 "REST with token"
IDLE_MEM=$(mem)
printf '  idle: %s\n' "${IDLE_MEM:-n/a}"

step 3 "create session"
CREATE=$(body "${AUTH[@]}" -H 'Content-Type: application/json' \
  -d '{"dimensions":{"width":1280,"height":720}}' "$BASE/v1/sessions")
SESSION_ID=$(python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' <<<"$CREATE")
WS_URL=$(python3 -c 'import json,sys;print(json.load(sys.stdin)["websocketUrl"])' <<<"$CREATE")
[[ -n $SESSION_ID ]] || fail "no session id in $CREATE"
expect "$WS_URL" "ws://$HOST:$PORT/" "websocketUrl points at Caddy"
ok "session $SESSION_ID"

step 4 "navigate example.com"
NAV=$(command_run '{"commands":[{"command":"navigate","url":"https://example.com"}]}')
assert_command_ok "$NAV" "navigate"
TITLE_JSON=$(command_run '{"commands":[{"command":"eval","script":"document.title"}]}')
assert_command_ok "$TITLE_JSON" "eval document.title"
TITLE=$(python3 -c 'import json,sys;r=json.load(sys.stdin)["results"][0];print(r.get("value", r))' <<<"$TITLE_JSON")
[[ $TITLE == *"Example Domain"* ]] || fail "unexpected title: $TITLE"
ok "title: $TITLE"

step 5 "click and re-check page"
CLICK=$(command_run '{"commands":[{"command":"click","target":{"css":"a"}}]}')
assert_command_ok "$CLICK" "click first link"
URL_JSON=$(command_run '{"commands":[{"command":"eval","script":"location.href"}]}')
assert_command_ok "$URL_JSON" "eval location.href"
URL=$(python3 -c 'import json,sys;r=json.load(sys.stdin)["results"][0];print(r.get("value", r))' <<<"$URL_JSON")
[[ $URL == *"iana.org"* ]] || fail "click did not navigate: $URL"
ok "url: $URL"

step 6 "screenshot"
SHOT_CODE=$(curl -sS -m 60 "${AUTH[@]}" -H 'Content-Type: application/json' \
  -d '{"fullPage":false}' -o "$TMP/shot.png" -w '%{http_code}' "$BASE/v1/sessions/screenshot")
expect "$SHOT_CODE" 200 "screenshot HTTP status"
python3 - "$TMP/shot.png" <<'PY'
import struct, sys
raw = open(sys.argv[1], "rb").read()
if raw[:8] == b"\x89PNG\r\n\x1a\n":
    w, h = struct.unpack(">II", raw[16:24])
    kind = "PNG"
elif raw[:2] == b"\xff\xd8":
    kind = "JPEG"
    i, w, h = 2, None, None
    while i < len(raw):
        if raw[i] != 0xFF:
            i += 1
            continue
        marker = raw[i + 1]
        if marker in (0xD8, 0xD9):
            i += 2
            continue
        length = int.from_bytes(raw[i + 2:i + 4], "big")
        if 0xC0 <= marker <= 0xC3:
            h = int.from_bytes(raw[i + 5:i + 7], "big")
            w = int.from_bytes(raw[i + 7:i + 9], "big")
            break
        i += 2 + length
else:
    sys.exit("not a PNG or JPEG")
assert w == 1280, f"unexpected width {w}"
assert h and h > 0, f"unexpected height {h}"
print(f"  {kind} {w}x{h}, {len(raw)} bytes")
PY
ok "image magic and 1280px width"

LOADED_MEM=$(mem)
printf '  loaded: %s\n' "${LOADED_MEM:-n/a}"

step 7 "/files round-trip"
printf 'orbit steel smoke\n' >"$TMP/smoke.txt"
SUM_LOCAL=$(shasum -a 256 "$TMP/smoke.txt" | awk '{print $1}')
UPLOAD_CODE=$(curl -sS -m 60 "${AUTH[@]}" -F "file=@$TMP/smoke.txt" -F 'path=smoke.txt' \
  -o "$TMP/upload.json" -w '%{http_code}' "$BASE/v1/sessions/$SESSION_ID/files")
expect "$UPLOAD_CODE" 200 "upload"
LIST=$(body "${AUTH[@]}" "$BASE/v1/sessions/$SESSION_ID/files")
grep -q '"/files/smoke.txt"' <<<"$LIST" || fail "smoke.txt missing from listing: $LIST"
ok "listing contains smoke.txt"
curl -sS -m 60 "${AUTH[@]}" -o "$TMP/got.txt" "$BASE/v1/sessions/$SESSION_ID/files/smoke.txt"
SUM_REMOTE=$(shasum -a 256 "$TMP/got.txt" | awk '{print $1}')
expect "$SUM_REMOTE" "$SUM_LOCAL" "downloaded file hash"

step 8 "release clears session and files"
expect "$(status "${AUTH[@]}" -X POST "$BASE/v1/sessions/$SESSION_ID/release")" 200 "release"
DETAIL=$(body "${AUTH[@]}" "$BASE/v1/sessions/$SESSION_ID")
STATE=$(python3 -c 'import json,sys;print(json.load(sys.stdin).get("status"))' <<<"$DETAIL")
expect "$STATE" "released" "session status after release"
AFTER_FILES=$(body "${AUTH[@]}" "$BASE/v1/sessions/$SESSION_ID/files")
python3 -c '
import json, sys
data = json.load(sys.stdin).get("data", [])
sys.exit(1) if data else None
' <<<"$AFTER_FILES" || fail "files survived release: $AFTER_FILES"
printf '  files after release: %s\n' "$AFTER_FILES"
ok "release cleared /files"

step 9 "Steel port is not reachable directly"
if (exec 3<>"/dev/tcp/$HOST/3101") 2>/dev/null; then
  exec 3<&- 3>&-
  fail "port 3101 is reachable from outside the VM"
fi
ok "3101 is closed; only Caddy 8443 is exposed"

RELEASED_MEM=$(mem)
printf '\nMemory (docker stats):\n'
printf '  idle    : %s\n' "${IDLE_MEM:-n/a}"
printf '  loaded  : %s\n' "${LOADED_MEM:-n/a}"
printf '  released: %s\n' "${RELEASED_MEM:-n/a}"

printf '\nAll %d checks passed.\n' "$PASS"
