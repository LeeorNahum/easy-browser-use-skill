#!/bin/sh
# Installs Easy Browser Use for the current user on macOS and Linux, without root:
#   curl -fsSL https://raw.githubusercontent.com/LeeorNahum/easy-browser-use-skill/main/install.sh | sh
# It downloads the latest release's program, checks it against the release's checksums and has it install itself.
set -eu
main() {
  release=${EBU_RELEASE_SOURCE:-https://github.com/LeeorNahum/easy-browser-use-skill/releases/latest/download}
  case $(uname -s) in
    Darwin) system=macos ;;
    Linux) system=linux ;;
    *) echo "Easy Browser Use has no program for $(uname -s). On Windows, use install.ps1." >&2; exit 1 ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) cpu=arm64 ;;
    x86_64 | amd64) cpu=x64 ;;
    *) echo "Easy Browser Use has no program for this processor ($(uname -m))." >&2; exit 1 ;;
  esac
  asset=easy-browser-use-$system-$cpu
  folder=$(mktemp -d)
  trap 'rm -rf "$folder"' EXIT
  curl -fsSL "$release/SHA256SUMS" -o "$folder/SHA256SUMS"
  curl -fsSL "$release/$asset" -o "$folder/easy-browser-use"
  expected=$(awk -v name="$asset" '$2 == name { print $1 }' "$folder/SHA256SUMS")
  if command -v sha256sum >/dev/null; then actual=$(sha256sum "$folder/easy-browser-use"); else actual=$(shasum -a 256 "$folder/easy-browser-use"); fi
  if [ -z "$expected" ] || [ "${actual%% *}" != "$expected" ]; then
    echo "The download does not match its checksum, so nothing was installed. Run this again." >&2
    exit 1
  fi
  chmod +x "$folder/easy-browser-use"
  "$folder/easy-browser-use" install
}
main
