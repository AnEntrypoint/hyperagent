#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUILD=${HYPERAGENT_BUILD:-$ROOT/build}
case "$BUILD" in /*) ;; *) BUILD=$PWD/$BUILD ;; esac
HYPERAGENT=$BUILD/hyperagent
CCBRIDGE=$BUILD/ccbridge
PORT=${FOLLOW_TEST_PORT:-18949}
LIVE_PORTS="8787 8795"
PEER=peer
SESSION=3c9e7a52-6f1d-4b8a-8e2f-0d4c5b7a9e16
SERVER_PID=
CLIENT_PID=
WATCH_PID=
HOLDER_PID=
MCP_PID=
SCRATCH=
TMP=

stop_pid() {
    if [ -n "$1" ] && kill -0 "$1" 2>/dev/null; then
        kill "$1" 2>/dev/null || true
        wait "$1" 2>/dev/null || true
    fi
}
cleanup() {
    stop_pid "$HOLDER_PID"
    stop_pid "$MCP_PID"
    stop_pid "$WATCH_PID"
    stop_pid "$CLIENT_PID"
    stop_pid "$SERVER_PID"
    if [ -n "$TMP" ]; then
        rm -rf "$TMP"
    fi
    if [ -n "$SCRATCH" ]; then
        rm -rf "$SCRATCH"
    fi
}
fail() {
    echo "FAIL: $1"
    for log in "${TMP:-/nonexistent}/server.log" "${TMP:-/nonexistent}/watch.log"; do
        if [ -s "$log" ]; then
            echo "--- $log"
            tail -n 20 "$log"
        fi
    done
    exit 1
}
trap cleanup EXIT

for live in $LIVE_PORTS; do
    [ "$PORT" != "$live" ] || fail "port $PORT belongs to a live orchestrator"
done
[ -x "$HYPERAGENT" ] || fail "no hyperagent binary at $HYPERAGENT; set HYPERAGENT_BUILD"
[ -x "$CCBRIDGE" ] || fail "no ccbridge binary in $BUILD"
[ -x "$BUILD/fake_claude/bin/claude" ] || fail "no fake claude in $BUILD"
command -v jq >/dev/null || fail "jq is required"

port_listening() {
    (exec 9<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null
}
port_listening && fail "port $PORT is already in use; set FOLLOW_TEST_PORT"

if [ -n "${HYPERAGENT_WITNESS_DIR:-}" ]; then
    mkdir -p "$HYPERAGENT_WITNESS_DIR"
    TMP=$(mktemp -d "$HYPERAGENT_WITNESS_DIR/follow-transcript.XXXXXX")
else
    mkdir -p "${HYPERAGENT_SCRATCH:-$ROOT/../tmp}"
    SCRATCH=$(mktemp -d "${HYPERAGENT_SCRATCH:-$ROOT/../tmp}/follow-transcript.XXXXXX")
    TMP=$(mktemp -d "$SCRATCH/follow-transcript.XXXXXX")
fi
export HOME=$TMP/home
export ORCH_HOME=$TMP/orch
export ORCH_HOST=127.0.0.1
export ORCH_PORT=$PORT
export FAKE_CLAUDE_TURN_MS=500
export PATH=$BUILD/fake_claude/bin:$PATH
export CCBRIDGE_TEMPLATES=$ROOT/airc/templates
export ORCH_JOURNAL=$ORCH_HOME/projects
export HYPERAGENT_JOURNAL=$ORCH_HOME/projects
unset ORCH_PARENT HYPERAGENT_ROOT HYPERAGENT_PEERS_ROOTS HYPERAGENT_SCRATCH CCBRIDGE_IDLE_REAP CCBRIDGE_CWD
mkdir -p "$HOME" "$ORCH_HOME" "$TMP/work" "$TMP/scratch"

"$CCBRIDGE" serve --host 127.0.0.1 --port "$PORT" --cwd "$TMP/scratch" --idle-reap 3600 > "$TMP/server.log" 2>&1 &
SERVER_PID=$!
for ((i = 0; i < 100; i += 1)); do
    port_listening && break
    kill -0 "$SERVER_PID" 2>/dev/null || fail "the test server exited before listening"
    sleep 0.1
done
port_listening || fail "the test server never listened on port $PORT"

sessions() {
    exec 8<>"/dev/tcp/127.0.0.1/$PORT"
    printf 'GET /sessions HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' >&8
    cat <&8
    exec 8>&-
}
peer_record() {
    sessions | tr -d '\r\n' | grep -oE "\"$PEER\": ?\{[^}]*\}" || true
}
peer_alive() {
    peer_record | grep -qE '"alive": ?true'
}
wait_until() {
    local tries=$1
    shift
    for ((i = 0; i < tries; i += 1)); do
        "$@" && return 0
        sleep 0.2
    done
    return 1
}
transcript_lines() {
    wc -l < "$TRANSCRIPT"
}
journal_file() {
    find "$ORCH_HOME/projects" -name "$SESSION.jsonl" 2>/dev/null | head -n 1 || true
}
journal_count() {
    local file
    file=$(journal_file)
    if [ -n "$file" ]; then
        wc -l < "$file"
    else
        echo 0
    fi
}
journal_has() {
    local file
    file=$(journal_file)
    [ -n "$file" ] && jq -e --arg text "$1" 'select(.kind == "text" and .text == $text)' "$file" >/dev/null 2>&1
}
journal_has_result() {
    local file
    file=$(journal_file)
    [ -n "$file" ] && jq -e 'select(.kind == "result")' "$file" >/dev/null 2>&1
}
journal_results() {
    jq -r 'select(.kind == "result") | .status + " " + (.duration_s | tostring)' "$(journal_file)"
}
transcript_pairs() {
    jq -r 'if .type == "assistant" then (.message.content[] | if .type == "text" then "text\t" + .text elif .type == "tool_use" then "tool\t" + .name else empty end) elif .type == "user" and (.message.content | type) == "string" then "you\t" + .message.content else empty end'
}
journal_pairs() {
    jq -r 'select(.kind == "text" or .kind == "tool" or .kind == "you") | .kind + "\t" + (.text // "")' "$(journal_file)"
}
lock_held() {
    python3 -I "$ROOT/tools/lock-held.py" "$LOCK"
}

SEED_DIR=$HOME/.claude/projects/$(printf '%s' "$TMP/work" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$SEED_DIR"
: > "$SEED_DIR/$SESSION.jsonl"
node "$ROOT/tools/timeout-command.cjs" 60 "$CCBRIDGE" client --url "ws://127.0.0.1:$PORT/ws?resume=$SESSION" --harness claude --session "$PEER" \
    --cwd "$TMP/work" "a turn before the watch starts" > "$TMP/client.out" 2>&1 &
CLIENT_PID=$!
wait "$CLIENT_PID" || fail "the first client turn failed: $(cat "$TMP/client.out")"
CLIENT_PID=
wait_until 50 peer_alive || fail "peer $PEER never listed alive: $(peer_record)"
peer_record | grep -q "$SESSION" || fail "peer $PEER is not resumed as $SESSION: $(peer_record)"
TRANSCRIPT=$(find "$HOME/.claude/projects" -name "$SESSION.jsonl" | head -n 1)
[ -n "$TRANSCRIPT" ] || fail "no Claude transcript for $SESSION under $HOME/.claude/projects"

"$HYPERAGENT" watch > "$TMP/watch.log" 2>&1 &
WATCH_PID=$!
sleep 3
kill -0 "$WATCH_PID" 2>/dev/null || fail "the watch exited: $(cat "$TMP/watch.log")"

R_THINK='{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"plan the read"}]}}'
R_TOOL='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Reading the file now."},{"type":"tool_use","id":"toolu_01","name":"Read","input":{"file_path":"file.txt"}}]}}'
R_TOOL_RESULT='{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01","content":"ok"}]}}'
R_DONE='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Background agent finished."}]}}'
R_NOTE='{"type":"user","message":{"role":"user","content":"task-notification: the background agent finished"}}'
R_TURN='{"type":"system","subtype":"turn_duration","durationMs":4300}'
R_QUEUE='{"type":"queue-operation","operation":"enqueue"}'
R_LOCKED_TEXT='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Written while a job holds the lock."}]}}'
R_LOCKED_TURN='{"type":"system","subtype":"turn_duration","durationMs":1000}'
R_AFTER='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"After the lock."}]}}'

BEFORE=$(transcript_lines)
printf '%s\n' "$R_THINK" "$R_TOOL" "$R_TOOL_RESULT" "$R_DONE" "$R_NOTE" "$R_TURN" "$R_QUEUE" >> "$TRANSCRIPT"
wait_until 60 journal_has_result || fail "the autonomous turn never reached the journal: $(cat "$TMP/watch.log")"
P1_END=$(transcript_lines)
sed -n "$((BEFORE + 1)),$((P1_END))p" "$TRANSCRIPT" | transcript_pairs > "$TMP/expect1"
journal_pairs > "$TMP/actual1"
diff "$TMP/expect1" "$TMP/actual1" || fail "the journal does not match the autonomous transcript records"
[ "$(journal_results)" = "turn_end 4.3" ] || fail "expected one turn_end result of 4.3 s, journal has: $(journal_results)"
echo "ok autonomous turn with no job attached: $(wc -l < "$TMP/actual1") records (text, tool, you) match the transcript one for one, plus one turn_end result"

LOCK=$ORCH_HOME/locks/$PEER.lock
wait_until 50 test -e "$LOCK" || fail "the watch never created $LOCK"
python3 -I "$ROOT/tools/hold-lock.py" "$LOCK" 300 > "$TMP/holder.log" 2>&1 &
HOLDER_PID=$!
wait_until 50 lock_held || fail "the holder never took $LOCK"
LOCKED_BEFORE=$(journal_count)
printf '%s\n' "$R_LOCKED_TEXT" "$R_LOCKED_TURN" >> "$TRANSCRIPT"
sleep 3
[ "$(journal_count)" = "$LOCKED_BEFORE" ] || fail "records were written to the journal while a job held the lock"
P2_END=$(transcript_lines)
stop_pid "$HOLDER_PID"
HOLDER_PID=
sleep 3
[ "$(journal_count)" = "$LOCKED_BEFORE" ] || fail "records written under the lock were journaled after it released"

printf '%s\n' "$R_AFTER" >> "$TRANSCRIPT"
wait_until 60 journal_has "After the lock." || fail "the turn after the lock never reached the journal"
{ sed -n "$((BEFORE + 1)),$((P1_END))p" "$TRANSCRIPT"; sed -n "$((P2_END + 1)),\$p" "$TRANSCRIPT"; } | transcript_pairs > "$TMP/expect2"
journal_pairs > "$TMP/actual2"
diff "$TMP/expect2" "$TMP/actual2" || fail "the journal duplicates or misses records around the job lock"
[ "$(journal_results)" = "turn_end 4.3" ] || fail "the journal has an unexpected result set: $(journal_results)"
echo "ok no record was duplicated while a job held the lock, and the turn after it was journaled once"

SESSION2=7d1f0b3a-2c4e-4f6a-9b8d-1e2f3a4b5c6d
mkdir -p "$TMP/real/work2"
ln -s "$TMP/real" "$TMP/alias"
REAL_WORK2=$(cd "$TMP/real/work2" && pwd -P)
ALIAS_DIR=$HOME/.claude/projects/$(printf '%s' "$TMP/alias/work2" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$ALIAS_DIR"
: > "$ALIAS_DIR/$SESSION2.jsonl"
node "$ROOT/tools/timeout-command.cjs" 60 "$CCBRIDGE" client --url "ws://127.0.0.1:$PORT/ws?resume=$SESSION2" --harness claude --session peer2 \
    --cwd "$TMP/real/work2" "a turn in a session filed under an alias" > "$TMP/client2.out" 2>&1 \
    || fail "the aliased client turn failed: $(cat "$TMP/client2.out")"
[ -z "$(find "$HOME/.claude/projects" -name "$SESSION2.jsonl" -not -path "$ALIAS_DIR/*")" ] || fail "the aliased session was not resumed in place"
ALIAS_JOURNAL=$ORCH_HOME/projects/$(printf '%s' "$REAL_WORK2" | sed 's/[^A-Za-z0-9]/-/g')/$SESSION2.jsonl
R_ALIAS='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Written to a transcript under an alias."}]}}'
aliased_journaled() {
    [ -f "$ALIAS_JOURNAL" ] && jq -e 'select(.kind == "text" and .text == "Written to a transcript under an alias.")' "$ALIAS_JOURNAL" >/dev/null 2>&1
}
sleep 2
printf '%s\n' "$R_ALIAS" "$R_TURN" >> "$ALIAS_DIR/$SESSION2.jsonl"
wait_until 60 aliased_journaled || fail "a turn written to a transcript filed under an aliased cwd never reached $ALIAS_JOURNAL"
echo "ok a session whose transcript is filed under an aliased cwd is followed by its id and journaled under the real directory"

stop_pid "$WATCH_PID"
WATCH_PID=

grow_transcript() {
    python3 -I - "$TRANSCRIPT" "$1" "$2" <<'PY'
import json, sys
path, megabytes, giant = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
with open(path, "a") as out:
    filler = "x" * (1 << 20)
    for index in range(megabytes):
        out.write(json.dumps({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_fill%d" % index, "content": filler}]}}) + "\n")
    if giant:
        out.write(json.dumps({"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "y" * (giant << 20)}]}}) + "\n")
PY
}
text_count() {
    jq -r --arg text "$1" 'select(.kind == "text" and .text == $text) | .kind' "$(journal_file)" | wc -l
}
journal_has_once() {
    [ "$(text_count "$1")" = 1 ]
}
R_STALLED='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Written while nothing followed."}]}}'
R_LARGE='{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Written after the transcript grew past 300 MB."}]}}'
grow_transcript 40 0
printf '%s\n' "$R_STALLED" >> "$TRANSCRIPT"
sleep 2
[ "$(text_count "Written while nothing followed.")" = 0 ] || fail "a record was journaled with no follower running"

mkfifo "$TMP/mcp.in"
"$HYPERAGENT" mcp < "$TMP/mcp.in" > "$TMP/mcp.out" 2> "$TMP/mcp.log" &
MCP_PID=$!
exec 7> "$TMP/mcp.in"
wait_until 150 journal_has_once "Written while nothing followed." \
    || fail "the MCP server did not catch up on records written while no follower ran: $(cat "$TMP/mcp.log")"
echo "ok the MCP server follows peers with no watch running and catches up from the saved offset after a stall"

grow_transcript 300 24
printf '%s\n' "$R_LARGE" >> "$TRANSCRIPT"
TRANSCRIPT_MB=$(( $(wc -c < "$TRANSCRIPT") >> 20 ))
[ "$TRANSCRIPT_MB" -ge 300 ] || fail "the transcript grew to only $TRANSCRIPT_MB MB"
wait_until 300 journal_has_once "Written after the transcript grew past 300 MB." \
    || fail "the journal did not track a $TRANSCRIPT_MB MB transcript: $(cat "$TMP/mcp.log")"
[ "$(jq -r 'select(.kind == "text") | .text | length' "$(journal_file)" | sort -n | tail -n 1)" = $((24 << 20)) ] \
    || fail "a 24 MB text record split across read pieces was not journaled whole"
echo "ok the journal tracked a $TRANSCRIPT_MB MB transcript, including a 24 MB record, with each record once"
exec 7>&-
stop_pid "$MCP_PID"
MCP_PID=
rm -f "$TRANSCRIPT"
echo PASS
