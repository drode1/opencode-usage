#!/usr/bin/env bash
set -euo pipefail

if [[ -f rust-toolchain.toml ]]; then
  channel=$(python3 -c 'import sys, tomllib; print(tomllib.load(open(sys.argv[1], "rb"))["toolchain"]["channel"])' rust-toolchain.toml)
  installer_dir=$(mktemp -d)
  trap 'rm -rf -- "$installer_dir"' EXIT
  installer="$installer_dir/rustup-init"
  curl --fail --silent --show-error --location \
    https://static.rust-lang.org/rustup/archive/1.28.2/x86_64-unknown-linux-gnu/rustup-init \
    --output "$installer"
  printf '%s  %s\n' \
    20a06e644b0d9bd2fbdbfd52d42540bdde820ea7df86e92e533c073da0cdd43c "$installer" |
    sha256sum --check --status
  chmod +x "$installer"
  "$installer" -y --no-modify-path --profile minimal \
    --default-toolchain "$channel" --target wasm32-unknown-unknown
  printf '%s\n' "$HOME/.cargo/bin" >> "$GITHUB_PATH"
fi

if [[ -f package-lock.json ]]; then
  npm ci
fi
