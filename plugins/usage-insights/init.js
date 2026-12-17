const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { localizedViews } = require("./view");

const tabs = ["Providers", "Sessions", "Activity"];
const { calendar, localDay, activityRanges } = require("./activity");

// History pages can contain large tool results. Fold each response before requesting the next.
const MESSAGE_LIMIT = 10;
const SESSION_PAGE = 50;

function pageReader(server, owner, active) {
	return async function pages(path, visit) {
		const seen = new Set();
		let cursor;
		do {
			if (!active()) throw Error();
			const query = cursor
				? `&cursor=${server.EncodeUri(cursor)}`
				: "&order=desc";
			const response = await server.RequestAsync(
				"GET",
				path + query,
				undefined,
				{ server: owner },
			);
			if (
				!active() ||
				!response.ok ||
				!Array.isArray(response.json?.data) ||
				!response.json.cursor
			)
				throw Error();
			for (const item of response.json.data) visit(item);
			cursor = response.json.cursor.next;
			if (cursor && seen.has(cursor)) throw Error();
			seen.add(cursor);
		} while (cursor);
	};
}

function messagePath(server, id, type) {
	return `/api/session/${server.EncodeUri(id)}/message?limit=${MESSAGE_LIMIT}&type=${type}`;
}

async function sessionRows(server, pages, project, from, to, progress) {
	const parents = new Map();
	await pages(
		`/api/session?limit=50&project=${server.EncodeUri(project)}`,
		({ id, parentID, title, time, tokens, cost }) => {
			parents.set(id, { id, parentID, title, time, tokens, cost });
		},
	);
	const totals = new Map();
	let done = 0;
	for (const session of parents.values()) {
		done++;
		if (session.time.created >= to || session.time.updated < from) continue;
		let root = session;
		const ancestors = new Set();
		while (parents.has(root.parentID) && !ancestors.has(root.id)) {
			ancestors.add(root.id);
			root = parents.get(root.parentID);
		}
		const row = totals.get(root.id) ?? {
			id: root.id,
			title: root.title || root.id,
			updated: 0,
			tokens: 0,
			cached: 0,
			cost: 0,
		};
		let hasUsage = false;
		function add(item) {
			const t = item.tokens;
			if (t) {
				const count = tokenCount(t);
				if (count) hasUsage = true;
				row.tokens += count;
				row.cached += t.cache.read;
			}
			if (item.cost) hasUsage = true;
			row.cost += item.cost ?? 0;
		}
		if (session.time.created >= from && session.time.updated < to) add(session);
		else
			for (const type of ["assistant", "compaction"]) {
				await pages(messagePath(server, session.id, type), (m) => {
					const at =
						type === "assistant"
							? (m.time.completed ?? m.time.created)
							: m.time.created;
					if (
						m.type === type &&
						!(type === "compaction" && m.status === "running") &&
						at >= from &&
						at < to
					)
						add(m);
				});
			}
		if (hasUsage) {
			row.updated = Math.max(row.updated, session.time.updated);
			totals.set(row.id, row);
		}
		progress(totals, done, parents.size);
	}
	return sortedRows(totals);
}

function sortedRows(totals) {
	return [...totals.values()].sort((a, b) => b.updated - a.updated);
}

const CACHE_VERSION = 1;
const BUCKET_MS = 30 * 60_000;
const EMPTY_TOKENS = {
	input: 0,
	output: 0,
	reasoning: 0,
	cache: { read: 0, write: 0 },
};

function tokenCount(t) {
	return t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
}

module.exports = plugin.defineWindow((ctx) => {
	const server = ctx.GetService("Server");
	const servers = ctx.GetService("Servers");
	const sessions = ctx.GetService("Sessions");
	const composer = ctx.GetService("Composer");
	const system = ctx.GetService("System");
	const i18n = ctx.GetService("I18n");
	const tr = (key, args) => i18n.T(key, args);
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
	const periods = ["today", "7d", "30d", "month"];
	const labels = ["Today", "Last 7 days", "Last 30 days", "This month"];
	let period = "7d";
	let subscriptions;
	let resetPending = false;
	function quotas(owner, directory, now) {
		const key = JSON.stringify([owner, directory, revision]);
		if (
			subscriptions?.key === key &&
			now - subscriptions.at < (subscriptions.error ? 30000 : 300000)
		)
			return subscriptions;
		const entry = { key, at: now, rows: undefined, error: "" };
		subscriptions = entry;
		function load(retry) {
			if (subscriptions !== entry) return;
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
				entry.error = tr("My usage requires server-write permission");
			} else if (response?.ok && Array.isArray(rows)) {
				entry.rows = rows;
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
	// `null` marks a model the catalog does not know; Refresh asks again.
	let listPrices = new Map();
	let listPriceRequest = null;
	function requestListPrices(owner, directory, models) {
		if (listPriceRequest || !owner || !models.length) return;
		const request = server
			.RpcAsync(
				"my-usage-subscriptions",
				"prices",
				{ models },
				{ server: owner, directory },
			)
			.then((response) => {
				const rows = response.json?.output ?? response.json;
				if (!response.ok || !Array.isArray(rows)) throw Error();
				return rows;
			})
			.catch(() => [])
			.then((rows) => {
				if (listPriceRequest !== request) return;
				for (const model of models) listPrices.set(model, null);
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
	let usageScan;
	let projectScan;
	// Per-session usage in 30-minute buckets, kept across reloads and restarts.
	const usageCache = ctx.GetService("Store").Value("session-usage", null);
	function saveUsage(owner, sessions) {
		const saved = usageCache.Get();
		const owners = saved?.v === CACHE_VERSION ? { ...saved.owners } : {};
		owners[owner] = sessions;
		usageCache.Set({ v: CACHE_VERSION, owners });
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
		const today = localDay(now, system.UtcOffset(now));
		const stamp = JSON.stringify([key, today, period, revision]);
		if (stamp !== snapshotKey) {
			snapshotKey = stamp;
			snapshot = now;
		}
		function resource(path) {
			return owner && directory
				? server.Resource(path, revision, false, { server: owner })
				: null;
		}
		const jump =
			period === "month"
				? Number(calendar(today, [])[364].date.slice(-2)) - 1
				: period === "30d"
					? 29
					: period === "7d"
						? 6
						: 0;
		const midnight = (today - jump) * 86400000;
		const guess = midnight - system.UtcOffset(midnight) * 1000;
		const from = midnight - system.UtcOffset(guess) * 1000;
		const project = session?.projectId;
		const current =
			session && resource(`/api/session/${server.EncodeUri(session.id)}`);
		const info = current?.status === "ready" ? current.json?.data : null;
		const nodes = [];
		const line = (text) => nodes.push(ui.text(text));
		let failed = false;
		const failure = (text) => {
			failed = true;
			line(tr(text));
		};
		const loading = (text) => nodes.push(loadingBar(text));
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
							period = event.value;
							changed.Fire();
						}
					}),
				}),
			);
		if (tab === "Providers") {
			const providerCards = [];
			const limitsPath = `/api/experimental/usage/limits?location%5Bdirectory%5D=${server.EncodeUri(directory)}`;
			const limitsResource =
				owner && directory
					? server.Resource(limitsPath, revision, false, { server: owner })
					: null;
			const limits = limitsResource?.json?.data ?? limitsResource?.json;
			const subs = owner && directory ? quotas(owner, directory, now) : null;
			const priceResource = resource(
				`/api/model?location%5Bdirectory%5D=${server.EncodeUri(directory)}`,
			);
			const prices = new Map();
			const missingPrices = new Set();
			if (priceResource?.status === "ready")
				for (const model of priceResource.json?.data ?? []) {
					const tier = model.cost?.[0];
					if (tier) prices.set(`${model.providerID}/${model.modelID}`, tier);
				}
			// Provider price first; a zero or missing one falls back to the list price.
			function priceFor(model) {
				const own = prices.get(model);
				if (own && (own.input > 0 || own.output > 0)) return own;
				const list = listPrices.get(model);
				if (list === undefined && priceResource?.status === "ready")
					missingPrices.add(model);
				return list ?? own;
			}
			const offset = system.UtcOffset(snapshot);
			const dayMs = 86400000;
			const zoneMinutes = Math.abs(offset) / 60;
			const zone =
				offset === 0
					? "UTC"
					: `${offset < 0 ? "-" : "+"}${String(Math.floor(zoneMinutes / 60)).padStart(2, "0")}:${String(zoneMinutes % 60).padStart(2, "0")}`;
			const todayStart =
				Math.floor((snapshot + offset * 1000) / dayMs) * dayMs - offset * 1000;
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
				} else {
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
				const resource = server.Resource(statsPath, revision, false, {
					server: owner,
				});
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
					: providerStats(
							todayStart - (13 - index) * dayMs,
							todayStart - (12 - index) * dayMs,
						),
			);

			const month = providerStats(todayStart - 29 * dayMs, snapshot);
			function credentialStats() {
				const key = JSON.stringify([owner, snapshot, revision]);
				if (usageScan?.key === key) return usageScan.totals ?? usageScan.status;
				const end = snapshot;
				const start = todayStart - 29 * dayMs;
				const saved = usageCache.Get();
				// Sessions unchanged since the last scan reuse their saved buckets;
				// only new or updated ones load messages again.
				const known =
					saved?.v === CACHE_VERSION ? (saved.owners?.[owner] ?? {}) : {};
				function tally(ids, source) {
					const days = Array.from({ length: 14 }, () => new Map());
					const month = new Map();
					for (const id of ids) {
						const cached = source[id];
						if (!cached) continue;
						for (const [
							q,
							account,
							model,
							cost,
							input,
							output,
							read,
							write,
						] of cached[1]) {
							const at = q * BUCKET_MS;
							if (at < start || at >= end) continue;
							const tokens = {
								input,
								output,
								reasoning: 0,
								cache: { read, write },
							};
							addUsage(month, account, tokens, cost, model);
							const day = 13 + Math.floor((at - todayStart) / dayMs);
							if (day >= 0) addUsage(days[day], account, tokens, cost, model);
						}
					}
					return { days, month };
				}
				const entry = {
					key,
					status: "Loading session usage…",
					totals: Object.keys(known).length
						? tally(Object.keys(known), known)
						: undefined,
					processed: 0,
					total: 0,
				};
				usageScan = entry;
				const pages = pageReader(server, owner, () => usageScan === entry);
				async function scan() {
					const ids = [];
					const fresh = {};
					const stale = [];
					await pages("/api/session?limit=50", ({ id, time, tokens, cost }) => {
						if (
							time.updated < start ||
							time.created >= end ||
							!(tokenCount(tokens ?? EMPTY_TOKENS) > 0 || cost > 0)
						)
							return;
						ids.push(id);
						const cached = known[id];
						if (cached?.[0] === time.updated) fresh[id] = cached;
						else stale.push({ id, updated: time.updated });
					});
					entry.total = stale.length;
					entry.totals = tally(ids, known);
					if (usageScan === entry) changed.Fire();
					let lastDraw = system.Now();
					let lastSave = 0;
					for (const item of stale) {
						const buckets = new Map();
						for (const type of ["assistant", "compaction"]) {
							await pages(messagePath(server, item.id, type), (msg) => {
								const at = msg.time.completed ?? msg.time.created;
								if (
									!msg.credentialID ||
									!msg.model ||
									!msg.tokens ||
									at < start ||
									(type === "compaction" && msg.status !== "completed")
								)
									return;
								const t = msg.tokens;
								const q = Math.floor(at / BUCKET_MS);
								const account = JSON.stringify([
									msg.model.providerID,
									msg.credentialID,
								]);
								const model = `${msg.model.providerID}/${msg.model.id}`;
								const priced = msg.cost > 0;
								const id = JSON.stringify([q, account, model, priced]);
								const row = buckets.get(id) ?? [
									q,
									account,
									model,
									0,
									0,
									0,
									0,
									0,
								];
								if (priced) row[3] += msg.cost;
								row[4] += t.input;
								row[5] += t.output + t.reasoning;
								row[6] += t.cache.read;
								row[7] += t.cache.write;
								buckets.set(id, row);
							});
						}
						fresh[item.id] = [item.updated, [...buckets.values()]];
						entry.processed++;
						if (entry.processed - lastSave >= 50) {
							lastSave = entry.processed;
							saveUsage(owner, { ...known, ...fresh });
						}
						if (system.Now() - lastDraw >= 500) {
							entry.totals = tally(ids, { ...known, ...fresh });
							lastDraw = system.Now();
							if (usageScan === entry) changed.Fire();
						}
					}
					// Sessions gone from the list or out of the window drop out here.
					saveUsage(owner, fresh);
					return tally(ids, fresh);
				}
				scan()
					.then((result) => {
						entry.totals = result;
						entry.status = "";
					})
					.catch(() => {
						entry.totals = undefined;
						entry.status = "Could not load session usage. Try Refresh.";
					})
					.finally(() => {
						if (usageScan === entry) changed.Fire();
					});
				return entry.totals ?? entry.status;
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
			const attributed = accounts.some((a) => a.connectionId)
				? credentialStats()
				: null;
			function value(map, ids) {
				if (!map) return "—";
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
				return `${priced ? money(cost) : "—"} · ${compactTokens(tokens)} ${tr("tokens")}`;
			}
			function usageRows(ids, days = trend, monthly = month) {
				return [
					usageRow(tr("Today"), value(days[13], ids)),
					usageRow(tr("Yesterday"), value(days[12], ids)),
					usageRow(
						tr("Usage Trend"),
						sparkline(
							days.map((map) =>
								ids.reduce((sum, id) => sum + (map?.get(id)?.tokens ?? 0), 0),
							),
						),
					),
					usageRow(tr("Last 30 Days"), value(monthly, ids)),
				];
			}
			function resetLabel(at) {
				return at && at > now ? localTimestamp(at) : tr("Not started");
			}
			if (limits?.go) {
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
			if (Array.isArray(limits?.budgets) && limits.budgets.length) {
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
				failed = true;
				line(
					tr("Could not load subscription quotas: {{reason}}. Try Refresh.", {
						reason: subs.error,
					}),
				);
			} else if (!subs?.rows) loading(tr("Loading subscription quotas…"));
			function quotaTitle(account) {
				if (account.providerID === "openai") return "OpenAI (Codex)";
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
			function accountRows(account) {
				const rows =
					account.connectionId && attributed && typeof attributed !== "string"
						? usageRows(
								[JSON.stringify([account.providerID, account.connectionId])],
								attributed.days,
								attributed.month,
							)
						: [];
				if (account.connectionId && typeof attributed === "string")
					rows.push(ui.text(tr(attributed), { size: 12, color: "text-weak" }));
				else if (account.connectionId && usageScan?.status && usageScan.total)
					rows.push(
						ui.text(
							tr("Partial usage: {{done}}/{{total}} sessions", {
								done: usageScan.processed,
								total: usageScan.total,
							}),
							{ size: 12, color: "text-weak" },
						),
					);
				if (account.providerID !== "openai") return rows;
				const bound = boundCredits(account);
				if (bound.mismatch) {
					failed = true;
					rows.push(
						ui.text(tr("Reset data belongs to another account. Try Refresh."), {
							size: 12,
							color: "text-weak",
						}),
					);
					return rows;
				}
				const credits = bound.credits;
				if (!credits) {
					failed = true;
					rows.push(
						usageRow(
							tr("Rate Limit Resets"),
							tr("Reset availability unknown. Try Refresh."),
						),
					);
					return rows;
				}
				rows.push(
					usageRow(
						tr("Rate Limit Resets"),
						tr("{{n}} available", { n: credits.availableCount }),
					),
				);
				const usable = nearestCredit(credits.entries, now);
				for (const credit of credits.entries)
					rows.push(
						ui.text(
							credit.expiresAt
								? tr("Expires {{date}}", {
										date: localTimestamp(credit.expiresAt),
									})
								: tr("Expiry date unavailable"),
							{ size: 12, color: "text-weak", py: 2 },
						),
					);
				if (usable)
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
											title: tr("Apply Codex reset?"),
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
											connectionId: credits.connectionId,
											accountId: credits.accountId,
											creditId: usable.id,
										},
										{ server: owner, directory },
									);
									const result = res.json?.output ?? res.json;
									await dialog.AlertAsync({
										title: tr("Codex reset"),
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
				if (
					credits.availableCount >
					credits.entries.filter((credit) => credit.id).length
				)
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
								),
							),
							accountRows(account),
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
								...usageRows([provider.id]),
							],
						),
					);
			} else if (
				providers?.status === "loading" ||
				integrations?.status === "loading"
			)
				loading(tr("Loading connected providers…"));
			else failure("Could not load connected providers. Try Refresh.");
			if (limitsResource?.status === "loading" && !subs?.rows?.length)
				loading(tr("Loading quotas…"));
			nodes.push(...cardRows(providerCards, width));
			requestListPrices(owner, directory, [...missingPrices]);
			if (limitsResource?.status === "error")
				failure("Could not load OpenCode limits. Try Refresh.");
			if (
				limitsResource?.status === "ready" &&
				(limitsResource.json?.data === null ||
					(!limits?.go && !limits?.budgets?.length))
			)
				line(tr("No Go or Console quota data available."));
		} else if (tab === "Sessions") {
			const scanKey = JSON.stringify([
				owner,
				project,
				from,
				snapshot,
				revision,
			]);
			if (owner && project && projectScan?.key !== scanKey) {
				const entry = {
					key: scanKey,
					rows: [],
					offset: 0,
					status: "Loading session usage…",
					done: 0,
					total: 0,
				};
				projectScan = entry;
				const active = () => projectScan === entry;
				let lastDraw = system.Now();
				sessionRows(
					server,
					pageReader(server, owner, active),
					project,
					from,
					snapshot,
					(totals, done, total) => {
						if (!active() || system.Now() - lastDraw < 500) return;
						lastDraw = system.Now();
						entry.rows = sortedRows(totals);
						entry.done = done;
						entry.total = total;
						changed.Fire();
					},
				)
					.then((rows) => {
						if (!active()) return;
						entry.rows = rows;
						entry.status = "";
						changed.Fire();
					})
					.catch(() => {
						if (!active()) return;
						entry.status = "Could not load session usage. Try Refresh.";
						changed.Fire();
					});
			}
			const scan = owner && project ? projectScan : null;
			if (!scan) line(tr("Project session usage unavailable."));
			else {
				if (scan.status.startsWith("Could not")) failure(scan.status);
				else if (scan.status)
					loading(
						scan.total
							? tr("Partial usage: {{done}}/{{total}} sessions", {
									done: scan.done,
									total: scan.total,
								})
							: tr(scan.status),
					);
				const result = scan.rows;
				const currentRow = session
					? result.find((row) => row.id === session.id)
					: undefined;
				if (currentRow)
					nodes.push(
						ui.row({ w: "full", align: "start" }, [
							usageCard(
								info?.title ?? currentRow.title,
								"usage-chart",
								null,
								[],
								[
									usageRow(tr("Tokens"), compactTokens(currentRow.tokens)),
									usageRow(tr("Cached"), compactTokens(currentRow.cached)),
									usageRow(tr("Cost"), money(currentRow.cost)),
									usageRow(tr("Updated"), localTimestamp(currentRow.updated)),
								],
							),
						]),
					);
				const rows = result.filter((row) => row.id !== currentRow?.id);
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
										usageRow(tr("Tokens"), compactTokens(row.tokens)),
										usageRow(tr("Cached"), compactTokens(row.cached)),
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
					const res = server.Resource(path, revision, false, {
						server: owner,
					});
					const data = res.json?.data;
					if (
						res.status !== "ready" ||
						data?.range?.from !== from ||
						data.range.to !== to ||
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
		if (failed)
			nodes.splice(
				1,
				0,
				ui.row({ justify: "end" }, [button(tr("Refresh"), false, refresh)]),
			);
		return ui.col(
			{ h: "full", minH: 0, gap: 8, pad: 12, scrollY: true },
			nodes,
		);
	}
	function refresh() {
		projectScan = undefined;
		usageScan = undefined;
		subscriptions = undefined;
		revision++;
		listPrices = new Map();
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
					refresh();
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
		onClose: refresh,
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
			refresh();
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
