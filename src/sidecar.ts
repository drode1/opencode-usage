import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROTOCOL = "v1";

type QuotaPercentage = {
	usedPercent: number;
	remaining: number;
};

type QuotaDollarRow = QuotaPercentage & { spent: number };

// `null`: no program for this platform, or it failed. Looked for once.
let sidecar: string | null | undefined;

function findSidecar(): string | null {
	const configured = process.env.OPENCODE_USAGE_SIDECAR?.trim();
	if (configured) return configured;
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const executable =
		process.platform === "win32"
			? "opencode-usage-sidecar.exe"
			: "opencode-usage-sidecar";
	const platform = `${process.platform}-${process.arch}`;
	const target = join(root, "rust", "usage-core", "target");
	for (const path of [
		join(root, "dist", "sidecar", platform, executable),
		join(target, "release", executable),
		join(target, "debug", executable),
	]) {
		try {
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// Try the next packaged or local build.
		}
	}
	return null;
}

/** Numbers from the Rust sidecar, or nothing when TypeScript has to count. */
function call(
	command: string,
	fields: (number | undefined)[],
	count: number,
): number[] | undefined {
	if (sidecar === undefined) sidecar = findSidecar();
	if (!sidecar) return;
	const request = [PROTOCOL, command, ...fields.map((field) => field ?? "-")];
	try {
		const answer = execFileSync(sidecar, [], {
			input: `${request.join("\t")}\n`,
			encoding: "utf8",
			timeout: 2_000,
			killSignal: "SIGKILL",
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		const [protocol, status, name, ...values] = answer.split("\t");
		const numbers = values.map(Number);
		if (
			protocol !== PROTOCOL ||
			status !== "ok" ||
			name !== command ||
			numbers.length !== count ||
			!numbers.every((value) => Number.isFinite(value) && value >= 0)
		)
			throw Error(`invalid response: ${answer.slice(0, 200)}`);
		return numbers;
	} catch (error) {
		// The call is synchronous: a program that hangs would stop the server
		// for every single row, so do not try it again.
		sidecar = null;
		console.warn(
			`OpenCode Usage: the Rust sidecar failed, the TypeScript fallback counts instead: ${error instanceof Error ? error.message : error}`,
		);
	}
}

export function quotaPercentage(value: number): QuotaPercentage {
	const values = call("percentage", [value], 2);
	if (values) return { usedPercent: values[0], remaining: values[1] };
	const usedPercent = Math.min(100, value);
	return { usedPercent, remaining: 100 - usedPercent };
}

/** `limit` is above zero; a reported percentage outranks the amounts. */
export function quotaDollarRow(
	limit: number,
	remaining: number,
	used: number,
	reportedPercent?: number,
): QuotaDollarRow {
	const values = call(
		"dollar-row",
		[limit, remaining, used, reportedPercent],
		3,
	);
	if (values)
		return { usedPercent: values[0], remaining: values[1], spent: values[2] };
	if (reportedPercent === undefined)
		return {
			usedPercent: (1 - remaining / limit) * 100,
			remaining,
			spent: used,
		};
	const share = Math.min(100, reportedPercent) / 100;
	return {
		usedPercent: Math.min(100, reportedPercent),
		remaining: (1 - share) * limit,
		spent: share * limit,
	};
}
