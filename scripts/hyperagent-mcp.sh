#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
find_bin() {
  for candidate in "$root"/build/release/*/bin/hyperagent "$root"/build/hyperagent; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}
if ! bin=$(find_bin); then
  echo "no hyperagent binary under build/: downloading the latest release" >&2
  (cd "$root" && sh scripts/fetch-release.sh) >&2
  bin=$(find_bin) || { echo "fetch-release.sh installed no hyperagent binary" >&2; exit 1; }
fi
export ORCH_PARENT="${ORCH_PARENT:-$(dirname "$root")}"
exec "$bin" mcp "$@"
