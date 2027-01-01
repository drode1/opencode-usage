import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getHeapStatistics } from "node:v8";
import { usagePrices } from "../src/model-prices.ts";
import { historyPage } from "../src/usage-history.ts";
import { loadGui } from "./gui-module.ts";
import {
	cost,
	expected,
	measure,
	messages,
	modelRegistry,
	now,
	providerCost,
	providerTokens,
	sequence,
	sessions,
} from "./usage-history-fixture.mjs";

const limit = getHeapStatistics().heap_size_limit;
assert.equal(limit, 67108864);
const mode = process.argv[2] ?? "panel";
if (process.argv[3] !== "--reader") {
	await measure(mode);
	process.exit(0);
}
const root = process.env.XDG_DATA_HOME;
assert(
	root &&
		dirname(root) === process.cwd() &&
		/^\.usage-synthetic-\w{6}$/.test(basename(root)),
);
const file = join(root, "opencode", "opencode.db");
assert.equal(realpathSync(file), file);
const current = { id: "s0", projectId: "project", serverId: "server" };
const anchor = { id: "s0", projectID: "project", time: { created: 0 } };
const signal = new AbortController().signal;
const context = {
	app: { version: "0.0.0-dev-1497", channel: "dev" },
	location: { project: { id: "project" } },
	session: { get: async () => anchor },
};
// This connection stands in for the server's already-open database.
const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
let peak = 0,
	largest = 0,
	loads = 0,
	active = 0,
	overlap = 0;
let rss = 0;
const sample = () => {
	peak = Math.max(peak, getHeapStatistics().used_heap_size);
	rss = Math.max(rss, process.memoryUsage.rss());
};
const sums = {
	sessions: 0,
	tokens: 0,
	cached: 0,
	cost: 0,
	providerTokens: 0,
	providerCost: 0,
};
async function page(input) {
	loads++;
	const value = await historyPage(context, input, signal);
	assert.equal(value.status, "ok");
	for (const row of value.accounts) {
		assert.equal(row.providerID, "openai");
		assert.equal(row.credentialID, "test");
		assert.equal(row.day, 13);
		sums.providerTokens += row.input + row.output + row.read + row.write;
		sums.providerCost += row.cost;
	}
	for (const row of value.sessions) {
		if (row.id === "s0") {
			sums.tokens += row.tokens;
			sums.cached += row.cached;
			sums.cost += row.cost;
		} else {
			const index = Number(row.id.slice(1));
			assert.deepEqual(row, {
				id: `s${index}`,
				title: `Чат ${index}`,
				updated: now - index - 1,
				tokens: 39,
				cached: 11,
				cost: index / 1024,
			});
			sums.sessions++;
		}
	}
	return value;
}
function response(text) {
	const json = JSON.parse(text);
	sample();
	return { ok: true, text, json, status: "ready" };
}
function reply(output) {
	const text = JSON.stringify({ output });
	checkWire(text);
	return response(text);
}
function checkWire(text) {
	largest = Math.max(largest, Buffer.byteLength(text));
	assert(largest <= 65536);
	assert(!/native|summary|content|tool|metadata/.test(text));
}
function verify(round, providers = round) {
	assert.deepEqual(sums, {
		sessions: (sessions - 1) * round,
		tokens: expected * round,
		cached: sequence * 11 * round,
		cost: cost * round,
		providerTokens: providerTokens * providers,
		providerCost: providerCost * providers,
	});
}
const timings = {
	providers: [],
	sessions: [],
	warmProviders: [],
	warmSessions: [],
};
function timer(key) {
	const start = process.cpuUsage();
	const wall = performance.now();
	const requests = loads;
	return () => {
		const { user, system } = process.cpuUsage(start);
		timings[key].push([
			loads - requests,
			Math.round((user + system) / 1000),
			Math.round(performance.now() - wall),
		]);
	};
}
const rssStart = process.memoryUsage.rss();
function stats(round) {
	console.log(
		JSON.stringify({
			mode,
			round,
			limit,
			peak,
			largest,
			loads,
			overlap,
			sessions,
			messages,
			expected,
			cost,
			providerTokens,
			providerCost,
			rssStart,
			rss,
			rssEnd: process.memoryUsage.rss(),
			maxRSS: process.resourceUsage().maxRSS * 1024,
			timings,
		}),
	);
}
if (mode === "server") {
	const days = Array.from(
		{ length: 14 },
		(_, i) => now - (13 - i) * 86400000 - 43200000,
	);
	for (let n = 1; n <= 6; n++) {
		for (const byAccount of [true, false]) {
			const stop = timer(byAccount ? "providers" : "sessions");
			let cursor;
			do {
				const data = await page({
					sessionID: current.id,
					from: now - 30 * 86400000,
					to: now,
					days: byAccount ? days : undefined,
					cursor,
				});
				const wire = JSON.stringify({ output: data });
				checkWire(wire);
				sample();
				cursor = data.cursor;
			} while (cursor);
			stop();
		}
		verify(n);
		if (n === 1 || n === 6) stats(n);
	}
	db.close();
	process.exit(0);
}
let hold;
const server = {
	EncodeUri: encodeURIComponent,
	OnEvent: () => ({ Connect() {} }),
	Resource(path) {
		assert(!/^\/api\/(model|session)/.test(path));
		if (path.includes("/stats"))
			return { status: "ready", json: { data: { models: [] } } };
		return { status: "ready", json: { data: [] } };
	},
	async RequestAsync() {
		assert.fail("unexpected direct request");
	},
	async RpcAsync(id, method, input) {
		if (method === "quotas")
			return reply([
				{
					providerID: "openai",
					connectionId: "test",
					account: "fixture",
					rows: [],
					resetCredits: { availableCount: 0, entries: [] },
				},
			]);
		if (method === "prices") {
			assert.deepEqual(Array.from(input.models), ["openai/fixture"]);
			return reply(
				await usagePrices(
					{ list: async () => ({ data: modelRegistry() }) },
					input.models,
					signal,
				),
			);
		}
		assert.equal(id, "my-usage-history");
		assert.equal(method, "page");
		active++;
		overlap = Math.max(overlap, active);
		try {
			if (hold) {
				await hold;
				return reply({
					status: "ok",
					accounts: [],
					sessions: [],
					cursor: { row: 1, seq: 1 },
				});
			}
			return reply(await page(input));
		} finally {
			active--;
		}
	},
};
let render, close, changePeriod;
const buttons = new Map();
const cells = [];
const ui = {
	button: (props) => buttons.set(props.text, props.onPress),
	text: (v) => cells.push(v),
	row() {},
	col() {},
	box() {},
	hex: (x) => x,
	icon() {},
	select(props) {
		changePeriod = props.onChange;
	},
};
let saved = {};
const services = {
	Server: server,
	Models: { Get: () => ({}) },
	Store: {
		Value: () => ({
			Get: () => saved,
			Set(value) {
				// Written to disk as JSON, so a saved view must survive it.
				saved = JSON.parse(JSON.stringify(value));
			},
		}),
	},
	System: { Now: () => now, UtcOffset: () => 0 },
	Sessions: { Get: () => current },
	I18n: { T: (k) => k, Has: () => false, Date: () => "" },
};
const ctx = {
	GetService: (key) => services[key],
	CreateSignal: () => ({ Fire() {} }),
	BindHotState() {},
	AddSlot() {},
	AddDialog() {},
	AddCommand() {},
	AddPanel(panel) {
		render = panel.render;
		close = panel.onClose;
	},
};
loadGui("init", {
	"@opencode/plugin": { defineWindow: (register) => register(ctx) },
	"@opencode/ui": ui,
});
function draw() {
	cells.length = 0;
	buttons.clear();
	render(
		{ Handler: (fn) => fn },
		{ sessionId: current.id, directory: "/fixture", width: 620 },
	);
	sample();
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
for (let i = 0; i < 6; i++) {
	const warm = i % 2;
	current.serverId = `server-${Math.floor(i / 2)}`;
	const beforeProviders = loads;
	const stopProviders = timer(warm ? "warmProviders" : "providers");
	draw();
	if (warm) {
		// A reopened panel shows the totals it just counted and does not ask again.
		assert(cells.some((c) => c.includes("$267357.0762 · 936K tokens")));
	}
	await settle();
	draw();
	await settle();
	draw();
	await settle();
	draw();
	stopProviders();
	assert(
		cells.some((c) => c.includes("$267357.0762 · 936K tokens")),
		`wrong provider usage: ${cells.join(" ")}`,
	);
	assert(warm ? loads === beforeProviders : loads - beforeProviders < 391);
	const beforeSessions = loads;
	const stopSessions = timer(warm ? "warmSessions" : "sessions");
	buttons.get("Sessions")();
	draw();
	await settle();
	draw();
	stopSessions();
	assert(
		cells.includes("Чат 0") &&
			cells.includes("24.2K") &&
			cells.includes("$187.998") &&
			cells.includes("1–50 / 23391"),
	);
	assert(warm ? loads === beforeSessions : loads - beforeSessions < 391);
	verify(Math.floor(i / 2) + 1);
	buttons.get("Next")();
	draw();
	assert(cells.includes("51–100 / 23391"));
	buttons.get("Providers")();
	close();
}
stats(3);
// Switch between two large periods under the same heap cap. Going back
// must scan again because the cache holds only one large session list.
draw();
buttons.get("Sessions")();
draw();
for (const [index, value] of ["30d", "7d"].entries()) {
	const prior = loads;
	changePeriod({ value });
	draw();
	await settle();
	draw();
	assert(loads > prior);
	assert(cells.includes("1–50 / 23391"));
	verify(4 + index, 3);
}
close();
current.serverId = "pending";
const before = loads;
let release;
hold = new Promise((resolve) => {
	release = resolve;
});
draw();
await settle();
draw();
assert.equal(active, 1);
for (let i = 0; i < 100; i++) {
	buttons.get(i % 2 ? "Providers" : "Sessions")();
	draw();
}
close();
release();
await settle();
assert.equal(active, 0);
assert.equal(loads, before);
assert.equal(overlap, 1);
db.close();
console.log(JSON.stringify({ periodSwitchPeak: peak, overlap }));
