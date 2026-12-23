#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUILD=${HYPERAGENT_BUILD:-$ROOT/build}
case "$BUILD" in /*) ;; *) BUILD=$PWD/$BUILD ;; esac
HYPERAGENT=$BUILD/hyperagent
PORT=${DELIVERY_TEST_PORT:-18961}
LIVE_PORTS="8787 8795 8797"
HOLDER_PID=
SCRATCH=
TMP=

fail() {
    echo "FAIL: $1"
    [ -s "${TMP:-/nonexistent}/orch/server.log" ] && { echo "--- server.log"; tail -n 20 "$TMP/orch/server.log"; }
    exit 1
}

for live in $LIVE_PORTS; do
    [ "$PORT" != "$live" ] && [ "$((PORT + 1))" != "$live" ] || fail "port $PORT or the next belongs to a live orchestrator"
done
[ -x "$HYPERAGENT" ] || fail "no hyperagent binary at $HYPERAGENT; set HYPERAGENT_BUILD"
[ -x "$BUILD/ccbridge" ] || fail "no ccbridge binary in $BUILD"
[ -x "$BUILD/fake_claude/bin/claude" ] || fail "no fake claude in $BUILD"
command -v jq >/dev/null || fail "jq is required"

if [ -n "${HYPERAGENT_WITNESS_DIR:-}" ]; then
    mkdir -p "$HYPERAGENT_WITNESS_DIR"
    TMP=$(mktemp -d "$HYPERAGENT_WITNESS_DIR/delivery.XXXXXX")
else
    SCRATCH=$(mktemp -d)
    TMP=$(mktemp -d "$SCRATCH/delivery.XXXXXX")
fi
export HOME=$TMP/home
export ORCH_HOME=$TMP/orch
export ORCH_PARENT=$TMP/projects
export ORCH_PORT=$PORT
export ORCH_HOST=127.0.0.1
export CCBRIDGE_BIN=$BUILD/ccbridge
export CCBRIDGE_TEMPLATES=$ROOT/airc/templates
export FAKE_CLAUDE_ARGV_LOG=$TMP/argv.log
export FAKE_CLAUDE_TURN_MS=200
export FAKE_CLAUDE_TRUST_DIALOG=1
export FAKE_CLAUDE_LOAD_MS=65000
export FAKE_CLAUDE_SLOW_LOAD_ONCE=$TMP/flags/slow
export FAKE_CLAUDE_DEAF_ONCE=$TMP/flags/deaf
export FAKE_CLAUDE_SWALLOW_ENTER_ONCE=$TMP/flags/swallow
export FAKE_CLAUDE_COMPACT_ONCE=$TMP/flags/compact
export PATH=$BUILD/fake_claude/bin:$PATH
export ORCH_JOURNAL=$ORCH_HOME/projects
export HYPERAGENT_JOURNAL=$ORCH_HOME/projects
unset ORCH_CLAUDE_MODEL HYPERAGENT_ROOT HYPERAGENT_PEERS_ROOTS HYPERAGENT_SCRATCH CLAUDE_CONFIG_DIR
mkdir -p "$HOME" "$ORCH_HOME" "$ORCH_PARENT" "$TMP/flags"
for project in alpha beta gamma delta epsilon zeta; do
    mkdir -p "$ORCH_PARENT/$project"
    : > "$ORCH_PARENT/$project/AGENTS.md"
done
: > "$FAKE_CLAUDE_ARGV_LOG"

cleanup() {
    if [ -s "$ORCH_HOME/server.pid" ]; then
        local server
        server=$(cat "$ORCH_HOME/server.pid")
        if kill -0 "$server" 2>/dev/null; then
            kill "$server" 2>/dev/null || true
            for ((i = 0; i < 100; i += 1)); do
                kill -0 "$server" 2>/dev/null || break
                sleep 0.1
            done
        fi
    fi
    if [ -n "$HOLDER_PID" ] && kill -0 "$HOLDER_PID" 2>/dev/null; then
        kill "$HOLDER_PID" 2>/dev/null || true
        wait "$HOLDER_PID" 2>/dev/null || true
    fi
    rm -rf "$TMP"
    [ -z "$SCRATCH" ] || rm -rf "$SCRATCH"
}
trap cleanup EXIT

port_listening() {
    (exec 9<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}
port_listening "$PORT" && fail "port $PORT is already in use; set DELIVERY_TEST_PORT"

timeout 900 python3 -I -m http.server --bind 127.0.0.1 "$PORT" --directory "$TMP/flags" > "$TMP/holder.log" 2>&1 &
HOLDER_PID=$!
for ((i = 0; i < 100; i += 1)); do
    port_listening "$PORT" && break
    sleep 0.1
done
port_listening "$PORT" || fail "the http.server never held port $PORT"

RESULT=
prompt() {
    local out=$TMP/prompt.json
    "$HYPERAGENT" orch prompt "$@" --json --timeout 400 > "$out" 2> "$TMP/prompt.err" || true
    RESULT=$(jq -c 'if type == "array" then .[0] else . end' "$out" 2>/dev/null || true)
    [ -n "$RESULT" ] || fail "orch prompt $1 printed no JSON: $(cat "$out" "$TMP/prompt.err")"
}
field() {
    printf '%s' "$RESULT" | jq -r ".$1 // empty"
}
expect_turn() {
    [ "$(field status)" = turn_end ] || fail "$1: status is not turn_end: $RESULT"
    [ "$(field text)" = "fake reply to: $2" ] || fail "$1: reply is not the prompt typed once: $RESULT"
    [ "$(field acked)" = true ] || fail "$1: the prompt was not acknowledged: $RESULT"
}
real_dir() {
    (cd "$1" && pwd -P)
}
journal_of() {
    printf '%s/%s/%s.jsonl' "$ORCH_HOME/projects" "$(real_dir "$ORCH_PARENT/$1" | sed 's/[^A-Za-z0-9]/-/g')" "$2"
}
launch_count() {
    grep -cF "\"cwd\":\"$(real_dir "$ORCH_PARENT/$1")\"" "$FAKE_CLAUDE_ARGV_LOG" || true
}

prompt alpha "hello alpha"
expect_turn "never-trusted folder" "hello alpha"
RECORDED=$(cat "$ORCH_HOME/server.port" 2>/dev/null || true)
[ -n "$RECORDED" ] && [ "$RECORDED" != "$PORT" ] || fail "no fallback port recorded in server.port: '$RECORDED'"
port_listening "$RECORDED" || fail "nothing listens on the recorded port $RECORDED"
jq -e --arg cwd "$(real_dir "$ORCH_PARENT/alpha")" '.projects[$cwd].hasTrustDialogAccepted == true' "$HOME/.claude.json" > /dev/null \
    || fail "the folder trust was not seeded before launch"
echo "ok a never-trusted folder ran its first turn: trust seeded in .claude.json before launch"
echo "ok port $PORT held by an http.server: the bridge bound $RECORDED, recorded it in server.port, and the prompt reached the peer"
"$HYPERAGENT" orch status > "$TMP/status.out" 2>&1 || fail "orch status could not reach the recorded port: $(cat "$TMP/status.out")"
grep -q alpha "$TMP/status.out" || fail "orch status does not list alpha through the recorded port: $(cat "$TMP/status.out")"
echo "ok a second client read the recorded port and listed the peer"

: > "$TMP/flags/slow"
prompt beta "hello beta"
expect_turn "slow first load" "hello beta"
[ "$(field delivery)" = sent ] || fail "slow first load needed more than one send: $RESULT"
YOU=$(jq -r 'select(.kind == "you") | .text' "$(field output_path)" | grep -c "hello beta" || true)
[ "$YOU" = 1 ] || fail "slow first load: the prompt reached the transcript $YOU times"
echo "ok a peer that loads for 65 s took the prompt once when its input became ready, with no relaunch"

: > "$TMP/flags/swallow"
prompt gamma "hello gamma"
expect_turn "swallowed Enter" "hello gamma"
[ "$(field delivery)" = submitted ] || fail "swallowed Enter was not resolved by a submit: $RESULT"
echo "ok a prompt left in the input box was submitted with Enter, not typed twice"

: > "$TMP/flags/compact"
prompt zeta "hello zeta"
expect_turn "prompt dropped by compaction" "hello zeta"
[ "$(field delivery)" = resent ] || fail "a prompt dropped by compaction was not sent again: $RESULT"
echo "ok a prompt dropped by compaction was sent again, so compaction output did not count as delivery"

prompt delta "first delta"
expect_turn "first delta turn" "first delta"
SESSION=$(field output_session)
[ -n "$SESSION" ] || fail "the first delta turn reported no session"
: > "$TMP/flags/deaf"
BEFORE=$(launch_count delta)
prompt delta "second delta" --session "$SESSION"
expect_turn "deaf resumed session" "second delta"
[ "$(field delivery)" = relaunched ] || fail "a session that never took the prompt was not relaunched: $RESULT"
[ "$(launch_count delta)" = $((BEFORE + 2)) ] || fail "expected a resume launch and one relaunch, launches went $BEFORE -> $(launch_count delta)"
jq -e 'select(.kind == "you" and .text == "second delta")' "$(journal_of delta "$SESSION")" > /dev/null \
    || fail "the relaunched turn is not in the session journal $(journal_of delta "$SESSION")"
echo "ok a resumed session that never started the turn was relaunched with --resume and the turn ran"

BEFORE=$(launch_count delta)
prompt delta "third delta" --session "$SESSION"
expect_turn "alive resumed session" "third delta"
[ "$(launch_count delta)" = "$BEFORE" ] || fail "an alive idle session of the same id was relaunched"
echo "ok an alive idle session of the same id took the prompt without a relaunch"

prompt epsilon "first epsilon"
expect_turn "first epsilon turn" "first epsilon"
SESSION=$(field output_session)
[ -n "$SESSION" ] || fail "the first epsilon turn reported no session"
"$HYPERAGENT" orch stop epsilon > "$TMP/stop.out" 2>&1 || fail "orch stop epsilon failed: $(cat "$TMP/stop.out")"
grep -q "stopped epsilon" "$TMP/stop.out" || fail "orch stop did not stop epsilon: $(cat "$TMP/stop.out")"
printf '%s' "${DELIVERY_RESUME_LOAD_MS:-130000}" > "$TMP/flags/slow"
BEFORE=$(launch_count epsilon)
prompt epsilon "second epsilon" --session "$SESSION" --resume
expect_turn "stopped peer resumed with a slow load" "second epsilon"
[ "$(field delivery)" = sent ] || fail "the stopped peer needed more than one send: $RESULT"
[ "$(launch_count epsilon)" = $((BEFORE + 1)) ] || fail "the stopped peer was launched $(( $(launch_count epsilon) - BEFORE )) times, expected one resume and no relaunch"
YOU=$(jq -r 'select(.kind == "you") | .text' "$(journal_of epsilon "$SESSION")" | grep -c "second epsilon" || true)
[ "$YOU" = 1 ] || fail "the stopped peer's prompt reached the transcript $YOU times"
echo "ok a stopped peer prompted with --resume loaded for longer than the bridge's 60 s idle window and took the prompt on the first send"
echo PASS
