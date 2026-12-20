#!/bin/sh
set -eu

if [ "$#" -eq 0 ] && [ "${GITHUB_JOB:-}" != release ] && [ -z "${WASM_PROOF+x}" ]; then
	mkdir -p dist
	rustc --edition 2024 --target wasm32-unknown-unknown --crate-type cdylib \
		-C opt-level=s -C strip=symbols rust/usage.rs -o dist/usage.wasm
	if [ "${GITHUB_ACTIONS:-}" = true ] && [ "${GITHUB_JOB:-}" = validate ]; then
		sum=$(sha256sum dist/usage.wasm)
		printf 'compiled_sha256=%s\n' "${sum%% *}" >>"$GITHUB_OUTPUT"
	fi
	exit 0
fi

# Only the transfer steps see the payload. The post-bump bundle checks the
# staged file against the same Validate output before Vite inlines it.
unset GITHUB_TOKEN FORGEJO_TOKEN
exec node --input-type=module - "${1:-bundle}" <<'JS'
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const env = process.env;
const encoded = env.VALIDATED_WASM;
delete env.VALIDATED_WASM;
const mode = process.argv[2];
const exporting = mode === "export";
const restoring = mode === "restore";
const staged = "dist/.validated.wasm";
const limit = 32 * 1024;

function check(ok, message) {
	if (!ok) {
		console.error(`WASM: ${message}`);
		process.exit(1);
	}
}

try {
	check(["export", "restore", "bundle"].includes(mode) &&
		env.GITHUB_ACTIONS === "true" && env.GITHUB_JOB === (exporting ? "validate" : "release") &&
		env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REPOSITORY === "e.remezov/opencode-usage" &&
		createHash("sha256").update((env.GITHUB_SERVER_URL ?? "").replace(/\/$/, "")).digest("hex") ===
			"6e968aca4b1aa15b2e92b3e70026a271bf6829c533268a0e0786f72e844c25af" &&
		/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? "") &&
		execFileSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
		}).trim() === env.GITHUB_SHA,
		"unexpected workflow context or checkout");

	let bytes;
	if (restoring) {
		check(encoded && encoded.length <= 4 * Math.ceil(limit / 3), "missing or oversized output");
		bytes = Buffer.from(encoded, "base64");
		check(bytes.toString("base64") === encoded, "invalid Base64");
	} else {
		check(lstatSync("dist").isDirectory() && readdirSync("dist").length === (exporting ? 2 : 1),
			"unexpected dist contents");
		const file = exporting ? "dist/usage.wasm" : staged;
		const stat = lstatSync(file);
		check(stat.isFile() && stat.size <= limit, "invalid build file");
		bytes = readFileSync(file);
	}

	const digest = createHash("sha256").update(bytes).digest("hex");
	const proof = `${env.GITHUB_RUN_ID}:${env.GITHUB_SHA}:${bytes.length}:${digest}`;
	check(exporting ? env.COMPILED_SHA256 === digest : env.WASM_PROOF === proof, "build identity mismatch");
	check(bytes.length <= limit && WebAssembly.validate(bytes), "invalid module");
	const wasm = new WebAssembly.Module(bytes);
	const exports = WebAssembly.Module.exports(wasm);
	check(!WebAssembly.Module.imports(wasm).length &&
		["memory", "reserve", "rollup"].every(name => exports.some(e =>
			e.name === name && e.kind === (name === "memory" ? "memory" : "function"))), "unexpected exports");

	if (exporting) {
		const data = bytes.toString("base64");
		const file = "dist/gui-experimental.cjs";
		check(lstatSync(file).isFile(), "invalid GUI bundle");
		const gui = readFileSync(file, "utf8");
		const prefix = "data:application/wasm;base64,";
		const index = gui.indexOf(prefix);
		const quote = gui[index - 1];
		check(index > 0 && index === gui.lastIndexOf(prefix) && (quote === '"' || quote === "'") &&
			gui.startsWith(data + quote, index + prefix.length), "GUI differs from compiled module");
		console.log(`::add-mask::${data}`);
		appendFileSync(env.GITHUB_OUTPUT, `wasm=${data}\nproof=${proof}\n`);
	} else if (restoring) {
		// The shared release script uses `npm run bundle --if-present`.
		check(JSON.parse(readFileSync("package.json", "utf8")).scripts?.bundle, "missing bundle script");
		mkdirSync("dist");
		writeFileSync(staged, bytes, { flag: "wx", mode: 0o755 });
	} else {
		renameSync(staged, "dist/usage.wasm");
	}
} catch {
	check(false, "cannot verify or transfer module");
}
JS
