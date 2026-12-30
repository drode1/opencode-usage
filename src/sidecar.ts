import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROTOCOL = "v1";
const MAX_OUTPUT_BYTES = 64 * 1024;
let selectedSidecar: string | undefined;

export type QuotaPercentage = {
	usedPercent: number;
	remaining: number;
};

export type QuotaDollarRow = QuotaPercentage & { spent: number };

export type ProviderRollupInput = {
	provider: string;
	tokens: number;
	cached: number;
	cost: number;
};

export type ProviderRollup = ProviderRollupInput;

function packageRoot(): string {
	return dirname(dirname(fileURLToPath(import.meta.url)));
}

function executableName(): string {
	return process.platform === "win32"
		? "opencode-usage-sidecar.exe"
		: "opencode-usage-sidecar";
}

function localSidecarPath(): string | undefined {
	const root = packageRoot();
	const executable = executableName();
	for (const profile of ["release", "debug"]) {
		const candidates = [
			join(
				root,
				"dist",
				"sidecar",
				`${process.platform}-${process.arch}`,
				executable,
			),
			join(root, "rust", "usage-core", "target", profile, executable),
		];
		for (const path of candidates) {
			try {
				accessSync(path, constants.X_OK);
				return path;
			} catch {
				// Try the next packaged or local build.
			}
		}
	}
}

export function resolveUsageSidecarPath(): string {
	if (selectedSidecar) return selectedSidecar;
	const configured = process.env.OPENCODE_USAGE_SIDECAR?.trim();
	if (configured) {
		selectedSidecar = configured;
		return configured;
	}
	const path = localSidecarPath();
	if (!path)
		throw new Error(
			"OpenCode Usage Rust sidecar is unavailable; install a package containing the platform binary",
		);
	selectedSidecar = path;
	return path;
}

function availableSidecarPath(): string | undefined {
	try {
		return resolveUsageSidecarPath();
	} catch {
		return undefined;
	}
}

function call(command: string, fields: string[]): string[] | undefined {
	const sidecarPath = availableSidecarPath();
	if (!sidecarPath) return undefined;
	const request = `${[PROTOCOL, command, ...fields].join("\t")}\n`;
	let output: string;
	try {
		output = execFileSync(sidecarPath, [], {
			input: request,
			encoding: "utf8",
			maxBuffer: MAX_OUTPUT_BYTES,
			timeout: 2_000,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		throw new Error("OpenCode Usage Rust sidecar failed to execute", {
			cause: error,
		});
	}
	const lines = output.trim().split(/\r?\n/).filter(Boolean);
	if (lines.length !== 1)
		throw new Error("OpenCode Usage Rust sidecar returned an invalid response");
	const response = lines[0];
	if (!response)
		throw new Error("OpenCode Usage Rust sidecar returned an empty response");
	const parts = response.split("\t");
	if (parts[0] !== PROTOCOL)
		throw new Error(
			"OpenCode Usage Rust sidecar returned an unsupported protocol",
		);
	if (parts[1] === "error")
		throw new Error(
			parts[2] ?? "OpenCode Usage Rust sidecar rejected the request",
		);
	if (parts[1] !== "ok" || parts[2] !== command)
		throw new Error(
			"OpenCode Usage Rust sidecar returned an invalid response status",
		);
	return parts.slice(3);
}

function finite(value: number, name: string): string {
	if (!Number.isFinite(value)) throw new Error(`${name} must be finite`);
	return String(value);
}

function resultNumber(value: string | undefined, name: string): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed < 0)
		throw new Error(`OpenCode Usage Rust sidecar returned an invalid ${name}`);
	return parsed;
}

export function quotaPercentage(value: number): QuotaPercentage {
	const values = call("percentage", [finite(value, "percentage")]);
	if (!values) {
		if (value < 0) throw new Error("percentage value is out of range");
		const usedPercent = Math.min(100, value);
		return { usedPercent, remaining: Math.max(0, 100 - usedPercent) };
	}
	if (values.length !== 2)
		throw new Error(
			"OpenCode Usage Rust sidecar returned an invalid percentage",
		);
	return {
		usedPercent: resultNumber(values[0], "percentage"),
		remaining: resultNumber(values[1], "remaining"),
	};
}

export function quotaDollarRow(
	limit: number,
	remaining: number,
	used: number,
	reportedPercent?: number,
): QuotaDollarRow {
	const values = call("dollar-row", [
		finite(limit, "limit"),
		finite(remaining, "remaining"),
		finite(used, "used"),
		reportedPercent === undefined
			? "-"
			: finite(reportedPercent, "reportedPercent"),
	]);
	if (!values) {
		if (limit <= 0 || remaining < 0 || used < 0)
			throw new Error("dollar-row values are out of range");
		let usedPercent: number;
		if (reportedPercent === undefined) {
			usedPercent = (1 - remaining / limit) * 100;
		} else {
			if (reportedPercent < 0)
				throw new Error("dollar-row values are out of range");
			usedPercent = Math.min(100, reportedPercent);
		}
		return {
			usedPercent,
			remaining:
				reportedPercent === undefined
					? remaining
					: (1 - usedPercent / 100) * limit,
			spent: reportedPercent === undefined ? used : (usedPercent / 100) * limit,
		};
	}
	if (values.length !== 3)
		throw new Error(
			"OpenCode Usage Rust sidecar returned an invalid dollar row",
		);
	return {
		usedPercent: resultNumber(values[0], "percentage"),
		remaining: resultNumber(values[1], "remaining"),
		spent: resultNumber(values[2], "spent"),
	};
}

function hex(value: string): string {
	return Buffer.from(value, "utf8").toString("hex");
}

function decodeHex(value: string): string {
	if (!/^(?:[0-9a-f]{2})*$/.test(value))
		throw new Error(
			"OpenCode Usage Rust sidecar returned invalid provider data",
		);
	return Buffer.from(value, "hex").toString("utf8");
}

export function providerRollup(
	models: readonly ProviderRollupInput[],
): ProviderRollup[] {
	if (!models.length) return [];
	const fields = [String(models.length)];
	for (const model of models) {
		fields.push(
			hex(model.provider),
			finite(model.tokens, "tokens"),
			finite(model.cached, "cached"),
			finite(model.cost, "cost"),
		);
	}
	const values = call("rollup", fields);
	if (!values) {
		const totals = new Map<string, ProviderRollup>();
		for (const model of models) {
			const total = totals.get(model.provider);
			if (total) {
				total.tokens += model.tokens;
				total.cached += model.cached;
				total.cost += model.cost;
			} else {
				totals.set(model.provider, { ...model });
			}
		}
		return [...totals.values()].sort(
			(left, right) => right.tokens - left.tokens,
		);
	}
	const count = Number(values[0]);
	if (
		!Number.isSafeInteger(count) ||
		count < 0 ||
		values.length !== 1 + count * 4
	)
		throw new Error("OpenCode Usage Rust sidecar returned an invalid rollup");
	const result: ProviderRollup[] = [];
	for (let index = 0; index < count; index++) {
		const offset = 1 + index * 4;
		result.push({
			provider: decodeHex(values[offset] ?? ""),
			tokens: resultNumber(values[offset + 1], "tokens"),
			cached: resultNumber(values[offset + 2], "cached"),
			cost: resultNumber(values[offset + 3], "cost"),
		});
	}
	return result;
}
