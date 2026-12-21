#!/bin/sh
set -eu
v="${1:-latest}"
dir=/data/cache/claude-code-dl
mkdir -p "$dir"
v=$(npm view "@anthropic-ai/claude-code@$v" version)
current=$(claude --version 2>/dev/null | cut -d' ' -f1 || true)
[ "$current" = "$v" ] && { echo "claude-code $v already installed"; exit 0; }
url=$(npm view "@anthropic-ai/claude-code-linux-x64@$v" dist.tarball)
want=$(npm view "@anthropic-ai/claude-code-linux-x64@$v" dist.integrity)
tgz="$dir/claude-code-linux-x64-$v.tgz"
until curl -fsSL -C - --retry 20 --retry-all-errors --speed-limit 1024 --speed-time 60 -o "$tgz" "$url"; do
  echo "download interrupted at $(stat -c %s "$tgz" 2>/dev/null || echo 0) bytes; resuming"
  sleep 5
done
got="sha512-$(openssl dgst -sha512 -binary "$tgz" | base64 -w0)"
[ "$got" = "$want" ] || { echo "integrity mismatch for $tgz: $got != $want"; rm -f "$tgz"; exit 1; }
npm cache add "$tgz"
npm install --global --prefer-offline "@anthropic-ai/claude-code@$v"
claude --version
rm -f "$tgz"
