#!/bin/sh
set -eu
python3 - plugins/usage-insights/plugin.toml <<'PY'
import json, sys, tomllib
with open(sys.argv[1], "rb") as f:
    manifest = tomllib.load(f)
with open("package.json") as f:
    version = json.load(f)["version"]
assert (manifest["id"], manifest["contract"], manifest["version"]) == ("usage-insights", "1.23", version)
assert manifest.get("capabilities") == ["server-write"], "Quota RPCs require server-write"
PY
node_modules/.bin/tsc -p plugins/tsconfig.json
