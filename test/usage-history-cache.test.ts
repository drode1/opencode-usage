import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cachedPage, MAX_MESSAGES } from "../src/usage-history.js";
import { CACHE_FILE } from "../src/usage-history-cache.js";
import type { HistoryInput, HistoryPage } from "../src/usage-history-rpc.js";

const now = Date.UTC(2026, 11, 18, 12);
const from = now - 30 * 86400000;
const days = Array.from(
	{ length: 14 },
	(_, i) => now - (13 - i) * 86400000 - 43200000,
);
const anchor = { id: "root", projectID: "p", time: { created: 0 } };
const fields = {
	model: { providerID: "openai", id: "gpt" },
	credentialID: "a",
	tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 } },
	cost: 1,
};

let dir: string;
let source: string;
let cache: string;
let db: DatabaseSync;
let serial: number;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "usage-cache-"));
	source = join(dir, "opencode.db");
	cache = join(dir, CACHE_FILE);
	db = new DatabaseSync(source);
	db.exec(`PRAGMA journal_mode=WAL;
	CREATE TABLE session_v2 (id TEXT PRIMARY KEY,project_id TEXT,parent_id TEXT,title TEXT,
	 time_created INTEGER,time_updated INTEGER,fork_session_id TEXT,cost REAL,tokens_input INTEGER,
	 tokens_output INTEGER,tokens_reasoning INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER);
	CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,
	 time_created INTEGER,time_updated INTEGER,data TEXT, UNIQUE(session_id,seq));
	INSERT INTO session_v2 VALUES ('root','p',NULL,'root',0,${now},NULL,0,0,0,0,0,0)`);
	serial = 0;
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function session(id: string) {
	db.prepare(
		"INSERT INTO session_v2 VALUES (?,'p',NULL,?,0,?,NULL,0,0,0,0,0,0)",
	).run(id, id, now);
}

function message(sessionID = "root", data: object = fields) {
	const seq = serial++;
	db.prepare(
		"INSERT INTO session_message VALUES (?,?,'assistant',?,?,?,?)",
	).run(
		`m${seq}`,
		sessionID,
		seq,
		now - 1000,
		now - 1000,
		JSON.stringify(data),
	);
}

// One transaction: thousands of autocommit WAL writes exceed the CI timeout.
function fill(
	count: number,
	sessionOf: (index: number) => string = () => "root",
) {
	const insert = db.prepare(
		"INSERT INTO session_message VALUES (?,?,'assistant',?,?,?,?)",
	);
	db.exec("BEGIN");
	for (let i = 0; i < count; i++) {
		const seq = serial++;
		insert.run(
			`m${seq}`,
			sessionOf(i),
			seq,
			now - 1000,
			now - 1000,
			JSON.stringify(fields),
		);
	}
	db.exec("COMMIT");
}

function scan(path = cache, request: Partial<HistoryInput> = { days }) {
	const pages: HistoryPage[] = [];
	let cursor: HistoryInput["cursor"];
	do {
		const page = cachedPage(
			DatabaseSync,
			source,
			path,
			anchor,
			{ sessionID: "root", from, to: now, cursor, ...request },
			new AbortController().signal,
		);
		pages.push(page);
		cursor = page.cursor;
		expect(pages.length).toBeLessThan(40);
	} while (cursor);
	const rows = pages.flatMap((p) => [...p.accounts, ...p.sessions]);
	return {
		pages: pages.length,
		status: pages.some((p) => p.status === "partial") ? "partial" : "ok",
		cost: rows.reduce((sum, row) => sum + (row.cost ?? 0), 0),
		rows: rows.length,
	};
}

// A cache that cannot be opened: every page reads opencode.db only.
const direct = (request?: Partial<HistoryInput>) =>
	scan(join(dir, "none", "x.db"), request);

function rows() {
	const own = new DatabaseSync(cache, { readOnly: false });
	const result = own.prepare("SELECT * FROM usage ORDER BY seq").all();
	own.close();
	return result;
}

it("matches the direct scan cold, warm and after new, rewritten and deleted records", () => {
	session("other");
	fill(2 * MAX_MESSAGES, (i) => (i % 2 ? "other" : "root"));
	for (const request of [{ days }, {}]) {
		const cold = scan(cache, request);
		const warm = scan(cache, request);
		for (const result of [cold, warm])
			expect([result.cost, result.status]).toEqual([2 * MAX_MESSAGES, "ok"]);
		expect(warm.pages).toBeLessThanOrEqual(cold.pages);
	}
	expect(rows()).toHaveLength(2 * MAX_MESSAGES);
	message();
	db.prepare(
		"UPDATE session_message SET data=?, time_updated=time_updated+1 WHERE id='m0'",
	).run(JSON.stringify({ ...fields, cost: 5 }));
	db.exec("DELETE FROM session_message WHERE id='m2'");
	expect(scan().cost).toBe(direct().cost);
	expect(scan().cost).toBe(2 * MAX_MESSAGES + 4);
});

it("walks cached records without spending the parse budget", () => {
	fill(3 * MAX_MESSAGES);
	expect(scan().pages).toBe(3);
	expect(scan().pages).toBe(1);
});

it("keeps deleted sessions out of the totals and drops their rows", () => {
	session("gone");
	message();
	message("gone");
	expect(scan().cost).toBe(2);
	db.exec(
		"DELETE FROM session_v2 WHERE id='gone'; DELETE FROM session_message WHERE session_id='gone'",
	);
	expect(scan().cost).toBe(1);
	expect(rows().map((row) => row.session_id)).toEqual(["root"]);
});

it("remembers unreadable records as partial", () => {
	message();
	db.exec(
		`INSERT INTO session_message VALUES ('bad','root','assistant',9,${now - 1},${now - 1},'invalid')`,
	);
	for (const result of [scan(), scan()])
		expect([result.status, result.cost]).toEqual(["partial", 1]);
});

it("stores numbers only, owner-only, and never writes to opencode.db", () => {
	message("root", { ...fields, content: "private text" });
	db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	const before = readFileSync(source);
	scan();
	expect(statSync(cache).mode & 0o777).toBe(0o600);
	expect(JSON.stringify(rows())).not.toContain("private");
	expect(readFileSync(source).equals(before)).toBe(true);
});

it("rebuilds a missing or damaged file and leaves a newer schema alone", () => {
	message();
	scan();
	rmSync(cache);
	expect(scan().cost).toBe(1);
	expect(rows()).toHaveLength(1);
	writeFileSync(cache, "not a database ".repeat(1000));
	expect(scan().cost).toBe(1);
	expect(scan().cost).toBe(1);
	expect(rows()).toHaveLength(1);
	const own = new DatabaseSync(cache);
	own.exec("UPDATE usage SET metrics='{broken'");
	expect(scan().cost).toBe(1);
	own.close();
	expect(scan().cost).toBe(1);
	const scalar = new DatabaseSync(cache);
	scalar.exec("UPDATE usage SET metrics='{}'");
	expect(scan().cost).toBe(1);
	scalar.close();
	expect(scan().cost).toBe(1);
	const newer = new DatabaseSync(cache);
	newer.exec("DELETE FROM usage; PRAGMA user_version=99");
	expect(scan().cost).toBe(1);
	expect(newer.prepare("SELECT count(*) AS n FROM usage").get()?.n).toBe(0);
	newer.close();
});

it("answers while another process holds the write lock", () => {
	message();
	scan();
	message();
	const other = new DatabaseSync(cache);
	other.exec("BEGIN IMMEDIATE");
	expect(scan().cost).toBe(2);
	other.exec("ROLLBACK");
	other.close();
	expect(rows()).toHaveLength(1);
	scan();
	expect(rows()).toHaveLength(2);
});
