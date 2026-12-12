#!/bin/sh
set -eu

mkdir -p dist
exec rustc --edition 2024 --target wasm32-unknown-unknown --crate-type cdylib \
	-C opt-level=s -C strip=symbols rust/usage.rs -o dist/usage.wasm
