import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import { activityRanges, calendar, localDay } from "./activity";
import { modelTable } from "./models";
import { loadView, type Saved, type SavedViews, storeView } from "./saved";
import { modelTotals } from "./stats";
import type {
	Account,
	AccountRow,
	DaySteps,
	HistoryCursor,
	Integration,
	Limits,
	ModelPrice,
	Provider,
	QuotaRow,
	ResetCredits,
	ResetEntry,
	SessionRow,
	Stats,
	StatsModel,
	Tokens,
	Tr,
} from "./types";
import {
	cardRows,
	compactTokens,
	firstResetExpiry,
	info,
	loadingBar,
	localizedViews,
	messageLine,
	money,
	type Note,
	nearestCredit,
	noteList,
	noteLook,
	providerIcon,
	sparkline,
	usageCard,
	usageRow,
} from "./view";

type Child = UiNode | null | undefined | false;
type Tab = "Providers" | "Models" | "Sessions" | "Activity";
type Period = "today" | "7d" | "30d" | "month";
type ModelPeriod = "Today" | "Yesterday" | "Week" | "Month";

const tabs: { name: Tab; icon: string }[] = [
	{ name: "Providers", icon: "tab-providers" },
	{ name: "Models", icon: "tab-models" },
	{ name: "Sessions", icon: "tab-sessions" },
	{ name: "Activity", icon: "tab-activity" },
];
const periods: { value: Period; label: string }[] = [
	{ value: "today", label: "Today" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "30d", label: "Last 30 days" },
	{ value: "month", label: "This month" },
];
const modelPeriods: ModelPeriod[] = ["Today", "Yesterday", "Week", "Month"];
// Days with their own column in Usage Trend; the last one is today.
const TREND_DAYS = 14;
// Opening the window again after this time reads the numbers up to now.
const FRESH_MS = 60000;
// Finished days change only when a chat is deleted or imported.
const PAST_DAYS_MS = 600000;
const KEPT_READS = 100;
// Grok Bot reports no tokens or cost, so its usage cards count replies instead.
const GROK = "grok-bot";

// One scan per window. OpenCode returns both text and json even for an async
// request, so only this compact RPC may supply history to the window.
const SESSION_PAGE = 50;
const PARTIAL = "Partial usage. Some history is unavailable.";
const UNAVAILABLE = "History unavailable. Check the server plugin.";
const LOADING = "Loading session usage…";

type HistoryRow = SessionRow | AccountRow;

interface HistoryInput {
	sessionID: string;
	from: number;
	to: number;
	days?: number[];
	sessionRows?: number;
	accountRows?: number;
}

/** One scan of the history: project sessions, or accounts per day when `input.days` is set. */
interface Scan {
	key: string;
	pending: boolean;
	totals: Map<string, HistoryRow>;
	scope: ServerRequestOptions;
	input: HistoryInput;
	rows: HistoryRow[];
	offset: number;
	status: string;
	partial: boolean;
	generation: number;
	now: () => number;
	at?: number;
	complete?: boolean;
	settled?: boolean;
	stale?: boolean;
	outdated?: boolean;
	legacy?: boolean;
	retryAt?: number;
}

/** A finished scan, kept for the next time its period is chosen. */
type Finished = Pick<Scan, "rows" | "status" | "at" | "generation">;

const isSession = (row: HistoryRow): row is SessionRow => "id" in row;

const sum = (a: number | undefined, b: number | undefined) =>
	b === undefined ? a : (a ?? 0) + b;

/** Adds a later page's row to the same session or the same account, model and day. */
function addRow(total: HistoryRow, row: HistoryRow) {
	total.cost = sum(total.cost, row.cost);
	if (isSession(total) && isSession(row)) {
		total.tokens = sum(total.tokens, row.tokens);
		total.cached = sum(total.cached, row.cached);
		total.updated = Math.max(row.updated, total.updated);
	} else if (!isSession(total) && !isSession(row)) {
		total.input = sum(total.input, row.input);
		total.output = sum(total.output, row.output);
		total.read = sum(total.read, row.read);
		total.write = sum(total.write, row.write);
	}
}

const rowKey = (row: HistoryRow) =>
	isSession(row)
		? row.id
		: JSON.stringify([
				row.providerID,
				row.credentialID,
				row.estimate,
				row.model,
				row.day,
				row.cost === undefined ? null : row.cost > 0,
			]);

async function loadHistory(
	server: ServerService,
	entry: Scan,
	active: () => boolean,
	redraw: () => void,
) {
	const { scope, input } = entry;
	let cursor: HistoryCursor | undefined;
	let received = false;
	let finished = false;
	// Rows of the previous scan stay on screen until this one ends.
	const held = entry.stale
		? { rows: entry.rows, status: entry.status, complete: entry.complete }
		: null;
	const totals = entry.totals;
	const limit = input.days ? 4096 : 25000;
	let lastDraw = 0;
	try {
		for (let page = 0; page < 10000; page++) {
			if (!active()) return;
			const response = await server.RpcAsync(
				"my-usage-history",
				"page",
				cursor ? { ...input, cursor } : input,
				scope,
			);
			if (!active()) return;
			entry.legacy =
				!received &&
				!response.ok &&
				[400, 404].includes(response.status) &&
				response.json?.type === "rpc.unavailable";
			const data = response.json?.output ?? response.json;
			const rows: HistoryRow[] | undefined = input.days
				? data?.accounts
				: data?.sessions;
			if (
				!response.ok ||
				!["ok", "partial"].includes(data?.status) ||
				!Array.isArray(rows) ||
				rows.length > (input.sessionRows ?? input.accountRows ?? 64)
			)
				throw Error();
			entry.partial ||= data.status === "partial";
			for (const row of rows) {
				const key = rowKey(row);
				const total = totals.get(key);
				if (total) addRow(total, row);
				else if (totals.size >= limit) {
					entry.status = PARTIAL;
					return;
				} else totals.set(key, { ...row });
			}
			received = true;
			const next: HistoryCursor | undefined = data.cursor;
			if (!next) {
				finished = true;
				entry.complete = true;
				entry.status = entry.partial ? PARTIAL : "";
				return;
			}
			if (
				!Number.isSafeInteger(next.row) ||
				!Number.isSafeInteger(next.seq) ||
				(cursor &&
					(next.row > cursor.row ||
						(next.row === cursor.row && next.seq <= cursor.seq)))
			)
				throw Error();
			cursor = next;
			const now = entry.now();
			if (!entry.stale && now - lastDraw >= 500) {
				lastDraw = now;
				entry.rows = [...totals.values()];
				entry.status = "Loading partial usage…";
				redraw();
			}
		}
		entry.status = PARTIAL;
	} catch {
		if (held) entry.status = held.status;
		else entry.status = received ? PARTIAL : UNAVAILABLE;
		entry.retryAt = entry.now() + 15000;
	} finally {
		if (active()) {
			entry.settled = true;
			if (held && entry.retryAt) {
				entry.rows = held.rows;
				entry.outdated = true;
			} else {
				entry.complete = finished;
				entry.at = input.to;
				entry.rows = [...totals.values()];
				if (!input.days)
					entry.rows = entry.rows
						.filter(isSession)
						.sort((a, b) => b.updated - a.updated);
			}
			entry.stale = false;
			totals.clear();
			redraw();
		}
	}
}

const EMPTY_TOKENS: Tokens = {
	input: 0,
	output: 0,
	reasoning: 0,
	cache: { read: 0, write: 0 },
};

function tokenCount(t: Tokens) {
	return t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
}

// The Cursor provider pauses before it tries an overloaded Cursor again; without
// this the chat only looks stuck. Every location sends the event, so show it once.
export function watchCursorRetries(
	ctx: WindowContext,
	server: ServerService,
	tr: Tr,
) {
	const shown = new Map<string, number>();
	server
		.OnEvent("rpc.cursor.usage.retry", { server: "local" })
		.Connect((event) => {
			const seconds = event?.data?.seconds;
			if (!(seconds > 0)) return;
			const key = event.data.sessionID ?? "";
			const now = Date.now();
			if (now - (shown.get(key) ?? 0) < 2000) return;
			shown.set(key, now);
			ctx.GetService("Toast").Show({
				title: tr("Cursor is busy, retrying in {{seconds}} s", { seconds }),
				duration: seconds,
			});
		});
}

/** Tokens and cost of one provider or connection. Unpriced models keep their tokens apart. */
interface Usage {
	tokens: number;
	cost: number;
	priced: boolean;
	steps: number;
	unpriced: Map<
		string,
		{ input: number; output: number; read: number; write: number }
	>;
}
type UsageMap = Map<string, Usage>;

interface Subscriptions {
	key: string;
	owner: string;
	directory: string;
	at: number;
	/** When `rows` were read. */
	loadedAt: number;
	rows?: Account[];
	/** Some rows are from the previous read. */
	stale: boolean;
	error: string;
	permissionDenied?: boolean;
	revision: number;
}

/** A server read, or its last answer while the next one loads. */
interface Read<T> {
	status: ResourceStatus;
	json?: T;
	stale?: boolean;
}

interface Kept {
	at: number;
	json: unknown;
}

const accountId = (account: Account) =>
	JSON.stringify([account.providerID, account.connectionId, account.account]);

export default plugin.defineWindow((ctx) => {
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const sessions = ctx.GetService("Sessions");
	const composer = ctx.GetService("Composer");
	const system = ctx.GetService("System");
	const i18n = ctx.GetService("I18n");
	const tr: Tr = (key, args) => i18n.T(key, args);
	watchCursorRetries(ctx, server, tr);
	const { calendarView, duration, quotaBar } = localizedViews(tr);
	function localTimestamp(at: number) {
		const minutes = Math.floor(at / 60000 + system.UtcOffset(at) / 60);
		const dayMinute = ((minutes % 1440) + 1440) % 1440;
		const hh = String(Math.floor(dayMinute / 60)).padStart(2, "0");
		const mm = String(dayMinute % 60).padStart(2, "0");
		return `${i18n.Date(at, "monthDayYear")} ${hh}:${mm}`;
	}
	const sessionTabs = ctx.GetService("Tabs");
	const layout = ctx.GetService("Layout");
	const models = ctx.GetService("Models");
	const views = ctx.GetService("Store").Value<SavedViews>("last-view", {});
	const changed = ctx.CreateSignal();
	let selected: Record<string, Tab> = {};
	const selectedDays: Record<string, string> = {};
	let revision = 0;
	// Bumped by Refresh: history scanned before it is reloaded even if recent.
	let generation = 0;
	let period: Period = "7d";
	let modelPeriod: ModelPeriod = "Today";
	// The revision that last read the finished days, and when.
	let pastRevision = 0;
	let pastAt = 0;
	let subscriptions: Subscriptions | undefined;
	let accountKey = "";
	let resetPending = false;
	let openNotes = "";
	let resetTimer: number | undefined;
	function armResetCountdown(needed: boolean) {
		if (resetTimer) {
			clearTimeout(resetTimer);
			resetTimer = undefined;
		}
		if (!needed) return;
		resetTimer = setTimeout(() => {
			resetTimer = undefined;
			changed.Fire();
		}, 30000);
	}
	function quotas(owner: string, directory: string, now: number) {
		const key = JSON.stringify([owner, directory, revision]);
		if (
			subscriptions?.key === key &&
			now - subscriptions.at < (subscriptions.error ? 30000 : 300000)
		)
			return subscriptions;
		// Accounts belong to the server, so another folder shows them at once too.
		const previous =
			subscriptions?.owner === owner ? subscriptions.rows : undefined;
		const loadedAt = subscriptions?.loadedAt ?? now;
		const entry: Subscriptions = {
			key,
			owner,
			directory,
			at: now,
			loadedAt: previous ? loadedAt : now,
			rows: previous,
			stale: !!previous,
			error: "",
			revision,
		};
		subscriptions = entry;
		// A cold server answers rpc.unavailable until the location's plugins have started, up to about 12 s.
		let coldRetries = 15;
		// Accounts whose provider has not answered yet.
		let waiting: number | undefined;
		function load(retry: boolean) {
			if (subscriptions !== entry || revision !== entry.revision) return;
			let request: Promise<ServerResponse>;
			const input = { partial: true, ...(waiting ? { waiting } : {}) };
			try {
				request = retry
					? server.RequestAsync(
							"POST",
							`/api/rpc/my-usage-subscriptions/quotas?location%5Bdirectory%5D=${server.EncodeUri(directory)}`,
							{ input },
							{ server: owner },
						)
					: server.RpcAsync("my-usage-subscriptions", "quotas", input, {
							server: owner,
							directory,
						});
			} catch (error) {
				// Transport errors may contain credentials. Only show safe diagnostics.
				finish(null, retry, error);
				return;
			}
			request.then(
				(response) => finish(response, retry),
				(error) => finish(null, retry, error),
			);
		}
		function finish(
			response: ServerResponse | null,
			retry: boolean,
			error?: unknown,
		) {
			if (subscriptions !== entry) return;
			const rows: Account[] | undefined =
				response?.json?.output ?? response?.json;
			if (
				String(error ?? response?.error).includes(
					'required capability "server-write"',
				)
			) {
				entry.permissionDenied = true;
				entry.error = tr("My usage requires server-write permission");
			} else if (response?.ok && Array.isArray(rows)) {
				const left = rows.filter((account) => account.pending).length;
				// Until a provider answers, its card keeps the earlier limits.
				entry.rows = rows.map((account) => {
					const earlier =
						account.pending &&
						previous?.find((old) => accountId(old) === accountId(account));
					return earlier ? { ...earlier, pending: true } : account;
				});
				entry.stale = entry.rows.some(
					(account) => account.pending && account.rows.length,
				);
				if (left && left < (waiting ?? Number.POSITIVE_INFINITY)) {
					waiting = left;
					entry.at = system.Now();
					changed.Fire();
					load(retry);
					return;
				}
				const next = JSON.stringify(
					rows.map((a) => [
						a.providerID,
						a.connectionId,
						a.accountId,
						a.account,
					]),
				);
				// Another account: read the history again behind the shown numbers.
				if (accountKey && next !== accountKey) {
					generation++;
					snapshot = 0;
				}
				accountKey = next;
				entry.rows = rows.filter((account) => !account.pending);
				entry.stale = false;
				entry.loadedAt = system.Now();
			} else if (
				response?.json?.type === "rpc.unavailable" &&
				coldRetries > 0
			) {
				coldRetries--;
				setTimeout(() => load(retry), 1000);
				return;
			} else if (!retry && ![401, 403, 429].includes(response?.status ?? 0)) {
				setTimeout(() => load(true), 1000);
				return;
			} else {
				entry.rows = entry.rows?.flatMap(({ pending, ...account }) =>
					pending && !account.rows.length ? [] : [account],
				);
				entry.stale = !!entry.rows?.length;
				const type = response?.json?.type;
				entry.error = response?.ok
					? tr("Invalid quota response")
					: response?.status
						? `HTTP ${response.status}${typeof type === "string" && /^rpc\.[a-z_]{1,40}$/.test(type) ? ` (${type})` : ""}`
						: response?.error?.endsWith("is not connected") ||
								response?.error === "This window has no server"
							? tr("Server disconnected")
							: tr("No server response");
			}
			entry.at = system.Now();
			changed.Fire();
		}
		load(false);
		return entry;
	}
	// models.dev list prices for models whose provider reports no price.
	// `null` marks a model the catalog does not know for this snapshot.
	const listPrices = new Map<string, ModelPrice | null>();
	// Models already asked for in the current snapshot.
	const askedPrices = new Set<string>();
	let listPriceRequest: Promise<void> | null = null;
	let priceFailed = false;
	function requestListPrices(
		owner: string | undefined,
		directory: string,
		models: string[],
	) {
		if (listPriceRequest || !owner || !models.length) return;
		const request = Promise.resolve()
			.then(() =>
				server.RpcAsync(
					"my-usage-subscriptions",
					"prices",
					{ models },
					{ server: owner, directory },
				),
			)
			.then((response) => {
				const rows: ModelPrice[] = response.json?.output ?? response.json;
				if (!response.ok || !Array.isArray(rows)) throw Error();
				return rows;
			})
			.catch(() => {
				if (listPriceRequest === request) priceFailed = true;
				return [] as ModelPrice[];
			})
			.then((rows) => {
				if (listPriceRequest !== request) return;
				for (const model of models) {
					askedPrices.add(model);
					if (!listPrices.has(model) || !priceFailed)
						listPrices.set(model, null);
				}
				for (const row of rows) listPrices.set(row.model, row);
				listPriceRequest = null;
				changed.Fire();
			});
		listPriceRequest = request;
	}
	const periodOf = (value?: string) =>
		periods.find((option) => option.value === value)?.value;
	const count = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	let shownServer: string | undefined;
	let snapshotKey = "";
	let scan: Scan | undefined;
	// Retain only finished aggregates, never RPC pages or a failed continuation.
	// An older snapshot is shown while it reloads.
	const cached = new Map<string, Finished>();
	// Last answers of the server reads, shown while their next version loads.
	const kept = new Map<string, Kept>();
	let largeSessions: (Finished & { key: string }) | undefined;
	// RpcAsync cannot be interrupted. Drop retained rows immediately and keep
	// only the latest selection while a previous request is settling.
	let running = false;
	function cancelHistory() {
		if (!scan) return;
		const value = {
			rows: scan.rows,
			status: scan.status,
			at: scan.at,
			generation: scan.generation,
		};
		if (scan.complete && scan.rows.length > 4096) {
			largeSessions = { key: scan.key, ...value };
		} else if (scan.complete) {
			cached.set(scan.key, value);
			let size = 0;
			for (const value of cached.values()) size += value.rows.length;
			for (const [oldest, { rows }] of cached) {
				if (cached.size <= 4 && size <= 4096) break;
				size -= rows.length;
				cached.delete(oldest);
			}
		}
		scan.totals.clear();
		scan.rows = [];
		scan = undefined;
	}
	async function drain() {
		if (running) return;
		running = true;
		try {
			while (scan?.pending) {
				const entry = scan;
				entry.pending = false;
				await loadHistory(
					server,
					entry,
					() => scan === entry,
					() => changed.Fire(),
				);
			}
		} finally {
			running = false;
		}
	}
	function history(
		owner: string,
		directory: string,
		session: Session,
		from: number,
		days?: number[],
	) {
		// Accounts are counted over all projects, so every chat shares one scan.
		const key = JSON.stringify(
			days
				? [owner, from, days]
				: [owner, directory, session.id, session.projectId, from],
		);
		if (
			scan?.key === key &&
			scan.input.to === snapshot &&
			(!scan.retryAt || system.Now() < scan.retryAt)
		)
			return scan;
		cancelHistory();
		const entry: Scan = {
			key,
			pending: true,
			totals: new Map(),
			scope: { server: owner, directory, timeout: 15 },
			input: {
				sessionID: session.id,
				from,
				to: snapshot,
				...(days ? { days, accountRows: 160 } : { sessionRows: 160 }),
			},
			rows: [],
			offset: 0,
			status: LOADING,
			partial: false,
			generation,
			now: () => system.Now(),
		};
		scan = entry;
		// Evict the large list before starting another session period.
		const hit = largeSessions?.key === key ? largeSessions : cached.get(key);
		if (!days) largeSessions = undefined;
		if (hit) {
			cached.delete(key);
			const fresh = hit.at === snapshot && hit.generation === generation;
			Object.assign(entry, {
				rows: hit.rows,
				status: hit.status,
				at: hit.at,
				complete: true,
				settled: fresh,
				pending: !fresh,
				stale: !fresh,
			});
		}
		if (entry.pending) drain();
		return entry;
	}

	/** Another server: drop everything and show what it had last. */
	function switchServer(owner: string | undefined) {
		cancelHistory();
		cached.clear();
		kept.clear();
		largeSessions = undefined;
		listPrices.clear();
		askedPrices.clear();
		listPriceRequest = null;
		priceFailed = false;
		subscriptions = undefined;
		accountKey = "";
		savedKey = "";
		const view = owner && loadView(views.Get(), owner);
		if (!owner || !view) return;
		for (const { slot, at, json } of view.reads) kept.set(slot, { at, json });
		for (const price of view.prices) listPrices.set(price.model, price);
		if (view.history)
			cached.set(view.history.key, { ...view.history, generation: -1 });
		subscriptions = {
			key: "",
			owner,
			directory: "",
			at: 0,
			loadedAt: view.accountsAt,
			rows: view.accounts,
			stale: true,
			error: "",
			revision: -1,
		};
	}
	let savedKey = "";
	/** Keeps a finished Providers tab for the next start of the app. */
	function save(owner: string, now: number, slots: Set<string>) {
		const key = `${revision}:${snapshot}`;
		if (savedKey === key) return;
		savedKey = key;
		const history: Saved["history"] =
			scan?.complete && scan.input.days && scan.at
				? {
						key: scan.key,
						rows: scan.rows.flatMap((row) => (isSession(row) ? [] : [row])),
						status: scan.status,
						at: scan.at,
					}
				: undefined;
		const view = {
			at: now,
			accounts: subscriptions?.rows ?? [],
			accountsAt: subscriptions?.loadedAt ?? now,
			reads: [...slots].flatMap((slot) => {
				const read = kept.get(slot);
				return read ? [{ slot, ...read }] : [];
			}),
			history,
			prices: [...listPrices.values()].flatMap((price) => price ?? []),
		};
		// Not inside the render that found everything loaded.
		Promise.resolve().then(() =>
			views.Set(storeView(views.Get(), owner, view)),
		);
	}
	let snapshot = 0;
	let rangeKey = "";
	let ranges: ReturnType<typeof activityRanges> = [];
	ctx.BindHotState(
		() => selected,
		(state) => {
			selected = state ?? {};
		},
	);

	function render(
		view: View,
		directory: string,
		session: Session | null,
		width = 0,
	) {
		const owner = session?.serverId ?? servers.Current() ?? undefined;
		const key = JSON.stringify([owner, directory]);
		const tab = selected[key] ?? "Providers";
		const now = system.Now();
		let resetTick = false;
		const today = localDay(now, system.UtcOffset(now));
		if (owner !== shownServer) {
			switchServer(owner);
			shownServer = owner;
			snapshotKey = "";
		}
		const stamp = JSON.stringify([today, system.UtcOffset(now)]);
		if (stamp !== snapshotKey || now < snapshot || now - snapshot >= 300000) {
			cancelHistory();
			snapshot = now;
			askedPrices.clear();
			priceFailed = false;
			snapshotKey = stamp;
		}
		let updating = false;
		let outdated = false;
		// When the oldest of the earlier numbers on screen was read.
		let shownAt = now;
		function earlier(at: number | undefined, failed: boolean) {
			if (failed) outdated = true;
			else updating = true;
			if (at) shownAt = Math.min(shownAt, at);
		}
		const slots = new Set<string>();
		function read<T>(path: string, version = revision): Read<T> {
			const res = server.Resource<T>(path, version, { server: owner });
			const slot = path.replace(`to=${snapshot}&`, "to=now&");
			slots.add(slot);
			const last = kept.get(slot);
			if (res.status === "ready") {
				if (last?.json !== res.json) {
					kept.delete(slot);
					kept.set(slot, { at: now, json: res.json });
					const oldest = kept.keys().next().value;
					if (kept.size > KEPT_READS && oldest !== undefined)
						kept.delete(oldest);
				}
				return res;
			}
			if (!last) return res;
			earlier(last.at, res.status === "error");
			return { status: "ready", json: last.json as T, stale: true };
		}
		function resource<T>(path: string) {
			return owner && directory ? read<T>(path) : null;
		}
		const jump =
			period === "month"
				? Number(calendar(today, []).at(-1)?.date.slice(-2)) - 1
				: period === "30d"
					? 29
					: period === "7d"
						? 6
						: 0;
		function midnightAt(delta: number) {
			const midnight = (today - delta) * 86400000;
			const guess = midnight - system.UtcOffset(midnight) * 1000;
			return midnight - system.UtcOffset(guess) * 1000;
		}
		const from = midnightAt(jump);
		const offset = system.UtcOffset(snapshot);
		const zoneMinutes = Math.abs(offset) / 60;
		const zone =
			offset === 0
				? "UTC"
				: `${offset < 0 ? "-" : "+"}${String(Math.floor(zoneMinutes / 60)).padStart(2, "0")}:${String(zoneMinutes % 60).padStart(2, "0")}`;
		/** Every model's usage in a range, or nothing until it is known. */
		function modelStats(from: number, to: number) {
			if (!owner) return null;
			pastAt ||= now;
			const resource = read<Stats>(
				`/api/experimental/session/stats?from=${from}&to=${to}&timezone=${server.EncodeUri(zone)}&tools=none`,
				to === snapshot ? revision : pastRevision,
			);
			if (resource.status === "error") failed = true;
			if (resource.status === "loading") pending = true;
			const models = resource.json?.data?.models;
			return resource.status === "ready" && Array.isArray(models)
				? models
				: null;
		}
		/** Usage of one day of the trend; the last index is today. */
		const dayStats = (index: number) =>
			index === TREND_DAYS - 1
				? modelStats(midnightAt(0), snapshot)
				: modelStats(
						midnightAt(TREND_DAYS - 1 - index),
						midnightAt(TREND_DAYS - 2 - index),
					);
		/** The rest of the last 30 days, before the trend. */
		const olderStats = () =>
			modelStats(midnightAt(29), midnightAt(TREND_DAYS - 1));
		const project = session?.projectId;
		if (!owner || !directory || !session || tab === "Activity") cancelHistory();
		const nodes: Child[] = [];
		const line = (text: string) => nodes.push(<text>{text}</text>);
		let failed = false;
		let pending = false;
		const failure = (text: string) => {
			failed = true;
			nodes.push(messageLine("error", tr(text)));
		};
		const loading = (text: string) => {
			pending = true;
			nodes.push(loadingBar(text));
		};
		// The tooltip shows on hover; a press, by mouse or key, keeps it open.
		const notesIcon = (key: string, label: string, notes: Note[]) => (
			<tooltip
				key={`notes:${key}`}
				side="top"
				align="start"
				open={openNotes === key}
			>
				<iconButton
					{...noteLook(notes)}
					size="small"
					label={[label, ...notes.map((note) => note.text)]
						.map((text) => text.replace(/\.$/, ""))
						.join(". ")}
					pressed={openNotes === key}
					onPress={view.Handler(() => {
						openNotes = openNotes === key ? "" : key;
						changed.Fire();
					})}
				/>
				{noteList(notes)}
			</tooltip>
		);
		const button = (text: string, fn: () => void) => (
			<button text={text} variant="neutral" onPress={view.Handler(fn)} />
		);
		nodes.push(
			<row gap={2} pad={2} fill="surface-2" radius={8} align="center" wrap>
				{tabs.map(({ name, icon }) => (
					<button
						text={tr(name)}
						icon={icon}
						size="small"
						variant={name === tab ? "contrast" : "ghost"}
						onPress={view.Handler(() => {
							if (tab !== name) cancelHistory();
							selected[key] = name;
							openNotes = "";
							changed.Fire();
						})}
					/>
				))}
			</row>,
		);
		if (tab === "Providers") {
			const providerCards: UiNode[] = [];
			const limitsPath = `/api/experimental/usage/limits?location%5Bdirectory%5D=${server.EncodeUri(directory)}`;
			const limitsResource = resource<{ data?: Limits | null } & Limits>(
				limitsPath,
			);
			const limits: Limits | undefined =
				limitsResource?.json?.data ?? limitsResource?.json;
			const subs = owner && directory ? quotas(owner, directory, now) : null;
			if (subs?.stale) earlier(subs.loadedAt, !!subs.error);
			function priceFor(model: string) {
				if (
					!askedPrices.has(model) &&
					model.length <= 257 &&
					missingPrices.size < 64 &&
					askedPrices.size < 4096
				)
					missingPrices.add(model);
				return listPrices.get(model);
			}
			const missingPrices = new Set<string>();
			// Reported costs add up at once. Unreported ones keep tokens per model
			// and are priced at render, so a price that loads later still applies.
			function addStats(map: UsageMap, id: string, row: StatsModel) {
				const entry = addUsage(
					map,
					id,
					row.tokens,
					row.cost,
					`${row.model.providerID}/${row.model.id}`,
				);
				entry.steps += row.steps ?? 0;
			}
			function addUsage(
				map: UsageMap,
				id: string,
				tokens = EMPTY_TOKENS,
				cost: number | undefined,
				model: string,
			) {
				const entry: Usage = map.get(id) ?? {
					tokens: 0,
					cost: 0,
					priced: false,
					steps: 0,
					unpriced: new Map(),
				};
				entry.tokens += tokenCount(tokens);
				if (cost !== undefined && cost > 0) {
					entry.cost += cost;
					entry.priced = true;
				} else if (cost === 0) {
					const sum = entry.unpriced.get(model) ?? {
						input: 0,
						output: 0,
						read: 0,
						write: 0,
					};
					sum.input += tokens.input;
					sum.output += tokens.output + tokens.reasoning;
					sum.read += tokens.cache.read;
					sum.write += tokens.cache.write;
					entry.unpriced.set(model, sum);
				}
				map.set(id, entry);
				return entry;
			}
			function entryCost(entry: Usage) {
				let cost = entry.cost;
				let priced = entry.priced;
				for (const [model, sum] of entry.unpriced) {
					const price = priceFor(model);
					if (!price) continue;
					cost +=
						(sum.input * price.input +
							sum.output * price.output +
							sum.read * (price.cacheRead ?? 0) +
							sum.write * (price.cacheWrite ?? 0)) /
						1e6;
					priced = true;
				}
				return { cost, priced };
			}
			function providerStats(rows: StatsModel[] | null) {
				if (!rows) return null;
				const map: UsageMap = new Map();
				for (const row of rows) {
					const id = row.model?.providerID;
					if (id) addStats(map, id, row);
				}
				return map;
			}
			// Today first: the server answers one request after another.
			const daily = Array.from({ length: TREND_DAYS }, (_, index) =>
				dayStats(TREND_DAYS - 1 - index),
			).reverse();
			const older = olderStats();
			const trend = daily.map(providerStats);
			const complete = older && daily.every((rows) => rows !== null);
			const month = providerStats(
				complete ? [...older, ...daily.flatMap((rows) => rows ?? [])] : null,
			);
			function weakText(text: string) {
				return (
					<text size={12} color="text-weak">
						{tr(text)}
					</text>
				);
			}
			// Replies are model steps in OpenCode chats, for all accounts together.
			function replyRows() {
				const steps = (map: UsageMap | null) => map?.get(GROK)?.steps ?? 0;
				const replies = (map?: UsageMap | null) =>
					map ? tr("Replies: {{n}}", { n: count(steps(map)) }) : "—";
				return [
					usageRow(tr("Today"), replies(trend[13])),
					usageRow(tr("Yesterday"), replies(trend[12])),
					usageRow(
						tr("Usage Trend"),
						trend.every(Boolean) ? sparkline(trend.map(steps)) : "—",
					),
					usageRow(tr("Last 30 Days"), replies(month)),
				];
			}
			function credentialStats(
				owner: string,
				session: Session,
				accounts: Account[],
			) {
				const days = Array.from({ length: TREND_DAYS }, (_, i) =>
					midnightAt(TREND_DAYS - 1 - i),
				);
				const entry = history(owner, directory, session, midnightAt(29), days);
				if (entry.retryAt && !entry.legacy) failed = true;
				if (entry.stale || entry.outdated) earlier(entry.at, !!entry.outdated);
				const month: UsageMap = new Map();
				const daily = days.map((): UsageMap => new Map());
				for (const row of entry.rows) {
					if (isSession(row)) continue;
					const model = `${row.providerID}/${row.model}`;
					const split = row.estimate;
					const matched =
						split &&
						[split.first, split.second].every((target) =>
							accounts.some(
								(a) =>
									a.providerID === row.providerID && a.connectionId === target,
							),
						);
					// Only legacy servers send a single unallocated row with a rule.
					const allocations: [string, number][] =
						matched && !row.credentialID
							? [
									[split.first, split.percent],
									[split.second, 100 - split.percent],
								]
							: [[split && !matched ? "" : row.credentialID, 100]];
					for (const [connection, percent] of allocations) {
						const id = JSON.stringify([row.providerID, connection]);
						const scale = (v?: number) =>
							percent === 100 ? (v ?? 0) : ((v ?? 0) * percent) / 100;
						const t = {
							input: scale(row.input),
							output: scale(row.output),
							reasoning: 0,
							cache: { read: scale(row.read), write: scale(row.write) },
						};
						const cost = row.cost === undefined ? undefined : scale(row.cost);
						addUsage(month, id, t, cost, model);
						const day = daily[row.day];
						if (day) addUsage(day, id, t, cost, model);
					}
				}
				return {
					days: daily,
					month,
					status: entry.status,
					complete: entry.complete,
				};
			}
			const scope = `?location%5Bdirectory%5D=${server.EncodeUri(directory)}`;
			const integrations = resource<{ data?: Integration[] }>(
				`/api/integration${scope}`,
			);
			// Older quota RPCs return only the connection label. Resolve it only
			// when the integration exposes exactly one matching credential.
			const known = (subs?.rows ?? []).filter(
				(account) =>
					// One OpenCode key may give a Go card, a Console card or none.
					!account.pending ||
					account.rows.length ||
					!["opencode", "opencode-go"].includes(account.providerID),
			);
			if (subs?.rows?.some((account) => account.pending)) pending = true;
			const accounts = known.map((account) => {
				if (account.connectionId) return account;
				const provider = integrations?.json?.data?.find(
					(p) => p.id === account.providerID,
				);
				const matches = provider?.connections.filter(
					(c) => c.type === "credential" && c.label === account.account,
				);
				return {
					...account,
					connectionId:
						account.resetCredits?.connectionId ??
						(matches?.length === 1 ? matches[0]?.id : undefined),
				};
			});
			const attributed =
				owner &&
				directory &&
				session &&
				accounts.some((a) => a.connectionId && a.providerID !== GROK)
					? credentialStats(owner, session, accounts)
					: null;
			function value(map: UsageMap | null | undefined, ids: string[]) {
				const incomplete =
					attributed?.status &&
					!!map &&
					(map === attributed.month || attributed.days.includes(map));
				if (!map || (incomplete && !ids.some((id) => map.has(id)))) return "—";
				let tokens = 0;
				let cost = 0;
				let priced = false;
				for (const id of ids) {
					const row = map.get(id);
					if (row) {
						const total = entryCost(row);
						tokens += row.tokens;
						cost += total.cost;
						priced ||= total.priced;
					}
				}
				const count =
					incomplete && !tokens
						? "—"
						: `${compactTokens(tokens)} ${tr("tokens")}`;
				return `${priced ? money(cost) : "—"} · ${count}`;
			}
			function usageRows(ids: string[], days = trend, monthly = month) {
				return [
					usageRow(tr("Today"), value(days[13], ids)),
					usageRow(tr("Yesterday"), value(days[12], ids)),
					usageRow(
						tr("Usage Trend"),
						attributed?.status &&
							days === attributed.days &&
							(!attributed.complete ||
								!ids.some((id) => days.some((map) => map?.has(id))))
							? "—"
							: sparkline(
									days.map((map) =>
										ids.reduce(
											(sum, id) => sum + (map?.get(id)?.tokens ?? 0),
											0,
										),
									),
								),
					),
					usageRow(tr("Last 30 Days"), value(monthly, ids)),
				];
			}
			// The date the current window ends, then how long is left until then.
			function resetLabel(at?: number) {
				return at && at > now
					? `${localTimestamp(at)} · ${tr("in {{time}}", { time: duration(at - now) })}`
					: tr("Not started");
			}
			function quotaAmount(row: QuotaRow) {
				if (row.cap === undefined || !Number.isFinite(row.cap))
					return undefined;
				const spent =
					row.spent !== undefined && Number.isFinite(row.spent)
						? row.spent
						: Math.max(0, row.cap - row.remaining);
				const format = row.unit === "usd" ? money : compactTokens;
				return `${format(spent)} / ${format(row.cap)}`;
			}
			function resetSummary(credits: ResetCredits) {
				const available = tr("{{n}} available", { n: credits.availableCount });
				const expiresAt = firstResetExpiry(credits.entries ?? [], now);
				if (!expiresAt) return available;
				resetTick = true;
				const left = expiresAt - now;
				if (left >= 172800000) return `${duration(left)} · ${available}`;
				const text = (value: string, color?: Color) => (
					<text size={13.2} mono color={color} minW={0} shrink wrap>
						{value}
					</text>
				);
				const red = ui.hex("#e54545");
				return (
					<row align="center" gap={6} shrink minW={0}>
						<box w={7} h={7} radius={4} fill={red} shrink={false} />
						{text(duration(left), red)}
						{text(`· ${available}`)}
					</row>
				);
			}
			const hasGo = accounts.some((a) => a.providerID === "opencode-go");
			const hasConsole = accounts.some((a) => a.providerID === "opencode");
			if (!hasGo && limits?.go) {
				const { rolling, weekly, monthly } = limits.go;
				const bars = [
					{ meter: rolling, label: "5-hour limit" },
					{ meter: weekly, label: "Weekly limit" },
					{ meter: monthly, label: "Monthly limit" },
				].map(
					({ meter, label }) =>
						meter &&
						quotaBar(
							tr(label),
							meter.limited ? 100 : meter.percent,
							resetLabel(meter.resetsAt),
						),
				);
				providerCards.push(
					usageCard(
						"OpenCode Go",
						providerIcon("opencode-go"),
						bars,
						usageRows(["opencode-go"]),
					),
				);
			}
			if (
				!hasConsole &&
				Array.isArray(limits?.budgets) &&
				limits.budgets.length
			) {
				const bars: UiNode[] = [];
				for (const [index, budget] of limits.budgets.entries()) {
					const models = (budget.models ?? []).filter((model) =>
						Number.isFinite(model.spent),
					);
					for (const entry of budget.per === "model" && models.length
						? models
						: [budget]) {
						if (
							!Number.isFinite(entry.spent) ||
							!Number.isFinite(budget.limit) ||
							budget.limit <= 0
						)
							continue;
						bars.push(
							quotaBar(
								`${tr("Budget {{n}}", { n: index + 1 })}${entry.name ? ` · ${entry.name}` : ""}`,
								(entry.spent / budget.limit) * 100,
								resetLabel(budget.resetsAt),
							),
						);
					}
				}
				providerCards.push(
					usageCard(
						"OpenCode Console",
						providerIcon("opencode"),
						bars,
						usageRows(["opencode"]),
					),
				);
			}
			if (subs?.error) {
				if (!subs.permissionDenied) failed = true;
				nodes.push(
					messageLine(
						"error",
						tr("Could not load subscription quotas: {{reason}}.", {
							reason: subs.error,
						}),
					),
				);
			} else if (!subs?.rows) loading(tr("Loading subscription quotas…"));
			function quotaTitle(account: Account) {
				if (account.providerID === "opencode-go") return "OpenCode Go";
				if (account.providerID === "opencode") return "OpenCode Console";
				if (account.providerID === "openai") return "OpenAI (Codex)";
				if (account.providerID === GROK) return "Grok Bot";
				if (account.providerID === "cpeopleteam") return "CpeopleTeam AI";
				return account.providerID === "anthropic" ? "Anthropic" : "Cursor";
			}
			function accountTitle(
				account: Account,
				duplicate: boolean,
				ordinal: number,
			) {
				const base = `${quotaTitle(account)} · ${account.account}`;
				if (!duplicate) return base;
				const id =
					typeof account.connectionId === "string" && account.connectionId
						? account.connectionId.slice(-6)
						: String(ordinal + 1);
				return `${base} · ${tr("Account #{{id}}", { id })}`;
			}
			function boundCredits(account: Account) {
				const credits = account.resetCredits;
				if (!credits) return { credits: undefined, mismatch: false };
				const connection =
					typeof account.connectionId === "string" && account.connectionId;
				const accountId =
					typeof account.accountId === "string" && account.accountId;
				const mismatch =
					(connection &&
						typeof credits.connectionId === "string" &&
						credits.connectionId &&
						credits.connectionId !== connection) ||
					(accountId &&
						typeof credits.accountId === "string" &&
						credits.accountId &&
						credits.accountId !== accountId);
				return { credits: mismatch ? undefined : credits, mismatch };
			}
			// Older servers send no resetSupported and had resets only for Codex.
			function supportsResets(account: Account) {
				return typeof account.resetSupported === "boolean"
					? account.resetSupported
					: account.providerID === "openai";
			}
			function accountRows(account: Account): UiNode[] {
				if (account.providerID === GROK) return replyRows();
				const rows =
					account.connectionId &&
					attributed &&
					attributed.status !== UNAVAILABLE &&
					attributed.status !== LOADING
						? usageRows(
								[JSON.stringify([account.providerID, account.connectionId])],
								attributed.days,
								attributed.month,
							)
						: [];
				// Keep partial-history state for aggregation and unavailable markers.
				// Provider cards do not repeat it as a visible notice.
				if (
					(account.pending || !supportsResets(account)) &&
					!account.resetCredits
				)
					return rows;
				const bound = boundCredits(account);
				const resetsRow = (
					notes: Note[],
					summary: string | UiNode,
					action?: Child,
				) =>
					!notes.length && !action ? (
						usageRow(tr("Rate Limit Resets"), summary)
					) : (
						<row w="full" align="center" justify="end" gap={8} wrap>
							<row grow={1} minW={150} align="center" gap={4}>
								<text size={13.2} weight="semibold" minW={0} shrink wrap>
									{tr("Rate Limit Resets")}
								</text>
								{notes.length > 0 &&
									notesIcon(
										`resets:${account.providerID}:${account.connectionId ?? account.account}`,
										tr("Rate Limit Resets"),
										notes,
									)}
							</row>
							{typeof summary === "string" ? (
								<text size={13.2} mono minW={0} shrink wrap>
									{summary}
								</text>
							) : (
								summary
							)}
							{action}
						</row>
					);
				const credits = bound.credits;
				if (!credits || credits.outdatedClient) {
					const notes: Note[] = [];
					if (bound.mismatch)
						notes.push({
							kind: "warning",
							text: tr("Reset data belongs to another account."),
						});
					else if (credits)
						notes.push({
							kind: "error",
							text: tr(
								"Claude no longer accepts this client version. Update the plugin.",
							),
						});
					rows.push(
						resetsRow(
							notes,
							notes.length ? "—" : tr("Reset availability unknown."),
						),
					);
					return rows;
				}
				const usable = nearestCredit(credits.entries, now);
				const describe = (credit: ResetEntry) => {
					const expiry = credit.expiresAt
						? tr("Expires {{date}}", {
								date: localTimestamp(credit.expiresAt),
							})
						: tr("Expiry date unavailable");
					return typeof credit.title === "string" && credit.title
						? `${credit.title} · ${expiry}`
						: expiry;
				};
				const useReset = (credit: ResetEntry) =>
					button(tr("Use reset"), async () => {
						if (resetPending) return;
						resetPending = true;
						const dialog = ctx.GetService("Dialog");
						try {
							if (
								!(await dialog.ConfirmAsync({
									title: tr("Apply {{provider}} reset?", {
										provider: quotaTitle(account),
									}),
									body: `${tr("Spend the nearest reset for {{account}}?", {
										account: account.account,
									})}\n${describe(credit)}`,
									confirmLabel: tr("Confirm"),
									cancelLabel: tr("Cancel"),
								}))
							)
								return;
							const res = await server.RpcAsync(
								"my-usage-subscriptions",
								"applyReset",
								{
									// Older servers know only Codex resets and get no providerID for them.
									...(account.providerID === "openai"
										? {}
										: { providerID: account.providerID }),
									connectionId: credits.connectionId,
									accountId: credits.accountId,
									creditId: credit.id,
								},
								{ server: owner, directory },
							);
							const result = res.json?.output ?? res.json;
							await dialog.AlertAsync({
								title: tr("{{provider}} reset", {
									provider: quotaTitle(account),
								}),
								body:
									res.ok && result === "applied"
										? tr("Reset applied.")
										: tr("Reset not confirmed: {{result}}", {
												result:
													typeof result === "string" ? result : tr("unknown"),
											}),
							});
						} finally {
							resetPending = false;
							refresh();
						}
					});
				const notes = credits.entries.map(describe);
				const availableAt = credits.availableAt ?? 0;
				if (!usable && availableAt > now)
					notes.push(
						tr("Next reset available: {{date}}", {
							date: localTimestamp(availableAt),
						}),
					);
				else if (!usable && credits.availableCount && credits.requiresLimit)
					notes.push(tr("A reset can be used once a limit is reached."));
				if (credits.availableCount > credits.entries.length)
					notes.push(tr("Individual details are unavailable for some resets."));
				rows.push(
					resetsRow(
						notes.map(info),
						resetSummary(credits),
						!!usable && !subs?.stale && !account.pending && useReset(usable),
					),
				);
				return rows;
			}
			const accountsByProvider = new Map<string, Account[]>();
			for (const account of accounts) {
				const group = accountsByProvider.get(account.providerID);
				if (group) group.push(account);
				else accountsByProvider.set(account.providerID, [account]);
			}
			for (const group of accountsByProvider.values()) {
				const labels = new Map<string, number>();
				for (const account of group)
					labels.set(account.account, (labels.get(account.account) ?? 0) + 1);
				for (const [index, account] of group.entries())
					providerCards.push(
						usageCard(
							accountTitle(
								account,
								(labels.get(account.account) ?? 0) > 1,
								index,
							),
							providerIcon(account.providerID),
							account.pending && !account.rows.length
								? [loadingBar(tr("Loading quotas…"))]
								: account.rows.map((row) =>
										quotaBar(
											i18n.Has(row.label) ? tr(row.label) : row.label,
											row.usedPercent ?? 0,
											resetLabel(row.resetsAt),
											quotaAmount(row),
										),
									),
							accountRows(account),
							account.providerID === GROK &&
								notesIcon(
									`card:${GROK}:${account.connectionId ?? account.account}`,
									"Grok Bot",
									[
										info(tr("Grok Bot reports no tokens or cost.")),
										info(tr("Limits are for the whole Grok Build account.")),
									],
								),
						),
					);
			}
			// The provider-wide cards already include unattributed spend.
			// Only split it out where we display individual subscriptions.
			for (const [providerID, [account]] of accountsByProvider) {
				const id = JSON.stringify([providerID, ""]);
				const title = account
					? `${quotaTitle(account)} · ${tr("Unattributed")}`
					: "";
				if (account && attributed?.month.has(id))
					providerCards.push(
						usageCard(
							title,
							providerIcon(providerID),
							[],
							[
								...usageRows([id], attributed.days, attributed.month),
								...(attributed.status &&
								attributed.status !== PARTIAL &&
								attributed.status !== UNAVAILABLE
									? [weakText(attributed.status)]
									: []),
							],
							(attributed.status === PARTIAL ||
								attributed.status === UNAVAILABLE) &&
								notesIcon(`unattributed:${providerID}`, title, [
									{
										kind: attributed.status === PARTIAL ? "warning" : "error",
										text: tr(attributed.status),
									},
								]),
						),
					);
			}
			const providers = resource<{ data?: Provider[] }>(
				`/api/provider${scope}`,
			);
			if (
				providers?.status === "ready" &&
				integrations?.status === "ready" &&
				Array.isArray(providers.json?.data) &&
				Array.isArray(integrations.json?.data)
			) {
				const connected = new Set(
					integrations.json.data
						.filter((item) =>
							item.connections.some(
								(connection) => connection.status?.status !== "needs_auth",
							),
						)
						.map((item) => item.id),
				);
				const others = providers.json.data.filter(
					(provider) =>
						connected.has(provider.integrationID ?? "") &&
						!accounts.some((account) => account.providerID === provider.id) &&
						!(provider.id === "opencode-go" && limits?.go) &&
						!(provider.id === "opencode" && limits?.budgets?.length),
				);
				for (const provider of others)
					providerCards.push(
						usageCard(
							provider.name,
							providerIcon(provider.integrationID ?? provider.id),
							[],
							[
								...(provider.id === "cpeopleteam"
									? [
											weakText(
												"CpeopleTeam AI does not expose account quota data.",
											),
										]
									: []),
								...(provider.id === GROK
									? replyRows()
									: usageRows([provider.id])),
							],
							provider.id === GROK &&
								notesIcon(`card:${GROK}`, provider.name, [
									info(tr("Grok Bot reports no tokens or cost.")),
								]),
						),
					);
			} else if (
				providers?.status === "loading" ||
				integrations?.status === "loading"
			)
				loading(tr("Loading connected providers…"));
			else if (owner && directory)
				failure("Could not load connected providers.");
			if (limitsResource?.status === "loading" && (!hasGo || !hasConsole))
				pending = true;
			if (limitsResource?.status === "loading" && !subs?.rows?.length)
				loading(tr("Loading quotas…"));
			nodes.push(...cardRows(providerCards, width));
			requestListPrices(owner, directory, [...missingPrices]);
			if (priceFailed) failure("Could not load model prices.");
			if (!hasGo && !hasConsole && limitsResource?.status === "error")
				failure("Could not load OpenCode limits.");
			if (
				!hasGo &&
				!hasConsole &&
				(subs?.rows || subs?.error) &&
				limitsResource?.status === "ready" &&
				(limitsResource.json?.data === null ||
					(!limits?.go && !limits?.budgets?.length))
			)
				line(tr("No Go or Console quota data available."));
			armResetCountdown(resetTick);
			if (
				owner &&
				directory &&
				!pending &&
				!updating &&
				!listPriceRequest &&
				(!scan || scan.settled)
			)
				save(owner, now, slots);
		} else if (tab === "Models") {
			armResetCountdown(false);
			nodes.push(
				<row align="center" gap={4}>
					<select
						key="model-period"
						label={tr("Period")}
						value={modelPeriod}
						options={modelPeriods.map((value) => ({
							value,
							label: tr(value),
						}))}
						onChange={view.Handler((event) => {
							const next = modelPeriods.find((value) => value === event.value);
							if (next) {
								modelPeriod = next;
								changed.Fire();
							}
						})}
					/>
					<text size={12} color="text-weak">
						{tr("Millions of tokens")}
					</text>
					{notesIcon("models", tr("Models"), [
						info(
							tr("Week is the last 7 days and month the last 30, with today."),
						),
						info(tr("Days start at midnight in your time zone.")),
						info(
							tr(
								"The total is input, output with reasoning, cache reads and cache writes.",
							),
						),
					])}
				</row>,
			);
			const last = TREND_DAYS - 1;
			const ranges =
				modelPeriod === "Today"
					? [dayStats(last)]
					: modelPeriod === "Yesterday"
						? [dayStats(last - 1)]
						: Array.from(
								{ length: modelPeriod === "Week" ? 7 : TREND_DAYS },
								(_, index) => dayStats(last - index),
							);
			if (modelPeriod === "Month") ranges.push(olderStats());
			const rows = ranges.flatMap((range) => (range ? [range] : []));
			if (rows.length === ranges.length) {
				const totals = modelTotals(rows);
				if (totals.length)
					nodes.push(
						modelTable(
							tr,
							totals,
							width,
							({ id, providers }) =>
								providers.flatMap(
									(provider) => models.Get(provider, id).modelName ?? [],
								)[0] ?? id,
							({ id }, provider) =>
								models.Get(provider, id).providerName ?? provider,
						),
					);
				else line(tr("No model usage in this period."));
			} else if (failed) failure("Could not load model usage.");
			else loading(tr("Loading usage…"));
		} else if (tab === "Sessions") {
			armResetCountdown(false);
			const projectScan =
				owner && directory && project && session
					? history(owner, directory, session, from)
					: null;
			nodes.push(
				<row align="center" gap={4}>
					<select
						key="period"
						value={period}
						options={periods.map(({ value, label }) => ({
							value,
							label: tr(label),
						}))}
						onChange={view.Handler((event) => {
							const next = periodOf(event.value);
							if (next) {
								if (period !== next) cancelHistory();
								period = next;
								changed.Fire();
							}
						})}
					/>
					{projectScan?.status === PARTIAL &&
						notesIcon("sessions", tr("Sessions"), [
							{ kind: "warning", text: tr(PARTIAL) },
						])}
				</row>,
			);
			if (!projectScan || !session || !project)
				line(tr("Project session usage unavailable."));
			else {
				const scan = projectScan;
				if (scan.retryAt && !scan.legacy) failed = true;
				if (scan.stale || scan.outdated) earlier(scan.at, !!scan.outdated);
				if (scan.status === UNAVAILABLE)
					nodes.push(messageLine("error", tr(UNAVAILABLE)));
				else if (scan.status && scan.status !== PARTIAL)
					loading(tr(scan.status));
				if (scan.legacy) {
					// Session.usage is the last step, not a session total. Desktop's
					// cost includes descendants and is independent of the period.
					if (session.cost !== undefined && session.cost > 0)
						nodes.push(
							usageRow(
								`${tr("This session")} · ${tr("All time")}`,
								money(session.cost),
							),
						);
					const stats = resource<Stats>(
						`/api/experimental/session/stats?from=${from}&to=${snapshot}&project=${server.EncodeUri(project)}&timezone=UTC&tools=none`,
					);
					const data = stats?.json?.data;
					if (stats?.status === "error") failed = true;
					if (stats?.status === "loading") loading(tr("Loading usage…"));
					if (
						stats?.status === "ready" &&
						data?.range?.from === from &&
						(data.range.to === snapshot ||
							(stats.stale && data.range.to < snapshot))
					) {
						const t = data.tokens;
						const usable =
							t &&
							[
								t.input,
								t.output,
								t.reasoning,
								t.cache?.read,
								t.cache?.write,
							].every((n) => Number.isSafeInteger(n) && n >= 0);
						nodes.push(
							usageCard(
								tr("Project statistics for this period"),
								"usage-chart",
								[],
								[
									usageRow(
										tr("Tokens"),
										usable ? compactTokens(tokenCount(t)) : "—",
									),
									usageRow(
										tr("Cached"),
										usable ? compactTokens(t.cache.read) : "—",
									),
									usageRow(tr("Cost"), money(data.cost)),
								],
							),
						);
					}
				}
				const showTokens = (value?: number) =>
					value !== undefined && Number.isFinite(value)
						? compactTokens(value)
						: "—";
				const result = scan.rows.filter(isSession);
				const currentRow = result.find((row) => row.id === session.id);
				if (currentRow)
					nodes.push(
						<row w="full" align="start">
							{usageCard(
								currentRow.title,
								"usage-chart",
								[],
								[
									usageRow(tr("Tokens"), showTokens(currentRow.tokens)),
									usageRow(tr("Cached"), showTokens(currentRow.cached)),
									usageRow(tr("Cost"), money(currentRow.cost)),
									usageRow(tr("Updated"), localTimestamp(currentRow.updated)),
								],
							)}
						</row>,
					);
				const rows = currentRow
					? result.filter((row) => row !== currentRow)
					: result;
				if (scan.offset >= rows.length) scan.offset = 0;
				if (!scan.status && !rows.length && !currentRow)
					line(tr("No session usage in this period."));
				else if (rows.length)
					nodes.push(
						...cardRows(
							rows.slice(scan.offset, scan.offset + SESSION_PAGE).map((row) =>
								usageCard(
									<box
										clip
										grow={1}
										minW={0}
										shrink
										label={row.title}
										role="link"
										cursor="pointer"
										focusable
										onPress={view.Handler(() =>
											sessionTabs.Open({
												server: owner,
												sessionId: row.id,
											}),
										)}
									>
										<text size={15} weight="semibold" w="full" wrap>
											{row.title}
										</text>
									</box>,
									"usage-chart",
									[],
									[
										usageRow(tr("Tokens"), showTokens(row.tokens)),
										usageRow(tr("Cached"), showTokens(row.cached)),
										usageRow(tr("Cost"), money(row.cost)),
										usageRow(tr("Updated"), localTimestamp(row.updated)),
									],
								),
							),
							width,
						),
					);
				if (rows.length > SESSION_PAGE) {
					const controls: UiNode[] = [];
					const offset = scan.offset;
					function move(delta: number) {
						scan.offset = offset + delta;
						changed.Fire();
					}
					if (scan.offset > 0)
						controls.push(button(tr("Previous"), () => move(-SESSION_PAGE)));
					controls.push(
						<text>{`${scan.offset + 1}–${Math.min(scan.offset + SESSION_PAGE, rows.length)} / ${rows.length}`}</text>,
					);
					if (scan.offset + SESSION_PAGE < rows.length)
						controls.push(button(tr("Next"), () => move(SESSION_PAGE)));
					nodes.push(
						<row gap={8} align="center">
							{controls}
						</row>,
					);
				}
			}
		} else if (tab === "Activity") {
			const zoneKey = `${today}:${system.UtcOffset(now)}:${revision}`;
			if (zoneKey !== rangeKey) {
				ranges = activityRanges(today, (ms) => system.UtcOffset(ms));
				rangeKey = zoneKey;
			}
			const rows: DaySteps[] = [];
			let complete = Boolean(owner);
			if (complete) {
				for (const { from, to, zone } of ranges) {
					const path = `/api/experimental/session/stats?from=${from}&to=${to}&timezone=${server.EncodeUri(zone)}&tools=none`;
					const res = read<Stats>(path);
					const data = res.json?.data;
					if (res.status === "error") failed = true;
					if (res.status === "loading") pending = true;
					if (
						res.status !== "ready" ||
						data?.range?.from !== from ||
						(data.range.to !== to && !(res.stale && data.range.to < to)) ||
						!Array.isArray(data.activity) ||
						!data.activity.every(
							(row) =>
								typeof row?.date === "string" &&
								Number.isSafeInteger(row.steps) &&
								row.steps >= 0,
						)
					) {
						complete = false;
						continue;
					}
					for (const row of data.activity) rows.push(row);
				}
			}
			nodes.push(
				...cardRows(
					[
						usageCard(
							tr("Last 365 days"),
							"usage-chart",
							[],
							[
								usageRow(
									tr("Active days"),
									complete
										? count(
												new Set(
													rows
														.filter((row) => row.steps > 0)
														.map((row) => row.date),
												).size,
											)
										: "—",
								),
								usageRow(
									tr("Model steps"),
									complete
										? count(rows.reduce((sum, row) => sum + row.steps, 0))
										: "—",
								),
							],
						),
					],
					width,
				),
			);
			if (!complete)
				nodes.push(
					messageLine("warning", tr("Complete project history unavailable.")),
				);
			const activity = complete ? rows : null;
			nodes.push(
				view.Memo(
					"calendar",
					JSON.stringify([
						key,
						today,
						activity,
						selectedDays[key],
						width,
						i18n.Locale().id,
					]),
					() =>
						calendarView(
							today,
							activity,
							selectedDays[key],
							(date) =>
								view.Handler(() => {
									selectedDays[key] = date;
									changed.Fire();
								}),
							width,
						),
				),
			);
		}
		if (outdated) failed = true;
		if (updating) pending = true;
		if (updating || outdated)
			nodes.splice(
				1,
				0,
				outdated
					? messageLine(
							"warning",
							tr("Could not update. Showing data from {{time}}.", {
								time: localTimestamp(shownAt),
							}),
						)
					: loadingBar(
							tr("Showing data from {{time}}. Updating…", {
								time: localTimestamp(shownAt),
							}),
						),
			);
		if (
			failed &&
			!pending &&
			(!scan || scan.settled) &&
			(tab !== "Providers" || !listPriceRequest)
		)
			nodes.splice(
				1,
				0,
				<row justify="end">{button(tr("Refresh"), refresh)}</row>,
			);
		if (tab !== "Providers") armResetCountdown(false);
		return (
			<col h="full" minH={0} gap={8} pad={12} scrollY>
				{nodes}
			</col>
		);
	}
	function refresh() {
		generation++;
		snapshot = 0;
		pastAt = 0;
		reopen();
	}
	// Reopening reads everything again up to now, behind what is on screen.
	function reopen() {
		armResetCountdown(false);
		cancelHistory();
		revision++;
		const now = system.Now();
		if (now - snapshot >= FRESH_MS) snapshot = 0;
		if (now - pastAt >= PAST_DAYS_MS) {
			pastRevision = revision;
			pastAt = now;
		}
		askedPrices.clear();
		priceFailed = false;
		listPriceRequest = null;
		changed.Fire();
	}
	ctx.AddSlot({
		id: "header",
		at: "session.header",
		render: (view, props) => {
			const { active, sessionId } = props;
			if (!active || !sessionId) return null;
			return (
				<button
					icon="usage-chart"
					size="small"
					variant="ghost"
					label={tr("My usage")}
					help={tr("My usage")}
					onPress={view.Handler(() => {
						reopen();
						layout.OpenPanel("main", {
							sessionId,
							mode: "select",
							pane: "side",
						});
					})}
				/>
			);
		},
	});
	ctx.AddPanel({
		id: "main",
		title: tr("My usage"),
		icon: "usage-chart",
		description: tr("panelDescription"),
		pane: "side",
		launcher: false,
		onClose: reopen,
		render: (view, props) =>
			render(view, props.directory, sessions.Get(props.sessionId), props.width),
	});
	ctx.AddDialog({
		id: "summary",
		title: tr("My usage"),
		size: "normal",
		render: (view) => render(view, composer.Directory(), sessions.Routed()),
	});
	function open() {
		const session = sessions.Routed();
		if (session) {
			reopen();
			layout.OpenPanel("main", {
				sessionId: session.id,
				mode: "select",
				pane: "side",
			});
		}
	}
	ctx.AddCommand({
		id: "view",
		title: tr("Open My usage"),
		slash: { name: "my-usage", arguments: true },
		enabled: () => !!sessions.Routed(),
		run(input) {
			period = periodOf(input?.trim()) ?? "7d";
			open();
		},
	});
	ctx.AddCommand({
		id: "panel",
		title: tr("My usage: Open panel"),
		enabled: () => !!sessions.Routed(),
		run: open,
	});
});
