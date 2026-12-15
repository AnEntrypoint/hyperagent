#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUILD=${HYPERAGENT_BUILD:-$ROOT/build}
case "$BUILD" in /*) ;; *) BUILD=$PWD/$BUILD ;; esac
HYPERAGENT=$BUILD/hyperagent
HOST_PORT=${REMOTE_TEST_HOST_PORT:-18961}
CONTROL_PORT=${REMOTE_TEST_CONTROL_PORT:-18962}
TMP=

fail() {
    echo "FAIL: $1"
    for log in "$TMP/host.out" "$TMP/host.err" "$TMP/mcp.err" "$TMP/orch/remote/far.log"; do
        [ -s "$log" ] && { echo "--- $log"; tail -n 30 "$log" | sed -E 's/[0-9a-f]{64}\.[0-9a-f]{64}/<invite>/g'; }
    done
    exit 1
}

[ -x "$HYPERAGENT" ] || fail "no hyperagent binary at $HYPERAGENT"
[ -x "$BUILD/fake_claude/bin/claude" ] || fail "no fake claude in $BUILD"
if [ ! -d "$ROOT/scripts/remote/node_modules/sharesies" ]; then
    echo "SKIP: scripts/remote/node_modules is not installed (npm ci --prefix scripts/remote)"
    exit 77
fi

mkdir -p "${HYPERAGENT_SCRATCH:-$ROOT/../tmp}"
TMP=$(cd "$(mktemp -d "${HYPERAGENT_SCRATCH:-$ROOT/../tmp}/remote-peer.XXXXXX")" && pwd -P)
HOST_PID=
MCP_PID=
cleanup() {
    exec 3>&- 2>/dev/null || true
    [ -z "$MCP_PID" ] || wait "$MCP_PID" 2>/dev/null || true
    [ -z "$HOST_PID" ] || { kill "$HOST_PID" 2>/dev/null || true; wait "$HOST_PID" 2>/dev/null || true; }
    for home in "$TMP/orch" "$TMP/far-orch"; do
        for pidfile in "$home/server.pid" "$home"/remote/*.pid; do
            [ -s "$pidfile" ] && kill "$(cat "$pidfile")" 2>/dev/null || true
        done
    done
    rm -rf "$TMP"
}
trap cleanup EXIT

export CCBRIDGE_BIN=$BUILD/ccbridge
export CCBRIDGE_TEMPLATES=$ROOT/airc/templates
export FAKE_CLAUDE_TURN_MS=200
export ORCH_HOST=127.0.0.1
export ORCH_CLAUDE_MODEL=haiku
export PATH=$BUILD/fake_claude/bin:$PATH
unset HYPERAGENT_ROOT HYPERAGENT_PEERS_ROOTS ORCH_JOURNAL HYPERAGENT_JOURNAL

mkdir -p "$TMP/far-home" "$TMP/far-orch" "$TMP/far-projects/alpha" "$TMP/home" "$TMP/orch" "$TMP/projects/beta"
: > "$TMP/far-projects/alpha/AGENTS.md"
: > "$TMP/projects/beta/AGENTS.md"
: > "$TMP/far-argv.log"

HOME=$TMP/far-home ORCH_HOME=$TMP/far-orch ORCH_PARENT=$TMP/far-projects ORCH_PORT=$HOST_PORT \
    FAKE_CLAUDE_ARGV_LOG=$TMP/far-argv.log ORCH_JOURNAL=$TMP/far-orch/projects HYPERAGENT_JOURNAL=$TMP/far-orch/projects \
    "$HYPERAGENT" host-peer alpha --name far > "$TMP/host.out" 2> "$TMP/host.err" &
HOST_PID=$!
INVITE=
for ((i = 0; i < 600; i += 1)); do
    INVITE=$(grep -oE '^[0-9a-f]{64}\.[0-9a-f]{64}$' "$TMP/host.out" || true)
    [ -n "$INVITE" ] && break
    kill -0 "$HOST_PID" 2>/dev/null || fail "host-peer exited before printing an invite"
    sleep 0.1
done
[ -n "$INVITE" ] || fail "host-peer printed no invite"
echo "ok host-peer (pid $HOST_PID) printed an input invite"

export HOME=$TMP/home ORCH_HOME=$TMP/orch ORCH_PARENT=$TMP/projects ORCH_PORT=$CONTROL_PORT
export ORCH_JOURNAL=$TMP/orch/projects HYPERAGENT_JOURNAL=$TMP/orch/projects
export FAKE_CLAUDE_ARGV_LOG=$TMP/near-argv.log

FORGED=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n').${INVITE#*.}
printf '%s\n' "$FORGED" | "$HYPERAGENT" remote add forged - > "$TMP/forged.json" || fail "remote add forged failed"
grep -q '"reachable": false' "$TMP/forged.json" || fail "a forged invite reached the host: $(cat "$TMP/forged.json")"
"$HYPERAGENT" remote remove forged > /dev/null
echo "ok an invite with the right host key and a wrong seed is refused: $(grep -oE '"error": "[^"]{0,120}' "$TMP/forged.json" | head -1)"

printf '%s\n' "$INVITE" | "$HYPERAGENT" remote add far - > "$TMP/add.json" || fail "remote add far failed"
grep -q '"reachable": true' "$TMP/add.json" || fail "remote add far did not reach the host: $(cat "$TMP/add.json")"
[ "$(stat -c %a "$ORCH_HOME/remotes.json")" = 600 ] || fail "remotes.json is not private"
echo "ok remote add far reached the host over HyperDHT: $(tr -d '\n' < "$TMP/add.json")"

mkfifo "$TMP/mcp.in"
"$HYPERAGENT" mcp < "$TMP/mcp.in" > "$TMP/mcp.out" 2> "$TMP/mcp.err" &
MCP_PID=$!
exec 3> "$TMP/mcp.in"
REQUEST_ID=0
REPLY_TEXT=
reply_for() {
    local id=$1 line
    for ((i = 0; i < 900; i += 1)); do
        line=$(grep -m1 -E "\"id\": ?$id[,}]" "$TMP/mcp.out" || true)
        if [ -n "$line" ]; then
            REPLY_TEXT=$(printf '%s' "$line" | sed 's/\\n/\n/g; s/\\"/"/g')
            return 0
        fi
        kill -0 "$MCP_PID" 2>/dev/null || fail "hyperagent mcp exited before answering request $id"
        sleep 0.2
    done
    fail "no reply to request $id"
}
tool() {
    REQUEST_ID=$((REQUEST_ID + 1))
    printf '{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":"%s","arguments":%s}}\n' \
        "$REQUEST_ID" "$1" "$2" >&3
    reply_for "$REQUEST_ID"
}
expect_reply() {
    case "$REPLY_TEXT" in *"$1"*) ;; *) fail "$2: reply lacks '$1': $REPLY_TEXT" ;; esac
}
REQUEST_ID=$((REQUEST_ID + 1))
printf '{"jsonrpc":"2.0","id":%d,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"remote_peer","version":"0"}}}\n' "$REQUEST_ID" >&3
reply_for "$REQUEST_ID"
printf '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' >&3

tool list_projects '{}'
expect_reply '"far"' "list_projects names the remote peer"

tool instruct '{"name":"far","prompt":"hello far","wait":true}'
expect_reply 'fake reply to: hello far' "instruct far"
echo "ok instruct far returned the remote turn: fake reply to: hello far"
grep -qF "\"cwd\":\"$TMP/far-projects/alpha\"" "$TMP/far-argv.log" || fail "the host did not launch the peer in its project: $(cat "$TMP/far-argv.log")"
[ ! -s "$TMP/near-argv.log" ] || fail "the controller launched a local claude: $(cat "$TMP/near-argv.log")"
echo "ok the peer ran on the host side in $TMP/far-projects/alpha, nothing launched on the controller"

JOURNAL=$(grep -rlF 'fake reply to: hello far' "$ORCH_JOURNAL" || true)
[ -n "$JOURNAL" ] || fail "the remote turn was not journaled under $ORCH_JOURNAL"
grep -qF '"kind":"instruct"' "$JOURNAL" || grep -qF '"kind": "instruct"' "$JOURNAL" || fail "journal lacks the instruct record"
echo "ok turn journaled on the controller at ${JOURNAL#$TMP/}"

tool peer_status '{}'
expect_reply '"far"' "peer_status lists far"
expect_reply '"remote": true' "peer_status marks far remote"
tool read_pane '{"name":"far"}'
[ "$(printf '%s' "$REPLY_TEXT" | wc -c)" -gt 40 ] || fail "read_pane far is empty: $REPLY_TEXT"
echo "ok peer_status and read_pane reach the remote hub"

tool resume_project '{"project":"far","prompt":"again far","wait":true}'
expect_reply 'fake reply to: again far' "resume_project far"
echo "ok resume_project far prompted the remote peer"

tool stop_peer '{"name":"far"}'
expect_reply 'stopped' "stop_peer far"
tool peer_status '{}'
expect_reply '"no_hub"' "far has no hub after stop_peer"
echo "ok stop_peer far ended the remote hub"

LEAKS=$(grep -rlF "${INVITE%%.*}" "$TMP" 2>/dev/null | grep -vE '/orch/remotes\.json$|/far-orch/hosted/far\.json$|/host\.out$' || true)
[ -z "$LEAKS" ] || fail "the invite secret leaked into: $LEAKS"
echo "ok the invite seed appears only in remotes.json, the host's hosted/far.json and host-peer's own stdout"
echo "PASS remote_peer"
