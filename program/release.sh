#!/usr/bin/env bash
# Builds the release's files from one Windows computer into the folder given (outside the repository): the program for
# every system, and SHA256SUMS. AGENTS.md says which tools it needs and how a release goes out.
#
#   program/release.sh <folder> [target ...]
set -euo pipefail
out=${1:?Give the folder for the release files}; shift
mkdir -p "$out"; out=$(cd "$out" && pwd)
cd "$(dirname "$0")"
target_dir=${CARGO_TARGET_DIR:?Set CARGO_TARGET_DIR to a folder outside the repository}
cargo_home=${CARGO_HOME:-$HOME/.cargo}
if command -v cygpath >/dev/null; then target_dir=$(cygpath -u "$target_dir"); cargo_home=$(cygpath -w "$cargo_home"); fi
export MACOSX_DEPLOYMENT_TARGET=12.0
export CARGO_TARGET_AARCH64_PC_WINDOWS_GNULLVM_LINKER=aarch64-w64-mingw32-clang

declare -A asset=(
  [x86_64-pc-windows-gnullvm]=windows-x64.exe
  [aarch64-pc-windows-gnullvm]=windows-arm64.exe
  [aarch64-apple-darwin]=macos-arm64
  [x86_64-apple-darwin]=macos-x64
  [x86_64-unknown-linux-musl]=linux-x64
  [aarch64-unknown-linux-musl]=linux-arm64
)
targets=("$@")
[ ${#targets[@]} -gt 0 ] || targets=("${!asset[@]}")
for target in "${targets[@]}"; do
  echo "== $target"
  flags="--remap-path-prefix=$cargo_home=cargo" # keeps the builder's own folders out of the program
  case $target in
    *windows*)
      flags+=$'\x1f-Ctarget-feature=+crt-static' # without this it needs a DLL from the toolchain
      CARGO_ENCODED_RUSTFLAGS=$flags cargo build --release --locked --target "$target"
      built="$target_dir/$target/release/easy-browser-use.exe" ;;
    *)
      CARGO_ENCODED_RUSTFLAGS=$flags cargo zigbuild --release --locked --target "$target"
      built="$target_dir/$target/release/easy-browser-use" ;;
  esac
  cp "$built" "$out/easy-browser-use-${asset[$target]}"
done
cd "$out"
sha256sum easy-browser-use-* | sed 's/ \*/  /' > SHA256SUMS
cat SHA256SUMS
