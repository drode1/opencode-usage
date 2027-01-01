import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { HistoryInput } from "../src/usage-history-rpc.js";
import { loadGui, plain } from "./gui-module.js";

/** The view functions of the panel, drawn with `ui` and untranslated texts. */
function views(ui: object) {
	const module = loadGui("view", { "@opencode/ui": ui });
	const localized = module.localizedViews as (tr: typeof plain) => object;
	return { ...module, ...localized(plain) } as unknown;
}

/** The app's store: what one window saved is there for the next one. */
function memoryStore() {
	const values = new Map<string, unknown>();
	return {
		values,
		Value: (name: string, initial: unknown) => ({
			Get: () => structuredClone(values.get(name) ?? initial),
			Set: (value: unknown) => values.set(name, structuredClone(value)),
		}),
	};
}

function activity() {
	return loadGui("activity") as {
		activityRanges: (
			today: number,
			offsetAt: (ms: number) => number,
		) => { from: number; to: number; zone: string }[];
		localDay: (milliseconds: number, offsetSeconds: number) => number;
		calendar: (
			today: number,
			rows: { date: string; steps: number }[] | null,
		) => { date: string; level: number; label: string; month: string }[];
	};
}

it("shows one column of cards on a narrow panel and two on a wide one", () => {
	const node = (props: object, children: unknown[]) => ({ props, children });
	const { cardRows } = views({
		row: node,
		col: node,
		box: () => ({}),
	}) as {
		cardRows: (cards: object[], width: number) => { children: unknown[] }[];
	};
	const columns = (width: number) =>
		cardRows([{}, {}, {}], width).map((row) => row.children.length);
	expect(columns(320)).toEqual([1, 1, 1]);
	expect(columns(799)).toEqual([1, 1, 1]);
	expect(columns(800)).toHaveLength(2);
	expect(columns(800)[0]).toBe(2);
});

it("показывает 365 дней, отделяет месяцы и считает шаги, включая несколько за день", () => {
	const today = Date.UTC(2024, 2, 1) / 86400000;
	const days = activity().calendar(today, [
		{ date: "2024-02-29", steps: 8 },
		{ date: "2024-02-29", steps: 2 },
		{ date: "2024-01-01", steps: 1 },
		{ date: "2023-12-31", steps: 100 },
		{ date: "2024-03-01", steps: 1000 },
	]);
	expect(days).toHaveLength(365);
	expect(new Set(days.map((day) => day.date)).size).toBe(365);
	expect(days[0]).toMatchObject({ date: "2023-03-03", level: 0 });
	expect(days.slice(-2)).toMatchObject([
		{ label: "29.02.2024\n10 model steps", level: 2 },
		{ date: "2024-03-01", level: 4, month: "Mar" },
	]);
	expect(days.find((day) => day.date === "2023-12-31")?.level).toBe(3);
	expect(days.find((day) => day.date === "2024-01-01")).toMatchObject({
		level: 1,
		month: "Jan",
	});
	const partial = activity().calendar(today, null);
	expect(partial[0].level).toBe(-1);
	expect(partial.at(-1)?.label).toBe("01.03.2024\nmodel steps unavailable");
});

it("сохраняет местный день при смене смещения и меняет его в полночь", () => {
	const { localDay } = activity();
	const day = Date.UTC(2024, 2, 31) / 86400000;
	expect(localDay(Date.UTC(2024, 2, 30, 23), 3600)).toBe(day);
	expect(localDay(Date.UTC(2024, 2, 31, 1), 7200)).toBe(day);
	expect(localDay(Date.UTC(2024, 2, 31, 22), 7200)).toBe(day + 1);
});

it("starts the calendar on the weekday of its first day", () => {
	const boxes: { help?: string }[] = [];
	const { calendarView } = views({
		box: (props: { help?: string }) => boxes.push(props),
		text() {},
		col() {},
		row() {},
		hex: (color: string) => color,
	}) as { calendarView: (today: number, rows: object[]) => void };
	calendarView(Date.UTC(2025, 8, 29) / 86400000, []);
	// 30.09.2024 is a Tuesday: one empty cell stands for Monday.
	expect(boxes[0].help).toBeUndefined();
	expect(boxes[1].help).toMatch(/^30\.09\.2024/);
	const days = boxes.filter((box) => box.help);
	expect(days).toHaveLength(365);
	expect(days.at(-1)?.help).toMatch(/^29\.09\.2025/);
});

it("зарегистрированная панель читает историю проекта и показывает десять шагов одной сессии", async () => {
	const boxes: {
		help?: string;
		fill?: string;
		onPress?: () => void;
		w?: number;
		h?: number;
	}[] = [];
	const session = {
		id: "fixture-session",
		projectId: "fixture-project",
		serverId: "fixture-server",
	};
	const cells: string[] = [];
	let available = true;
	let quotaState = "ready";
	const bounds: number[] = [];
	const revisions: number[] = [];
	const routed: object[] = [];
	const tokens = {
		input: 1,
		output: 2,
		reasoning: 0,
		cache: { read: 3, write: 0 },
	};
	let language = "en";
	const catalogs: Record<string, Record<string, string>> = {};
	for (const locale of ["ru", "en"])
		catalogs[locale] = JSON.parse(
			readFileSync(`plugins/usage-insights/locales/${locale}.json`, "utf8"),
		);
	let selectPeriod!: (e: { value: string }) => void;
	const sessionLinks = new Map<string, () => void>();
	const buttons = new Map<string, () => void>();
	const opens: object[] = [];
	const commands = new Map<string, (arg?: string) => void>();
	let render!: (view: object, props: object) => unknown;
	const ui = {
		select(props: {
			onChange: typeof selectPeriod;
			options: { label: string }[];
		}) {
			selectPeriod = props.onChange;
			expect(Array.from(props.options, (x) => x.label)).toEqual(
				["Today", "Last 7 days", "Last 30 days", "This month"].map(
					(k) => catalogs[language][k],
				),
			);
		},
		row() {},
		col() {},
		tooltip() {},
		iconButton() {},
		divider() {},
		button(props: { text: string; onPress: () => void }) {
			buttons.set(props.text, props.onPress);
		},
		text(value: string) {
			cells.push(value);
		},
		hex: (c: string) => c,
		icon: () => null,
		box(props: {
			help?: string;
			label?: string;
			role?: string;
			onPress?: () => void;
		}) {
			if (props.role === "link" && props.label && props.onPress)
				sessionLinks.set(props.label, props.onPress);
			boxes.push(props);
		},
	};
	let confirm = false;
	const calls: object[] = [];
	const alerts: string[] = [];
	const services = {
		Dialog: {
			ConfirmAsync: async () => confirm,
			AlertAsync: async (p: { body: string }) => alerts.push(p.body),
		},
		Tabs: { Open: (target: object) => routed.push(target) },
		I18n: {
			Locale: () => ({ id: language }),
			Has: (k: string) => Object.hasOwn(catalogs[language], k),
			T: (key: string, args: Record<string, unknown> = {}) =>
				catalogs[language][key].replace(/{{(\w+)}}/g, (_, k) =>
					String(args[k]),
				),
			Date: (at: number, format: string) =>
				format === "dateTime" ? String(at) : "fixture date",
		},
		Layout: { OpenPanel: (_id: string, opts: object) => opens.push(opts) },
		Store: memoryStore(),
		Models: { Get: () => ({}) },
		Sessions: {
			Routed: () => session,
			Get: () => session,
			List: () => [session],
		},
		System: { Now: () => Date.UTC(2024, 2, 1, 12), UtcOffset: () => 0 },
		Server: {
			RpcAsync: async (_id: string, method: string, input: object) => {
				const request = input as HistoryInput;
				if (method === "page") {
					const sessions = request.days
						? []
						: [
								{
									id: "middle",
									title: "Middle session",
									updated: Date.UTC(2024, 1, 29, 14),
									tokens: 6,
									cached: 3,
									cost: 0.1,
								},
								{
									id: "other",
									title: "Other session",
									updated: Date.UTC(2024, 1, 29, 12),
									tokens: 6,
									cached: 3,
									cost: 0.25,
								},
							].filter((row) => row.updated >= request.from);
					return {
						ok: true,
						json: { output: { status: "ok", sessions, accounts: [] } },
					};
				}
				if (method === "applyReset") {
					calls.push(input);
					return { ok: true, json: { output: "applied" } };
				}
				return {
					ok: true,
					json: {
						output: [
							{
								providerID: "openai",
								account: "fixture",
								rows: [],
								resetCredits: { availableCount: 0, entries: [] },
							},
							{
								providerID: "openai",
								account: "with credit",
								rows: [],
								resetCredits: {
									availableCount: 1,
									connectionId: "conn",
									accountId: "acc",
									entries: [{ id: "sample", expiresAt: 0 }],
								},
							},
							{
								providerID: "cursor",
								account: "second",
								rows: [
									{
										label: "Cursor Models",
										window: "Monthly",
										usedPercent: 97.85,
										remaining: 2.15238095,
										unit: "percent",
									},
								],
							},
						],
					},
				};
			},
			EncodeUri: encodeURIComponent,
			OnEvent: () => ({ Connect() {} }),
			Resource(path: string, _rev: number, options: object) {
				const url = new URL(path, "https://fixture.invalid");
				expect(url.pathname).not.toMatch(/^\/api\/(session|model)/);
				if (url.pathname === "/api/provider")
					return {
						status: "ready",
						json: {
							data: [{ id: "p", name: "Other provider", integrationID: "i" }],
						},
					};
				if (url.pathname === "/api/integration")
					return {
						status: "ready",
						json: {
							data: [
								{ id: "i", connections: [{ status: { status: "connected" } }] },
							],
						},
					};
				if (
					url.pathname === "/api/experimental/usage/limits" &&
					quotaState !== "ready"
				)
					return quotaState === "signed-out"
						? { status: "ready", json: { data: null } }
						: quotaState === "empty"
							? {
									status: "ready",
									json: { data: { workspace: {}, budgets: [] } },
								}
							: { status: quotaState };
				if (url.pathname === "/api/experimental/usage/limits")
					return {
						status: "ready",
						json: {
							data: {
								workspace: "fixture",
								budgets: [{ limit: 20, spent: 5 }],
								go: {
									weekly: { percent: 79, resetsAt: Date.UTC(2024, 2, 2) },
									monthly: { percent: 100 },
									rolling: { percent: 85, resetsAt: Date.UTC(2024, 2, 1, 13) },
								},
							},
						},
					};
				if (url.pathname !== "/api/experimental/session/stats")
					return { status: "loading" };
				expect(url.pathname).toBe("/api/experimental/session/stats");
				if (url.searchParams.get("project") !== null)
					expect(url.searchParams.get("project")).toBe(session.projectId);
				expect(options).toEqual({ server: session.serverId });
				bounds.push(Number(url.searchParams.get("from")));
				revisions.push(_rev);
				return available
					? {
							status: "ready",
							generation: 1,
							json: {
								data: {
									range: {
										from: Number(url.searchParams.get("from")),
										to: Number(url.searchParams.get("to")),
									},
									models: [
										{
											model: { providerID: "P", id: "model", variant: "high" },
											tokens,
											cost: 0.25,
											steps: 2,
										},
										{
											model: { providerID: "Q", id: "second" },
											tokens,
											cost: 0.25,
											steps: 2,
										},
									],
									activity: [{ date: "2024-03-01", steps: 10 }],
									steps: 10,
								},
							},
						}
					: { status: "error", generation: 2 };
			},
		},
	};
	const ctx = {
		GetService: (name: keyof typeof services) => services[name],
		CreateSignal: () => ({ Fire() {} }),
		BindHotState() {},
		AddCommand(spec: { id: string; run: (arg?: string) => void }) {
			commands.set(spec.id, spec.run);
		},
		AddDialog() {},
		AddSlot() {
			return { Refresh() {} };
		},
		AddPanel(panel: { render: typeof render }) {
			render = panel.render;
		},
	};
	loadGui("init", {
		"@opencode/plugin": {
			defineWindow: (fn: (ctx: object) => void) => fn(ctx),
		},
		"@opencode/ui": ui,
	});
	const view = {
		Handler: (fn: unknown) => fn,
		Memo: (_k: string, _v: unknown, fn: () => unknown) => fn(),
	};
	const props = { directory: "/fixture", sessionId: session.id, width: 620 };
	commands.get("view")?.("30d");
	commands.get("view")?.("30d");
	expect(opens).toEqual(
		Array(2).fill({ sessionId: session.id, mode: "select", pane: "side" }),
	);
	render(view, props);
	await Promise.resolve();
	render(view, props);
	expect(cells).toContain("OpenAI (Codex) · fixture");
	expect(cells).toContain("0 available");
	expect(cells.some((cell) => cell.includes("% used"))).toBe(true);
	expect(buttons.has("Refresh")).toBe(false);
	expect(cells).toContain("Cursor · second");
	expect(
		[...buttons.keys()].filter((k) =>
			["Activity", "Sessions", "Providers"].includes(k),
		),
	).toEqual(["Providers", "Sessions", "Activity"]);
	expect(cells).toEqual(
		expect.arrayContaining([
			"Today",
			"Yesterday",
			"Usage Trend",
			"Last 30 days",
		]),
	);
	expect
		.soft(boxes.map((box) => box.fill))
		.toEqual(expect.arrayContaining(["#2d9c56", "#d59908", "#e54545"]));
	expect(cells).toContain("Other provider");
	buttons.get("Providers")?.();
	for (const [state, text] of [
		["error", "Could not update. Showing data from fixture date 12:00."],
		["empty", "No Go or Console quota data available."],
		["signed-out", "No Go or Console quota data available."],
	]) {
		quotaState = state;
		cells.length = 0;
		buttons.delete("Refresh");
		render(view, props);
		await new Promise((resolve) => setImmediate(resolve));
		render(view, props);
		expect(cells).toContain(text);
		expect(buttons.has("Refresh")).toBe(state === "error");
		if (state === "error") {
			const before = revisions.length;
			buttons.get("Refresh")?.();
			render(view, props);
			expect(Math.max(...revisions.slice(before))).toBeGreaterThan(
				Math.max(...revisions.slice(0, before)),
			);
		}
	}
	buttons.get("Sessions")?.();
	render(view, props);
	await new Promise((resolve) => setImmediate(resolve));
	render(view, props);
	expect
		.soft(
			[...sessionLinks.keys()].filter((name) =>
				["Other session", "Middle session"].includes(name),
			),
		)
		.toEqual(["Middle session", "Other session"]);
	expect.soft(cells).toContain("fixture date 12:00");
	sessionLinks.get("Other session")?.();
	expect(routed).toEqual([{ server: session.serverId, sessionId: "other" }]);
	selectPeriod({ value: "today" });
	cells.length = 0;
	render(view, props);
	await new Promise((resolve) => setImmediate(resolve));
	render(view, props);
	expect(cells).toContain("No session usage in this period.");
	selectPeriod({ value: "7d" });
	render(view, props);
	await new Promise((resolve) => setImmediate(resolve));
	buttons.get("Sessions")?.();
	cells.length = 0;
	render(view, props);
	expect(cells).toEqual(
		expect.arrayContaining([
			"Tokens",
			"Cached",
			"Cost",
			"Updated",
			"Middle session",
			"Other session",
		]),
	);
	buttons.get("Activity")?.();
	render(view, props);
	// 54 week columns plus the month inset must fit beside the weekday labels
	// and panel padding, or the latest weeks are cut off.
	const day = boxes.filter((b) => b.help).at(-1);
	expect(day?.h).toBe(day?.w);
	expect(24 + 54 * (Number(day?.w) + 1)).toBeLessThanOrEqual(620 - 58);
	expect(cells).toEqual(
		expect.arrayContaining(["Last 365 days", "Active days", "Model steps"]),
	);
	expect(boxes.filter((b) => b.help).at(-1)?.help).toBe(
		"01.03.2024\n10 model steps",
	);
	expect(boxes.filter((b) => b.help).at(-2)?.help).toBe(
		"29.02.2024\n0 model steps",
	);
	const firstDay = boxes.filter((box) => box.help)[0];
	expect(firstDay?.onPress).toBeTypeOf("function");
	firstDay?.onPress?.();
	cells.length = 0;
	render(view, props);
	expect(cells).not.toContain(firstDay?.help);
	available = false;
	cells.length = 0;
	render(view, props);
	// The last full answer stays, and the panel says it is not current.
	expect(boxes.filter((b) => b.help).at(-1)?.help).toBe(
		"01.03.2024\n10 model steps",
	);
	expect(cells.join(" ")).toContain("Showing data from");
	await buttons.get("Use reset")?.();
	expect(calls).toHaveLength(0);
	confirm = true;
	await Promise.all([
		buttons.get("Use reset")?.(),
		buttons.get("Use reset")?.(),
	]);
	expect(calls).toEqual([
		{ connectionId: "conn", accountId: "acc", creditId: "sample" },
	]);
	expect(alerts).toEqual(["Reset applied."]);
	language = "ru";
	cells.length = 0;
	render(view, props);
	expect(cells).toContain("Последние 365 дней");
	expect(buttons.has("Провайдеры")).toBe(true);
});

it("разбивает статистику без пропусков на границе смены смещения", () => {
	const today = Date.UTC(2024, 2, 31) / 86400000;
	const transition = Date.UTC(2024, 2, 31, 1);
	const ranges = activity().activityRanges(today, (ms) =>
		ms < transition ? 3600 : 7200,
	);
	expect(ranges).toEqual([
		{
			from: (today - 364) * 86400000 - 3600000,
			to: transition,
			zone: "+01:00",
		},
		{ from: transition, to: Date.UTC(2024, 2, 31, 22), zone: "+02:00" },
	]);
});

it("keeps a quota bar between empty and full", () => {
	const widths: unknown[] = [];
	const { quotaBar } = views({
		col() {},
		row() {},
		text() {},
		box: (props: { w?: unknown }) => widths.push(props.w),
		hex: (color: string) => color,
	}) as {
		quotaBar: (label: string, percent: number, reset: string) => unknown;
	};
	for (const percent of [60, 130, -5]) quotaBar("Codex", percent, "tomorrow");
	expect(widths.filter((width) => width !== "full")).toEqual([
		"60%",
		"100%",
		"0%",
	]);
});

it("выбирает для сброса ближайшую дату, а без даты - последней", () => {
	const ui = {
		col: () => null,
		row: () => null,
		text: () => null,
		box: () => null,
		hex: (c: string) => c,
	};
	const { nearestCredit, firstResetExpiry } = views(ui) as {
		nearestCredit: (
			entries: { id?: string; expiresAt: number }[],
			now: number,
		) => { id?: string } | undefined;
		firstResetExpiry: (entries: { expiresAt: number }[], now: number) => number;
	};
	expect(
		nearestCredit(
			[
				{ id: "later", expiresAt: 300 },
				{ id: "soon", expiresAt: 100 },
				{ id: "none", expiresAt: 0 },
			],
			50,
		)?.id,
	).toBe("soon");
	expect(nearestCredit([{ id: "expired", expiresAt: 10 }], 50)).toBeUndefined();
	expect(
		firstResetExpiry(
			[{ expiresAt: 300 }, { expiresAt: 100 }, { expiresAt: 0 }],
			50,
		),
	).toBe(100);
	expect(firstResetExpiry([{ expiresAt: 10 }], 50)).toBe(0);
});

type OpenCodeNode = {
	type: string;
	props: Record<string, unknown>;
	children: OpenCodeNode[];
	value?: string;
};

function opencodeNode(
	type: string,
	props: Record<string, unknown> = {},
	children: unknown[] = [],
	value?: string,
): OpenCodeNode {
	return {
		type,
		props,
		children: children.filter(
			(child): child is OpenCodeNode =>
				typeof child === "object" && child !== null && "type" in child,
		),
		...(value === undefined ? {} : { value }),
	};
}

function walk(node: OpenCodeNode, visit: (current: OpenCodeNode) => void) {
	visit(node);
	for (const child of node.children) walk(child, visit);
}

function find(node: OpenCodeNode, type: string): OpenCodeNode | undefined {
	let found: OpenCodeNode | undefined;
	walk(node, (current) => {
		if (current.type === type) found ??= current;
	});
	return found;
}

function need(node: OpenCodeNode, type: string): OpenCodeNode {
	const found = find(node, type);
	if (!found) throw new Error(`No ${type} on screen`);
	return found;
}

/** Chooses an option of the select by its label. */
function choose(node: OpenCodeNode, label: string) {
	const { options, onChange } = need(node, "select").props as {
		options: { value: string; label: string }[];
		onChange: (event: { value?: string }) => void;
	};
	onChange({ value: options.find((option) => option.label === label)?.value });
}

function textValues(node: OpenCodeNode): string[] {
	const values: string[] = [];
	walk(node, (current) => {
		if (current.type === "text" && current.value !== undefined)
			values.push(current.value);
		else if (
			current.type === "button" &&
			typeof current.props.text === "string"
		)
			values.push(current.props.text);
	});
	return values;
}

// What the info icon beside "Rate Limit Resets" shows.
function tooltipLines(node: OpenCodeNode): string[] {
	const values: string[] = [];
	walk(node, (current) => {
		if (current.type === "tooltip") values.push(...textValues(current));
	});
	return values;
}

// The icons that explain something on hover, one per kind of note.
function noteIcons(node: OpenCodeNode): unknown[] {
	const icons: unknown[] = [];
	walk(node, (current) => {
		if (current.type === "tooltip") icons.push(need(current, "icon").props.id);
	});
	return icons;
}

function firstText(node: OpenCodeNode): string {
	return textValues(node)[0] ?? "";
}

function cards(node: OpenCodeNode): OpenCodeNode[] {
	const found: OpenCodeNode[] = [];
	walk(node, (current) => {
		if (
			current.type === "col" &&
			current.props.radius === 8 &&
			current.props.fill === "surface-1"
		)
			found.push(current);
	});
	return found;
}

function bars(card: OpenCodeNode): string[] {
	return textValues(card).filter((value) =>
		/ · \d+% (used|использовано)$/.test(value),
	);
}

function hasDate(card: OpenCodeNode, at: number): boolean {
	return textValues(card).some((value) => value.startsWith(`D${at} `));
}

function quotaRow(label: string, usedPercent: number, resetsAt: number) {
	return {
		label,
		window: usedPercent === 16 ? "7d" : "5h",
		usedPercent,
		remaining: 100 - usedPercent,
		unit: "percent",
		resetsAt,
	};
}

function openaiAccount(
	account: string,
	connectionId: string,
	accountId: string,
	rows: unknown[],
	resetCredits?: unknown,
) {
	return {
		providerID: "openai",
		account,
		connectionId,
		accountId,
		rows,
		...(resetCredits ? { resetCredits } : {}),
	};
}

const grokStats = ["work", "home"].map((id, index) => ({
	model: { providerID: "grok-bot", id },
	tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
	cost: 0,
	steps: index + 3,
}));

it("shows Grok Bot account limits with reply counts instead of tokens", async () => {
	const historyCalls: HistoryInput[] = [];
	const { draw } = createOpenCodeProviders({
		statsModels: grokStats,
		historyCalls,
		quotas: [
			{
				providerID: "grok-bot",
				account: "grok-user",
				connectionId: "conn-grok",
				rows: [
					{
						label: "Cursor Models",
						window: "Monthly",
						usedPercent: 40,
						remaining: 12,
						cap: 20,
						spent: 8,
						unit: "usd",
						resetsAt: Date.UTC(2026, 11, 31),
					},
				],
			},
		],
	});
	const [card] = cards(await draw());
	expect(firstText(card)).toBe("Grok Bot · grok-user");
	expect(bars(card)).toEqual(["Cursor Models · $8.00 / $20.00 · 40% used"]);
	const values = textValues(card);
	expect(values).toContain("Replies: 7");
	expect(tooltipLines(card)).toEqual([
		"Grok Bot reports no tokens or cost.",
		"Limits are for the whole Grok Build account.",
	]);
	expect(values.some((value) => value.includes("tokens ·"))).toBe(false);
	expect(historyCalls).toEqual([]);
});

it("counts Grok Bot replies without a quota", async () => {
	const { draw } = createOpenCodeProviders({
		statsModels: grokStats,
		quotas: [],
		connected: [{ id: "grok-bot", name: "Grok Bot" }],
	});
	const [card] = cards(await draw());
	expect(firstText(card)).toBe("Grok Bot");
	expect(textValues(card)).toContain("Replies: 7");
});

it("shows CpeopleTeam AI spend and explains unavailable account quotas", async () => {
	const { draw } = createOpenCodeProviders({
		connected: [{ id: "cpeopleteam", name: "CpeopleTeam AI" }],
		quotas: [],
		statsModels: [
			{
				model: { providerID: "cpeopleteam", id: "agent_fixture" },
				tokens: {
					input: 10,
					output: 5,
					reasoning: 0,
					cache: { read: 2, write: 0 },
				},
				cost: 0.25,
				steps: 1,
			},
		],
	});
	const [card] = cards(await draw());
	const values = textValues(card);
	expect(firstText(card)).toBe("CpeopleTeam AI");
	expect(tooltipLines(card)).toEqual([
		"CpeopleTeam AI does not expose account quota data.",
	]);
	expect(noteIcons(card)).toEqual(["info"]);
	// The name, the explanation, then only the rows of numbers.
	expect(values.slice(2, 4)).toEqual(["Today", "$0.25 · 17 tokens"]);
});

it("shows the previous result at once on reopen and refreshes it in the background", async () => {
	let resources: "loading" | "error" | undefined;
	let slow = false;
	const release: Array<() => void> = [];
	const answer = <T>(value: T) =>
		slow
			? new Promise<T>((resolve) => release.push(() => resolve(value)))
			: value;
	let used = 40;
	let tokens = 17;
	let now = Date.UTC(2026, 11, 10, 12);
	const { draw, close } = createOpenCodeProviders({
		clock: () => now,
		quotas: [],
		resources: () => resources,
		quotaRpc: async () =>
			answer({
				ok: true,
				json: {
					output: [
						openaiAccount("one", "conn-a", "a", [
							quotaRow("Codex", used, Date.UTC(2026, 11, 11)),
						]),
					],
				},
			}),
		history: () =>
			answer({
				ok: true,
				json: {
					output: {
						status: "partial",
						sessions: [],
						accounts: [
							{
								providerID: "openai",
								credentialID: "conn-a",
								model: "gpt",
								day: 13,
								input: tokens,
								cost: 2,
							},
						],
					},
				},
			}),
	});
	const banner = `Showing data from D${now} 12:00. Updating…`;
	await draw();
	const first = textValues(await draw());
	expect(first).not.toContain(banner);
	expect(first).toContain("$2.00 · 17 tokens");
	close();
	// Older than the five minutes for which a history scan is reused.
	now += 301000;
	slow = true;
	resources = "loading";
	used = 55;
	tokens = 23;
	const held = textValues(await draw());
	expect(held).toContain(banner);
	expect(held).toContain("Codex · 40% used");
	expect(held).toContain("$2.00 · 17 tokens");
	expect(held.join(" ")).not.toContain("Partial usage.");
	expect(held).not.toContain("Loading subscription quotas…");
	slow = false;
	resources = undefined;
	for (const resolve of release.splice(0)) resolve();
	await draw();
	const fresh = textValues(await draw());
	expect(fresh).not.toContain(banner);
	expect(fresh).toContain("Codex · 55% used");
	expect(fresh).toContain("$2.00 · 23 tokens");
});

const accountPage = (tokens: number, cost = 2) => ({
	ok: true,
	json: {
		output: {
			status: "ok",
			sessions: [],
			accounts: [
				{
					providerID: "openai",
					credentialID: "conn-a",
					model: "gpt",
					day: 13,
					input: tokens,
					cost,
				},
			],
		},
	},
});
const answers = (output: unknown) => ({ ok: true, json: { output } });

it("draws the last numbers at once after the app restarts and replaces them", async () => {
	const store = memoryStore();
	let now = Date.UTC(2026, 11, 10, 12);
	const account = (used: number) =>
		openaiAccount(
			"one",
			"conn-a",
			"a",
			[quotaRow("Codex", used, Date.UTC(2026, 11, 11))],
			{
				availableCount: 1,
				connectionId: "conn-a",
				accountId: "a",
				entries: [{ id: "secret-credit", expiresAt: 0 }],
			},
		);
	const before = createOpenCodeProviders({
		store,
		clock: () => now,
		quotas: [account(40)],
		history: () => accountPage(17),
	});
	await before.draw();
	await before.draw();
	// Only a fresh answer may offer a reset, so its id is not kept.
	expect(JSON.stringify([...store.values])).not.toContain("secret-credit");
	const saved = now;
	now += 3600000;
	let resources: "loading" | undefined = "loading";
	let answer: (value: unknown) => void = () => {};
	const after = createOpenCodeProviders({
		store,
		clock: () => now,
		quotas: [],
		resources: () => resources,
		quotaRpc: () =>
			new Promise((resolve) => {
				answer = resolve;
			}),
		history: () => accountPage(23),
	});
	const first = textValues(await after.draw());
	expect(first).toContain(`Showing data from D${saved} 12:00. Updating…`);
	expect(first).toContain("Codex · 40% used");
	expect(first).toContain("1 available");
	expect(first).not.toContain("Use reset");
	resources = undefined;
	answer(answers([account(55)]));
	const text = textValues(await after.draw());
	expect(text).toContain("Codex · 55% used");
	expect(text).toContain("$2.00 · 23 tokens");
	expect(text).toContain("Use reset");
	expect(text.join(" ")).not.toContain("Showing data from");
});

it("never shows yesterday's saved numbers as today's", async () => {
	const store = memoryStore();
	let now = Date.UTC(2026, 11, 10, 23, 59);
	const window = (loading: boolean) =>
		createOpenCodeProviders({
			store,
			clock: () => now,
			quotas: [],
			resources: () => (loading ? "loading" : undefined),
			quotaRpc: async () =>
				loading
					? new Promise(() => {})
					: answers([
							openaiAccount("one", "conn-a", "a", [
								quotaRow("Codex", 40, Date.UTC(2026, 11, 12)),
							]),
						]),
			history: () => (loading ? new Promise(() => {}) : accountPage(17)),
		});
	const before = window(false);
	await before.draw();
	await before.draw();
	now += 120000;
	const text = textValues(await window(true).draw());
	expect(text).toContain("Codex · 40% used");
	expect(text.join(" ")).not.toContain("17 tokens");
});

it("ignores a saved view of another format", async () => {
	const store = memoryStore();
	const quotas = [openaiAccount("one", "conn-a", "a", [])];
	const before = createOpenCodeProviders({ store, quotas });
	await before.draw();
	await before.draw();
	const views = store.values.get("last-view") as Record<
		string,
		{ version: number }
	>;
	expect(Object.keys(views)).toEqual(["fixture-server"]);
	views["fixture-server"].version++;
	const after = createOpenCodeProviders({
		store,
		quotas: [],
		quotaRpc: () => new Promise(() => {}),
	});
	const text = textValues(await after.draw());
	expect(text.join(" ")).not.toContain("OpenAI (Codex)");
	expect(text).toContain("Loading subscription quotas…");
});

it("shows each account as its provider answers, and one that never does holds nobody", async () => {
	const quotaInputs: { waiting?: number }[] = [];
	const reset = Date.UTC(2026, 11, 11);
	const codex = openaiAccount("one", "conn-a", "a", [
		quotaRow("Codex", 40, reset),
	]);
	const cursor = {
		providerID: "cursor",
		account: "two",
		connectionId: "conn-c",
		rows: [],
	};
	const waits: ((value: unknown) => void)[] = [];
	const { draw } = createOpenCodeProviders({
		quotas: [],
		quotaInputs,
		quotaRpc: () => new Promise((resolve) => waits.push(resolve)),
		history: () => accountPage(17),
	});
	await draw();
	waits[0](
		answers([
			{ ...codex, rows: [], pending: true },
			{ ...cursor, pending: true },
		]),
	);
	const waiting = cards(await draw());
	expect(waiting.map(firstText)).toEqual([
		"OpenAI (Codex) · one",
		"Cursor · two",
	]);
	// The account's own usage does not wait for its limits.
	expect(textValues(waiting[0])).toContain("$2.00 · 17 tokens");
	expect(textValues(waiting[0])).toContain("Loading quotas…");
	waits[1](answers([codex, { ...cursor, pending: true }]));
	const [ready, slow] = cards(await draw());
	expect(bars(ready)).toEqual(["Codex · 40% used"]);
	expect(textValues(slow)).toContain("Loading quotas…");
	expect(quotaInputs).toEqual([
		{ partial: true },
		{ partial: true, waiting: 2 },
		{ partial: true, waiting: 1 },
	]);
	// It failed: the card goes, and nothing is asked again.
	waits[2](answers([codex]));
	expect(cards(await draw()).map(firstText)).toEqual(["OpenAI (Codex) · one"]);
	expect(quotaInputs).toHaveLength(3);
});

interface Answered {
	at: number;
	provider: string;
	model: string;
	tokens: number[];
}

/** Session statistics counted from single answers, as the server does. */
function counted(answered: Answered[], asked: number[][] = []) {
	return (from: number, to: number, version: number) => {
		asked.push([from, to, version]);
		const models = answered
			.filter(({ at }) => at >= from && at < to)
			.map(
				({
					provider,
					model,
					tokens: [input, output, reason, read, write],
				}) => ({
					model: { providerID: provider, id: model },
					tokens: {
						input,
						output,
						reasoning: reason,
						cache: { read, write },
					},
					cost: 0,
					steps: 1,
				}),
			);
		return { status: "ready", json: { data: { models } } };
	};
}

it("counts tokens per model for each period by local days", async () => {
	const hour = 3600000;
	const day = 24 * hour;
	// 01:30 on December 10 in UTC+3; UTC is still on December 9.
	const now = Date.UTC(2026, 11, 9, 22, 30);
	const today = Date.UTC(2026, 11, 9, 21);
	const M = 1e6;
	const answered: Answered[] = [
		{ at: today, provider: "openai", model: "a", tokens: [M, 0, 0, 0, 0] },
		{ at: now - 1, provider: "x", model: "a", tokens: [0, M, M, 5 * M, M] },
		{ at: now - 1, provider: "x", model: "tiny", tokens: [30, 0, 0, 0, 0] },
		{ at: now - 1, provider: "grok-bot", model: "g", tokens: [0, 0, 0, 0, 0] },
		{ at: today - 1, provider: "x", model: "b", tokens: [2 * M, 0, 0, 0, 0] },
		{ at: today - day, provider: "x", model: "b", tokens: [M, 0, 0, 0, 0] },
		{ at: today - day - 1, provider: "x", model: "b", tokens: [M, 0, 0, 0, 0] },
		{ at: today - 6 * day, provider: "x", model: "c", tokens: [M, 0, 0, 0, 0] },
		{
			at: today - 6 * day - 1,
			provider: "x",
			model: "c",
			tokens: [9 * M, 0, 0, 0, 0],
		},
		{
			at: today - 13 * day - 1,
			provider: "x",
			model: "c",
			tokens: [M, 0, 0, 0, 0],
		},
		{
			at: today - 29 * day,
			provider: "x",
			model: "d",
			tokens: [12.34 * M, 0, 0, 0, 0],
		},
		{
			at: today - 29 * day - 1,
			provider: "x",
			model: "d",
			tokens: [500 * M, 0, 0, 0, 0],
		},
	];
	const { draw } = createOpenCodeProviders({
		quotas: [],
		now,
		offset: 3 * 3600,
		stats: counted(answered),
		modelNames: { a: "Model A" },
	});
	pressButton(await draw(), "Models");
	/** Every row of the table as it reads: name, then its numbers. */
	const shown = async (period?: string, width = 900) => {
		if (period) choose(await draw(), period);
		const { columns, rows } = need(await draw(width), "table").props as {
			columns: { key: string }[];
			rows: Record<string, string>[];
		};
		return rows.map((row) =>
			columns.map(({ key }) => row[key] ?? "").join(" "),
		);
	};
	expect(await shown()).toEqual([
		"All models  1.00M 2.00M 5.00M 1.00M 9.00M —",
		"Model A openai, x 1.00M 2.00M 5.00M 1.00M 9.00M —",
		"tiny x 30 0 0 0 30 —",
	]);
	expect(await shown("Yesterday")).toEqual([
		"All models  3.00M 0 0 0 3.00M —",
		"b x 3.00M 0 0 0 3.00M —",
	]);
	const totals = (rows: string[]) =>
		rows.map((row) => row.replace(/^(\S+).* (\S+) \S+$/, "$1 $2"));
	expect(totals(await shown("Week"))).toEqual([
		"All 14.0M",
		"Model 9.00M",
		"b 4.00M",
		"c 1.00M",
		"tiny 30",
	]);
	const month = totals(await shown("Month"));
	expect(month.slice(1)).toEqual([
		"d 12.3M",
		"c 11.0M",
		"Model 9.00M",
		"b 4.00M",
		"tiny 30",
	]);
	// The same as one count over the whole period.
	const recount = answered
		.filter(({ at }) => at >= today - 29 * day)
		.reduce((sum, { tokens }) => sum + tokens.reduce((a, b) => a + b), 0);
	expect(month[0]).toBe(`All ${(recount / 1e6).toFixed(1)}M`);
	// Less room: one column for the cache, the provider beside the name.
	expect((await shown("Today", 600))[1]).toBe(
		"Model A · openai, x 1.00M 2.00M 6.00M 9.00M —",
	);
	const narrow = await draw(320);
	expect(find(narrow, "table")).toBeUndefined();
	expect(textValues(narrow).join(" ")).toContain(
		"Model A · openai, x — 1.00M 2.00M 6.00M 9.00M",
	);
});

it("prices each model like the provider cards and says when the sum is partial", async () => {
	const M = 1e6;
	const tokens = (input = 0, output = 0, read = 0, write = 0) => ({
		input,
		output: output / 2,
		reasoning: output / 2,
		cache: { read, write },
	});
	const usage = (providerID: string, id: string, cost: number, t: object) => ({
		model: { providerID, id },
		tokens: t,
		cost,
		steps: 1,
	});
	const priced = [
		// A subscription reports no cost: four kinds of tokens at list prices.
		usage("codex", "sub", 0, tokens(M, M, 10 * M, M)),
		// A reported cost stays as it is, though there is a list price too.
		usage("api", "paid", 1234.5, tokens(M)),
		// One model through two providers: 2 reported and 1 from the list.
		usage("api", "both", 2, tokens(M)),
		usage("codex", "both", 0, tokens(M)),
	];
	const options = {
		quotas: [],
		connected: ["codex", "api", "free"].map((id) => ({ id, name: id })),
		prices: [
			{
				model: "codex/sub",
				input: 1,
				output: 5,
				cacheRead: 0.1,
				cacheWrite: 2,
			},
			{ model: "api/paid", input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
			{ model: "codex/both", input: 1, output: 5, cacheRead: 0, cacheWrite: 0 },
		],
	};
	const show = async (rows: unknown[]) => {
		const { draw } = createOpenCodeProviders({
			...options,
			stats: () => ({ status: "ready", json: { data: { models: rows } } }),
		});
		const found = cards(await draw());
		pressButton(await draw(), "Models");
		// The first drawing asks for the prices.
		await draw();
		const tree = await draw(900);
		const table = need(tree, "table").props.rows as Record<string, string>[];
		return {
			cards: Object.fromEntries(
				found.map((card) => [firstText(card), textValues(card)]),
			),
			costs: Object.fromEntries(table.map((row) => [row.id, row.cost])),
			icon: noteIcons(tree),
			notes: tooltipLines(tree).join(" "),
		};
	};
	const full = await show(priced);
	// 1 + 5 + 10 × 0.1 + 2
	expect(full.costs).toEqual({
		all: "≈$1,247",
		"model:sub": "≈$9.00",
		"model:paid": "≈$1,235",
		"model:both": "≈$3.00",
	});
	expect(full.icon).toEqual(["info"]);
	// The cards add up to the same: codex 9 + 1, api 1234.5 + 2.
	expect(full.cards.codex).toContain("$10.00 · 14M tokens");
	expect(full.cards.api).toContain("$1236.50 · 2M tokens");

	const partial = await show([
		...priced,
		usage("free", "unknown", 0, tokens(M)),
	]);
	expect(partial.costs).toMatchObject({
		all: "≥$1,247",
		"model:unknown": "—",
		"model:sub": "≈$9.00",
	});
	expect(partial.icon).toEqual(["warning"]);
	expect(partial.notes).toContain("unknown");
	expect(full.notes).not.toContain("unknown");
});

it("shortens token counts and costs without losing small or round ones", () => {
	const { shortTokens, aboutMoney } = loadGui("./stats") as {
		shortTokens: (tokens: number) => string;
		aboutMoney: (cost: number | undefined, complete: boolean) => string;
	};
	expect(
		[
			0, 30, 999, 1000, 12_400, 999_499, 999_500, 2_500_000, 43_120_000,
			148_000_000, 999_500_000, 1_200_000_000, 1_234_000_000_000,
		].map(shortTokens),
	).toEqual([
		"0",
		"30",
		"999",
		"1.00K",
		"12.4K",
		"999K",
		"1.00M",
		"2.50M",
		"43.1M",
		"148M",
		"1.00B",
		"1.20B",
		"1234B",
	]);
	expect(
		[undefined, 0.001, 0.005, 17.7408, 999.994, 999.996, 12345.6].map((cost) =>
			aboutMoney(cost, true),
		),
	).toEqual([
		"—",
		"<$0.01",
		"≈$0.01",
		"≈$17.74",
		"≈$999.99",
		"≈$1,000",
		"≈$12,346",
	]);
	expect(aboutMoney(17.7408, false)).toBe("≥$17.74");
	// The known part is next to nothing and the rest is unknown.
	expect(aboutMoney(0.001, false)).toBe("—");
});

it("says so when no model was used in the period", async () => {
	const { draw } = createOpenCodeProviders({ quotas: [], stats: counted([]) });
	pressButton(await draw(), "Models");
	const tree = await draw();
	expect(find(tree, "table")).toBeUndefined();
	expect(textValues(tree)).toContain("No model usage in this period.");
});

it("reads finished days once and today on every opening", async () => {
	let now = Date.UTC(2026, 11, 10, 12);
	const today = Date.UTC(2026, 11, 10);
	const asked: number[][] = [];
	const stats = counted(
		[
			{ at: today - 40, provider: "p", model: "m", tokens: [5, 0, 0, 0, 0] },
			{
				at: today - 20 * 86400000,
				provider: "p",
				model: "m",
				tokens: [7, 0, 0, 0, 0],
			},
			{ at: today + 40, provider: "p", model: "m", tokens: [9, 0, 0, 0, 0] },
		],
		asked,
	);
	const { draw, open, close } = createOpenCodeProviders({
		clock: () => now,
		quotas: [],
		connected: [{ id: "p", name: "P" }],
		stats,
	});
	open();
	const [card] = cards(await draw());
	expect(textValues(card)).toEqual(
		expect.arrayContaining(["— · 9 tokens", "— · 5 tokens", "— · 21 tokens"]),
	);
	// What the app's cache would fetch again: a path and version not seen yet.
	const reads = () => new Set(asked.map((ask) => ask.join())).size;
	expect(reads()).toBe(15);
	close();
	now += 61000;
	open();
	await draw();
	expect(reads()).toBe(16);
	expect(Math.max(...asked.map(([, to]) => to))).toBe(now);
	close();
	now += 600000;
	open();
	await draw();
	expect(reads()).toBe(31);
});

it("keeps the accounts on screen when their quotas expire in an open panel", async () => {
	let now = Date.UTC(2026, 11, 10, 12);
	let slow = false;
	const { draw } = createOpenCodeProviders({
		clock: () => now,
		quotas: [],
		quotaRpc: async () =>
			slow
				? new Promise(() => {})
				: {
						ok: true,
						json: {
							output: [
								openaiAccount("one", "conn-a", "a", [
									quotaRow("Codex", 40, Date.UTC(2026, 11, 11)),
								]),
							],
						},
					},
	});
	await draw();
	slow = true;
	const read = now;
	now += 301000;
	const text = textValues(await draw());
	expect(text).toContain(`Showing data from D${read} 12:00. Updating…`);
	expect(text).toContain("Codex · 40% used");
	expect(text).not.toContain("Loading subscription quotas…");
});

it("keeps the previous result and says so when the background refresh fails", async () => {
	let broken = false;
	let now = Date.UTC(2026, 11, 10, 12);
	const { draw, close } = createOpenCodeProviders({
		clock: () => now,
		quotas: [],
		quotaRpc: async () =>
			broken
				? { ok: false, status: 403 }
				: {
						ok: true,
						json: {
							output: [
								openaiAccount("one", "conn-a", "a", [
									quotaRow("Codex", 40, Date.UTC(2026, 11, 11)),
								]),
							],
						},
					},
		history: () =>
			broken
				? { ok: false, status: 403 }
				: {
						ok: true,
						json: {
							output: {
								status: "ok",
								sessions: [],
								accounts: [
									{
										providerID: "openai",
										credentialID: "conn-a",
										model: "gpt",
										day: 13,
										input: 17,
										cost: 2,
									},
								],
							},
						},
					},
	});
	await draw();
	await draw();
	close();
	const read = now;
	now += 301000;
	broken = true;
	await draw();
	const text = textValues(await draw());
	expect(text).toContain(`Could not update. Showing data from D${read} 12:00.`);
	expect(text).toContain("Codex · 40% used");
	expect(text).toContain("$2.00 · 17 tokens");
	expect(text).toContain("Refresh");
	expect(text.join(" ")).toContain("HTTP 403");
});

function createOpenCodeProviders(options: {
	limits?: unknown;
	limitsError?: boolean;
	offset?: number;
	quotas: Record<string, unknown>[];
	quotaRpc?: () => Promise<unknown>;
	quotaRetry?: () => Promise<unknown>;
	timers?: Array<() => void>;
	resetTimers?: Array<() => void>;
	language?: "en" | "ru";
	now?: number;
	clock?: () => number;
	prices?: Record<string, unknown>[];
	priceRpc?: () => Promise<unknown>;
	confirm?: boolean;
	resetCalls?: unknown[];
	dialogs?: string[];
	confirmBodies?: string[];
	requests?: string[];
	historyCalls?: HistoryInput[];
	owners?: string[];
	projectStats?: (url: URL) => unknown;
	history?: (input: HistoryInput) => unknown;
	resources?: () => "loading" | "error" | undefined;
	/** Connected providers as `/api/provider` and `/api/integration` list them. */
	connected?: { id: string; name: string }[];
	/** Extra rows of `/api/experimental/session/stats`. */
	statsModels?: unknown[];
	/** Answers `/api/experimental/session/stats` instead of the fixed rows. */
	stats?: (from: number, to: number, version: number) => unknown;
	store?: ReturnType<typeof memoryStore>;
	modelNames?: Record<string, string>;
	quotaInputs?: object[];
}) {
	const session = {
		id: "fixture-session",
		projectId: "fixture-project",
		serverId: "fixture-server",
		cost: 0,
		usage: { input: 99999 },
	};
	const now = options.now ?? Date.UTC(2026, 11, 10, 12);
	const language = options.language ?? "en";
	const catalogs: Record<string, Record<string, string>> = {};
	for (const locale of ["ru", "en"])
		catalogs[locale] = JSON.parse(
			readFileSync(`plugins/usage-insights/locales/${locale}.json`, "utf8"),
		);
	const ui = {
		row(props: Record<string, unknown>, children: unknown[] = []) {
			return opencodeNode("row", props, children);
		},
		col(props: Record<string, unknown>, children: unknown[] = []) {
			return opencodeNode("col", props, children);
		},
		text(value: string, props: Record<string, unknown> = {}) {
			return opencodeNode("text", props, [], String(value));
		},
		box(props: Record<string, unknown>, children: unknown[] = []) {
			return opencodeNode("box", props, children);
		},
		button(props: Record<string, unknown>) {
			return opencodeNode("button", props);
		},
		iconButton(props: Record<string, unknown>) {
			return opencodeNode("iconButton", props);
		},
		tooltip(props: Record<string, unknown>, children: unknown[] = []) {
			return opencodeNode("tooltip", props, children);
		},
		select(props: Record<string, unknown>) {
			return opencodeNode("select", props);
		},
		icon(id: string, props: Record<string, unknown> = {}) {
			return opencodeNode("icon", { ...props, id });
		},
		table(props: Record<string, unknown>) {
			return opencodeNode("table", props);
		},
		divider() {
			return opencodeNode("divider");
		},
		hex(color: string) {
			return color;
		},
	};
	const services = {
		Server: {
			async RequestAsync(
				method: string,
				path: string,
				body?: unknown,
				scope?: unknown,
			) {
				if (method === "POST") {
					expect(path).toBe(
						"/api/rpc/my-usage-subscriptions/quotas?location%5Bdirectory%5D=%2Ffixture",
					);
					expect(body).toEqual({ input: { partial: true } });
					expect(scope).toEqual({ server: session.serverId });
					return options.quotaRetry?.();
				}
				options.requests?.push(path);
				throw Error("Unexpected history request");
			},
			RpcAsync: async (
				id: string,
				method: string,
				input: HistoryInput,
				scope: unknown,
			) => {
				if (method === "page") {
					expect(id).toBe("my-usage-history");
					expect(scope).toEqual({
						server: session.serverId,
						directory: "/fixture",
						timeout: 15,
					});
					expect(input.sessionID).toBe(session.id);
					options.historyCalls?.push(input);
					options.owners?.push((scope as { server: string }).server);
					if (options.history) return options.history(input);
					const accounts = ["conn-aaaaaa", "conn-bbbbbb"].map(
						(credentialID, i) => ({
							credentialID,
							providerID: "openai",
							day: 13,
							model: "gpt",
							input: 17 + i,
							output: 0,
							read: 0,
							write: 0,
							cost: 0,
						}),
					);
					return {
						ok: true,
						json: { output: { status: "ok", sessions: [], accounts } },
					};
				}
				if (method === "applyReset") {
					options.resetCalls?.push(input);
					return { ok: true, json: { output: "applied" } };
				}
				if (method === "prices")
					return (
						options.priceRpc?.() ?? {
							ok: true,
							json: { output: options.prices ?? [] },
						}
					);
				options.quotaInputs?.push(input);
				if (options.quotaRpc) return options.quotaRpc();
				return { ok: true, json: { output: options.quotas } };
			},
			EncodeUri: (value: string) => encodeURIComponent(value),
			OnEvent: () => ({ Connect() {} }),
			Resource(path: string, version: number, scope: unknown) {
				const state = options.resources?.();
				if (state) return { status: state };
				const url = new URL(path, "https://fixture.invalid");
				if (url.searchParams.has("project")) {
					expect(scope).toEqual({ server: session.serverId });
					expect(url.pathname).toBe("/api/experimental/session/stats");
					expect(url.searchParams.get("project")).toBe(session.projectId);
					return options.projectStats?.(url);
				}
				if (url.pathname === "/api/experimental/usage/limits")
					return {
						status: options.limitsError ? "error" : "ready",
						json: { data: options.limits },
					};
				if (/^\/api\/(session|model)/.test(path)) {
					options.requests?.push(path);
					throw Error("raw history");
				}
				if (url.pathname === "/api/provider")
					return {
						status: "ready",
						json: {
							data: (options.connected ?? []).map((provider) => ({
								...provider,
								integrationID: provider.id,
							})),
						},
					};
				if (url.pathname === "/api/integration")
					return {
						status: "ready",
						json: {
							data: (options.connected ?? []).map(({ id }) => ({
								id,
								connections: [{ type: "credential", id: `conn-${id}` }],
							})),
						},
					};
				if (url.pathname === "/api/experimental/session/stats") {
					const range = ["from", "to"].map((key) =>
						Number(url.searchParams.get(key)),
					);
					if (options.stats) return options.stats(range[0], range[1], version);
					return {
						status: "ready",
						json: {
							data: {
								models: [
									{
										model: { providerID: "openai", id: "gpt" },
										tokens: {
											input: 10,
											output: 5,
											reasoning: 0,
											cache: { read: 2, write: 0 },
										},
										cost: 0.25,
										steps: 2,
									},
									{
										model: { providerID: "cursor", id: "composer" },
										tokens: {
											input: 4,
											output: 1,
											reasoning: 0,
											cache: { read: 1, write: 0 },
										},
										cost: 0.1,
										steps: 1,
									},
									...(options.statsModels ?? []),
								],
							},
						},
					};
				}
				return { status: "loading" };
			},
		},
		Servers: { Current: () => session.serverId },
		Sessions: {
			Routed: () => session,
			Get: () => session,
			List: () => [session],
		},
		Composer: { Directory: () => "/fixture" },
		System: {
			Now: options.clock ?? (() => now),
			UtcOffset: () => options.offset ?? 0,
		},
		Dialog: {
			ConfirmAsync: async (dialog: { title: string; body: string }) => {
				options.dialogs?.push(dialog.title);
				options.confirmBodies?.push(dialog.body);
				return options.confirm ?? false;
			},
			AlertAsync: async (dialog: { title: string }) => {
				options.dialogs?.push(dialog.title);
			},
		},
		Tabs: { Open: () => {} },
		Layout: { OpenPanel: () => {} },
		Store: options.store ?? memoryStore(),
		Models: {
			Get: (_provider: string, id: string) => ({
				modelName: options.modelNames?.[id],
			}),
		},
		I18n: {
			Locale: () => ({ id: language }),
			Has: (key: string) => Object.hasOwn(catalogs[language], key),
			T: (key: string, args: Record<string, unknown> = {}) => {
				const value = catalogs[language][key];
				if (value === undefined) throw new Error(`missing locale key: ${key}`);
				return value.replace(/{{(\w+)}}/g, (_match, name) =>
					String(args[name]),
				);
			},
			Date: (at: number, format: string) =>
				format === "monthDayYear" ? `D${at}` : `T${at}`,
		},
	};
	let header: ((view: unknown, props: object) => OpenCodeNode) | undefined;
	let render: ((view: unknown, props: unknown) => OpenCodeNode) | undefined;
	let closePanel: (() => void) | undefined;
	let nextTimer = 1;
	const pendingTimers = new Map<number, { fn: () => void; ms: number }>();
	const ctx = {
		GetService: (name: keyof typeof services) => services[name],
		CreateSignal: () => ({ Fire() {} }),
		BindHotState() {},
		AddSlot(slot: { render: (view: unknown, props: object) => OpenCodeNode }) {
			header = slot.render;
			return { Refresh() {} };
		},
		AddPanel(panel: {
			render: (view: unknown, props: unknown) => OpenCodeNode;
			onClose: () => void;
		}) {
			render = panel.render;
			closePanel = panel.onClose;
		},
		AddDialog() {},
		AddCommand() {},
	};
	loadGui(
		"init",
		{
			"@opencode/plugin": {
				defineWindow: (fn: (context: unknown) => void) => fn(ctx),
			},
			"@opencode/ui": ui,
		},
		{
			setTimeout: (fn: () => void, ms: number) => {
				const id = nextTimer++;
				pendingTimers.set(id, { fn, ms });
				if (ms === 30000) options.resetTimers?.push(fn);
				else {
					expect(ms).toBe(1000);
					options.timers?.push(fn);
				}
				return id;
			},
			clearTimeout: (id: number) => {
				const item = pendingTimers.get(id);
				if (!item) return;
				pendingTimers.delete(id);
				const list = item.ms === 30000 ? options.resetTimers : options.timers;
				if (!list) return;
				const index = list.lastIndexOf(item.fn);
				if (index >= 0) list.splice(index, 1);
			},
		},
	);
	const view = {
		Handler: (fn: unknown) => fn,
		Memo: (_key: string, _value: unknown, fn: () => unknown) => fn(),
	};
	const props = { directory: "/fixture", sessionId: session.id, width: 620 };
	async function draw(width = 620) {
		props.width = width;
		if (!render) throw new Error("My usage panel is not registered");
		render(view, props);
		await Promise.resolve();
		await Promise.resolve();
		render(view, props);
		await new Promise((resolve) => setImmediate(resolve));
		return render(view, props);
	}
	/** Presses the button in the chat's header. */
	function open() {
		if (!header) throw new Error("No button in the chat header");
		const button = header(view, { active: true, sessionId: session.id });
		(button.props.onPress as () => void)();
	}
	return { draw, session, open, close: () => closePanel?.() };
}

it("сохраняет точные итоги 23 392 сессий и 75 МиБ сообщений при лимите кучи 64 МиБ", () => {
	const child = spawnSync(
		process.execPath,
		["--max-heap-size=64", "test/opencode-usage-memory.mjs"],
		{ encoding: "utf8", timeout: 15000 },
	);
	expect(child.status, child.error?.message ?? child.stderr).toBe(0);
}, 20000);

it("читает историю без Resource, суммирует обе страницы и открывает последнюю сессию", async () => {
	const now = Date.UTC(2026, 11, 10, 12);
	const yesterday = now - 86400000;
	const requests: HistoryInput[] = [];
	const { draw } = createOpenCodeProviders({
		now,
		quotas: [],
		historyCalls: requests,
		history({ cursor, from }) {
			const row = (
				id: string,
				title: string,
				cost: number,
				updated = now - 1,
			) => ({ id, title, cost, updated, tokens: 39, cached: 11 });
			return {
				ok: true,
				json: {
					output: {
						status: "ok",
						accounts: [],
						sessions: cursor
							? [
									row("fixture-session", "Fixture", 2),
									...(yesterday >= from
										? [row("last", "Last", 5, yesterday)]
										: []),
								]
							: [
									row("fixture-session", "Fixture", yesterday >= from ? 13 : 5),
									...Array.from({ length: 50 }, (_, i) =>
										row(String(i), `Session ${i}`, 1, now - 2),
									),
								],
						cursor: cursor ? undefined : { row: 3, seq: 10 },
					},
				},
			};
		},
	});
	function press(tree: OpenCodeNode, label: string) {
		let fn: unknown;
		walk(tree, (n) => {
			if (n.props.text === label) fn = n.props.onPress;
		});
		(fn as () => void)();
	}
	press(await draw(), "Sessions");
	const tree = await draw();
	expect(textValues(tree)).toEqual(
		expect.arrayContaining(["Fixture", "$15.00", "1–50 / 51"]),
	);
	expect(textValues(tree)).not.toContain("Last");
	expect(requests).toHaveLength(2);
	expect(requests[1].cursor).toEqual({ row: 3, seq: 10 });
	press(tree, "Next");
	const last = await draw();
	expect(textValues(last)).toEqual(
		expect.arrayContaining(["Last", "Previous", "51–51 / 51"]),
	);
	expect(requests).toHaveLength(2);
	walk(last, (n) => {
		if (n.type === "select")
			(n.props.onChange as (e: { value: string }) => void)({ value: "today" });
	});
	const today = textValues(await draw());
	expect(today).toContain("$7.00");
	expect(today).toContain("Session 0");
	expect(today).not.toContain("Next");
	expect(today).not.toContain("Last");
});

it("повторяет запрос квот с каталогом проекта и кэширует успешный ответ", async () => {
	const timers: Array<() => void> = [];
	let calls = 0;
	const { draw } = createOpenCodeProviders({
		quotas: [],
		timers,
		quotaRpc: async () => {
			calls++;
			return { ok: false, status: 400 };
		},
		quotaRetry: async () => ({
			ok: true,
			json: {
				output: [openaiAccount("restored", "conn-aaaaaa", "acct-a", [])],
			},
		}),
	});
	expect(textValues(await draw())).toContain("Loading subscription quotas…");
	expect(timers).toHaveLength(1);
	await timers.shift()?.();
	expect(textValues(await draw()).join(" ")).toContain("restored");
	expect(calls).toBe(1);
	expect(timers).toHaveLength(0);
});

it("показывает отказ OpenCode до отправки RPC без повторного POST", async () => {
	const timers: Array<() => void> = [];
	const { draw } = createOpenCodeProviders({
		quotas: [],
		timers,
		quotaRpc: async () => {
			throw Error(
				'Server.RpcAsync: plugin "usage-insights" does not declare required capability "server-write" in plugin.toml',
			);
		},
	});
	expect(textValues(await draw()).join(" ")).toContain(
		"requires server-write permission",
	);
	expect(textValues(await draw())).not.toContain("Refresh");
	expect(timers).toHaveLength(0);
});
it("отменяет отложенный повтор при закрытии панели", async () => {
	const timers: Array<() => void> = [];
	let retries = 0;
	const { draw, close } = createOpenCodeProviders({
		quotas: [],
		timers,
		quotaRpc: async () => ({ ok: false, status: 500 }),
		quotaRetry: async () => ++retries,
	});
	await draw();
	expect(timers).toHaveLength(1);
	close();
	timers[0]();
	expect(retries).toBe(0);
});
it("ограничивает повтор квот и скрывает содержимое ошибки", async () => {
	const timers: Array<() => void> = [];
	let retries = 0;
	const { draw } = createOpenCodeProviders({
		quotas: [],
		timers,
		language: "ru",
		quotaRpc: async () => {
			throw Error("private");
		},
		quotaRetry: async () => {
			retries++;
			return {
				ok: false,
				status: 400,
				json: { type: "rpc.unavailable", message: "private" },
			};
		},
	});
	await draw();
	while (timers.length && retries < 30) {
		await timers.shift()?.();
		await new Promise((resolve) => setImmediate(resolve));
	}
	expect(retries).toBe(16);
	const text = textValues(await draw()).join(" ");
	expect(text).toContain("HTTP 400 (rpc.unavailable)");
	expect(text).not.toContain("private");
	expect(text).toContain("Обновить");
	expect(timers).toHaveLength(0);
});

it("не повторяет отказ в доступе и обновляет квоты вручную", async () => {
	const timers: Array<() => void> = [];
	let calls = 0;
	const { draw } = createOpenCodeProviders({
		quotas: [],
		timers,
		quotaRpc: async () =>
			++calls === 1
				? { ok: false, status: 403 }
				: { ok: true, json: { output: [] } },
	});
	const tree = await draw();
	expect(textValues(tree).join(" ")).toContain("HTTP 403");
	expect(textValues(tree)).toContain("Refresh");
	expect(timers).toHaveLength(0);
	walk(tree, (node) => {
		if (
			node.props.text === "Refresh" &&
			typeof node.props.onPress === "function"
		)
			node.props.onPress();
	});
	expect(textValues(await draw()).join(" ")).not.toContain("HTTP 403");
	expect(calls).toBe(2);
	expect(textValues(await draw())).not.toContain("Refresh");
});
it("оценивает неоплаченную провайдером работу аккаунта по прайсу models.dev", async () => {
	const { draw } = createOpenCodeProviders({
		quotas: [
			openaiAccount("priced", "conn-aaaaaa", "acct-a", [
				quotaRow("Codex", 10, Date.UTC(2026, 11, 11)),
			]),
		],
		prices: [
			{
				model: "openai/gpt",
				input: 1_000_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
		],
	});
	await draw();
	const [card] = cards(await draw());
	expect(textValues(card)).toContain("$17.00 · 17 tokens");
});

function pressButton(tree: OpenCodeNode, text: string) {
	let fn: unknown;
	walk(tree, (n) => {
		if (n.props.text === text) fn = n.props.onPress;
	});
	expect(fn).toBeTypeOf("function");
	(fn as () => void)();
}

it("keeps quotas and refuses raw history on 0.14.7 and unsupported servers", async () => {
	const historyCalls: HistoryInput[] = [];
	const requests: string[] = [];
	const { draw, close } = createOpenCodeProviders({
		historyCalls,
		requests,
		quotas: [
			openaiAccount("fixture", "conn-aaaaaa", "a", [quotaRow("Codex", 12, 0)]),
		],
		history: (input) =>
			input.days
				? {
						ok: false,
						status: 400,
						json: { type: "rpc.unavailable", message: "private" },
					}
				: {
						ok: true,
						json: {
							output: { status: "unavailable", sessions: [], accounts: [] },
						},
					},
	});
	for (let i = 0; i < 3; i++) {
		const providers = await draw();
		const note = "History unavailable";
		const values = textValues(providers).join(" ");
		expect(values).toContain("12%");
		expect(values).not.toContain(note);
		expect(values).not.toMatch(/private|0 tokens|0 токен/);
		pressButton(providers, "Sessions");
		const tree = await draw();
		expect(textValues(tree).join(" ")).toContain(note);
		pressButton(tree, "Providers");
		close();
	}
	expect(historyCalls).toHaveLength(6);
	expect(requests).toEqual([]);
});

it("keeps known sums on partial results and failed continuations", async () => {
	const { draw } = createOpenCodeProviders({
		quotas: [openaiAccount("fixture", "conn-aaaaaa", "a", [])],
		history: ({ days, cursor }) => {
			if (cursor) throw Error("private");
			if (days)
				return {
					ok: true,
					json: {
						output: {
							status: "partial",
							sessions: [],
							accounts: [
								{
									providerID: "openai",
									credentialID: "conn-aaaaaa",
									day: 13,
									model: "gpt",
									input: 17,
									output: 0,
									read: 0,
									write: 0,
									cost: 2,
								},
								{
									providerID: "cursor",
									credentialID: "conn-aaaaaa",
									day: 13,
									model: "gpt",
									input: 19,
									output: 0,
									read: 0,
									write: 0,
									cost: 100,
								},
							],
						},
					},
				};
			return {
				ok: true,
				json: {
					output: {
						status: "ok",
						cursor: { row: 1, seq: 4 },
						accounts: [],
						sessions: [
							{
								id: "fixture-session",
								title: "Current",
								tokens: 25,
								cached: 13,
								cost: 1,
								updated: 1,
							},
						],
					},
				},
			};
		},
	});
	const providers = await draw();
	const note = "Partial usage.";
	const v = textValues(providers).join(" ");
	expect(v).not.toContain(note);
	expect(v).toContain("$2.00 · 17");
	expect(v).not.toMatch(/\$102|0 tokens|0 токен/);
	pressButton(providers, "Sessions");
	const sessions = await draw();
	const s = textValues(sessions).join(" ");
	expect(s).toContain("Current");
	expect(tooltipLines(sessions).join(" ")).toContain(note);
	expect(noteIcons(sessions)).toEqual(["warning"]);
	expect(s).not.toContain("private");
});

it("0.14.7 shows only confirmed project and all-time totals", async () => {
	const requests: string[] = [];
	let state = "loading";
	const { draw, session } = createOpenCodeProviders({
		requests,
		quotas: [],
		history: () => ({
			ok: false,
			status: 400,
			json: { type: "rpc.unavailable", message: "private" },
		}),
		projectStats(url) {
			expect(url.searchParams.get("tools")).toBe("none");
			const from = Number(url.searchParams.get("from"));
			const to = Number(url.searchParams.get("to"));
			expect(to - from).toBe(6.5 * 86400000);
			return {
				status: state === "stale" ? "ready" : state,
				json: {
					data: {
						range: { from: state === "stale" ? 0 : from, to },
						cost: 3.25,
						tokens: {
							input: 13,
							output: 7,
							reasoning: 3,
							cache: { read: 11, write: 5 },
						},
					},
				},
			};
		},
	});
	session.cost = 1.25;
	pressButton(await draw(), "Sessions");
	const title = "Project statistics for this period";
	for (state of ["loading", "error", "stale", "ready"]) {
		const cells = textValues(await draw());
		expect(cells.includes("Refresh")).toBe(state === "error");
		expect(cells).toContain("This session · All time");
		expect(cells).toContain("$1.25");
		expect(cells.join(" ")).not.toMatch(
			/private|99999|\$0\.00|No session usage|нет расхода/,
		);
		if (state === "ready")
			expect(cells).toEqual(
				expect.arrayContaining([title, "$3.25", "39", "11"]),
			);
		else expect(cells).not.toContain(title);
	}
	expect(requests).toEqual([]);
});

it("keeps known parts of incomplete rows and never prices an unknown cost", async () => {
	const { draw } = createOpenCodeProviders({
		quotas: [openaiAccount("fixture", "conn-aaaaaa", "a", [])],
		prices: [
			{
				model: "openai/gpt",
				input: 1e6,
				output: 2e6,
				cacheRead: 3e6,
				cacheWrite: 4e6,
			},
		],
		history: ({ cursor }) => {
			const row = {
				providerID: "openai",
				credentialID: "conn-aaaaaa",
				day: 13,
				model: "gpt",
			};
			return {
				ok: true,
				json: {
					output: {
						status: "partial",
						cursor: cursor ? undefined : { row: 4, seq: 2 },
						accounts: cursor
							? [
									{ ...row, output: 3, write: 2, cost: 0 },
									{ ...row, input: 100 },
								]
							: [
									{ ...row, input: 5, read: 1, cost: 0 },
									{ ...row, day: 12, cost: 3 },
								],
						sessions: [
							{
								id: "fixture-session",
								title: "Known cost",
								updated: 1,
								cost: 1,
							},
							{ id: "other", title: "Known tokens", updated: 1, tokens: 14 },
						],
					},
				},
			};
		},
	});
	await draw();
	const providers = await draw();
	const t = textValues(providers).join(" ");
	expect(t).toContain("$22.00 · 111");
	expect(t).toContain("$3.00 · —");
	expect(t).toContain("$25.00 · 111");
	expect(t).not.toMatch(/NaN|0 tokens|0 токен/);
	pressButton(providers, "Sessions");
	const cells = textValues(await draw());
	expect(cells).toEqual(
		expect.arrayContaining(["Known tokens", "28", "Known cost", "$2.00", "—"]),
	);
	expect(cells).not.toContain("$0.00");
	expect(cells).not.toContain("0");
});

it("serializes pending pages across rapid tabs, partial results, server, period and close", async () => {
	const pending: Array<(page: unknown) => void> = [];
	const calls: HistoryInput[] = [];
	const owners: string[] = [];
	const { draw, close, session } = createOpenCodeProviders({
		quotas: [openaiAccount("fixture", "conn-aaaaaa", "a", [])],
		historyCalls: calls,
		owners,
		history: () => new Promise((resolve) => pending.push(resolve)),
	});
	const resolve = (title: string, seq = 1) => {
		expect(pending).toHaveLength(1);
		pending.shift()?.({
			ok: true,
			json: {
				output: {
					status: "partial",
					cursor: { row: 5, seq },
					accounts: [],
					sessions: [
						{
							id: session.id,
							title,
							tokens: 99,
							cached: 13,
							cost: 1,
							updated: 1,
						},
					],
				},
			},
		});
	};
	let tree = await draw();
	for (let i = 0; i < 41; i++) {
		pressButton(tree, i % 2 ? "Providers" : "Sessions");
		tree = await draw();
	}
	expect(calls).toHaveLength(1);
	resolve("Old provider");
	await draw();
	expect(calls).toHaveLength(2);
	resolve("First page");
	tree = await draw();
	expect(textValues(tree)).toContain("First page");
	expect(textValues(tree)).toContain("Partial usage. Still loading…");
	expect(calls[2].cursor).toEqual({ row: 5, seq: 1 });
	session.serverId = "second";
	tree = await draw();
	pressButton(tree, "Sessions");
	expect(textValues(await draw())).not.toContain("First page");
	expect(calls).toHaveLength(3);
	resolve("Stale", 2);
	tree = await draw();
	expect(owners).toEqual([
		"fixture-server",
		"fixture-server",
		"fixture-server",
		"second",
	]);
	expect(textValues(tree)).not.toContain("Stale");
	walk(tree, (n) => {
		if (n.type === "select")
			(n.props.onChange as (e: { value: string }) => void)({ value: "today" });
	});
	await draw();
	expect(calls).toHaveLength(4);
	resolve("Old period");
	expect(textValues(await draw())).not.toContain("Old period");
	expect(calls[4].from - calls[3].from).toBe(6 * 86400000);
	expect(calls[4].cursor).toBeUndefined();
	close();
	resolve("Closed");
	await new Promise((resolve) => setImmediate(resolve));
	expect(calls).toHaveLength(5);
	expect(pending).toHaveLength(0);
});

it("показывает итоги провайдера в карточках Codex и не смешивает окна двух аккаунтов", async () => {
	const resetA = Date.UTC(2026, 11, 13);
	const resetB1 = Date.UTC(2026, 11, 10);
	const resetB2 = Date.UTC(2026, 11, 17);
	const { draw } = createOpenCodeProviders({
		now: Date.UTC(2026, 11, 9, 12),
		quotas: [
			openaiAccount(
				"gpt20@cpeople.team",
				"conn-aaaaaa",
				"acct-a",
				[quotaRow("Codex", 100, resetA)],
				{
					availableCount: 0,
					connectionId: "conn-aaaaaa",
					accountId: "acct-a",
					entries: [],
				},
			),
			openaiAccount(
				"chatgpt@cpeople.team",
				"conn-bbbbbb",
				"acct-b",
				[quotaRow("Codex", 100, resetB1), quotaRow("Codex", 16, resetB2)],
				{
					availableCount: 1,
					connectionId: "conn-bbbbbb",
					accountId: "acct-b",
					entries: [{ id: "credit", expiresAt: Date.UTC(2100, 0, 1) }],
				},
			),
		],
	});
	const found = cards(await draw());
	expect(found.map(firstText)).toEqual([
		"OpenAI (Codex) · gpt20@cpeople.team",
		"OpenAI (Codex) · chatgpt@cpeople.team",
	]);
	for (const [index, card] of found.entries()) {
		const values = textValues(card);
		expect(values).not.toContain(
			"Only usage with a matching credential ID is included.",
		);
		expect(values).toContain("Today");
		expect(values.some((value) => value.includes(`${17 + index} tokens`))).toBe(
			true,
		);
	}
	expect(bars(found[0])).toEqual(["Codex · 100% used"]);
	expect(bars(found[1])).toEqual(["Codex · 100% used", "Codex · 16% used"]);
	expect(hasDate(found[0], resetA)).toBe(true);
	expect(hasDate(found[0], resetB1)).toBe(false);
	expect(hasDate(found[1], resetB1)).toBe(true);
	expect(hasDate(found[1], resetB2)).toBe(true);
	expect(textValues(found[0])).toContain("0 available");
	expect(textValues(found[0])).not.toContain("Use reset");
	expect(textValues(found[1])).toContain("26685d 12h · 1 available");
	expect(textValues(found[1])).toContain("Use reset");
});

it("различает одинаковые метки аккаунтов по connectionId", async () => {
	const first = Date.UTC(2026, 11, 11);
	const second = Date.UTC(2026, 11, 12);
	const { draw } = createOpenCodeProviders({
		quotas: [
			openaiAccount("same", "conn-111111", "acct-1", [
				quotaRow("Codex", 11, first),
			]),
			openaiAccount("same", "conn-222222", "acct-2", [
				quotaRow("Codex", 22, second),
			]),
		],
	});
	const found = cards(await draw());
	expect(found.map(firstText)).toEqual([
		"OpenAI (Codex) · same · Account #111111",
		"OpenAI (Codex) · same · Account #222222",
	]);
	expect(bars(found[0])).toEqual(["Codex · 11% used"]);
	expect(bars(found[1])).toEqual(["Codex · 22% used"]);
	expect(hasDate(found[0], first)).toBe(true);
	expect(hasDate(found[0], second)).toBe(false);
	expect(hasDate(found[1], second)).toBe(true);
});

it("читает прежние квоты без идентификаторов connection", async () => {
	const first = Date.UTC(2026, 11, 11);
	const second = Date.UTC(2026, 11, 12);
	const { draw } = createOpenCodeProviders({
		quotas: [
			{
				providerID: "openai",
				account: "same",
				rows: [quotaRow("Codex", 11, first)],
			},
			{
				providerID: "openai",
				account: "same",
				rows: [quotaRow("Codex", 22, second)],
			},
		],
	});
	const found = cards(await draw());
	expect(found.map(firstText)).toEqual([
		"OpenAI (Codex) · same · Account #1",
		"OpenAI (Codex) · same · Account #2",
	]);
	expect(bars(found[0])).toEqual(["Codex · 11% used"]);
	expect(bars(found[1])).toEqual(["Codex · 22% used"]);
});

it("не показывает сбросы другого аккаунта при двух записях Codex", async () => {
	const reset = Date.UTC(2026, 11, 17);
	const { draw } = createOpenCodeProviders({
		quotas: [
			openaiAccount(
				"first",
				"conn-a",
				"acct-a",
				[quotaRow("Codex", 11, reset)],
				{
					availableCount: 1,
					connectionId: "conn-other",
					accountId: "acct-b",
					entries: [{ id: "credit", expiresAt: Date.UTC(2100, 0, 1) }],
				},
			),
			openaiAccount(
				"second",
				"conn-b",
				"acct-b",
				[quotaRow("Codex", 22, reset)],
				{
					availableCount: 1,
					connectionId: "conn-b",
					accountId: "acct-b",
					entries: [{ id: "credit", expiresAt: Date.UTC(2100, 0, 1) }],
				},
			),
		],
	});
	const found = cards(await draw());
	expect(tooltipLines(found[0])).toEqual([
		"Reset data belongs to another account.",
	]);
	expect(noteIcons(found[0])).toEqual(["warning"]);
	expect(noteIcons(found[1])).toEqual(["info"]);
	expect(textValues(found[0])).not.toContain("1 available");
	expect(textValues(found[0])).not.toContain("Use reset");
	expect(textValues(found[1])).toContain("26684d 12h · 1 available");
	expect(textValues(found[1])).toContain("Use reset");
});

it("сохраняет раскладку одного аккаунта и Cursor", async () => {
	const { draw } = createOpenCodeProviders({
		quotas: [
			openaiAccount(
				"solo",
				"conn-solo",
				"acct-solo",
				[quotaRow("Codex", 42, Date.UTC(2026, 11, 17))],
				{
					availableCount: 0,
					connectionId: "conn-solo",
					accountId: "acct-solo",
					entries: [],
				},
			),
			{
				providerID: "cursor",
				account: "cursor-user",
				connectionId: "conn-cursor",
				rows: [
					{
						label: "Cursor Models",
						window: "Monthly",
						usedPercent: 97.85,
						remaining: 2.15,
						unit: "percent",
						resetsAt: Date.UTC(2026, 11, 31),
					},
				],
			},
		],
	});
	const found = cards(await draw());
	expect(found.map(firstText)).toEqual([
		"OpenAI (Codex) · solo",
		"Cursor · cursor-user",
	]);
	expect(bars(found[0])).toEqual(["Codex · 42% used"]);
	expect(bars(found[1])).toEqual(["Cursor Models · 98% used"]);
});

it("reuses completed scans, expires them and isolates servers", async () => {
	let now = Date.UTC(2026, 11, 10, 12);
	const calls: HistoryInput[] = [];
	const { draw, close, session } = createOpenCodeProviders({
		clock: () => now,
		historyCalls: calls,
		quotas: [openaiAccount("fixture", "conn-aaaaaa", "a", [])],
		history: () => ({
			ok: true,
			json: {
				output: {
					status: "partial",
					sessions: [],
					accounts: [
						{
							providerID: "openai",
							credentialID: "",
							model: "gpt",
							day: 13,
							input: 81,
							cost: 3,
						},
						{
							providerID: "openai",
							credentialID: "conn-aaaaaa",
							model: "gpt",
							day: 13,
							input: 17,
							cost: 2,
						},
					],
				},
			},
		}),
	});
	const tree = await draw();
	pressButton(tree, "Sessions");
	await draw();
	close();
	now += 1000;
	pressButton(await draw(), "Providers");
	const text = textValues(await draw()).join(" ");
	expect(calls).toHaveLength(2);
	expect(text).toContain("Unattributed");
	expect(text).toContain("$3.00 · 81");
	expect(text).toContain("$2.00 · 17");
	expect(text).not.toContain("$5.00");
	expect(textValues(await draw())).not.toContain("Refresh");
	// Accounts are counted over all projects: another chat needs no new scan.
	session.id = "other-session";
	expect(textValues(await draw()).join(" ")).toContain("$2.00 · 17");
	expect(calls).toHaveLength(2);
	now += 301000;
	await draw();
	expect(calls).toHaveLength(3);
	session.serverId = "another";
	await draw();
	expect(calls).toHaveLength(4);
});

it("retries a failed scan on a later render without caching the failure", async () => {
	let now = Date.UTC(2026, 11, 10, 12);
	const calls: HistoryInput[] = [];
	const { draw } = createOpenCodeProviders({
		clock: () => now,
		quotas: [],
		historyCalls: calls,
		history: () =>
			calls.length === 1
				? { ok: false, status: 503 }
				: {
						ok: true,
						json: {
							output: {
								status: "ok",
								sessions: [
									{
										id: "test",
										title: "Recovered",
										tokens: 12,
										updated: now - 1,
									},
								],
							},
						},
					},
	});
	pressButton(await draw(), "Sessions");
	expect(textValues(await draw()).join(" ")).toContain("History unavailable");
	expect(calls).toHaveLength(1);
	now += 16000;
	expect(textValues(await draw())).toContain("Recovered");
	expect(calls).toHaveLength(2);
});

it("shows two OpenCode connections when the active workspace has no limits and avoids duplicate cards", async () => {
	for (const limits of [
		null,
		{ go: { weekly: { percent: 42 } }, budgets: [{ limit: 20, spent: 5 }] },
	]) {
		const { draw } = createOpenCodeProviders({
			limits,
			quotas: [
				{
					providerID: "opencode-go",
					account: "same",
					connectionId: "conn-111111",
					rows: [quotaRow("Weekly limit", 11, 0)],
				},
				{
					providerID: "opencode-go",
					account: "same",
					connectionId: "conn-222222",
					rows: [quotaRow("Weekly limit", 42, 0)],
				},
				{
					providerID: "opencode",
					account: "same",
					connectionId: "conn-222222",
					rows: [quotaRow("Budget 1", 25, 0)],
				},
			],
		});
		const panel = await draw();
		expect(textValues(panel)).not.toContain(
			"No Go or Console quota data available.",
		);
		const found = cards(panel);
		expect(found.map(firstText)).toEqual([
			"OpenCode Go · same · Account #111111",
			"OpenCode Go · same · Account #222222",
			"OpenCode Console · same",
		]);
		expect(found.flatMap(bars)).toEqual([
			"Weekly limit · 11% used",
			"Weekly limit · 42% used",
			"Budget 1 · 25% used",
		]);
	}
});

it.each([
	[true, true],
	[true, false],
	[false, true],
	[false, false],
])(
	"estimates usage with both connections present (%s), server allocation (%s)",
	async (both, allocated) => {
		const row = {
			providerID: "openai",
			credentialID: "",
			model: "gpt",
			day: 13,
			input: 100,
			cost: 10,
		};
		const { draw } = createOpenCodeProviders({
			quotas: [
				openaiAccount("one", "conn-a", "a", []),
				...(both ? [openaiAccount("two", "conn-b", "b", [])] : []),
			],
			history: () => ({
				ok: true,
				json: {
					output: {
						status: "ok",
						sessions: [],
						accounts: [
							...(allocated
								? [
										{ ...row, credentialID: "conn-a", input: 70, cost: 7 },
										{ ...row, credentialID: "conn-b", input: 30, cost: 3 },
									]
								: [row]
							).map((r) => ({
								...r,
								estimate: { first: "conn-a", second: "conn-b", percent: 70 },
							})),
							{ ...row, credentialID: "conn-a", input: 10, cost: 1 },
							{ ...row, input: 20, cost: 2 },
						],
					},
				},
			}),
		});
		const found = cards(await draw()).map((card) => textValues(card).join(" "));
		expect(found[0]).toContain(both ? "$8.00 · 80" : "$1.00 · 10");
		expect(found.at(-1)).toContain(both ? "$2.00 · 20" : "$12.00 · 120");
		if (both) expect(found[1]).toContain("$3.00 · 30");
		expect(found.join(" ")).not.toMatch(/estimated|оценочная|70%|30%/);
	},
);

it.each(["Providers", "Sessions"])(
	"retries failed continuation only after loading settles: %s",
	async (tab) => {
		const calls: HistoryInput[] = [];
		let release: (() => void) | undefined;
		const { draw } = createOpenCodeProviders({
			quotas:
				tab === "Sessions" ? [] : [openaiAccount("one", "conn-a", "a", [])],
			historyCalls: calls,
			history: async ({ cursor }) => {
				if (calls.length === 2) throw Error("private");
				if (calls.length === 3)
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				return {
					ok: true,
					json: {
						output: {
							status: "partial",
							sessions: [],
							accounts: [],
							cursor: cursor ? undefined : { row: 1, seq: 1 },
						},
					},
				};
			},
		});
		if (tab === "Sessions") pressButton(await draw(), tab);
		const failed = await draw();
		if (tab === "Sessions")
			expect(textValues(failed).join(" ")).toContain("Partial usage.");
		else expect(textValues(failed).join(" ")).not.toContain("Partial usage.");
		pressButton(failed, "Refresh");
		expect(textValues(await draw())).not.toContain("Refresh");
		expect(calls).toHaveLength(3);
		expect(calls[2].cursor).toBeUndefined();
		release?.();
		const result = textValues(await draw());
		expect(calls).toHaveLength(4);
		if (tab === "Sessions")
			expect(result.join(" ")).toContain("Partial usage.");
		else expect(result.join(" ")).not.toContain("Partial usage.");
		expect(result).not.toContain("Refresh");
	},
);

it("waits for history before offering a retry for failed limits", async () => {
	let release: ((value: unknown) => void) | undefined;
	const { draw } = createOpenCodeProviders({
		quotas: [openaiAccount("one", "conn-a", "a", [])],
		limitsError: true,
		history: () =>
			new Promise((resolve) => {
				release = resolve;
			}),
	});
	const pending = textValues(await draw());
	expect(pending).toContain("Could not load OpenCode limits.");
	expect(pending).not.toContain("Refresh");
	release?.({
		ok: true,
		json: { output: { status: "ok", accounts: [], sessions: [] } },
	});
	expect(textValues(await draw())).toContain("Refresh");
});

it("invalidates a reopened snapshot at local midnight and on account changes", async () => {
	const midnight = Date.UTC(2026, 11, 10, 21);
	let now = midnight - 1000;
	const calls: HistoryInput[] = [];
	const quotas = [openaiAccount("one", "conn-a", "a", [])];
	const { draw, close } = createOpenCodeProviders({
		quotas,
		clock: () => now,
		offset: 10800,
		historyCalls: calls,
	});
	expect(textValues(await draw())).not.toContain("Refresh");
	close();
	now += 2000;
	await draw();
	expect(calls.map((c) => c.days?.at(-1))).toEqual([
		midnight - 86400000,
		midnight,
	]);
	expect(calls[1].to).toBe(now);
	close();
	quotas[0] = openaiAccount("two", "conn-a", "b", []);
	await draw();
	expect(calls).toHaveLength(3);
});

it("does not retry or cache a truncated account scan", async () => {
	const calls: HistoryInput[] = [];
	const { draw, close } = createOpenCodeProviders({
		quotas: [openaiAccount("one", "conn-a", "a", [])],
		historyCalls: calls,
		history: ({ cursor }) => {
			const seq = (cursor?.seq ?? 0) + 1;
			return {
				ok: true,
				json: {
					output: {
						status: "ok",
						cursor: { row: 1, seq },
						sessions: [],
						accounts: Array.from({ length: 64 }, (_, i) => ({
							providerID: "openai",
							credentialID: `conn-${seq}-${i}`,
							day: 13,
							model: "gpt",
							cost: 1,
							input: 1,
						})),
					},
				},
			};
		},
	});
	const values = textValues(await draw());
	expect(values.join(" ")).not.toContain("Partial usage.");
	expect(values).not.toContain("Refresh");
	expect(calls).toHaveLength(65);
	close();
	await draw();
	expect(calls).toHaveLength(130);
});

it("retries a price RPC failure but accepts an empty catalog", async () => {
	let requests = 0;
	const { draw } = createOpenCodeProviders({
		quotas: [openaiAccount("one", "conn-aaaaaa", "a", [])],
		priceRpc: async () => {
			if (++requests === 1) throw Error("private");
			return { ok: true, json: { output: [] } };
		},
	});
	await draw();
	const failed = await draw();
	expect(textValues(failed)).toContain("Could not load model prices.");
	expect(textValues(failed).join(" ")).not.toContain("private");
	expect(requests).toBe(1);
	pressButton(failed, "Refresh");
	await draw();
	const recovered = textValues(await draw());
	expect(recovered).not.toContain("Refresh");
	expect(recovered).not.toContain("Could not load model prices.");
	expect(requests).toBe(2);
});

it("показывает сбросы любого провайдера, который их поддерживает, и сколько осталось до конца окна", async () => {
	const now = Date.UTC(2026, 11, 10, 12);
	const resetCalls: unknown[] = [];
	const dialogs: string[] = [];
	const confirmBodies: string[] = [];
	const { draw } = createOpenCodeProviders({
		now,
		confirm: true,
		resetCalls,
		dialogs,
		confirmBodies,
		quotas: [
			{
				providerID: "anthropic",
				account: "claude@example.com",
				connectionId: "claude",
				accountId: "org-1",
				resetSupported: true,
				rows: [quotaRow("5-hour limit", 100, now + 2.5 * 3_600_000)],
				resetCredits: {
					availableCount: 2,
					connectionId: "claude",
					accountId: "org-1",
					entries: [
						{
							id: "cedar_ember:fable",
							expiresAt: Date.UTC(2100, 0, 1),
							title: "Fable limit reset",
						},
						{ expiresAt: Date.UTC(2100, 0, 1), title: "Fable limit reset" },
					],
				},
			},
			{
				providerID: "anthropic",
				account: "second@example.com",
				connectionId: "claude-2",
				resetSupported: true,
				rows: [quotaRow("5-hour limit", 20, now + 3 * 86_400_000)],
				resetCredits: {
					availableCount: 1,
					connectionId: "claude-2",
					accountId: "",
					requiresLimit: true,
					entries: [{ expiresAt: 0 }],
				},
			},
			{
				providerID: "anthropic",
				account: "cooldown@example.com",
				connectionId: "claude-3",
				resetSupported: true,
				rows: [],
				resetCredits: {
					availableCount: 0,
					connectionId: "claude-3",
					accountId: "",
					availableAt: Date.UTC(2026, 11, 11),
					entries: [],
				},
			},
			{
				providerID: "cursor",
				account: "cursor",
				connectionId: "cursor",
				resetSupported: false,
				rows: [quotaRow("Cursor Models", 50, 0)],
			},
		],
	});
	const tree = await draw();
	const found = cards(tree);
	const [claude, waiting, , cursor] = found.map(textValues);
	expect(claude).toContain("26684d 12h · 2 available");
	expect(claude).toContain("Use reset");
	const notes = found.map(tooltipLines);
	expect(
		notes[0].some((v) => v.startsWith("Fable limit reset · Expires")),
	).toBe(true);
	expect(notes[0]).not.toContain(
		"Individual details are unavailable for some resets.",
	);
	expect(
		claude.some(
			(v) =>
				v.startsWith(`D${now + 2.5 * 3_600_000} `) &&
				v.endsWith(" · in 2h 30m"),
		),
	).toBe(true);
	expect(waiting).not.toContain("Use reset");
	expect(notes[1]).toContain("A reset can be used once a limit is reached.");
	expect(waiting.some((v) => v.endsWith(" · in 3d"))).toBe(true);
	expect(notes[2]).toContain(
		`Next reset available: D${Date.UTC(2026, 11, 11)} 00:00`,
	);
	expect(cursor).not.toContain("Rate Limit Resets");
	expect(cursor).toContain("Not started");
	let press: unknown;
	walk(found[0], (n) => {
		if (n.props.text === "Use reset") press = n.props.onPress;
	});
	await (press as () => Promise<void>)();
	expect(resetCalls).toEqual([
		{
			providerID: "anthropic",
			connectionId: "claude",
			accountId: "org-1",
			creditId: "cedar_ember:fable",
		},
	]);
	expect(dialogs).toEqual(["Apply Anthropic reset?", "Anthropic reset"]);
	// The dialog names the reset it spends: the card shows it only in the tooltip.
	expect(confirmBodies[0]).toMatch(
		/^Spend the nearest reset for .+\?\nFable limit reset · Expires D/,
	);
});

it("explains on hover only: no icon with a tooltip takes a press", async () => {
	const { draw } = createOpenCodeProviders({
		statsModels: grokStats,
		connected: [{ id: "cpeopleteam", name: "CpeopleTeam AI" }],
		quotas: [
			openaiAccount("one", "conn-a", "a", [quotaRow("Codex", 40, 0)], {
				availableCount: 1,
				connectionId: "conn-b",
				accountId: "b",
				entries: [],
			}),
			{ providerID: "grok-bot", account: "g", connectionId: "g", rows: [] },
		],
	});
	const triggers = (node: OpenCodeNode) => {
		const found: OpenCodeNode[] = [];
		walk(node, (current) => {
			if (current.type === "tooltip") found.push(current);
		});
		return found;
	};
	const providers = triggers(await draw());
	expect(providers).toHaveLength(3);
	pressButton(await draw(), "Models");
	const all = [...providers, ...triggers(await draw())];
	expect(all).toHaveLength(4);
	for (const tooltip of all) {
		expect(tooltip.props.open).toBeUndefined();
		// A screen reader gets the text from the icon itself.
		for (const line of tooltipLines(tooltip))
			expect(tooltip.children[0].props.label).toContain(
				line.replace(/\.$/, ""),
			);
		walk(tooltip, ({ type, props }) => {
			expect(type).not.toMatch(/button/i);
			expect(props.onPress).toBeUndefined();
		});
	}
});

it("a tooltip takes the look of its most serious note", () => {
	const node =
		(type: string) =>
		(props: Record<string, unknown> = {}, children: unknown[] = []) =>
			opencodeNode(type, props, children);
	const { noteLook, noteList } = views({
		col: node("col"),
		text: (value: string, props: Record<string, unknown> = {}) =>
			opencodeNode("text", props, [], value),
	}) as {
		noteLook: (notes: object[]) => object;
		noteList: (notes: object[]) => OpenCodeNode;
	};
	const info = { kind: "info", text: "Info" };
	const warning = { kind: "warning", text: "Warning" };
	const error = { kind: "error", text: "Error" };
	expect(noteLook([info])).toEqual({ icon: "info" });
	expect(noteLook([info, warning])).toEqual({
		icon: "warning",
		color: "status-warning",
	});
	expect(noteLook([warning, error, info])).toEqual({
		icon: "circle-x",
		color: "status-danger",
	});
	expect(noteList([info]).props.fill).toBeUndefined();
	expect(noteList([warning]).props.fill).toBe("status-warning-bg");
	const mixed = noteList([warning, error]);
	expect(mixed.props.fill).toBe("status-danger-bg");
	expect(textValues(mixed)).toEqual(["Warning", "Error"]);
});

it("has every text in both languages with the same placeholders", () => {
	const texts = (locale: string): Record<string, string> =>
		JSON.parse(
			readFileSync(`plugins/usage-insights/locales/${locale}.json`, "utf8"),
		);
	const shape = (strings: Record<string, string>) =>
		Object.fromEntries(
			Object.entries(strings).map(([key, value]) => [
				key,
				value.match(/{{\w+}}/g)?.sort() ?? [],
			]),
		);
	expect(shape(texts("ru"))).toEqual(shape(texts("en")));
});

function resetTone(card: OpenCodeNode) {
	const red: string[] = [];
	let dot = false;
	walk(card, (node) => {
		if (node.type === "text" && node.props.color === "#e54545")
			red.push(node.value ?? "");
		if (node.type === "box" && node.props.fill === "#e54545") dot = true;
	});
	return { red, dot };
}

it("показывает обратный отсчёт до первого несгоревшего сброса и подсвечивает близкий срок", async () => {
	const now = Date.UTC(2026, 11, 10, 12);
	const { draw } = createOpenCodeProviders({
		now,
		quotas: [
			openaiAccount("soon", "conn-soon", "acct-soon", [], {
				availableCount: 1,
				connectionId: "conn-soon",
				accountId: "acct-soon",
				entries: [
					{ id: "later", expiresAt: now + 3 * 86_400_000 },
					{ id: "soon", expiresAt: now + 34 * 3_600_000 },
				],
			}),
			openaiAccount("later", "conn-later", "acct-later", [], {
				availableCount: 2,
				connectionId: "conn-later",
				accountId: "acct-later",
				entries: [{ id: "far", expiresAt: now + 48 * 3_600_000 }],
			}),
			openaiAccount("unknown", "conn-unknown", "acct-unknown", [], {
				availableCount: 1,
				connectionId: "conn-unknown",
				accountId: "acct-unknown",
				entries: [{ id: "none", expiresAt: 0 }],
			}),
			openaiAccount("expired", "conn-expired", "acct-expired", [], {
				availableCount: 1,
				connectionId: "conn-expired",
				accountId: "acct-expired",
				entries: [{ id: "old", expiresAt: now - 1 }],
			}),
		],
	});
	const found = cards(await draw());
	expect(textValues(found[0])).toContain("· 1 available");
	expect(resetTone(found[0])).toEqual({ red: ["1d 10h"], dot: true });
	expect(textValues(found[1])).toContain("2d · 2 available");
	expect(resetTone(found[1])).toEqual({ red: [], dot: false });
	expect(textValues(found[2])).toContain("1 available");
	expect(
		textValues(found[2]).some((value) => / · \d+ available$/.test(value)),
	).toBe(false);
	expect(textValues(found[3])).toContain("1 available");
});

it("обновляет обратный отсчёт, пока открыта вкладка Providers, и снимает таймер при закрытии", async () => {
	let now = Date.UTC(2026, 11, 10, 12);
	const resetTimers: Array<() => void> = [];
	const { draw, close } = createOpenCodeProviders({
		clock: () => now,
		resetTimers,
		quotas: [
			openaiAccount("live", "conn-live", "acct-live", [], {
				availableCount: 1,
				connectionId: "conn-live",
				accountId: "acct-live",
				entries: [{ id: "credit", expiresAt: now + 34 * 3_600_000 }],
			}),
		],
	});
	expect(textValues(await draw())).toContain("1d 10h");
	expect(resetTimers).toHaveLength(1);
	now += 3_600_000;
	resetTimers.shift()?.();
	expect(textValues(await draw())).toContain("1d 9h");
	pressButton(await draw(), "Sessions");
	await draw();
	expect(resetTimers).toHaveLength(0);
	pressButton(await draw(), "Providers");
	await draw();
	expect(resetTimers).toHaveLength(1);
	close();
	expect(resetTimers).toHaveLength(0);
});
