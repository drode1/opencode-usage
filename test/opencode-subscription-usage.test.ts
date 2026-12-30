import { afterEach, describe, expect, it, vi } from "vitest";
import {
	applyReset,
	loadSubscriptionQuotas,
	parseClaudeQuotas,
	parseClaudeSavedResets,
	parseClaudeSessionReset,
	parseCodexQuotas,
	parseCursorQuotas,
} from "../src/opencode-subscription-usage.js";

it("reads Claude quota limits when legacy windows are absent", () => {
	expect(
		parseClaudeQuotas({
			limits: [
				{ kind: "session", percent: 12.5, resets_at: "2026-12-01T05:00:00Z" },
				{
					kind: "weekly_scoped",
					percent: 40,
					resets_at: "2026-12-05T00:00:00Z",
					scope: { model: { display_name: "Sonnet" } },
				},
			],
		}),
	).toMatchObject([
		{ label: "5-hour limit", usedPercent: 12.5, remaining: 87.5 },
		{ label: "Weekly Sonnet limit", usedPercent: 40, remaining: 60 },
	]);
});

describe("Claude quota limits end to end", () => {
	const probeUrl =
		"https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
	const usageUrl = "https://api.anthropic.com/api/oauth/usage";
	const integration = {
		list: async () => ({
			data: [
				{
					id: "anthropic",
					connections: [
						{
							id: "claude",
							label: "example",
							type: "credential",
							method: "oauth",
						},
					],
				},
			],
		}),
		connection: {
			resolve: async () => ({
				type: "oauth",
				access: "claude-token",
				expires: Date.now() + 60_000,
			}),
		},
	} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
	const load = async (bodies: Record<string, unknown>) => {
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url) =>
				Response.json(bodies[String(url)] ?? {}),
			);
		const [quota] = await loadSubscriptionQuotas(
			integration,
			new AbortController().signal,
		);
		return {
			rows: quota.rows.map((row) => [row.label, row.window, row.usedPercent]),
			urls: fetcher.mock.calls.map(([url]) => String(url)),
		};
	};
	const limit = (kind: string, percent: number, model?: string) => ({
		kind,
		percent,
		resets_at: null,
		scope: model ? { model: { display_name: model } } : null,
	});

	it("adds model limits to legacy windows without duplicates or unknown kinds", async () => {
		const { rows } = await load({
			[probeUrl]: {
				five_hour: { utilization: 10 },
				seven_day: { utilization: 20 },
				seven_day_opus: null,
				seven_day_sonnet: { utilization: 30 },
				limits: [
					limit("session", 11),
					limit("weekly_all", 21),
					limit("weekly_scoped", 31, "Sonnet"),
					limit("weekly_scoped", 40, "Fable"),
					limit("weekly_scoped", 50),
					limit("monthly_extra", 60),
					limit("monthly_extra", 70, "Haiku"),
				],
			},
		});
		expect(rows).toEqual([
			["5-hour limit", "5h", 10],
			["Weekly limit", "7d", 20],
			["Weekly Sonnet limit", "7d", 30],
			["Weekly Fable limit", "7d", 40],
		]);
	});

	it("reads a body that lists only limits without a second usage request", async () => {
		const { rows, urls } = await load({
			[probeUrl]: {
				limits: [limit("session", 12), limit("weekly_all", 22)],
			},
		});
		expect(rows).toEqual([
			["5-hour limit", "5h", 12],
			["Weekly limit", "7d", 22],
		]);
		expect(urls).not.toContain(usageUrl);
	});

	it.each([
		["empty", []],
		["unknown", [{ kind: "monthly_extra", percent: 1 }]],
		["malformed", [null, { kind: "session" }]],
	])("falls back when the probe limits are %s", async (_name, limits) => {
		const { rows, urls } = await load({
			[probeUrl]: { limits },
			[usageUrl]: { five_hour: { utilization: 13 } },
		});
		expect(rows).toEqual([["5-hour limit", "5h", 13]]);
		expect(urls).toContain(usageUrl);
	});
});

afterEach(() => vi.restoreAllMocks());

describe("selected Codex reset", () => {
	const inventoryUrl =
		"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
	function fixture(
		accountId: string,
		code = "reset",
		counts: { available_count?: number } = { available_count: 2 },
	) {
		const access = `fixture.${Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: accountId },
			}),
		).toString("base64url")}.fixture`;
		const connection = {
			id: "connection",
			label: "Work",
			type: "credential",
			method: "oauth",
		};
		const integration = {
			list: async () => ({
				data: [{ id: "openai", connections: [connection] }],
			}),
			connection: {
				resolve: async () => ({
					type: "oauth",
					access,
					expires: Date.now() + 60000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => {
				if (url === "https://chatgpt.com/backend-api/wham/usage")
					return Response.json({ rate_limit_reset_credits: counts });
				if (url === inventoryUrl)
					return Response.json({
						...counts,
						credits: [
							...["first", "second"].map((id) => ({
								id,
								status: "available",
								expires_at: "2100-01-01T00:00:00Z",
							})),
							{ id: "used", status: "redeemed" },
							{ id: "expired", status: "available", expires_at: "2000-01-01" },
						],
					});
				if (url !== `${inventoryUrl}/consume` || init?.method !== "POST")
					throw Error("unexpected request");
				if (code === "disconnect") throw Error(access);
				return Response.json({ code, windows_reset: 2, detail: access });
			});
		const apply = (
			creditId: string,
			connectionId = "connection",
			selectedAccount = accountId,
		) =>
			applyReset(
				integration,
				{ connectionId, accountId: selectedAccount, creditId },
				new AbortController().signal,
			);
		return { apply, fetcher, access, integration };
	}
	it("accepts already_redeemed and ignores another confirmation against stale inventory", async () => {
		const { apply, fetcher } = fixture("redeemed", "already_redeemed");
		expect(await apply("second")).toBe("applied");
		expect(await apply("second")).toBe("unavailable");
		expect(
			fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
		).toHaveLength(1);
	});
	it.each(["reset", "already_redeemed"])(
		"shows zero when the inventory still lists a credit after %s",
		async (code) => {
			const { apply, fetcher, integration } = fixture(`stale-${code}`, code);
			expect(await apply("second")).toBe("applied");
			fetcher
				.mockResolvedValueOnce(
					Response.json({ rate_limit_reset_credits: { available_count: 0 } }),
				)
				.mockResolvedValueOnce(
					Response.json({
						available_count: 0,
						credits: [{ id: "second", status: "available" }],
					}),
				);
			const subscriptions = await loadSubscriptionQuotas(
				integration,
				new AbortController().signal,
			);
			expect(subscriptions[0]?.resetCredits?.availableCount).toBe(0);
			expect(subscriptions[0]?.resetCredits?.entries).toEqual([]);
			expect(await apply("second")).toBe("unavailable");
			expect(
				fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
			).toHaveLength(1);
		},
	);
	it.each([{}, { available_count: 2 }, { available_count: 0 }])(
		"uses actionable entries consistently with count %j",
		async (counts) => {
			const { apply, integration, fetcher } = fixture(
				`count-${JSON.stringify(counts)}`,
				"reset",
				counts,
			);
			const [quota] = await loadSubscriptionQuotas(
				integration,
				new AbortController().signal,
			);
			expect(quota?.resetCredits?.entries.map((entry) => entry.id)).toEqual([
				"first",
				"second",
			]);
			expect(quota?.resetCredits?.availableCount).toBe(2);
			for (const id of ["missing", "expired", "used"])
				expect(await apply(id)).toBe("unavailable");
			expect(await apply("second")).toBe("applied");
			expect(
				fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
			).toHaveLength(1);
		},
	);
	it("does not consume a credit when the inventory only provides a count", async () => {
		const { apply, fetcher } = fixture("count-only");
		fetcher.mockResolvedValueOnce(Response.json({ available_count: 3 }));
		expect(await apply("second")).toBe("unavailable");
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([inventoryUrl]);
	});
	it("checks inventory once and posts the selected ID once for concurrent confirmations", async () => {
		const { apply, fetcher, access } = fixture("concurrent");
		const results = await Promise.all([apply("second"), apply("second")]);
		expect(results.sort()).toEqual(["applied", "busy"]);
		expect(fetcher).toHaveBeenCalledTimes(2);
		const [url, init] = fetcher.mock.calls[1];
		expect(url).toBe(`${inventoryUrl}/consume`);
		expect(init?.headers).toMatchObject({
			Authorization: `Bearer ${access}`,
			"ChatGPT-Account-Id": "concurrent",
			"Content-Type": "application/json",
		});
		expect(JSON.parse(String(init?.body))).toEqual({
			credit_id: "second",
			redeem_request_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
		});
		expect(await apply("second")).toBe("unavailable");
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it("refuses unknown connections and unavailable credits before POST", async () => {
		const { apply, fetcher } = fixture("unavailable");
		expect(await apply("second", "other")).toBe("unavailable");
		expect(await apply("second", "connection", "other")).toBe("unavailable");
		for (const credit of ["missing", "used", "expired"])
			expect(await apply(credit)).toBe("unavailable");
		expect(fetcher.mock.calls.every(([url]) => url === inventoryUrl)).toBe(
			true,
		);
	});
	it("applies the selected credit when expiry dates match", async () => {
		const { apply, fetcher } = fixture("panel");
		await Promise.all([apply("second"), apply("second")]);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).credit_id).toBe(
			"second",
		);
	});
	it.each([
		["disconnect", "unknown"],
		["nothing_to_reset", "rejected"],
	])("sanitizes %s", async (code, result) => {
		const { apply, fetcher } = fixture(code, code);
		expect(await apply("second")).toBe(result);
		expect(fetcher).toHaveBeenCalledTimes(2);
		if (result === "unknown") {
			expect(await apply("second")).toBe("unknown");
			expect(fetcher).toHaveBeenCalledTimes(4);
			expect(fetcher.mock.calls[2][0]).toBe(inventoryUrl);
			expect(fetcher.mock.calls[3][1]?.body).toBe(
				fetcher.mock.calls[1][1]?.body,
			);
		}
	});
});

describe("OpenCode subscription quotas", () => {
	it.each([
		{
			name: "uses the current inventory and keeps each credit's expiry",
			count: 3,
			inventory: {
				available_count: 2,
				credits: [
					{ id: "old", status: "redeemed", expires_at: "2027-01-01T10:00:00Z" },
					{
						id: "one",
						status: "available",
						expires_at: "2027-01-03T10:00:00Z",
					},
					{ id: "two", expires_at: "2027-01-02T10:00:00Z" },
				],
			},
			expected: {
				availableCount: 2,
				entries: [
					{ expiresAt: 1798884000000 },
					{ id: "one", expiresAt: 1798970400000 },
				],
			},
		},
		{
			name: "keeps the count when inventory is unavailable",
			count: 1,
			inventory: null,
			expected: { availableCount: 1, entries: [] },
		},
		{
			name: "distinguishes zero credits from no data",
			count: 0,
			inventory: null,
			expected: { availableCount: 0, entries: [] },
		},
	])("$name", async ({ count, inventory, expected }) => {
		vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 1));
		const access = `fixture.${Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: "account" },
			}),
		).toString("base64url")}.fixture`;
		const integration = {
			list: async () => ({
				data: [
					{
						id: "openai",
						connections: [
							{
								id: "connection",
								label: "Account",
								type: "credential",
								method: "oauth",
							},
						],
					},
				],
			}),
			connection: {
				resolve: async () => ({
					type: "oauth",
					access,
					expires: Date.now() + 60_000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url) => {
				if (url === "https://chatgpt.com/backend-api/wham/usage") {
					return Response.json({
						rate_limit_reset_credits: { available_count: count },
					});
				}
				if (
					url ===
						"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits" &&
					inventory
				) {
					return Response.json(inventory);
				}
				return new Response(null, { status: 503 });
			});

		await expect(
			loadSubscriptionQuotas(integration, new AbortController().signal),
		).resolves.toEqual([
			{
				providerID: "openai",
				account: "Account",
				connectionId: "connection",
				accountId: "account",
				rows: [],
				resetSupported: true,
				resetCredits: {
					...expected,
					connectionId: "connection",
					accountId: "account",
				},
			},
		]);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
			"https://chatgpt.com/backend-api/wham/usage",
			"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
		]);
	});

	it.each(["timeout", "503"])(
		"retries a transient Codex usage failure (%s) so limit rows stay present",
		async (failure) => {
			vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 25));
			const access = `fixture.${Buffer.from(
				JSON.stringify({
					"https://api.openai.com/auth": { chatgpt_account_id: "account" },
				}),
			).toString("base64url")}.fixture`;
			const integration = {
				list: async () => ({
					data: [
						{
							id: "openai",
							connections: [
								{
									id: "connection",
									label: "Account",
									type: "credential",
									method: "oauth",
								},
							],
						},
					],
				}),
				connection: {
					resolve: async () => ({
						type: "oauth",
						access,
						expires: Date.now() + 60_000,
					}),
				},
			} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
			let usageCalls = 0;
			const fetcher = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (url) => {
					if (url === "https://chatgpt.com/backend-api/wham/usage") {
						usageCalls++;
						if (usageCalls === 1) {
							if (failure === "timeout")
								throw new DOMException(
									"The operation was aborted.",
									"TimeoutError",
								);
							return new Response(null, { status: 503 });
						}
						return Response.json({
							rate_limit: {
								primary_window: {
									limit_window_seconds: 18_000,
									used_percent: 42,
									reset_at: 1_800_000_000,
								},
								secondary_window: null,
							},
							rate_limit_reset_credits: { available_count: 0 },
						});
					}
					if (
						url ===
						"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
					)
						return Response.json({ available_count: 0, credits: [] });
					throw Error("unexpected request");
				});

			await expect(
				loadSubscriptionQuotas(integration, new AbortController().signal),
			).resolves.toMatchObject([
				{
					providerID: "openai",
					account: "Account",
					connectionId: "connection",
					accountId: "account",
					rows: [
						{
							label: "Codex",
							window: "5h",
							usedPercent: 42,
							remaining: 58,
							resetsAt: 1_800_000_000_000,
						},
					],
					resetCredits: { availableCount: 0, entries: [] },
				},
			]);
			expect(usageCalls).toBe(2);
			expect(
				fetcher.mock.calls.filter(
					([url]) => url === "https://chatgpt.com/backend-api/wham/usage",
				),
			).toHaveLength(2);
		},
	);

	it("keeps equal Codex labels and their windows on separate accounts", async () => {
		const token = (accountId: string) =>
			`fixture.${Buffer.from(
				JSON.stringify({
					"https://api.openai.com/auth": { chatgpt_account_id: accountId },
				}),
			).toString("base64url")}.fixture`;
		const access = new Map([
			["conn-a", token("acct-a")],
			["conn-b", token("acct-b")],
		]);
		const integration = {
			list: async () => ({
				data: [
					{
						id: "openai",
						connections: [
							{
								id: "conn-a",
								label: "same",
								type: "credential",
								method: "oauth",
							},
							{
								id: "conn-b",
								label: "same",
								type: "credential",
								method: "oauth",
							},
						],
					},
				],
			}),
			connection: {
				resolve: async (connection: { id: string }) => ({
					type: "oauth",
					access: access.get(connection.id),
					expires: Date.now() + 60_000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			const authorization = new Headers(init?.headers).get("Authorization");
			const current = [...access].find(
				([, value]) => authorization === `Bearer ${value}`,
			)?.[0];
			if (url === "https://chatgpt.com/backend-api/wham/usage") {
				if (current === "conn-a")
					return Response.json({
						rate_limit: {
							primary_window: {
								limit_window_seconds: 18_000,
								used_percent: 100,
								reset_at: 1_800_000_000,
							},
						},
					});
				return Response.json({
					rate_limit: {
						primary_window: {
							limit_window_seconds: 18_000,
							used_percent: 100,
							reset_at: 1_797_000_000,
						},
						secondary_window: {
							limit_window_seconds: 604_800,
							used_percent: 16,
							reset_at: 1_798_000_000,
						},
					},
				});
			}
			if (
				url === "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
			) {
				return Response.json(
					current === "conn-a"
						? { available_count: 0 }
						: {
								available_count: 1,
								credits: [
									{
										id: "credit-b",
										status: "available",
										expires_at: "2100-01-01T00:00:00Z",
									},
								],
							},
				);
			}
			return new Response(null, { status: 503 });
		});

		const quotas = await loadSubscriptionQuotas(
			integration,
			new AbortController().signal,
		);
		expect(quotas).toHaveLength(2);
		expect(quotas[0]).toMatchObject({
			providerID: "openai",
			account: "same",
			connectionId: "conn-a",
			accountId: "acct-a",
			rows: [
				{
					label: "Codex",
					window: "5h",
					usedPercent: 100,
					resetsAt: 1_800_000_000_000,
				},
			],
			resetCredits: {
				availableCount: 0,
				connectionId: "conn-a",
				accountId: "acct-a",
				entries: [],
			},
		});
		expect(quotas[0]?.rows).toHaveLength(1);
		expect(quotas[1]).toMatchObject({
			providerID: "openai",
			account: "same",
			connectionId: "conn-b",
			accountId: "acct-b",
			rows: [
				{ window: "5h", usedPercent: 100, resetsAt: 1_797_000_000_000 },
				{ window: "7d", usedPercent: 16, resetsAt: 1_798_000_000_000 },
			],
			resetCredits: {
				availableCount: 1,
				connectionId: "conn-b",
				accountId: "acct-b",
				entries: [{ id: "credit-b", expiresAt: Date.UTC(2100, 0, 1) }],
			},
		});
		expect(quotas[1]?.rows.map((row) => row.window)).toEqual(["5h", "7d"]);
	});

	it("uses Codex window durations and reset timestamps reported by ChatGPT", () => {
		expect(
			parseCodexQuotas(
				{
					rate_limit: {
						primary_window: {
							limit_window_seconds: 18_000,
							used_percent: 0,
							reset_at: 1_800_000_000,
						},
						secondary_window: {
							limit_window_seconds: 604_800,
							used_percent: 42,
							reset_after_seconds: 120,
						},
					},
				},
				1_800_000_000_000,
			),
		).toMatchObject([
			{
				window: "5h",
				usedPercent: 0,
				remaining: 100,
				resetsAt: 1_800_000_000_000,
			},
			{
				window: "7d",
				usedPercent: 42,
				remaining: 58,
				resetsAt: 1_800_000_120_000,
			},
		]);
	});

	it("keeps Cursor's split percentages separate from its dollar limit", () => {
		const quotas = parseCursorQuotas({
			billingCycleEnd: "2026-12-31T00:00:00Z",
			individualUsage: {
				plan: { limit: 40000, autoPercentUsed: 10, apiPercentUsed: 48.44 },
				onDemand: { limit: 5000, used: 1250 },
			},
		});
		expect(quotas).toMatchObject([
			{ label: "Cursor Models", unit: "percent", remaining: 90 },
			{ label: "Other Models", unit: "percent", usedPercent: 48.44 },
			{ label: "On-Demand Usage", unit: "usd", remaining: 37.5, cap: 50 },
		]);
		expect(quotas.every((row) => row.resetsAt === Date.UTC(2026, 11, 31))).toBe(
			true,
		);
	});

	it("does not invent dates or report a disabled Cursor bucket", () => {
		expect(
			parseCursorQuotas({
				individualUsage: {
					plan: { enabled: false, autoPercentUsed: 0 },
					onDemand: { enabled: true, limit: 1000, remaining: 400 },
				},
			}),
		).toMatchObject([{ label: "On-Demand Usage", resetsAt: 0, remaining: 4 }]);
		expect(parseCodexQuotas({ rate_limit: { primary_window: {} } }, 0)).toEqual(
			[],
		);
	});

	it("loads Claude windows for an Anthropic OAuth connection", async () => {
		vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 1));
		const integration = {
			list: async () => ({
				data: [
					{
						id: "anthropic",
						connections: [
							{
								id: "claude",
								label: "claude@example.com",
								type: "credential",
								method: "oauth",
							},
						],
					},
				],
			}),
			connection: {
				resolve: async () => ({
					type: "oauth",
					access: "claude-token",
					expires: Date.now() + 60_000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json({
				five_hour: { utilization: 12.5, resets_at: "2026-12-01T05:00:00Z" },
				seven_day: { utilization: 40, resets_at: "2026-12-05T00:00:00Z" },
				seven_day_opus: null,
				seven_day_sonnet: { utilization: 3, resets_at: null },
				cedar_ember: null,
				juniper_tide: null,
			}),
		);

		await expect(
			loadSubscriptionQuotas(integration, new AbortController().signal),
		).resolves.toEqual([
			{
				providerID: "anthropic",
				account: "claude@example.com",
				connectionId: "claude",
				resetSupported: true,
				resetCredits: {
					availableCount: 0,
					entries: [],
					connectionId: "claude",
					accountId: "",
				},
				rows: [
					{
						label: "5-hour limit",
						window: "5h",
						usedPercent: 12.5,
						remaining: 87.5,
						unit: "percent",
						resetsAt: Date.UTC(2026, 11, 1, 5),
					},
					{
						label: "Weekly limit",
						window: "7d",
						usedPercent: 40,
						remaining: 60,
						unit: "percent",
						resetsAt: Date.UTC(2026, 11, 5),
					},
					{
						label: "Weekly Sonnet limit",
						window: "7d",
						usedPercent: 3,
						remaining: 97,
						unit: "percent",
						resetsAt: 0,
					},
				],
			},
		]);
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
			"https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
			"https://api.anthropic.com/api/oauth/usage?at_wall=1&skip_spend=1",
		]);
		const [, init] = fetcher.mock.calls[0] ?? [];
		expect(new Headers(init?.headers).get("authorization")).toBe(
			"Bearer claude-token",
		);
		expect(new Headers(init?.headers).get("anthropic-beta")).toBe(
			"oauth-2025-04-20",
		);
	});
});

it("reads Go for key and OAuth independently without switching connections or leaking tokens", async () => {
	const connections = ["key", "oauth", "custom"].map((id) => ({
		id,
		method: id === "key" ? "key" : "oauth",
		type: "credential",
		label: "same",
	}));
	const integration = {
		list: async () => ({ data: [{ id: "opencode", connections }] }),
		connection: {
			resolve: async ({ id }: { id: string }) =>
				id === "key"
					? { type: "key", key: "example-key" }
					: {
							type: "oauth",
							access: `example-${id}`,
							expires: Date.now() + 60000,
							metadata: {
								orgID: "workspace",
								server:
									id === "custom"
										? "https://other.invalid"
										: "https://opencode.ai/console",
							},
						},
		},
	} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
	const api = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url, init) => {
			const headers = new Headers(init?.headers);
			const oauth = headers.get("authorization") === "Bearer example-oauth";
			if (String(url).endsWith("current-budgets"))
				return oauth
					? Response.json([{ limitDollars: 20, spentDollars: 5 }])
					: new Response(null, { status: 403 });
			return Response.json({
				usage: {
					weekly: {
						percent: oauth ? 42 : 11,
						resetsAt: "2026-12-22T00:00:00Z",
					},
				},
			});
		});
	const result = await loadSubscriptionQuotas(
		integration,
		new AbortController().signal,
	);
	expect(
		result.map((q) => [q.providerID, q.connectionId, q.rows[0].usedPercent]),
	).toEqual([
		["opencode-go", "key", 11],
		["opencode-go", "oauth", 42],
		["opencode", "oauth", 25],
	]);
	expect(api).toHaveBeenCalledTimes(4);
	for (const [url, init] of api.mock.calls) {
		expect(init?.redirect).toBe("error");
		const headers = new Headers(init?.headers);
		const name = String(url).endsWith("current-budgets")
			? "x-org-id"
			: "x-opencode-org-id";
		expect(headers.get(name)).toBe(
			headers.get("authorization") === "Bearer example-oauth"
				? "workspace"
				: null,
		);
	}
	expect(JSON.stringify(result)).not.toContain("example-");
});

describe("Claude limit resets", () => {
	const now = Date.UTC(2026, 11, 1);
	const usage = {
		five_hour: { utilization: 100, resets_at: "2026-12-01T05:00:00Z" },
		seven_day: { utilization: 40, resets_at: "2026-12-05T00:00:00Z" },
	};
	const grants = {
		eligible: true,
		next_grant_id: "fable",
		grants: [
			{
				id: "fable",
				label: "Fable limit reset",
				resets_left: 2,
				ends_at: "2026-12-20T00:00:00Z",
				usable_now: true,
			},
			{ id: "old", resets_left: 1, ends_at: "2026-11-01T00:00:00Z" },
			{ id: "later", resets_left: 1, use_requires_limit: true },
		],
	};

	it("offers only the grant Claude selects and counts every live reset", () => {
		expect(parseClaudeSavedResets(grants, now)).toEqual({
			availableCount: 3,
			entries: [
				{
					id: "cedar_ember:fable",
					expiresAt: Date.UTC(2026, 11, 20),
					title: "Fable limit reset",
				},
				{ expiresAt: Date.UTC(2026, 11, 20), title: "Fable limit reset" },
				{ expiresAt: 0 },
			],
		});
	});

	it("explains why a held reset cannot be spent yet", () => {
		expect(
			parseClaudeSavedResets(
				{
					...grants,
					cooldown_until: "2026-12-02T00:00:00Z",
					grants: [{ ...grants.grants[0], usable_now: false }],
				},
				now,
			),
		).toMatchObject({
			availableCount: 2,
			availableAt: Date.UTC(2026, 11, 2),
			requiresLimit: true,
		});
		const refused = { eligible: false, ineligible_reason: "cli_version" };
		const outdated = { availableCount: 0, entries: [], outdatedClient: true };
		expect(parseClaudeSavedResets(refused, now)).toEqual(outdated);
		expect(parseClaudeSessionReset(refused, now)).toEqual(outdated);
		expect(parseClaudeSavedResets(null, now)).toEqual({
			availableCount: 0,
			entries: [],
		});
		expect(parseClaudeSavedResets({ grants: [] }, now)).toBeUndefined();
	});

	it("reads the session reset and when the next one becomes available", () => {
		expect(
			parseClaudeSessionReset(
				{
					eligible: true,
					arm: "reset",
					available: true,
					weekly_resets_at: "2026-12-05T00:00:00Z",
				},
				now,
			),
		).toEqual({
			availableCount: 1,
			requiresLimit: true,
			entries: [{ id: "juniper_tide", expiresAt: Date.UTC(2026, 11, 5) }],
		});
		expect(
			parseClaudeSessionReset(
				{
					eligible: true,
					arm: "reset",
					available: false,
					next_available_at: "2026-12-03T00:00:00Z",
				},
				now,
			),
		).toEqual({
			availableCount: 0,
			requiresLimit: true,
			entries: [],
			availableAt: Date.UTC(2026, 11, 3),
		});
		expect(
			parseClaudeSessionReset({ eligible: true, arm: "control" }, now),
		).toEqual({ availableCount: 0, entries: [] });
	});

	function fixture(options: {
		cedar?: unknown;
		juniper?: unknown;
		organization?: string;
		result?: unknown;
		status?: number;
	}) {
		vi.spyOn(Date, "now").mockReturnValue(now);
		const integration = {
			list: async () => ({
				data: [
					{
						id: "anthropic",
						connections: [
							{
								id: "claude",
								label: "claude@example.com",
								type: "credential",
								method: "oauth",
							},
						],
					},
				],
			}),
			connection: {
				resolve: async () => ({
					type: "oauth",
					access: "claude-token",
					expires: now + 60_000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => {
				const href = String(url);
				if (href.endsWith("/usage?cedar_ember=1&skip_spend=1"))
					return Response.json({
						...usage,
						cedar_ember: options.cedar ?? null,
					});
				if (href.endsWith("/usage?at_wall=1&skip_spend=1"))
					return Response.json({
						...usage,
						juniper_tide: options.juniper ?? null,
					});
				if (href.endsWith("/api/oauth/profile"))
					return Response.json({
						organization: { uuid: options.organization ?? "org-1" },
					});
				if (
					href ===
						"https://api.anthropic.com/api/organizations/org-1/reset_rate_limits" &&
					init?.method === "POST"
				)
					return Response.json(options.result ?? { result: "reset" }, {
						status: options.status ?? 200,
					});
				throw Error(`unexpected request ${href}`);
			});
		const apply = (creditId: string, accountId = "org-1") =>
			applyReset(
				integration,
				{
					providerID: "anthropic",
					connectionId: "claude",
					accountId,
					creditId,
				},
				new AbortController().signal,
			);
		const posts = () =>
			fetcher.mock.calls
				.filter(([, init]) => init?.method === "POST")
				.map(([, init]) => JSON.parse(String(init?.body)));
		return { integration, fetcher, apply, posts };
	}

	it("lists a spendable Claude reset with the organization that owns it", async () => {
		const { integration } = fixture({ cedar: grants });
		const [quota] = await loadSubscriptionQuotas(
			integration,
			new AbortController().signal,
		);
		expect(quota).toMatchObject({
			providerID: "anthropic",
			accountId: "org-1",
			resetSupported: true,
			resetCredits: {
				availableCount: 3,
				connectionId: "claude",
				accountId: "org-1",
			},
		});
		expect(quota?.resetCredits?.entries[0]?.id).toBe("cedar_ember:fable");
		expect(quota?.rows.map((row) => row.resetsAt)).toEqual([
			Date.UTC(2026, 11, 1, 5),
			Date.UTC(2026, 11, 5),
		]);
	});

	it("spends the selected grant once with an idempotency key", async () => {
		const { apply, posts } = fixture({ cedar: grants });
		expect(await apply("cedar_ember:later")).toBe("unavailable");
		expect(await apply("cedar_ember:fable", "org-2")).toBe("unavailable");
		expect(posts()).toEqual([]);
		expect(await apply("cedar_ember:fable")).toBe("applied");
		expect(posts()).toEqual([
			{
				program: "cedar_ember",
				grant_id: "fable",
				request_id: expect.any(String),
			},
		]);
	});

	it("spends the session reset and reports a refusal", async () => {
		const juniper = { eligible: true, arm: "reset", available: true };
		expect(await fixture({ juniper }).apply("juniper_tide")).toBe("applied");
		vi.restoreAllMocks();
		const refused = fixture({ juniper, result: { result: "not_limited" } });
		expect(await refused.apply("juniper_tide")).toBe("rejected");
		expect(refused.posts()).toEqual([{ program: "juniper_tide" }]);
		vi.restoreAllMocks();
		const failed = fixture({ juniper, result: {}, status: 503 });
		expect(await failed.apply("juniper_tide")).toBe("unknown");
	});

	it("has no resets for providers without them", async () => {
		const { integration } = fixture({});
		expect(
			await applyReset(
				integration,
				{
					providerID: "cursor",
					connectionId: "claude",
					accountId: "org-1",
					creditId: "x",
				},
				new AbortController().signal,
			),
		).toBe("unavailable");
	});
});

describe("Grok Bot quotas", () => {
	function integration(method: string) {
		const access = `fixture.${Buffer.from(
			JSON.stringify({ sub: "auth0|user_1" }),
		).toString("base64url")}.fixture`;
		return {
			list: async () => ({
				data: [
					{
						id: "grok-bot",
						connections: [
							{ id: "grok", label: "Grok", type: "credential", method },
						],
					},
				],
			}),
			connection: {
				resolve: async () => ({
					type: "oauth",
					access,
					expires: Date.now() + 60000,
				}),
			},
		} as unknown as Parameters<typeof loadSubscriptionQuotas>[0];
	}

	it("reads the Grok Build account limits with the browser sign-in", async () => {
		const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				billingCycleEnd: "2027-01-01T00:00:00Z",
				individualUsage: {
					plan: {
						limit: 2000,
						autoPercentUsed: 25,
						apiPercentUsed: 50,
					},
				},
			}),
		);
		const quotas = await loadSubscriptionQuotas(
			integration("oauth"),
			new AbortController().signal,
		);
		expect(quotas).toMatchObject([
			{
				providerID: "grok-bot",
				account: "Grok",
				connectionId: "grok",
				rows: [
					{ usedPercent: 25, cap: 20, spent: 5, remaining: 15 },
					{ usedPercent: 50, cap: 20, spent: 10, remaining: 10 },
				],
			},
		]);
		expect(fetcher.mock.calls[0]?.[0]).toBe(
			"https://cursor.com/api/usage-summary",
		);
	});

	it("sends nothing for the desktop app login", async () => {
		const fetcher = vi.spyOn(globalThis, "fetch");
		expect(
			await loadSubscriptionQuotas(
				integration("external"),
				new AbortController().signal,
			),
		).toEqual([]);
		expect(fetcher).not.toHaveBeenCalled();
	});
});
