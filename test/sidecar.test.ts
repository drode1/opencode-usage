import {
	accessSync,
	chmodSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const packaged = join(
	import.meta.dirname,
	`../dist/sidecar/${process.platform}-${process.arch}/opencode-usage-sidecar`,
);

/** Stands in for the packaged program: a shell script and a log of its starts. */
function program(body: string) {
	const folder = mkdtempSync(join(tmpdir(), "usage-sidecar-"));
	const path = join(folder, "sidecar");
	const log = join(folder, "starts");
	writeFileSync(log, "");
	writeFileSync(path, `#!/bin/sh\necho start >> '${log}'\n${body}\n`);
	chmodSync(path, 0o755);
	vi.stubEnv("OPENCODE_USAGE_SIDECAR", path);
	return () => readFileSync(log, "utf8").split("\n").length - 1;
}

/** Every rule once: a clamp, amounts, a reported percentage, an overdrawn one. */
async function numbers() {
	const { quotaPercentage, quotaDollarRow } = await import("../src/sidecar.js");
	return [
		quotaPercentage(25),
		quotaPercentage(125),
		quotaDollarRow(50, 37.5, 12.5),
		quotaDollarRow(50, 37.5, 12.5, 75),
		quotaDollarRow(50, 37.5, 12.5, 130),
	];
}
const expected = [
	{ usedPercent: 25, remaining: 75 },
	{ usedPercent: 100, remaining: 0 },
	{ usedPercent: 25, remaining: 37.5, spent: 12.5 },
	{ usedPercent: 75, remaining: 12.5, spent: 37.5 },
	{ usedPercent: 100, remaining: 0, spent: 50 },
];

let warnings: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	vi.resetModules();
	warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("gets the numbers from the built program", async () => {
	accessSync(packaged);
	const starts = program(`exec '${packaged}'`);
	expect(await numbers()).toEqual(expected);
	expect(starts()).toBe(5);
	expect(warnings).not.toHaveBeenCalled();
});

it.each([
	["exits", "exit 3"],
	["rejects the request", "printf 'v1\\terror\\tunsupported command\\n'"],
	["answers nonsense", "printf 'v1\\tok\\tpercentage\\tNaN\\t0\\n'"],
	["hangs", "exec sleep 30"],
])(
	"gets the same numbers when the program %s and does not start it again",
	async (_, body) => {
		const starts = program(body);
		expect(await numbers()).toEqual(expected);
		expect(starts()).toBe(1);
		expect(warnings).toHaveBeenCalledTimes(1);
	},
);
