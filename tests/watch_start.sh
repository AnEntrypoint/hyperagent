#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
BUILD=${HYPERAGENT_BUILD:-$ROOT/build}
case "$BUILD" in /*) ;; *) BUILD=$PWD/$BUILD ;; esac
HYPERAGENT=$BUILD/hyperagent
SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

fail() {
    echo "FAIL: $1"
    exit 1
}
[ -x "$HYPERAGENT" ] || fail "no hyperagent binary at $HYPERAGENT; set HYPERAGENT_BUILD"
command -v jq >/dev/null || fail "jq is required"

START=1795930000
STALE=$((START - 5000))
FRESH=$((START + 30))
BASE=/hyperagentwatchstart
export ORCH_JOURNAL=$SCRATCH/journal
export ORCH_HOME=$SCRATCH/orch
export HOME=$SCRATCH/home
mkdir -p "$ORCH_HOME" "$HOME"

stamp() {
    date -u -d "@$1" +%Y-%m-%dT%H:%M:%S.000Z
}
record() {
    jq -cn --arg agent "$1" --arg cwd "$BASE/$1" --arg session "$2" --arg kind "$3" --arg text "$4" \
        --arg ts "$(stamp "$5")" --argjson epoch "$5" \
        '{ts: $ts, epoch: $epoch, agent: $agent, harness: "claude", cwd: $cwd, session: $session, kind: $kind}
         + (if $kind == "result" then {status: "turn_end", duration_s: 1.0} else {text: $text} end)'
}
journal() {
    local agent=$1 session=$2 epoch=$3 dir
    dir=$ORCH_JOURNAL/$(printf '%s' "$BASE/$agent" | sed 's/[^A-Za-z0-9]/-/g')
    mkdir -p "$dir"
    {
        record "$agent" "$session" text "report from $agent at $epoch" "$epoch"
        record "$agent" "$session" result "" "$epoch"
    } >> "$dir/$session.jsonl"
}
journal stale old-stale "$STALE"
journal busy old-busy "$STALE"
journal fresh new-fresh "$FRESH"

session() {
    local agent=$1 busy=$2 with_cwd=$3
    if [ "$with_cwd" = yes ]; then
        jq -cn --arg cwd "$BASE/$agent" --argjson busy "$busy" '{alive: true, busy: $busy, harness: "claude", cwd: $cwd}'
    else
        jq -cn --argjson busy "$busy" '{alive: true, busy: $busy, harness: "claude"}'
    fi
}
tick() {
    jq -cn --argjson now "$1" --argjson stale "$(session stale false "$2")" --argjson fresh "$(session fresh false "$2")" \
        --argjson busy "$(session busy "$3" yes)" \
        '{now: $now, sessions: {stale: $stale, fresh: $fresh, busy: $busy},
          panes: {stale: "ready", fresh: "ready", busy: "ready"}}'
}
jq -cn --argjson a "$(tick "$START" no false)" --argjson b "$(tick $((START + 1)) yes true)" \
    --argjson c "$(tick $((START + 2)) yes false)" --argjson d "$(tick $((START + 40)) yes false)" \
    '{ticks: [$a, $b, $c, $d]}' > "$SCRATCH/replay.json"

"$HYPERAGENT" monitor --replay "$SCRATCH/replay.json" > "$SCRATCH/events.jsonl" || fail "monitor --replay failed"
SEEN=$(jq -r '.agent + " " + .trigger' "$SCRATCH/events.jsonl" | sort | tr '\n' ',')
[ "$SEEN" = "fresh result," ] || fail "expected only the turn end after the watch started (fresh result), got: $SEEN
$(cat "$SCRATCH/events.jsonl")"
echo "ok a turn end older than the watch start is not emitted; the newer one is"
echo PASS
