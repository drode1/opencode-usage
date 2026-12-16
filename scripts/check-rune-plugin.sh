#!/bin/sh
set -eu
rev=7939c5a66431cc79db94c6ac9cd72071d1ff28d9
base=https://raw.githubusercontent.com/anomalyco/opencode-rune/$rev/plugins
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/types"
for file in opencode.d.ts types/plugin.d.ts types/ui.d.ts; do
	curl -fsSL "$base/$file" -o "$tmp/$file"
done
cp -R plugins/usage-insights "$tmp/"
python3 - "$tmp/usage-insights/plugin.toml" <<'PY'
import json, sys, tomllib
with open(sys.argv[1], "rb") as f:
    manifest = tomllib.load(f)
with open("package.json") as f:
    version = json.load(f)["version"]
assert (manifest["id"], manifest["entry"], manifest["contract"], manifest["version"]) == (
    "usage-insights", "init.js", "1.19", version)
assert manifest.get("capabilities") == ["server-write"], "Quota RPCs require server-write"
PY
node - "$tmp/usage-insights/init.js" <<'JS'
const Module = require("node:module");
const load = Module._load;
Module._load = function(id, ...args) {
	if (id === "@opencode/plugin") return { defineWindow: fn => fn };
	if (id === "@opencode/ui") return {};
	return load.call(this, id, ...args);
};
const register = require(process.argv[2]);
const entries = [];
register({
	GetService: () => ({T:key=>key, Value:(_, d)=>({Get:()=>d, Set(){}})}), CreateSignal: () => ({}), BindHotState() {},
	AddSlot: spec => entries.push(spec.id), AddPanel: spec => entries.push(spec.id), AddDialog: spec => entries.push(spec.id),
	AddCommand: spec => entries.push(spec.id)
});
require("node:assert/strict").deepEqual(entries, ["header", "main", "summary", "view", "panel"]);
JS
node_modules/.bin/tsc --ignoreConfig --noEmit --allowJs --checkJs --target es2022 \
	--module preserve --moduleResolution bundler --lib es2022 --typeRoots "$tmp/types" \
	--strict false "$tmp/opencode.d.ts" "$tmp"/types/*.d.ts "$tmp"/usage-insights/*.js
