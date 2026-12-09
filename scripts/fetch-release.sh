#!/bin/sh
set -eu
repo=AnEntrypoint/hyperagent
tag=${1:-latest}
prefix=${HYPERAGENT_PREFIX:-build/release}
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x64-linux ;;
  Linux-aarch64 | Linux-arm64) target=arm64-linux ;;
  Darwin-arm64) target=arm64-macos ;;
  Darwin-x86_64) target=x64-macos ;;
  *) echo "no CI build for $(uname -s)-$(uname -m); build from source with the vcpkg manifest" >&2; exit 1 ;;
esac
archive=hyperagent-$target.tar.gz
base=https://github.com/$repo/releases/download/$tag
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if command -v curl >/dev/null 2>&1; then
  curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
  curl -fsSL -o "$tmp/$archive" "$base/$archive"
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$tmp/SHA256SUMS" "$base/SHA256SUMS"
  wget -q -O "$tmp/$archive" "$base/$archive"
else
  gh release download "$tag" -R "$repo" -D "$tmp" -p SHA256SUMS -p "$archive"
fi
want=$(awk -v name="$archive" '$2 == name { print $1; exit }' "$tmp/SHA256SUMS")
if command -v sha256sum >/dev/null 2>&1; then
  got=$(sha256sum "$tmp/$archive" | cut -d' ' -f1)
else
  got=$(shasum -a 256 "$tmp/$archive" | cut -d' ' -f1)
fi
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "checksum mismatch for $archive" >&2; exit 1; }
mkdir -p "$prefix"
rm -rf "$prefix/hyperagent-$target"
tar -xzf "$tmp/$archive" -C "$prefix"
bin="$prefix/hyperagent-$target/bin/hyperagent"
[ -x "$bin" ] || { echo "$archive holds no bin/hyperagent" >&2; exit 1; }
echo "installed $bin"
"$bin" --version | head -1
