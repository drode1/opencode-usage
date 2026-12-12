#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
CONFIG="$ROOT/.version-bump.json"
tag=''

if [[ ${GITHUB_REF_TYPE:-} == tag ]]; then
  tag=${GITHUB_REF_NAME:-}
elif [[ -n ${CI_COMMIT_TAG:-} ]]; then
  tag=$CI_COMMIT_TAG
fi

exec python3 "$ROOT/.deploy/version-manifest.py" check "$ROOT" "$CONFIG" "$tag"
