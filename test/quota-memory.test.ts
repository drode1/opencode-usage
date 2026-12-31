import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	applyReset,
	loadSubscriptionQuotas,
	type QuotaMemory,
} from "../src/opencode-subscription-usage.js";

type Integration = Parameters<typeof loadSubscriptionQuotas>[0];
const MINUTE = 60_000;
const jwt = (claims: object) =>
	`x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
const tokens: Record<string, string> = {
	codex: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acc" } }),
	cursor: jwt({ sub: "auth0|user" }),
	claude: "claude-token",
	go: "go-token",
};
const providers = { openai: "codex", cursor: "cursor", anthropic: "claude" };
const connection = (id: string, method = "oauth") => ({
	id,
	label: id,
	type: "credential",
	method,
});

/** All providers answer until the test puts one host into `down`. */
function world() {
	const down = new Map<string, number | "network">();
	let used = 10;
	let hold: Promise<void> | undefined;
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input) => {
			const url = new URL(String(input));
			await hold;
			const failure = down.get(url.host);
			if (failure === "network") throw new TypeError("fetch failed");
			if (failure) return new Response(null, { status: failure });
			const reset = Date.now() + 10 * MINUTE;
			if (url.pathname.endsWith("/consume"))
				return Response.json({ code: "reset" });
			if (url.pathname.endsWith("rate-limit-reset-credits"))
				return Response.json({
					credits: [{ id: "credit", status: "available" }],
				});
			if (url.host === "chatgpt.com")
				return Response.json({
					rate_limit: {
						primary_window: { used_percent: used, reset_at: reset },
						secondary_window: { used_percent: used },
					},
				});
			if (url.host === "cursor.com")
				return Response.json({
					individualUsage: { plan: { autoPercentUsed: used } },
				});
			if (url.host === "api.anthropic.com")
				return Response.json({ five_hour: { utilization: used } });
			if (url.host === "opencode.ai")
				return Response.json({ usage: { weekly: { percent: used } } });
			return new Response(null, { status: 404 });
		});
	const integration = {
		list: async () => ({
			data: [
				...Object.entries(providers).map(([id, name]) => ({
					id,
					connections: [connection(name)],
				})),
				{ id: "opencode-go", connections: [connection("go", "key")] },
			],
		}),
		connection: {
			resolve: async ({ id }: { id: string }) =>
				id === "go"
					? { type: "key", key: tokens.go }
					: { type: "oauth", access: tokens[id], expires: Date.now() + MINUTE },
		},
	} as unknown as Integration;
	const memory: QuotaMemory = new Map();
	const signal = new AbortController().signal;
	const load = async (abort = signal) =>
		Object.fromEntries(
			(await loadSubscriptionQuotas(integration, abort, memory)).map(
				({ account, rows }) => [account, rows.map((row) => row.usedPercent)],
			),
		);
	return {
		down,
		fetcher,
		integration,
		memory,
		signal,
		load,
		spend: (value: number) => {
			used = value;
		},
		pause() {
			let release = () => {};
			hold = new Promise((resolve) => {
				release = resolve;
			});
			return () => release();
		},
	};
}

const all = (used: number) => ({
	codex: [used, used],
	cursor: [used],
	claude: [used],
	go: [used],
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 31) });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("asks the providers once for windows opened together or within a minute", async () => {
	const w = world();
	expect(await Promise.all([w.load(), w.load(), w.load()])).toEqual([
		all(10),
		all(10),
		all(10),
	]);
	const once = w.fetcher.mock.calls.length;
	w.spend(20);
	vi.advanceTimersByTime(MINUTE - 1);
	expect(await w.load()).toEqual(all(10));
	expect(w.fetcher).toHaveBeenCalledTimes(once);
	vi.advanceTimersByTime(1);
	expect(await w.load()).toEqual(all(20));
	expect(w.fetcher).toHaveBeenCalledTimes(2 * once);
});

it.each([429, 503, "network"] as const)(
	"keeps an account's last limits for 15 minutes while its provider fails (%s)",
	async (failure) => {
		const w = world();
		await w.load();
		for (const host of ["chatgpt.com", "cursor.com", "opencode.ai"])
			w.down.set(host, failure);
		w.spend(30);
		vi.advanceTimersByTime(5 * MINUTE);
		expect(await w.load()).toEqual({ ...all(10), claude: [30] });
		// The first Codex window has ended by now, so its old percentage is wrong.
		vi.advanceTimersByTime(6 * MINUTE);
		expect((await w.load()).codex).toEqual([10]);
		vi.advanceTimersByTime(4 * MINUTE);
		expect(await w.load()).toEqual({ claude: [30] });
		w.down.clear();
		expect(await w.load()).toEqual({ ...all(30) });
	},
);

it("drops the limits at once when the provider refuses the credential", async () => {
	const w = world();
	await w.load();
	for (const host of ["cursor.com", "api2.cursor.sh"]) w.down.set(host, 401);
	vi.advanceTimersByTime(MINUTE);
	const { cursor: _, ...rest } = all(10);
	expect(await w.load()).toEqual(rest);
});

it("keeps the other accounts when one credential cannot be read", async () => {
	const w = world();
	const { resolve } = w.integration.connection;
	vi.spyOn(w.integration.connection, "resolve").mockImplementation(
		async (target) => {
			if ("id" in target && target.id === "claude") throw Error("locked");
			return resolve(target);
		},
	);
	const { claude: _, ...rest } = all(10);
	expect(await w.load()).toEqual(rest);
});

it("finishes a shared read when the window that started it is closed", async () => {
	const w = world();
	const release = w.pause();
	const closed = new AbortController();
	const first = w.load(closed.signal);
	const second = w.load();
	await vi.waitFor(() => expect(w.fetcher).toHaveBeenCalled());
	closed.abort();
	release();
	await expect(first).rejects.toThrow();
	expect(await second).toEqual(all(10));
});

it("reads the limits again after a reset was spent", async () => {
	const w = world();
	await w.load();
	w.spend(0);
	expect(
		await applyReset(
			w.integration,
			{ connectionId: "codex", accountId: "acc", creditId: "credit" },
			w.signal,
			w.memory,
		),
	).toBe("applied");
	expect(await w.load()).toEqual({ ...all(10), codex: [0, 0] });
});

it("answers a partial request at once and again as each provider does", async () => {
	const w = world();
	const holds = new Map<string, () => void>();
	const answer = w.fetcher.getMockImplementation();
	w.fetcher.mockImplementation(async (input, init) => {
		const { host } = new URL(String(input));
		await new Promise<void>((resolve) => {
			const before = holds.get(host);
			holds.set(host, () => {
				before?.();
				resolve();
			});
		});
		return (answer as typeof fetch)(input, init);
	});
	const ask = async (waiting?: number) =>
		Object.fromEntries(
			(
				await loadSubscriptionQuotas(w.integration, w.signal, w.memory, {
					partial: true,
					...(waiting === undefined ? {} : { waiting }),
				})
			).map(({ account, rows, pending }) => [
				account,
				pending ? "pending" : rows.map((row) => row.usedPercent),
			]),
		);
	expect(await ask()).toEqual({
		codex: "pending",
		cursor: "pending",
		claude: "pending",
		go: "pending",
	});
	const next = ask(4);
	await vi.waitFor(() => expect(holds.has("opencode.ai")).toBe(true));
	holds.get("opencode.ai")?.();
	expect(await next).toEqual({
		codex: "pending",
		cursor: "pending",
		claude: "pending",
		go: [10],
	});
	// A provider that failed counts as answered: the window must not wait for it
	// again, and nobody is asked twice.
	w.down.set("cursor.com", "network");
	w.down.set("api2.cursor.sh", "network");
	const failing = ask(3);
	holds.get("cursor.com")?.();
	await vi.waitFor(() => expect(holds.has("api2.cursor.sh")).toBe(true));
	holds.get("api2.cursor.sh")?.();
	expect(await failing).toEqual({
		codex: "pending",
		claude: "pending",
		go: [10],
	});
	const asked = w.fetcher.mock.calls.length;
	const last = ask(1);
	holds.get("chatgpt.com")?.();
	holds.get("api.anthropic.com")?.();
	await vi.waitFor(() =>
		expect(w.fetcher.mock.calls.length).toBeGreaterThan(asked),
	);
	holds.get("api.anthropic.com")?.();
	expect(await last).toEqual({ codex: [10, 10], claude: [10], go: [10] });
	const hosts = w.fetcher.mock.calls.map(
		([input]) => new URL(String(input)).host,
	);
	expect(hosts.filter((host) => host === "cursor.com")).toHaveLength(1);
});
