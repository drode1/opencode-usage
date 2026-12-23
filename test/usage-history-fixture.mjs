import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const now = Date.UTC(2026, 11, 18, 12);
export const sessions = 23392;
export const messages = 600;
export const sequence = messages + 21;
export const expected = sequence * 39;
export const cost = (sequence * (sequence - 1)) / 2048;
export const providerTokens = expected + (sessions - 1) * 39;
export const providerCost = cost + (sessions * (sessions - 1)) / 2048;

async function digest(file) {
	const hash = createHash("sha256");
	for await (const block of createReadStream(file)) hash.update(block);
	return hash.digest("hex");
}

// Generate outside the measured process. The reader gets a new, synthetic
// data root only, never an inherited profile or a user-supplied database.
export async function measure(mode) {
	assert(["panel", "server"].includes(mode));
	const root = mkdtempSync(join(process.cwd(), ".usage-synthetic-"));
	const dir = join(root, "opencode");
	const file = join(dir, "opencode.db");
	try {
		mkdirSync(dir);
		const db = new DatabaseSync(file);
		try {
			generate(db);
		} finally {
			db.close();
		}
		const before = await digest(file);
		execFileSync(
			process.execPath,
			["--max-heap-size=64", process.argv[1], mode, "--reader"],
			{
				env: { XDG_DATA_HOME: root },
				stdio: "inherit",
			},
		);
		assert.equal(await digest(file), before);
		assert.deepEqual(readdirSync(dir), ["opencode.db", "usage-cache.db"]);
		console.log("Synthetic database unchanged (SHA-256), no sidecars");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function sizedPage(rows, bytes) {
	const page = { data: rows, cursor: { next: null } };
	let left = bytes - Buffer.byteLength(JSON.stringify(page));
	for (const [i, row] of rows.entries()) {
		const n = Math.floor(left / (rows.length - i));
		row.metadata += "x".repeat(n);
		left -= n;
	}
	assert.equal(Buffer.byteLength(JSON.stringify(page)), bytes);
	return rows;
}

export function modelRegistry() {
	return sizedPage(
		Array.from({ length: 100 }, (_, i) => ({
			modelID: i ? `model-${i}` : "fixture",
			providerID: "openai",
			cost: [{ input: 0.01, output: 0.01 }],
			metadata: "я",
		})),
		138952,
	);
}

function generate(db) {
	db.exec(`BEGIN;
	CREATE TABLE session_v2 (id TEXT PRIMARY KEY,project_id TEXT,parent_id TEXT,title TEXT,
 time_created INTEGER,time_updated INTEGER,time_archived INTEGER,fork_session_id TEXT,cost REAL,
 tokens_input INTEGER,tokens_output INTEGER,tokens_reasoning INTEGER,tokens_cache_read INTEGER,tokens_cache_write INTEGER,metadata TEXT);
 CREATE INDEX session_v2_project_idx ON session_v2(project_id);
 CREATE TABLE session_message(session_id TEXT,seq INTEGER,type TEXT,time_created INTEGER,data TEXT,
 id TEXT DEFAULT (hex(randomblob(16))),time_updated INTEGER DEFAULT 1,PRIMARY KEY(session_id,seq));
 CREATE INDEX session_message_time ON session_message(session_id,time_created);
 CREATE TABLE session_part(data TEXT);
 INSERT INTO session_part VALUES (printf('%.*c',33554432,'x'));`);
	const insert = db.prepare(
		"INSERT INTO session_v2 VALUES (?, 'project', NULL, ?, ?, ?, ?, NULL, ?,13,7,3,11,5,?)",
	);
	const tokens = {
		input: 13,
		output: 7,
		reasoning: 3,
		cache: { read: 11, write: 5 },
	};
	const model = { providerID: "openai", id: "fixture" };
	const rows = sizedPage(
		Array.from({ length: 50 }, (_, i) => ({
			id: `s${i}`,
			title: `Чат ${i}`,
			tokens,
			cost: i / 1024,
			metadata: "я",
		})),
		38295,
	);
	const other = db.prepare(
		"INSERT INTO session_message (session_id,seq,type,time_created,data) VALUES (?,0,'assistant',?,?)",
	);
	for (let i = 0; i < sessions; i++) {
		const id = `s${i}`;
		insert.run(
			id,
			`Чат ${i}`,
			i ? now - 86400000 : 0,
			now - i - 1,
			i % 2 ? now - 1 : null,
			i / 1024,
			rows[i]?.metadata ?? null,
		);
		if (i)
			other.run(
				id,
				now - i - 1,
				JSON.stringify({ tokens, model, credentialID: "test", cost: i / 1024 }),
			);
	}
	const add = db.prepare(
		"INSERT INTO session_message (session_id,seq,type,time_created,data) VALUES ('s0',?,?,?,?)",
	);
	let seq = 0;
	function message(type, row) {
		const price = seq / 1024;
		add.run(seq++, type, now - 2, JSON.stringify({ ...row, cost: price }));
	}
	const small = sizedPage(
		Array.from({ length: 10 }, (_, i) => ({
			id: `m${i}`,
			type: "assistant",
			time: { created: now - 2 },
			tokens,
			model,
			credentialID: "test",
			cost: i / 1024,
			metadata: "я",
		})),
		274951,
	);
	for (const { id, type, ...row } of small) {
		assert(id);
		message(type, row);
	}
	for (let i = small.length; i < messages; i++)
		message("assistant", {
			time: { created: now - 2 },
			tokens,
			model,
			credentialID: "test",
			content: [
				{
					type: "tool",
					state: {
						content: [{ type: "text", text: `я${"x".repeat(131 * 1024)}` }],
					},
				},
			],
		});
	// Reproduce both measured wire sizes and the independently measured
	// native.messages JSON length. Build one record at a time, never a large page.
	function compactions(count, bytes) {
		let remaining =
			bytes -
			Buffer.byteLength('{"data":[],"cursor":{"next":null}}') -
			(count - 1);
		for (let i = 0; i < count; i++) {
			const row = {
				id: `m${i}`,
				type: "compaction",
				time: { created: now - 2 },
				tokens,
				cost: seq / 1024,
				model,
				credentialID: "test",
				status: "completed",
				native: { messages: [{ text: "я" }] },
				summary: "я",
			};
			const n = Math.floor(remaining / (count - i));
			if (bytes) {
				const extra = n - Buffer.byteLength(JSON.stringify(row));
				row.summary += "s".repeat(Math.floor(extra / 10));
				row.native.messages[0].text += "x".repeat(
					extra - Math.floor(extra / 10),
				);
				remaining -= Buffer.byteLength(JSON.stringify(row));
			} else {
				row.native.messages[0].text += "x".repeat(
					1194968 - JSON.stringify(row.native.messages).length,
				);
				assert.equal(JSON.stringify(row.native.messages).length, 1194968);
				assert(JSON.stringify(row).length - 1194968 < 300);
			}
			const { id, type, ...data } = row;
			assert(id);
			message(type, data);
		}
		if (bytes) assert.equal(remaining, 0);
	}
	compactions(10, 10991376);
	compactions(1, 1178066);
	compactions(10, 0);
	assert.equal(seq, sequence);
	db.exec("COMMIT");
}
