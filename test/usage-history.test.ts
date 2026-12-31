import { DatabaseSync } from "node:sqlite";
import type { Plugin } from "@opencode/plugin";
import { expect, it } from "vitest";
import { historyPage, MAX_MESSAGES, readPage } from "../src/usage-history.js";
import type { HistoryInput, HistoryPage } from "../src/usage-history-rpc.js";

const now = Date.UTC(2026, 11, 18, 12);
const start = now - 30 * 86400000;
const days = Array.from(
	{ length: 14 },
	(_, i) => now - (13 - i) * 86400000 - 43200000,
);
const anchor = { id: "root", projectID: "p", time: { created: 0 } };
const input = { sessionID: anchor.id, from: start, to: now };
const signal = new AbortController().signal;
const tokens = {
	input: 10,
	output: 4,
	reasoning: 1,
	cache: { read: 3, write: 2 },
};
const fields = {
	model: { providerID: "openai", id: "gpt" },
	credentialID: "a",
	tokens,
	cost: 1,
};

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY,project_id TEXT,parent_id TEXT,title TEXT,
 time_created INTEGER,time_updated INTEGER,time_archived INTEGER,fork_session_id TEXT,cost REAL,
 tokens_input INTEGER,tokens_output INTEGER,tokens_reasoning INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER);
 CREATE TABLE session_message(session_id TEXT,seq INTEGER,type TEXT,time_created INTEGER,data TEXT,PRIMARY KEY(session_id,seq));`);
	function session(
		id: string,
		created: number,
		updated: number,
		cost: number,
		parent: string | null = null,
		project = "p",
		fork: string | null = null,
	) {
		db.prepare(
			"INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,10,4,1,3,2)",
		).run(
			id,
			project,
			parent,
			id,
			created,
			updated,
			id === "archive" ? updated : null,
			fork,
			cost,
		);
	}
	session("root", 0, now, 900);
	let seq = 0;
	function message(id: string, type: string, created: number, extra: object) {
		db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?)").run(
			id,
			seq++,
			type,
			created,
			JSON.stringify(extra),
		);
	}
	function scan(request: HistoryInput = input) {
		const pages: HistoryPage[] = [];
		let cursor: HistoryInput["cursor"];
		do {
			const page = readPage(db, anchor, { ...request, cursor }, signal);
			expect(
				Buffer.byteLength(JSON.stringify({ output: page })),
			).toBeLessThanOrEqual(65536);
			expect(pages.length).toBeLessThan(40);
			pages.push(page);
			cursor = page.cursor;
		} while (cursor);
		return pages;
	}
	return { db, session, message, scan };
}

it("uses project, archive, active descendants and [from,to) without duplicating forks or running compactions", () => {
	const { db, session, message, scan } = fixture();
	session("archive", start, start + 1, 2);
	session("fresh", now - 5, now - 4, 3);
	session("child", start, start + 10, 4, "root");
	session("old", 0, start - 1, 1000);
	session("future", now, now, 1000);
	session("foreign", start, now - 1, 1000, null, "q");
	session("fork", start + 1, now, 600, null, "p", "root");
	message("fork", "assistant", start, {
		...fields,
		time: { completed: start + 2 },
		cost: 1000,
	});
	message("fork", "assistant", start + 2, fields);
	for (const at of [start - 1, start, now - 1, now]) {
		// An answer counts when it started, even if it ended in the next period.
		message("root", "assistant", at, {
			...fields,
			time: { completed: at + 1 },
		});
		message("root", "compaction", at, {
			...fields,
			status: "completed",
			time: { completed: now + 10 },
		});
		message("root", "compaction", at, { ...fields, status: "failed", cost: 2 });
		message("root", "compaction", at, {
			...fields,
			status: "running",
			cost: 1000,
		});
	}
	message("root", "assistant", start, fields);
	message("root", "user", start, fields);
	const [page] = scan();
	expect(page.status).toBe("ok");
	expect(
		page.sessions.map((s) => [s.id, s.tokens, s.cached, s.cost, s.updated]),
	).toEqual([
		["fork", 20, 3, 1, now],
		["root", 160, 24, 13, now],
		["fresh", 20, 3, 3, now - 4],
		["archive", 20, 3, 2, start + 1],
	]);
	const [today] = scan({ ...input, from: days[13] });
	expect(today.sessions).toMatchObject([
		{ id: "fresh", tokens: 20, cached: 3, cost: 3 },
		{ id: "root", tokens: 60, cached: 9, cost: 4 },
	]);
	expect(
		scan({ ...input, days })[0].accounts.map((a) => [a.day, a.cost, a.input]),
	).toEqual([
		[-1, 4, 40],
		[13, 2, 20],
	]);
	db.close();
});

it.each([true, false])(
	"uses indexed message activity even when the projector leaves time_updated stale (index: %s)",
	(indexed) => {
		const { db, session, message, scan } = fixture();
		if (indexed)
			db.exec(
				"CREATE INDEX message_time ON session_message(session_id, time_created)",
			);
		session("stale", 0, start - 1, 1);
		session("boundary", start + 1, now - 2, 2);
		const compaction = { ...fields, status: "completed" };
		message("stale", "compaction", start + 1, compaction);
		message("boundary", "assistant", now - 2, fields);
		for (let i = 0; i < MAX_MESSAGES; i++)
			message("boundary", "user", now - 2, {});
		message("boundary", "compaction", now + 1, compaction);
		const pages = scan();
		expect(pages.length).toBeGreaterThan(1);
		expect(pages.every((p) => p.status === "ok")).toBe(true);
		expect(
			pages
				.flatMap((p) => p.sessions)
				.map((s) => [s.id, s.cost, s.tokens, s.updated]),
		).toEqual([
			["boundary", 1, 20, now + 1],
			["stale", 1, 20, start + 1],
		]);
		const providers = scan({ ...input, days });
		expect(providers.every((p) => p.status === "ok")).toBe(true);
		expect(
			providers
				.flatMap((p) => p.accounts)
				.reduce((sum, r) => sum + (r.cost ?? 0), 0),
		).toBe(2);
		db.close();
	},
);

it("groups by provider, credential, model, reported price and exact local day across projects", () => {
	const { db, session, message, scan } = fixture();
	session("foreign", start, now - 1, 0, null, "other");
	message("foreign", "assistant", days[13] - 1, fields);
	message("root", "assistant", days[13], fields);
	message("root", "assistant", days[13], { ...fields, cost: 0 });
	message("root", "assistant", days[13], { ...fields, credentialID: "b" });
	message("root", "compaction", days[13], {
		...fields,
		status: "completed",
		model: { providerID: "cursor", id: "gpt" },
	});
	message("root", "compaction", days[13], {
		...fields,
		status: "failed",
		cost: 500,
	});
	message("root", "compaction", days[13], {
		...fields,
		status: "running",
		cost: 500,
	});
	message("root", "assistant", days[13], {
		...fields,
		credentialID: undefined,
	});
	message("root", "compaction", days[13], { status: "completed" });
	const [page] = scan({ ...input, days });
	expect(page.status).toBe("partial");
	expect(page.sessions).toEqual([]);
	expect(
		page.accounts.map((a) => [
			a.providerID,
			a.credentialID,
			a.day,
			a.input,
			a.output,
			a.read,
			a.write,
			a.cost,
		]),
	).toEqual([
		["openai", "a", 12, 10, 5, 3, 2, 1],
		["openai", "a", 13, 10, 5, 3, 2, 1],
		["openai", "a", 13, 10, 5, 3, 2, 0],
		["openai", "b", 13, 10, 5, 3, 2, 1],
		["cursor", "a", 13, 10, 5, 3, 2, 1],
		["openai", "", 13, 10, 5, 3, 2, 1],
	]);
	expect(scan()[0].status).toBe("partial");
	db.close();
});

it("preserves only known fields of assistant, compaction and lifetime totals", () => {
	const { db, session, message, scan } = fixture();
	session("fresh", start + 1, now - 1, 5);
	db.exec(
		"UPDATE session_v2 SET tokens_cache_read=NULL, cost=NULL WHERE id='fresh'",
	);
	message("root", "assistant", now - 1, {
		...fields,
		tokens: undefined,
		cost: 2,
	});
	message("root", "assistant", now - 1, {
		...fields,
		tokens: { input: 3, output: -1, reasoning: "bad", cache: { write: 5 } },
		cost: undefined,
	});
	message("root", "compaction", now - 1, {
		...fields,
		status: "completed",
		tokens: { output: 2 },
		cost: "unknown",
	});
	const [page] = scan();
	expect(page.status).toBe("partial");
	expect(page.sessions.map((r) => [r.id, r.tokens, r.cached, r.cost])).toEqual([
		["fresh", 17, undefined, undefined],
		["root", 10, undefined, 2],
	]);
	const [accounts] = scan({ ...input, days });
	expect(accounts.status).toBe("partial");
	expect(
		accounts.accounts.map((r) => [r.input, r.output, r.read, r.write, r.cost]),
	).toEqual([
		[undefined, undefined, undefined, undefined, 2],
		[3, 2, undefined, 5, undefined],
	]);
	db.close();
});

it("keeps a page complete for records without usage or a credential", () => {
	const { db, message, scan } = fixture();
	message("root", "assistant", now - 1, {
		...fields,
		tokens: undefined,
		cost: undefined,
		finish: "error",
	});
	message("root", "compaction", now - 1, { status: "failed" });
	message("root", "assistant", now - 1, {
		...fields,
		credentialID: undefined,
	});
	for (const request of [input, { ...input, days }]) {
		const [page] = scan(request);
		expect(page.status).toBe("ok");
		expect([...page.sessions, ...page.accounts]).toHaveLength(1);
	}
	message("root", "assistant", now - 1, {
		...fields,
		tokens: undefined,
		cost: undefined,
		finish: "stop",
	});
	for (const request of [input, { ...input, days }])
		expect(scan(request)[0].status).toBe("partial");
	db.close();
});

it.each(["cost", "input", "output", "reasoning", "read", "write"])(
	"marks a single missing assistant %s as partial",
	(name) => {
		const { db, message, scan } = fixture();
		const row = {
			...fields,
			tokens: { ...tokens, cache: { ...tokens.cache } },
		};
		Reflect.deleteProperty(
			name === "cost"
				? row
				: ["read", "write"].includes(name)
					? row.tokens.cache
					: row.tokens,
			name,
		);
		message("root", "assistant", now - 1, row);
		for (const request of [input, { ...input, days }])
			expect(scan(request)[0].status).toBe("partial");
		db.close();
	},
);

it("paginates escaped titles and identifiers below the actual wire limit", () => {
	const { db, message, session, scan } = fixture();
	for (let i = 0; i < 129; i++) {
		session(`${"\u0001".repeat(120)}${i}`, start, now - 1, 1);
		message("root", "assistant", now - 1, {
			...fields,
			credentialID: `${"\u0001".repeat(100)}${i}`,
			model: { providerID: "\u0002".repeat(100), id: "\u0003".repeat(100) },
		});
	}
	db.exec("UPDATE session_v2 SET title=printf('%.*c',160,char(1))");
	const sessions = scan();
	expect(sessions.length).toBeGreaterThan(3);
	expect(sessions.flatMap((p) => p.sessions)).toHaveLength(130);
	const accounts = scan({ ...input, days });
	expect(accounts.length).toBeGreaterThan(3);
	expect(accounts.flatMap((p) => p.accounts)).toHaveLength(129);
	db.close();
});

it("resumes at byte, row and message limits, skips oversized and corrupt data and checks cancellation", () => {
	const { db, message, scan } = fixture();
	const n = 2 * 1024 * 1024;
	const pad = n - Buffer.byteLength(JSON.stringify({ ...fields, content: "" }));
	for (const size of [pad, pad, pad + 1, pad])
		message("root", "assistant", now - 1, {
			...fields,
			content: "x".repeat(size),
		});
	const many = 2 * MAX_MESSAGES + 1; // spans two message-limit pages
	for (let i = 0; i < many; i++)
		message("root", "assistant", now - 1, {
			...fields,
			credentialID: `test-${i}`,
		});
	db.exec(
		`INSERT INTO session_message VALUES ('root',${many + 100},'assistant',1,'invalid')`,
	);
	const pages = scan();
	expect(pages.length).toBeGreaterThan(3);
	expect(pages.some((p) => p.status === "partial")).toBe(true);
	expect(
		pages.flatMap((p) => p.sessions).reduce((n, s) => n + (s.cost ?? 0), 0),
	).toBe(3 + many);
	const rows = scan({ ...input, days }).flatMap((p) => p.accounts);
	expect(rows.reduce((n, r) => n + (r.cost ?? 0), 0)).toBe(3 + many);
	const stop = new AbortController();
	stop.abort();
	expect(() => readPage(db, anchor, input, stop.signal)).toThrow();
	expect(() =>
		readPage(db, { ...anchor, time: { created: 1 } }, input, signal),
	).toThrow();
	expect(() =>
		readPage(db, { ...anchor, projectID: "other" }, input, signal),
	).toThrow();
	db.close();
});

it("rejects wrong context, unsupported versions and invalid ranges without exposing the source", async () => {
	const ctx = {
		app: { channel: "dev", version: "1.0" },
		location: { project: { id: "p" } },
		session: { get: async () => anchor },
	} as unknown as Plugin.Context;
	for (const request of [
		input,
		{ ...input, from: now },
		{ ...input, days: [0] },
		{ ...input, sessionID: "alien" },
		{ ...input, cursor: { row: 1, seq: -3 } },
	]) {
		expect(await historyPage(ctx, request, signal)).toEqual({
			status: "unavailable",
			sessions: [],
			accounts: [],
		});
	}
	const other = {
		...ctx,
		location: { project: { id: "q" } },
		app: { channel: "dev", version: "0.0.0-dev-1497" },
	} as unknown as Plugin.Context;
	expect(await historyPage(other, input, signal)).toEqual({
		status: "unavailable",
		sessions: [],
		accounts: [],
	});
	await expect(historyPage(ctx, input, AbortSignal.abort())).rejects.toThrow();
});

it("continues by sequence if the session becomes eligible for lifetime totals", () => {
	const { db, session, message } = fixture();
	session("moving", start, now, 777);
	for (let i = 0; i <= MAX_MESSAGES; i++)
		message("moving", "assistant", start + 1, fields);
	const first = readPage(db, anchor, input, signal);
	expect(first.sessions[0].cost).toBe(MAX_MESSAGES);
	expect(first.cursor?.seq).toBe(MAX_MESSAGES - 1);
	db.prepare("UPDATE session_v2 SET time_updated=? WHERE id='moving'").run(
		start + 2,
	);
	const next = readPage(db, anchor, { ...input, cursor: first.cursor }, signal);
	expect(next.sessions[0].cost).toBe(1);
	db.close();
});

it("scopes estimates to unassigned records in the half-open window", () => {
	const { db, message } = fixture();
	const rule = {
		providerID: "openai",
		first: "a",
		second: "b",
		percent: 70,
		from: start + 2,
		to: start + 4,
	};
	for (const n of [1, 2, 3, 4])
		message("root", "assistant", start + n, {
			...fields,
			credentialID: undefined,
		});
	message("root", "assistant", start + 2, fields);
	message("root", "assistant", start + 2, {
		...fields,
		model: { ...fields.model, providerID: "cursor" },
		credentialID: undefined,
	});
	const page = readPage(db, anchor, { ...input, days }, signal, rule);
	expect(page.accounts.filter((a) => a.estimate)).toEqual([
		expect.objectContaining({
			input: 14,
			cost: 1.4,
			credentialID: "a",
			estimate: { first: "a", second: "b", percent: 70 },
		}),
		expect.objectContaining({
			input: 6,
			credentialID: "b",
			estimate: { first: "a", second: "b", percent: 70 },
		}),
	]);
	expect(
		page.accounts.find((a) => a.credentialID === "a" && !a.estimate)?.input,
	).toBe(10);
	expect(
		page.accounts
			.filter((a) => a.estimate)
			.reduce((s, a) => s + (a.cost ?? 0), 0),
	).toBe(2);
	expect(
		page.accounts.find(
			(a) => !a.credentialID && !a.estimate && a.providerID === "openai",
		)?.input,
	).toBe(20);
	expect(
		page.accounts.find((a) => a.providerID === "cursor")?.estimate,
	).toBeUndefined();
	db.close();
});

it("paginates estimated pairs atomically and preserves all usage", () => {
	const { db, message } = fixture();
	const rule = {
		providerID: "openai",
		first: "a",
		second: "b",
		percent: 70,
		from: start,
		to: now,
	};
	for (let i = 0; i < 70; i++)
		message("root", "assistant", start + 1, {
			...fields,
			credentialID: undefined,
			model: { ...fields.model, id: `m${i}` },
		});
	let cursor: HistoryInput["cursor"];
	const sums = new Map<string, number>();
	do {
		const page = readPage(db, anchor, { ...input, days, cursor }, signal, rule);
		expect(page.accounts.length).toBeLessThanOrEqual(64);
		expect(page.accounts.length % 2).toBe(0);
		for (const row of page.accounts)
			sums.set(
				row.credentialID,
				(sums.get(row.credentialID) ?? 0) + (row.input ?? 0),
			);
		cursor = page.cursor;
	} while (cursor);
	expect([...sums]).toEqual([
		["a", 490],
		["b", 210],
	]);
	db.close();
});

it("requires opt-in for larger session replies and preserves the cursor", () => {
	const { db, session, scan } = fixture();
	for (let i = 0; i < 350; i++) session(`chat-${i}`, start, now - 1, 1);
	const legacy = scan();
	const wide = scan({ ...input, sessionRows: 160 });
	expect(legacy.every((page) => page.sessions.length <= 64)).toBe(true);
	expect(wide[0].sessions).toHaveLength(160);
	expect(wide.flatMap((page) => page.sessions)).toEqual(
		legacy.flatMap((page) => page.sessions),
	);
	db.close();
});

it("an Activity scan reads up to MAX_MESSAGES messages per page, not 256", () => {
	// Every page costs a connection, the storage check and an RPC round trip in the panel.
	expect(MAX_MESSAGES).toBeGreaterThanOrEqual(1024);
	const { db, session, message, scan } = fixture();
	session("long", start + 1, now - 1, 1);
	for (let i = 0; i < 2000; i++)
		message("long", i % 2 ? "assistant" : "user", now - 1, i % 2 ? fields : {});
	const pages = scan({ ...input, days });
	expect(pages.every((p) => p.status === "ok")).toBe(true);
	expect(pages.length).toBeLessThanOrEqual(3);
	expect(
		pages.flatMap((p) => p.accounts).reduce((sum, r) => sum + (r.cost ?? 0), 0),
	).toBe(1000);
	db.close();
});
