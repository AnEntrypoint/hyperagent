#!/usr/bin/env bash
set -euo pipefail

CACHE=${HYPERAGENT_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/hyperagent-cache}
LINKS=(
  "$HOME/.cache/sccache sccache"
  "$HOME/.cache/zig zig"
  "$HOME/.cache/ccache ccache"
  "$HOME/.cargo/registry cargo-registry"
)

mkdir -p "$CACHE"
for pair in "${LINKS[@]}"; do
  old=${pair% *}
  new=${pair#* }
  target="$CACHE/$new"
  mkdir -p "$target" "$(dirname "$old")"
  if [ -L "$old" ]; then
    if [ "$(readlink "$old")" = "$target" ]; then
      echo "ok   $old -> $target"
      continue
    fi
    rm -f "$old"
  elif [ -d "$old" ]; then
    shopt -s dotglob nullglob
    for item in "$old"/*; do
      mv -n "$item" "$target"/
    done
    shopt -u dotglob nullglob
    rmdir "$old" 2>/dev/null || echo "keep $old (not empty, left in place)"
    [ -d "$old" ] && continue
  fi
  ln -s "$target" "$old"
  echo "link $old -> $target"
done
npmrc=$HOME/.npmrc
grep -q '^prefer-offline=true$' "$npmrc" 2>/dev/null || echo 'prefer-offline=true' >> "$npmrc"
chmod 600 "$npmrc"

chromium_config="$HOME/.config/chromium"
if [ -d "$chromium_config" ] && [ ! -w "$chromium_config" ]; then
    mv "$chromium_config" "$chromium_config.unwritable-$(date +%s)" && mkdir -m 700 "$chromium_config"
fi
