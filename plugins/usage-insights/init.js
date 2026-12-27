const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { localizedViews } = require("./view");

const tabs = ["Providers", "Sessions", "Activity"];
// Grok Bot reports no tokens or cost, so its usage cards count replies instead.
const GROK = "grok-bot";
const { calendar, localDay, activityRanges } = require("./activity");

// One scan per window. Rune returns both text and json even for an async
// request, so only this compact RPC may supply history to the window.
const SESSION_PAGE = 50;
const PARTIAL = "Partial usage. Some history is unavailable.";
const UNAVAILABLE = "History unavailable. Check the server plugin.";

async function loadHistory(server, scope, input, entry, active, redraw) {
	let cursor;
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
			const rows = input.days ? data?.accounts : data?.sessions;
			if (
				!response.ok ||
				!["ok", "partial"].includes(data?.status) ||
				!Array.isArray(rows) ||
				rows.length > (input.sessionRows ?? 64)
			)
				throw Error();
			entry.partial ||= data.status === "partial";
			for (const row of rows) {
				const key = input.days
					? JSON.stringify([
							row.providerID,
							row.credentialID,
							row.estimate,
							row.model,
							row.day,
							row.cost === undefined ? null : row.cost > 0,
						])
					: row.id;
				const prev = totals.get(key);
				if (!prev) {
					if (totals.size >= limit) {
						entry.status = PARTIAL;
						return;
					}
					totals.set(key, { ...row });
				} else {
					for (const name of input.days
						? ["cost", "input", "output", "read", "write"]
						: ["cost", "tokens", "cached"]) {
						if (row[name] !== undefined)
							prev[name] = (prev[name] ?? 0) + row[name];
					}
					if (!input.days) prev.updated = Math.max(row.updated, prev.updated);
				}
			}
			received = true;
			const next = data.cursor;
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
				if (!input.days) entry.rows.sort((a, b) => b.updated - a.updated);
			}
			entry.stale = false;
			totals.clear();
			redraw();
		}
	}
}

const EMPTY_TOKENS = {
	input: 0,
	output: 0,
	reasoning: 0,
	cache: { read: 0, write: 0 },
};

function tokenCount(t) {
	return t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
}

// The Cursor provider pauses before it tries an overloaded Cursor again; without
// this the chat only looks stuck. Every location sends the event, so show it once.
function watchCursorRetries(ctx, server, tr) {
	const shown = new Map();
	server
		.OnEvent?.("rpc.cursor.usage.retry", { server: "local" })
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

module.exports = plugin.defineWindow((ctx) => {
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const sessions = ctx.GetService("Sessions");
	const composer = ctx.GetService("Composer");
	const system = ctx.GetService("System");
	const i18n = ctx.GetService("I18n");
	const tr = (key, args) => i18n.T(key, args);
	watchCursorRetries(ctx, server, tr);
	const {
		calendarView,
		cardRows,
		compactTokens,
		loadingBar,
		money,
		providerIcon,
		quotaBar,
		sparkline,
		usageCard,
		usageRow,
		nearestCredit,
		firstResetExpiry,
		duration,
	} = localizedViews(tr);
	function localTimestamp(at) {
		const minutes = Math.floor(at / 60000 + system.UtcOffset(at) / 60);
		const dayMinute = ((minutes % 1440) + 1440) % 1440;
		const hh = String(Math.floor(dayMinute / 60)).padStart(2, "0");
		const mm = String(dayMinute % 60).padStart(2, "0");
		return `${i18n.Date(at, "monthDayYear")} ${hh}:${mm}`;
	}
	const sessionTabs = ctx.GetService("Tabs");
	const layout = ctx.GetService("Layout");
	const changed = ctx.CreateSignal();
	let selected = {};
	const selectedDays = {};
	let revision = 0;
	// Bumped by Refresh: history scanned before it is reloaded even if recent.
	let generation = 0;
	const periods = ["today", "7d", "30d", "month"];
	const labels = ["Today", "Last 7 days", "Last 30 days", "This month"];
	let period = "7d";
	let subscriptions;
	let accountKey = "";
	let resetPending = false;
	let resetTimer;
	function armResetCountdown(needed) {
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
	function quotas(owner, directory, now) {
		const key = JSON.stringify([owner, directory, revision]);
		if (
			subscriptions?.key === key &&
			now - subscriptions.at < (subscriptions.error ? 30000 : 300000)
		)
			return subscriptions;
		const previous =
			subscriptions?.owner === owner && subscriptions.directory === directory
				? subscriptions.rows
				: undefined;
		const entry = {
			key,
			owner,
			directory,
			at: now,
			rows: previous,
			stale: !!previous,
			error: "",
			revision,
		};
		subscriptions = entry;
		// A cold server answers rpc.unavailable until the location's plugins have started, up to about 12 s.
		let coldRetries = 15;
		function load(retry) {
			if (subscriptions !== entry || revision !== entry.revision) return;
			let request;
			try {
				request = retry
					? server.RequestAsync(
							"POST",
							`/api/rpc/my-usage-subscriptions/quotas?location%5Bdirectory%5D=${server.EncodeUri(directory)}`,
							{ input: {} },
							{ server: owner },
						)
					: server.RpcAsync(
							"my-usage-subscriptions",
							"quotas",
							{},
							{ server: owner, directory },
						);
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
		function finish(response, retry, error = undefined) {
			if (subscriptions !== entry) return;
			const rows = response?.json?.output ?? response?.json;
			if (
				String(error ?? response?.error).includes(
					'required capability "server-write"',
				)
			) {
				entry.permissionDenied = true;
				entry.error = tr("My usage requires server-write permission");
			} else if (response?.ok && Array.isArray(rows)) {
				const next = JSON.stringify(
					rows.map((a) => [
						a.providerID,
						a.connectionId,
						a.accountId,
						a.account,
					]),
				);
				if (accountKey && next !== accountKey) resetSnapshot(system.Now());
				accountKey = next;
				entry.rows = rows;
				entry.stale = false;
			} else if (
				response?.json?.type === "rpc.unavailable" &&
				coldRetries > 0
			) {
				coldRetries--;
				setTimeout(() => load(retry), 1000);
				return;
			} else if (!retry && ![401, 403, 429].includes(response?.status)) {
				setTimeout(() => load(true), 1000);
				return;
			} else {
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
	const listPrices = new Map();
	// Models already asked for in the current snapshot.
	const askedPrices = new Set();
	let listPriceRequest = null;
	let priceFailed = false;
	function requestListPrices(owner, directory, models) {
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
				const rows = response.json?.output ?? response.json;
				if (!response.ok || !Array.isArray(rows)) throw Error();
				return rows;
			})
			.catch(() => {
				if (listPriceRequest === request) priceFailed = true;
				return [];
			})
			.then((rows) => {
				if (listPriceRequest !== request) return;
				for (const model of models) {
					askedPrices.add(model);
					if (!listPrices.has(model) || !priceFailed)
						listPrices.set(model, null);
				}
				for (const row of rows)
					listPrices.set(row.model, {
						input: row.input,
						output: row.output,
						cache: { read: row.cacheRead, write: row.cacheWrite },
					});
				listPriceRequest = null;
				changed.Fire();
			});
		listPriceRequest = request;
	}
	const count = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	let snapshotKey = "";
	let scan;
	// One server/project/session. Retain only finished aggregates, never RPC
	// pages or a failed continuation. An older snapshot is shown while it reloads.
	const cached = new Map();
	// Last answers of the server reads, shown while their next version loads.
	const kept = new Map();
	let largeSessions;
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
			while (cached.size > 4 || size > 4096) {
				const oldest = cached.keys().next().value;
				size -= cached.get(oldest).rows.length;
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
					entry.scope,
					entry.input,
					entry,
					() => scan === entry,
					() => changed.Fire(),
				);
			}
		} finally {
			running = false;
		}
	}
	function history(owner, directory, session, from, days = undefined) {
		const key = JSON.stringify([
			owner,
			directory,
			session.id,
			session.projectId,
			from,
			days,
		]);
		if (
			scan?.key === key &&
			scan.input.to === snapshot &&
			(!scan.retryAt || system.Now() < scan.retryAt)
		)
			return scan;
		cancelHistory();
		const entry = {
			key,
			pending: true,
			totals: new Map(),
			scope: { server: owner, directory, timeout: 15 },
			input: {
				sessionID: session.id,
				from,
				to: snapshot,
				...(days ? { days } : { sessionRows: 160 }),
			},
			rows: [],
			offset: 0,
			status: "Loading session usage…",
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

	function resetSnapshot(now) {
		cancelHistory();
		cached.clear();
		kept.clear();
		largeSessions = undefined;
		listPrices.clear();
		askedPrices.clear();
		listPriceRequest = null;
		priceFailed = false;
		snapshot = now;
	}
	let snapshot = 0;
	let rangeKey = "";
	let ranges = [];
	ctx.BindHotState(
		() => selected,
		(state) => {
			selected = state ?? {};
		},
	);

	/** @param {View} view @param {string} directory @param {Session | null} session */
	function render(view, directory, session, width = 0) {
		const owner = session?.serverId ?? servers.Current();
		const key = JSON.stringify([owner, directory]);
		const tab = selected[key] ?? tabs[0];
		const now = system.Now();
		let resetTick = false;
		const today = localDay(now, system.UtcOffset(now));
		const stamp = JSON.stringify([
			key,
			session?.id,
			session?.projectId,
			today,
			system.UtcOffset(now),
		]);
		if (stamp !== snapshotKey) {
			resetSnapshot(now);
			subscriptions = undefined;
			accountKey = "";
			snapshotKey = stamp;
		} else if (now < snapshot || now - snapshot >= 300000) {
			cancelHistory();
			snapshot = now;
			askedPrices.clear();
			priceFailed = false;
		}
		let updating = false;
		let outdated = false;
		function read(path) {
			const res = server.Resource(path, revision, false, { server: owner });
			const slot = path.replace(`to=${snapshot}&`, "to=now&");
			if (res.status === "ready") {
				kept.set(slot, res.json);
				return res;
			}
			if (!kept.has(slot)) return res;
			if (res.status === "error") outdated = true;
			else updating = true;
			return { status: "ready", json: kept.get(slot), stale: true };
		}
		function resource(path) {
			return owner && directory ? read(path) : null;
		}
		const jump =
			period === "month"
				? Number(calendar(today, [])[364].date.slice(-2)) - 1
				: period === "30d"
					? 29
					: period === "7d"
						? 6
						: 0;
		function midnightAt(delta) {
			const midnight = (today - delta) * 86400000;
			const guess = midnight - system.UtcOffset(midnight) * 1000;
			return midnight - system.UtcOffset(guess) * 1000;
		}
		const from = midnightAt(jump);
		const project = session?.projectId;
		if (!owner || !directory || !session || tab === "Activity") cancelHistory();
		const nodes = [];
		const line = (text) => nodes.push(ui.text(text));
		let failed = false;
		let pending = false;
		const failure = (text) => {
			failed = true;
			line(tr(text));
		};
		const loading = (text) => {
			pending = true;
			nodes.push(loadingBar(text));
		};
		const button = (text, active, fn) =>
			ui.button({
				text,
				variant: active ? "contrast" : "neutral",
				onPress: view.Handler(fn),
			});
		nodes.push(
			ui.row(
				{
					gap: 2,
					pad: 2,
					fill: "surface-2",
					radius: 8,
					align: "center",
				},
				tabs.map((name) =>
					ui.button({
						text: tr(name),
						icon:
							name === "Providers"
								? "tab-providers"
								: name === "Sessions"
									? "tab-sessions"
									: "tab-activity",
						size: "small",
						variant: name === tab ? "contrast" : "ghost",
						onPress: view.Handler(() => {
							if (tab !== name) cancelHistory();
							selected[key] = name;
							changed.Fire();
						}),
					}),
				),
			),
		);
		if (tab !== "Providers" && tab !== "Activity")
			nodes.push(
				ui.select({
					key: "period",
					value: period,
					options: periods.map((value, index) => ({
						value,
						label: tr(labels[index]),
					})),
					onChange: view.Handler((event) => {
						if (periods.includes(event.value)) {
							if (period !== event.value) cancelHistory();
							period = event.value;
							changed.Fire();
						}
					}),
				}),
			);
		if (tab === "Providers") {
			const providerCards = [];
			const limitsPath = `/api/experimental/usage/limits?location%5Bdirectory%5D=${server.EncodeUri(directory)}`;
			const limitsResource = resource(limitsPath);
			const limits = limitsResource?.json?.data ?? limitsResource?.json;
			const subs = owner && directory ? quotas(owner, directory, now) : null;
			if (subs?.stale && subs.error) outdated = true;
			else if (subs?.stale) updating = true;
			function priceFor(model) {
				if (
					!askedPrices.has(model) &&
					model.length <= 257 &&
					missingPrices.size < 64 &&
					askedPrices.size < 4096
				)
					missingPrices.add(model);
				return listPrices.get(model);
			}
			const missingPrices = new Set();
			const offset = system.UtcOffset(snapshot);
			const zoneMinutes = Math.abs(offset) / 60;
			const zone =
				offset === 0
					? "UTC"
					: `${offset < 0 ? "-" : "+"}${String(Math.floor(zoneMinutes / 60)).padStart(2, "0")}:${String(zoneMinutes % 60).padStart(2, "0")}`;
			const todayStart = midnightAt(0);
			// Reported costs add up at once. Unreported ones keep tokens per model
			// and are priced at render, so a price that loads later still applies.
			function addStats(map, id, row) {
				addUsage(
					map,
					id,
					row.tokens,
					row.cost,
					`${row.model.providerID}/${row.model.id}`,
				);
				const entry = map.get(id);
				entry.steps = (entry.steps ?? 0) + (row.steps ?? 0);
			}
			function addUsage(map, id, tokens = EMPTY_TOKENS, cost, model) {
				const entry = map.get(id) ?? {
					tokens: 0,
					cost: 0,
					priced: false,
					unpriced: new Map(),
				};
				entry.tokens += tokenCount(tokens);
				if (cost > 0) {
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
			}
			function entryCost(entry) {
				let cost = entry.cost;
				let priced = entry.priced;
				for (const [model, sum] of entry.unpriced) {
					const price = priceFor(model);
					if (!price) continue;
					cost +=
						(sum.input * price.input +
							sum.output * price.output +
							sum.read * (price.cache?.read ?? 0) +
							sum.write * (price.cache?.write ?? 0)) /
						1e6;
					priced = true;
				}
				return { cost, priced };
			}
			function providerStats(from, to) {
				if (!owner) return null;
				const statsPath = `/api/experimental/session/stats?from=${from}&to=${to}&timezone=${server.EncodeUri(zone)}&tools=none`;
				const resource = read(statsPath);
				if (resource.status === "error") failed = true;
				if (resource.status === "loading") pending = true;
				if (
					resource.status !== "ready" ||
					!Array.isArray(resource.json?.data?.models)
				)
					return null;
				const map = new Map();
				for (const row of resource.json.data.models) {
					const id = row.model?.providerID;
					if (!id) continue;
					addStats(map, id, row);
				}
				return map;
			}
			const trend = Array.from({ length: 14 }, (_, index) =>
				index === 13
					? providerStats(todayStart, snapshot)
					: providerStats(midnightAt(13 - index), midnightAt(12 - index)),
			);

			const month = providerStats(midnightAt(29), snapshot);
			function weakText(text) {
				return ui.text(tr(text), { size: 12, color: "text-weak" });
			}
			// Replies are model steps in OpenCode chats, for all accounts together.
			function replyRows() {
				const steps = (map) => map.get(GROK)?.steps ?? 0;
				const replies = (map) =>
					map ? tr("Replies: {{n}}", { n: count(steps(map)) }) : "—";
				return [
					usageRow(tr("Today"), replies(trend[13])),
					usageRow(tr("Yesterday"), replies(trend[12])),
					usageRow(
						tr("Usage Trend"),
						trend.every(Boolean) ? sparkline(trend.map(steps)) : "—",
					),
					usageRow(tr("Last 30 Days"), replies(month)),
					weakText("Grok Bot reports no tokens or cost."),
				];
			}
			function credentialStats() {
				const days = Array.from({ length: 14 }, (_, i) => midnightAt(13 - i));
				const entry = history(owner, directory, session, midnightAt(29), days);
				if (entry.retryAt && !entry.legacy) failed = true;
				if (entry.stale) updating = true;
				if (entry.outdated) outdated = true;
				const month = new Map();
				const daily = days.map(() => new Map());
				for (const row of entry.rows) {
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
					const allocations =
						matched && !row.credentialID
							? [
									[split.first, split.percent],
									[split.second, 100 - split.percent],
								]
							: [[split && !matched ? "" : row.credentialID, 100]];
					for (const [connection, percent] of allocations) {
						const id = JSON.stringify([row.providerID, connection]);
						const scale = (v) =>
							percent === 100 ? (v ?? 0) : ((v ?? 0) * percent) / 100;
						const t = {
							input: scale(row.input),
							output: scale(row.output),
							reasoning: 0,
							cache: { read: scale(row.read), write: scale(row.write) },
						};
						const cost = row.cost === undefined ? undefined : scale(row.cost);
						addUsage(month, id, t, cost, model);
						if (daily[row.day]) addUsage(daily[row.day], id, t, cost, model);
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
			const integrations = resource(`/api/integration${scope}`);
			// Older quota RPCs return only the connection label. Resolve it only
			// when the integration exposes exactly one matching credential.
			const accounts = (subs?.rows ?? []).map((account) => {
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
						(matches?.length === 1 ? matches[0].id : undefined),
				};
			});
			const attributed =
				owner &&
				directory &&
				session &&
				accounts.some((a) => a.connectionId && a.providerID !== GROK)
					? credentialStats()
					: null;
			function value(map, ids) {
				const incomplete =
					attributed?.status &&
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
			function usageRows(ids, days = trend, monthly = month) {
				return [
					usageRow(tr("Today"), value(days[13], ids)),
					usageRow(tr("Yesterday"), value(days[12], ids)),
					usageRow(
						tr("Usage Trend"),
						attributed?.status &&
							days === attributed.days &&
							(!attributed.complete ||
								!ids.some((id) => days.some((map) => map.has(id))))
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
			function resetLabel(at) {
				return at && at > now
					? `${localTimestamp(at)} · ${tr("in {{time}}", { time: duration(at - now) })}`
					: tr("Not started");
			}
			function quotaAmount(row) {
				if (!Number.isFinite(row.cap)) return undefined;
				const spent = Number.isFinite(row.spent)
					? row.spent
					: Math.max(0, row.cap - row.remaining);
				const format = row.unit === "usd" ? money : compactTokens;
				return `${format(spent)} / ${format(row.cap)}`;
			}
			function resetSummary(credits) {
				const available = tr("{{n}} available", { n: credits.availableCount });
				const expiresAt = firstResetExpiry(credits.entries ?? [], now);
				if (!expiresAt) return available;
				resetTick = true;
				const left = expiresAt - now;
				if (left >= 172800000) return `${duration(left)} · ${available}`;
				const text = (value, color) =>
					ui.text(value, {
						size: 13.2,
						mono: true,
						...(color ? { color } : {}),
						minW: 0,
						shrink: true,
						wrap: true,
					});
				const red = ui.hex("#e54545");
				return ui.row({ align: "center", gap: 6, shrink: true, minW: 0 }, [
					ui.box({ w: 7, h: 7, radius: 4, fill: red, shrink: false }),
					text(duration(left), red),
					text(`· ${available}`),
				]);
			}
			const hasGo = accounts.some((a) => a.providerID === "opencode-go");
			const hasConsole = accounts.some((a) => a.providerID === "opencode");
			if (!hasGo && limits?.go) {
				const bars = [
					["rolling", "5-hour limit"],
					["weekly", "Weekly limit"],
					["monthly", "Monthly limit"],
				]
					.map(([key, label]) => {
						const meter = limits.go[key];
						if (!meter) return null;
						return quotaBar(
							tr(label),
							meter.limited ? 100 : meter.percent,
							resetLabel(meter.resetsAt),
						);
					})
					.filter(Boolean);
				providerCards.push(
					usageCard(
						"OpenCode Go",
						providerIcon("opencode-go"),
						null,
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
				const bars = [];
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
						null,
						bars,
						usageRows(["opencode"]),
					),
				);
			}
			if (subs?.error) {
				if (!subs.permissionDenied) failed = true;
				line(
					tr("Could not load subscription quotas: {{reason}}.", {
						reason: subs.error,
					}),
				);
			} else if (!subs?.rows) loading(tr("Loading subscription quotas…"));
			function quotaTitle(account) {
				if (account.providerID === "opencode-go") return "OpenCode Go";
				if (account.providerID === "opencode") return "OpenCode Console";
				if (account.providerID === "openai") return "OpenAI (Codex)";
				if (account.providerID === GROK) return "Grok Bot";
				if (account.providerID === "cpeopleteam") return "CpeopleTeam AI";
				return account.providerID === "anthropic" ? "Anthropic" : "Cursor";
			}
			function accountTitle(account, duplicate, ordinal) {
				const base = `${quotaTitle(account)} · ${account.account}`;
				if (!duplicate) return base;
				const id =
					typeof account.connectionId === "string" && account.connectionId
						? account.connectionId.slice(-6)
						: String(ordinal + 1);
				return `${base} · ${tr("Account #{{id}}", { id })}`;
			}
			function boundCredits(account) {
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
			function supportsResets(account) {
				return typeof account.resetSupported === "boolean"
					? account.resetSupported
					: account.providerID === "openai";
			}
			function accountRows(account) {
				if (account.providerID === GROK)
					return [
						...replyRows(),
						weakText("Limits are for the whole Grok Build account."),
					];
				const rows =
					account.connectionId &&
					attributed &&
					attributed.status !== UNAVAILABLE &&
					attributed.status !== "Loading session usage…"
						? usageRows(
								[JSON.stringify([account.providerID, account.connectionId])],
								attributed.days,
								attributed.month,
							)
						: [];
				const status =
					account.connectionId && attributed ? attributed.status : UNAVAILABLE;
				if (status)
					rows.push(ui.text(tr(status), { size: 12, color: "text-weak" }));
				if (!supportsResets(account) && !account.resetCredits) return rows;
				const bound = boundCredits(account);
				if (bound.mismatch) {
					rows.push(
						ui.text(tr("Reset data belongs to another account."), {
							size: 12,
							color: "text-weak",
						}),
					);
					return rows;
				}
				const credits = bound.credits;
				if (!credits) {
					rows.push(
						usageRow(
							tr("Rate Limit Resets"),
							tr("Reset availability unknown."),
						),
					);
					return rows;
				}
				if (credits.outdatedClient) {
					rows.push(
						usageRow(
							tr("Rate Limit Resets"),
							tr("Reset availability unknown."),
						),
						ui.text(
							tr(
								"Claude no longer accepts this client version. Update the plugin.",
							),
							{ size: 12, color: "text-weak" },
						),
					);
					return rows;
				}
				rows.push(usageRow(tr("Rate Limit Resets"), resetSummary(credits)));
				const usable = nearestCredit(credits.entries, now);
				for (const credit of credits.entries) {
					const expiry = credit.expiresAt
						? tr("Expires {{date}}", {
								date: localTimestamp(credit.expiresAt),
							})
						: tr("Expiry date unavailable");
					rows.push(
						ui.text(
							typeof credit.title === "string" && credit.title
								? `${credit.title} · ${expiry}`
								: expiry,
							{ size: 12, color: "text-weak", py: 2 },
						),
					);
				}
				if (!usable && credits.availableAt > now)
					rows.push(
						ui.text(
							tr("Next reset available: {{date}}", {
								date: localTimestamp(credits.availableAt),
							}),
							{ size: 12, color: "text-weak" },
						),
					);
				else if (!usable && credits.availableCount && credits.requiresLimit)
					rows.push(
						ui.text(tr("A reset can be used once a limit is reached."), {
							size: 12,
							color: "text-weak",
						}),
					);
				if (usable && !subs.stale)
					rows.push(
						ui.row({ gap: 8, py: 4, align: "center" }, [
							ui.text(
								tr("Next reset to use: {{date}}", {
									date: usable.expiresAt
										? localTimestamp(usable.expiresAt)
										: tr("unknown"),
								}),
								{ size: 12, color: "text-weak", grow: 1 },
							),
							button(tr("Use reset"), false, async () => {
								if (resetPending) return;
								resetPending = true;
								const dialog = ctx.GetService("Dialog");
								try {
									if (
										!(await dialog.ConfirmAsync({
											title: tr("Apply {{provider}} reset?", {
												provider: quotaTitle(account),
											}),
											body: tr("Spend the nearest reset for {{account}}?", {
												account: account.account,
											}),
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
											creditId: usable.id,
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
															typeof result === "string"
																? result
																: tr("unknown"),
													}),
									});
								} finally {
									resetPending = false;
									refresh();
								}
							}),
						]),
					);
				if (credits.availableCount > credits.entries.length)
					rows.push(
						ui.text(tr("Individual details are unavailable for some resets."), {
							size: 12,
							color: "text-weak",
						}),
					);
				return rows;
			}
			const accountsByProvider = new Map();
			for (const account of accounts) {
				const group = accountsByProvider.get(account.providerID);
				if (group) group.push(account);
				else accountsByProvider.set(account.providerID, [account]);
			}
			for (const group of accountsByProvider.values()) {
				const labels = new Map();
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
							null,
							account.rows.map((row) =>
								quotaBar(
									i18n.Has(row.label) ? tr(row.label) : row.label,
									row.usedPercent,
									resetLabel(row.resetsAt),
									quotaAmount(row),
								),
							),
							accountRows(account),
						),
					);
			}
			// The provider-wide cards already include unattributed spend.
			// Only split it out where we display individual subscriptions.
			for (const [providerID, group] of accountsByProvider) {
				const id = JSON.stringify([providerID, ""]);
				if (attributed?.month.has(id))
					providerCards.push(
						usageCard(
							`${quotaTitle(group[0])} · ${tr("Unattributed")}`,
							providerIcon(providerID),
							null,
							[],
							[
								...usageRows([id], attributed.days, attributed.month),
								...(attributed.status
									? [
											ui.text(tr(attributed.status), {
												size: 12,
												color: "text-weak",
											}),
										]
									: []),
							],
						),
					);
			}
			const providers = resource(`/api/provider${scope}`);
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
						connected.has(provider.integrationID) &&
						!subs?.rows?.some(
							(account) => account.providerID === provider.id,
						) &&
						!(provider.id === "opencode-go" && limits?.go) &&
						!(provider.id === "opencode" && limits?.budgets?.length),
				);
				for (const provider of others)
					providerCards.push(
						usageCard(
							provider.name,
							providerIcon(provider.integrationID ?? provider.id),
							null,
							[],
							[
								usageRow(tr("Quota not available"), "—"),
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
		} else if (tab === "Sessions") {
			armResetCountdown(false);
			const projectScan =
				owner && directory && project && session
					? history(owner, directory, session, from)
					: null;
			if (!projectScan) line(tr("Project session usage unavailable."));
			else {
				const scan = projectScan;
				if (scan.retryAt && !scan.legacy) failed = true;
				if (scan.stale) updating = true;
				if (scan.outdated) outdated = true;
				if (scan.status === UNAVAILABLE || scan.status === PARTIAL)
					line(tr(scan.status));
				else if (scan.status) loading(tr(scan.status));
				if (scan.legacy) {
					// Session.usage is the last step, not a session total. Desktop's
					// cost includes descendants and is independent of the period.
					if (Number.isFinite(session.cost) && session.cost > 0)
						nodes.push(
							usageRow(
								`${tr("This session")} · ${tr("All time")}`,
								money(session.cost),
							),
						);
					const stats = resource(
						`/api/experimental/session/stats?from=${from}&to=${snapshot}&project=${server.EncodeUri(project)}&timezone=UTC&tools=none`,
					);
					const data = stats?.json?.data;
					if (stats?.status === "error") failed = true;
					if (stats?.status === "loading") loading(tr("Loading usage…"));
					if (
						stats?.status === "ready" &&
						data?.range?.from === from &&
						(data.range.to === snapshot ||
							("stale" in stats && stats.stale && data.range.to < snapshot))
					) {
						const t = data.tokens;
						const usable = [
							t?.input,
							t?.output,
							t?.reasoning,
							t?.cache?.read,
							t?.cache?.write,
						].every((n) => Number.isSafeInteger(n) && n >= 0);
						nodes.push(
							usageCard(
								tr("Project statistics for this period"),
								"usage-chart",
								null,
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
				const showTokens = (value) =>
					Number.isFinite(value) ? compactTokens(value) : "—";
				const result = scan.rows;
				const currentRow = session
					? result.find((row) => row.id === session.id)
					: undefined;
				if (currentRow)
					nodes.push(
						ui.row({ w: "full", align: "start" }, [
							usageCard(
								currentRow.title,
								"usage-chart",
								null,
								[],
								[
									usageRow(tr("Tokens"), showTokens(currentRow.tokens)),
									usageRow(tr("Cached"), showTokens(currentRow.cached)),
									usageRow(tr("Cost"), money(currentRow.cost)),
									usageRow(tr("Updated"), localTimestamp(currentRow.updated)),
								],
							),
						]),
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
									ui.box(
										{
											clip: true,
											grow: 1,
											minW: 0,
											shrink: true,
											label: row.title,
											role: "link",
											cursor: "pointer",
											focusable: true,
											onPress: view.Handler(() =>
												sessionTabs.Open({
													server: owner,
													sessionId: row.id,
												}),
											),
										},
										[
											ui.text(row.title, {
												size: 15,
												weight: "semibold",
												w: "full",
												wrap: true,
											}),
										],
									),
									"usage-chart",
									null,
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
					const controls = [];
					const offset = scan.offset;
					function move(delta) {
						scan.offset = offset + delta;
						changed.Fire();
					}
					if (scan.offset > 0)
						controls.push(
							button(tr("Previous"), false, () => move(-SESSION_PAGE)),
						);
					controls.push(
						ui.text(
							`${scan.offset + 1}–${Math.min(scan.offset + SESSION_PAGE, rows.length)} / ${rows.length}`,
						),
					);
					if (scan.offset + SESSION_PAGE < rows.length)
						controls.push(button(tr("Next"), false, () => move(SESSION_PAGE)));
					nodes.push(ui.row({ gap: 8, align: "center" }, controls));
				}
			}
		} else if (tab === "Activity") {
			const zoneKey = `${today}:${system.UtcOffset(now)}:${revision}`;
			if (zoneKey !== rangeKey) {
				ranges = activityRanges(today, (ms) => system.UtcOffset(ms));
				rangeKey = zoneKey;
			}
			const rows = [];
			let complete = Boolean(owner);
			if (complete) {
				for (const { from, to, zone } of ranges) {
					const path = `/api/experimental/session/stats?from=${from}&to=${to}&timezone=${server.EncodeUri(zone)}&tools=none`;
					const res = read(path);
					const data = res.json?.data;
					if (res.status === "error") failed = true;
					if (res.status === "loading") pending = true;
					if (
						res.status !== "ready" ||
						data?.range?.from !== from ||
						(data.range.to !== to &&
							!("stale" in res && res.stale && data.range.to < to)) ||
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
							null,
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
			if (!complete) line(tr("Complete project history unavailable."));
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
					? ui.text(tr("Could not update. Showing earlier data."))
					: loadingBar(tr("Showing earlier data. Updating…")),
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
				ui.row({ justify: "end" }, [button(tr("Refresh"), false, refresh)]),
			);
		if (tab !== "Providers") armResetCountdown(false);
		return ui.col(
			{ h: "full", minH: 0, gap: 8, pad: 12, scrollY: true },
			nodes,
		);
	}
	function refresh() {
		generation++;
		snapshot = 0;
		reopen();
	}
	// Reopening reloads the server reads; history stays valid for its snapshot.
	function reopen() {
		armResetCountdown(false);
		cancelHistory();
		revision++;
		askedPrices.clear();
		priceFailed = false;
		listPriceRequest = null;
		changed.Fire();
	}
	ctx.AddSlot({
		id: "header",
		at: "session.header",
		render: (view, props) => {
			if (!props.active || !props.sessionId) return null;
			return ui.button({
				icon: "usage-chart",
				size: "small",
				variant: "ghost",
				label: tr("My usage"),
				help: tr("My usage"),
				onPress: view.Handler(() => {
					reopen();
					layout.OpenPanel("main", {
						sessionId: props.sessionId,
						mode: "select",
						pane: "side",
					});
				}),
			});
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
			const value = input?.trim();
			period = periods.includes(value) ? value : "7d";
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
