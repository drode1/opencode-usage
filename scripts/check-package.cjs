const assert = require("node:assert/strict");
const fs = require("node:fs");
const pkg = require("../package.json");
const manifest = pkg.exports["./gui-experimental"];
assert.match(manifest, /^\.\/plugins\/[^/]+\/plugin\.toml$/);
assert.ok(fs.statSync(pkg.exports["./server"]).isFile());
assert.ok(fs.statSync(manifest).isFile());
assert.ok(fs.statSync(manifest.replace("plugin.toml", "init.js")).isFile());
assert.ok(!fs.existsSync("dist/gui-experimental.cjs"));
