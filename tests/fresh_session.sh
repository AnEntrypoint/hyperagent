#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUILD=${HYPERAGENT_BUILD:-$ROOT/build}
case "$BUILD" in /*) ;; *) BUILD=$PWD/$BUILD ;; esac
HYPERAGENT=$BUILD/hyperagent
PORT=${FRESH_TEST_PORT:-18951}
LIVE_PORTS="8787 8795"
OLD=0b6d2f4e-1a3c-4e5f-9a7b-2c4d6e8f0a1b
WATCH_PID=
SCRATCH=$(mktemp -d)
TMP=$SCRATCH/fresh-session

fail() {
    echo "FAIL: $1"
    for log in "$TMP/orch/server.log" "$TMP/watch.log"; do
        [ -s "$log" ] && { echo "--- $log"; tail -n 20 "$log"; }
    done
    exit 1
}
cleanup() {
    if [ -n "$WATCH_PID" ] && kill -0 "$WATCH_PID" 2>/dev/null; then
        kill "$WATCH_PID" 2>/dev/null || true
        wait "$WATCH_PID" 2>/dev/null || true
    fi
    if [ -s "$TMP/orch/server.pid" ]; then
        local server
        server=$(cat "$TMP/orch/server.pid")
        kill "$server" 2>/dev/null || true
        for ((i = 0; i < 100; i += 1)); do
            kill -0 "$server" 2>/dev/null || break
            sleep 0.1
        done
    fi
    rm -rf "$SCRATCH"
}
trap cleanup EXIT

for live in $LIVE_PORTS; do
    [ "$PORT" != "$live" ] || fail "port $PORT belongs to a live orchestrator"
done
[ -x "$HYPERAGENT" ] || fail "no hyperagent binary at $HYPERAGENT; set HYPERAGENT_BUILD"
[ -x "$BUILD/ccbridge" ] || fail "no ccbridge binary in $BUILD"
[ -x "$BUILD/fake_claude/bin/claude" ] || fail "no fake claude in $BUILD"
command -v jq >/dev/null || fail "jq is required"
(exec 9<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && fail "port $PORT is already in use; set FRESH_TEST_PORT"

mkdir -p "$TMP"
export HOME=$TMP/home
export ORCH_HOME=$TMP/orch
export ORCH_PARENT=$TMP/projects
export ORCH_PORT=$PORT
export ORCH_HOST=127.0.0.1
export CCBRIDGE_BIN=$BUILD/ccbridge
export FAKE_CLAUDE_TURN_MS=200
export PATH=$BUILD/fake_claude/bin:$PATH
export ORCH_JOURNAL=$ORCH_HOME/projects
export HYPERAGENT_JOURNAL=$ORCH_HOME/projects
export CCBRIDGE_TEMPLATES=$ROOT/airc/templates
unset HYPERAGENT_ROOT HYPERAGENT_PEERS_ROOTS HYPERAGENT_SCRATCH CCBRIDGE_IDLE_REAP CCBRIDGE_CWD
WORK=$ORCH_PARENT/alpha
mkdir -p "$HOME" "$ORCH_HOME" "$WORK"
: > "$WORK/AGENTS.md"

TRANSCRIPTS=$HOME/.claude/projects/$(printf '%s' "$WORK" | sed 's/[^A-Za-z0-9]/-/g')
mkdir -p "$TRANSCRIPTS"
jq -cn --arg session "$OLD" --arg cwd "$WORK" \
    '{type: "user", sessionId: $session, cwd: $cwd, timestamp: "2026-01-01T00:00:00.000Z", message: {role: "user", content: "an old saved turn"}}' \
    > "$TRANSCRIPTS/$OLD.jsonl"
touch -d "2026-01-01 00:00:00" "$TRANSCRIPTS/$OLD.jsonl"
jq -n --arg cwd "$WORK" --arg session "$OLD" \
    '{projects: {alpha: {cwd: $cwd, harness: "claude", session_id: $session}}, last_project: "alpha"}' > "$ORCH_HOME/state.json"

"$HYPERAGENT" orch prompt alpha "first fresh turn" --json > "$TMP/first.json" 2>&1 || fail "first prompt: $(cat "$TMP/first.json")"
FRESH=$(find "$TRANSCRIPTS" -maxdepth 1 -name '*.jsonl' ! -name "$OLD.jsonl" -printf '%f\n' | sed 's/\.jsonl$//' | head -n 1)
[ -n "$FRESH" ] || fail "the fresh launch wrote no transcript beside $OLD"
"$HYPERAGENT" orch prompt alpha "second turn on the running peer" --json > "$TMP/second.json" 2>&1 \
    || fail "second prompt: $(cat "$TMP/second.json")"

JOURNAL_DIR=$ORCH_JOURNAL/$(printf '%s' "$WORK" | sed 's/[^A-Za-z0-9]/-/g')
[ ! -e "$JOURNAL_DIR/peer-alpha.jsonl" ] || fail "a turn on the running fresh peer was journaled unbound as peer-alpha: $(head -c 400 "$JOURNAL_DIR/peer-alpha.jsonl")"
jq -e 'select(.kind == "instruct" and (.text | contains("second turn")))' "$JOURNAL_DIR/$FRESH.jsonl" >/dev/null 2>&1 \
    || fail "the second turn is not in the fresh session's journal $FRESH.jsonl: $(ls "$JOURNAL_DIR")"
echo "ok both turns of a fresh launch are journaled under the session it started ($FRESH)"

SAVED=$(jq -r '.projects.alpha.session_id' "$ORCH_HOME/state.json")
[ "$SAVED" = "$FRESH" ] || fail "state.json keeps session $SAVED after the fresh launch started $FRESH"
echo "ok state.json names the session the launch started"

"$HYPERAGENT" watch --first > "$TMP/watch.log" 2>&1 &
WATCH_PID=$!
sleep 3
kill -0 "$WATCH_PID" 2>/dev/null || fail "the watch exited before the autonomous turn: $(cat "$TMP/watch.log")"
printf '%s\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Autonomous after the fresh start."}]}}' \
    '{"type":"system","subtype":"turn_duration","durationMs":1500}' >> "$TRANSCRIPTS/$FRESH.jsonl"
for ((i = 0; i < 100; i += 1)); do
    kill -0 "$WATCH_PID" 2>/dev/null || break
    sleep 0.2
done
kill -0 "$WATCH_PID" 2>/dev/null && fail "watch --first printed no line for the fresh peer's autonomous turn: $(cat "$TMP/watch.log")"
WATCH_PID=
EVENT=$(grep -m1 '^{' "$TMP/watch.log" || true)
[ "$(printf '%s' "$EVENT" | jq -r '.session')" = "$FRESH" ] || fail "the watch line names another session than $FRESH: $EVENT"
[ "$(printf '%s' "$EVENT" | jq -r '.last.text')" = "Autonomous after the fresh start." ] || fail "the watch line carries stale text: $EVENT"
echo "ok watch --first reports the fresh session's autonomous turn with its own text"
echo PASS
