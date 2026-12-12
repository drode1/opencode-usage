#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
CONFIG="$ROOT/.version-bump.json"

if [[ $# != 1 ]]; then
  printf '%s\n' 'Использование: .deploy/bump-version.sh X.Y.Z' >&2
  exit 2
fi

exec python3 "$ROOT/.deploy/version-manifest.py" bump "$ROOT" "$CONFIG" "$1"
