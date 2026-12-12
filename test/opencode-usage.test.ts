import type {
	OpenCodeClient,
	SessionInfo,
	SessionStatsInfo,
	TokenUsageInfo,
	UsageLimitsInfo,
} from "@opencode/client";
import { createComponent } from "solid-js";
import { renderToString } from "solid-js/web";
import { describe, expect, it } from "vitest";
import {
	activityBounds,
	loadConnectedProviders,
	loadSessionUsage,
	openCodeLimitRows,
} from "../src/opencode-usage.js";
import { ActivityView } from "../src/opencode-views.js";

const tokens = (input: number): TokenUsageInfo => ({
	input,
	output: 0,
	reasoning: 0,
	cache: { read: 0, write: 0 },
});

function session(
	id: string,
	created: number,
	updated: number,
	input: number,
	parentID?: string,
): SessionInfo {
	return {
		id,
		parentID,
		title: id,
		projectID: "project",
		location: {
			directory: "/project",
		},
		time: { created, updated },
		tokens: tokens(input),
		cost: 0,
	};
}

describe("OpenCode usage", () => {
	it("lists active providers with an OpenCode connection even when quota data is unavailable", async () => {
		const location = { directory: "/project" };
		const provider = (id: string, name: string) => ({
			id,
			integrationID: id,
			name,
			activation: "enabled" as const,
			package: "fixture",
		});
		const client = {
			provider: {
				list: async () => ({
					location,
					data: [
						provider("cursor", "Cursor"),
						provider("openai", "OpenAI"),
						provider("signed-out", "Signed out"),
						provider("expired", "Expired"),
					],
				}),
			},
			integration: {
				list: async () => {
					const connection = {
						type: "credential" as const,
						id: "fixture",
						label: "Account",
						method: "oauth" as const,
					};
					return {
						location,
						data: [
							{
								id: "cursor",
								name: "Cursor",
								methods: [],
								connections: [connection],
							},
							{
								id: "openai",
								name: "OpenAI",
								methods: [],
								connections: [connection],
							},
							{
								id: "signed-out",
								name: "Signed out",
								methods: [],
								connections: [],
							},
							{
								id: "expired",
								name: "Expired",
								methods: [],
								connections: [
									{
										...connection,
										status: {
											status: "needs_auth" as const,
											message: "Sign in",
										},
									},
								],
							},
							{
								id: "inactive",
								name: "Inactive",
								methods: [],
								connections: [connection],
							},
						],
					};
				},
			},
		};
		const signal = new AbortController().signal;
		await expect(
			loadConnectedProviders(client, { location }, signal),
		).resolves.toEqual([
			{ id: "cursor", name: "Cursor" },
			{ id: "openai", name: "OpenAI" },
		]);
	});

	it("loads a trailing 365 calendar days for the contribution graph", () => {
		const now = new Date(2026, 11, 4, 12);
		expect(activityBounds(now)).toEqual({
			from: new Date(2025, 11, 5).getTime(),
			to: now.getTime(),
		});
	});

	it("labels only the 365 real dates, including zero days", () => {
		const stats = {
			range: activityBounds(new Date(2026, 11, 4, 12)),
			activeDays: 1,
			steps: 42,
			activity: [{ date: "2026-12-04", steps: 42 }],
		} as SessionStatsInfo;
		const markup = renderToString(() =>
			createComponent(ActivityView, { stats }),
		);
		const swatches =
			markup.match(/<span\b[^>]*\bclass="usage-day"[^>]*>/g) ?? [];
		const cells = swatches.filter((swatch) => swatch.includes('role="img"'));
		const legend = swatches.filter((swatch) => !swatch.includes('role="img"'));
		const date = new Intl.DateTimeFormat(undefined, {
			dateStyle: "full",
			timeZone: "UTC",
		});
		const count = new Intl.NumberFormat();

		expect(cells).toHaveLength(365);
		expect(cells.every((cell) => cell.includes('aria-label="'))).toBe(true);
		expect(markup).not.toContain('role="tooltip"');
		expect(cells[0]).toContain('data-level="0"');
		expect(cells[0]).toContain(
			`aria-label="${date.format(new Date("2025-12-05"))}: ${count.format(0)} model steps"`,
		);
		expect(cells.at(-1)).toContain('data-level="2"');
		expect(cells.at(-1)).toContain(
			`aria-label="${date.format(new Date("2026-12-04"))}: ${count.format(42)} model steps"`,
		);
		expect(
			cells.some((cell) =>
				/grid-row:\s*[2-6];\s*grid-column:\s*1[;"]/.test(cell),
			),
		).toBe(false);
		expect(
			cells.some((cell) => /grid-row:\s*8;\s*grid-column:\s*53[;"]/.test(cell)),
		).toBe(false);
		expect(legend).toHaveLength(5);
		expect(legend.every((swatch) => !swatch.includes('title="'))).toBe(true);
	});

	it("sums subagent usage into its root and counts only in-range messages of older sessions", async () => {
		const client: Pick<OpenCodeClient, "session" | "message"> = {
			session: {
				list: async ({ cursor } = {}) =>
					cursor
						? {
								data: [session("older", 1, 40, 80), session("idle", 1, 9, 99)],
								cursor: {},
							}
						: {
								data: [
									session("root", 12, 60, 20),
									session("child", 20, 50, 7, "root"),
								],
								cursor: { next: "more" },
							},
			} as OpenCodeClient["session"],
			message: {
				list: async ({ sessionID, type }) => {
					expect(sessionID).toBe("older");
					if (type !== "assistant") return { data: [], cursor: {} };
					return {
						data: [
							{
								id: "in",
								type: "assistant",
								time: { created: 29, completed: 30 },
								agent: "build",
								model: { id: "model", providerID: "test" },
								content: [],
								tokens: tokens(11),
								cost: 0.5,
							},
							{
								id: "out",
								type: "assistant",
								time: { created: 8, completed: 9 },
								agent: "build",
								model: { id: "model", providerID: "test" },
								content: [],
								tokens: tokens(90),
								cost: 3,
							},
						],
						cursor: {},
					};
				},
			},
		};
		const signal = new AbortController().signal;
		const rows = await loadSessionUsage(client, { from: 10, to: 100 }, signal);

		expect(rows.map(({ id, tokens, cost }) => ({ id, tokens, cost }))).toEqual([
			{ id: "root", tokens: 27, cost: 0 },
			{ id: "older", tokens: 11, cost: 0.5 },
		]);
	});

	it("shows remaining native Go allowance and Console budgets with their reset timestamps", () => {
		const limits: UsageLimitsInfo = {
			workspace: { id: "workspace", usageURL: "https://opencode.ai/console" },
			go: {
				rolling: { percent: 30, limited: false, resetsAt: 100 },
				weekly: { percent: 100, limited: true, resetsAt: 200 },
				monthly: { percent: 5, limited: false, resetsAt: 300 },
			},
			budgets: [
				{
					id: "budget",
					spent: 12,
					limit: 20,
					resetsAt: 400,
					models: [],
					vendors: [],
					scope: "combined",
					per: "set",
					coverage: "all",
					picked: false,
					shared: false,
				},
			],
		};

		expect(
			openCodeLimitRows(limits).map(({ remaining, unit, resetsAt }) => [
				remaining,
				unit,
				resetsAt,
			]),
		).toEqual([
			[70, "percent", 100],
			[0, "percent", 200],
			[95, "percent", 300],
			[8, "usd", 400],
		]);
		expect(
			openCodeLimitRows(limits).map(({ usedPercent, window, cap }) => [
				usedPercent,
				window,
				cap,
			]),
		).toEqual([
			[30, "5h", undefined],
			[100, "Weekly", undefined],
			[5, "Monthly", undefined],
			[60, "—", 20],
		]);
		expect(openCodeLimitRows(null)).toEqual([]);
	});
});
