import {
	fstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Plugin } from "@opencode/plugin";
import {
	CACHE_FILE,
	type CacheRow,
	corrupt,
	discard,
	openCache,
	prune,
	saveRows,
} from "./usage-history-cache.ts";
import type { HistoryInput, HistoryPage } from "./usage-history-rpc.js";

const MAX_RECORD = 2 * 1024 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 256;
// Messages read per page. Each page costs a connection, the storage check, prepared statements and an RPC
// round trip; 256 made a 30-day Activity scan of 36k messages take 142 pages. The byte budget (MAX_BYTES)
// and the row limits still bound a page; only usage rows of assistant messages are read in full.
export const MAX_MESSAGES = 1024;
// Cached records need no JSON parsing, so a page can walk many more of them.
// MAX_MESSAGES still bounds how many a page parses.
export const MAX_CACHED = 16 * MAX_MESSAGES;
const MAX_ROWS = 64;
// What current windows ask for. Every account, model and day is a row, so 64 of
// them end a page after a few days of work.
const WIDE_ROWS = 160;
const MAX_ID = 128;
const MAX_REPLY = 64 * 1024;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type SessionRow = Mutable<HistoryPage["sessions"][number]>;
type AccountRow = Mutable<HistoryPage["accounts"][number]>;
type Anchor = { id: string; projectID: string; time: { created: number } };

function identifier(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= MAX_ID
	);
}

type Estimate = NonNullable<AccountRow["estimate"]> & {
	providerID: string;
	from: number;
	to: number;
};

export function loadEstimate(): Estimate | undefined {
	const root = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
	const path = join(root, "opencode", "usage-estimate.json");
	try {
		const stat = statSync(path);
		if (!stat.isFile() || realpathSync(path) !== path || stat.size > 4096)
			return;
		const rule = JSON.parse(readFileSync(path, "utf8"));
		const { providerID, first, second, percent, from, to } = rule;
		if (
			identifier(providerID) &&
			identifier(first) &&
			identifier(second) &&
			first !== second &&
			Number.isInteger(percent) &&
			percent > 0 &&
			percent < 100 &&
			Number.isSafeInteger(from) &&
			Number.isSafeInteger(to) &&
			from >= 0 &&
			to > from
		)
			return { providerID, first, second, percent, from, to };
	} catch {
		// No local rule: keep unassigned usage separate.
	}
}

function valid(input: HistoryInput) {
	const { sessionID, from, to, days, cursor } = input;
	return (
		identifier(sessionID) &&
		Number.isSafeInteger(from) &&
		from >= 0 &&
		Number.isSafeInteger(to) &&
		to > from &&
		to - from <= 32 * 86400000 &&
		(!cursor ||
			(Number.isSafeInteger(cursor.row) &&
				cursor.row >= 0 &&
				Number.isSafeInteger(cursor.seq) &&
				cursor.seq >= -1)) &&
		(!days ||
			(days.length === 14 &&
				days.every(
					(day, i) =>
						Number.isSafeInteger(day) &&
						day >= from &&
						day <= to &&
						(!i || day > days[i - 1]),
				)))
	);
}

// Same data root and shared channels as the CLI. Never guess a second file,
// accept a filename from RPC, or fall back to a different profile.
function databaseFile({ channel, version }: Plugin.Context["app"]) {
	if (
		!["dev", "latest", "beta", "next", "prod"].includes(channel) ||
		!/^2\.|^0\.0\.0-dev-/.test(version) ||
		process.env.OPENCODE_DB !== undefined
	)
		throw Error();
	const root = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
	const file = join(root, "opencode", "opencode.db");
	if (realpathSync(file) !== file) throw Error();
	// A matching file name alone cannot establish the active storage (for
	// example an embedded server can use an injected, in-memory database).
	const stat = statSync(file);
	const descriptors =
		process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
	const open = readdirSync(descriptors).some((fd) => {
		try {
			const current = fstatSync(Number(fd));
			return current.dev === stat.dev && current.ino === stat.ino;
		} catch {
			return false;
		}
	});
	if (!open) throw Error();
	return file;
}

export async function historyPage(
	ctx: Plugin.Context,
	input: HistoryInput,
	signal: AbortSignal,
): Promise<HistoryPage> {
	try {
		signal.throwIfAborted();
		if (!valid(input)) throw Error();
		const anchor = await ctx.session.get(
			{ sessionID: input.sessionID },
			{ signal },
		);
		if (
			anchor.id !== input.sessionID ||
			anchor.projectID !== ctx.location.project.id
		)
			throw Error();
		const { DatabaseSync } = await import("node:sqlite");
		signal.throwIfAborted();
		const file = databaseFile(ctx.app);
		return cachedPage(
			DatabaseSync,
			file,
			join(dirname(file), CACHE_FILE),
			anchor,
			input,
			signal,
			input.days ? loadEstimate() : undefined,
		);
	} catch {
		signal.throwIfAborted();
		return { status: "unavailable", sessions: [], accounts: [] };
	}
}

/** A page from opencode.db, sped up by our cache whenever that works. */
export function cachedPage(
	Database: typeof DatabaseSync,
	source: string,
	cacheFile: string,
	anchor: Anchor,
	input: HistoryInput,
	signal: AbortSignal,
	rule?: Estimate,
): HistoryPage {
	function read(cache?: DatabaseSync) {
		const db = new Database(source, {
			readOnly: true,
			allowExtension: false,
			timeout: 50,
		});
		try {
			db.exec("PRAGMA trusted_schema=OFF; PRAGMA cache_size=-1024");
			// Attached through the read-only connection, so also read-only.
			if (cache) db.prepare("ATTACH ? AS usage_cache").run(cacheFile);
			db.exec("PRAGMA query_only=ON; BEGIN");
			const misses: CacheRow[] | undefined = cache ? [] : undefined;
			const page = readPage(db, anchor, input, signal, rule, misses);
			if (cache && input.days && !input.cursor) attempt(() => prune(db, cache));
			return { page, misses };
		} finally {
			db.close();
		}
	}
	// A busy, unwritable or damaged cache must never cost the answer. Damage
	// removes the file; the next scan rebuilds it from opencode.db.
	function attempt<T>(work: () => T): T | undefined {
		try {
			return work();
		} catch (error) {
			signal.throwIfAborted();
			if (corrupt(error)) attempt(() => discard(cacheFile));
		}
	}
	const cache = attempt(() => openCache(Database, cacheFile));
	try {
		const cached = cache && attempt(() => read(cache));
		if (!cached) return read().page;
		const { page, misses } = cached;
		if (misses) attempt(() => saveRows(cache, misses));
		return page;
	} finally {
		cache?.close();
	}
}

// The outer query reads sizes only. SQLite does not materialize the JSON for
// octet_length(column); in particular an oversized legacy inline tool is skipped.
const fields = `json_extract(data, '$.time.completed', '$.status',
	'$.model.providerID', '$.credentialID', '$.model.id', '$.cost',
	'$.tokens.input', '$.tokens.output', '$.tokens.reasoning',
	'$.tokens.cache.read', '$.tokens.cache.write', '$.finish')`;

// Send ordinary account rows even to windows opened before estimates existed.
// Keep the rule on both shares so panels can regroup them if a connection is missing.
function allocate(row: AccountRow): AccountRow[] {
	const { estimate } = row;
	if (!estimate) return [row];
	const first = { ...row, credentialID: estimate.first };
	const second = { ...row, credentialID: estimate.second };
	for (const key of ["input", "output", "read", "write", "cost"] as const) {
		const value = row[key];
		if (value === undefined) continue;
		const share = (value * estimate.percent) / 100;
		first[key] = share;
		second[key] = value - share;
	}
	return [first, second];
}

export function readPage(
	db: DatabaseSync,
	anchor: Anchor,
	input: HistoryInput,
	signal: AbortSignal,
	rule?: Estimate,
	// Given when `usage_cache` is attached; collects the records to add to it.
	misses?: CacheRow[],
): HistoryPage {
	signal.throwIfAborted();
	const { from, to, days } = input;
	const project = anchor.projectID;
	if (
		!db
			.prepare(
				`SELECT 1 FROM session_v2 WHERE id=? AND project_id=? AND time_created=?`,
			)
			.get(anchor.id, project, anchor.time.created)
	)
		throw Error();
	const identity = `rowid AS n, substr(id,1,129) AS id`;
	const columns = `${identity}, substr(parent_id,1,129) AS parent_id,
		CASE WHEN octet_length(title)<=65536 THEN substr(title,1,160) END AS title`;
	const parent = db.prepare(
		`SELECT ${columns} FROM session_v2 WHERE id=? AND project_id=?`,
	);
	// Compactions can record spend without touching session.time_updated.
	// session_message_session_time_created_id_idx covers this lookup.
	const rowLimit =
		(days ? input.accountRows : input.sessionRows) === WIDE_ROWS
			? WIDE_ROWS
			: MAX_ROWS;
	const sessionLimit = days ? MAX_SESSIONS : rowLimit;
	const totalsColumns = days
		? ""
		: `, cost, tokens_cache_read AS cached,
		tokens_input AS inp, tokens_output AS out, tokens_reasoning AS reason, tokens_cache_write AS written`;
	// The period is part of the query: otherwise every page of a long history
	// spends its session limit on chats that are too old to count.
	const updated = `max(time_updated, coalesce((SELECT max(time_created) FROM session_message
			WHERE session_id=session_v2.id), time_updated))`;
	const sessions =
		db.prepare(`SELECT ${days ? identity : columns}, time_created AS created,
		${updated} AS updated, fork_session_id IS NOT NULL AS fork${totalsColumns}
		FROM session_v2 WHERE rowid <= ? ${days ? "" : "AND project_id=?"}
		AND time_created < ? AND ${updated} >= ?
		ORDER BY rowid DESC LIMIT ${sessionLimit}`);
	const messages = db.prepare(
		misses
			? `SELECT m.seq, substr(m.type,1,16) AS type, m.time_created AS created,
		octet_length(m.data) AS bytes, m.id, m.time_updated AS changed,
		c.seq IS NOT NULL AS hit, c.metrics
		FROM main.session_message m LEFT JOIN usage_cache.usage c
		ON c.session_id=m.session_id AND c.seq=m.seq AND c.id=m.id
		AND c.updated=m.time_updated AND c.bytes=octet_length(m.data)
		WHERE m.session_id=? AND m.seq>? ORDER BY m.seq LIMIT ?`
			: `SELECT seq, substr(type,1,16) AS type, time_created AS created, octet_length(data) AS bytes
		FROM session_message WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?`,
	);
	const cap = misses ? MAX_CACHED : MAX_MESSAGES;
	const usage =
		db.prepare(`SELECT CASE WHEN octet_length(data)<=${MAX_RECORD} THEN CASE WHEN json_valid(data)
		THEN CASE WHEN octet_length(${fields})<=2048 THEN ${fields} END END END AS metrics
		FROM session_message WHERE session_id=? AND seq=?`);
	const totals = new Map<string, SessionRow>();
	const groups = new Map<string, AccountRow>();
	let partial = false;
	// Missing fields are not zero. Keep known components and mark the page
	// partial, including when the entire record has to be skipped.
	function amount(value: unknown, price = false): number | undefined {
		if (
			typeof value === "number" &&
			value >= 0 &&
			(price ? Number.isFinite(value) : Number.isSafeInteger(value))
		)
			return value;
		partial = true;
		return undefined;
	}
	function sum(...values: (number | undefined)[]) {
		let total: number | undefined;
		for (const value of values)
			if (value !== undefined) total = (total ?? 0) + value;
		return total;
	}
	let bytes = 0;
	let count = 0;
	let parsed = 0;
	let replyBytes = 0;
	let row = input.cursor?.row ?? Number.MAX_SAFE_INTEGER;
	let seq = input.cursor?.seq ?? -1;
	function result(more: boolean): HistoryPage {
		return {
			status: partial ? "partial" : "ok",
			sessions: [...totals.values()],
			accounts: [...groups.values()].flatMap(allocate),
			...(more ? { cursor: { row, seq } } : {}),
		};
	}
	// Reserve room for the envelope and for numeric sums growing within a row.
	let replyRows = 0;
	function fits(value: SessionRow | AccountRow) {
		const rows = "credentialID" in value ? allocate(value) : [value];
		replyRows += rows.length;
		for (const item of rows)
			replyBytes += Buffer.byteLength(JSON.stringify(item)) + 256;
		return replyRows <= rowLimit && replyBytes < MAX_REPLY - 512;
	}
	const page = sessions.all(row, ...(days ? [] : [project]), to, from);
	for (const session of page) {
		signal.throwIfAborted();
		if (session.n !== row) seq = -1;
		row = Number(session.n);
		const created = Number(session.created);
		const updated = Number(session.updated);
		if (!identifier(session.id)) {
			partial = true;
			continue;
		}
		const whole = seq < 0 && !days && created >= from && updated < to;
		let target: SessionRow | undefined;
		if (!days) {
			let root = session;
			for (let depth = 0; root.parent_id; depth++) {
				const next =
					depth < 32 &&
					identifier(root.parent_id) &&
					parent.get(root.parent_id, project);
				if (!next) {
					partial = true;
					break;
				}
				root = next;
			}
			if (!identifier(root.id)) {
				partial = true;
				continue;
			}
			target = totals.get(root.id) ?? {
				id: root.id,
				title: String(root.title || root.id),
				updated: 0,
			};
			if (!totals.has(root.id) && !fits(target)) return result(true);
		}
		function add(
			parts: (number | undefined)[],
			cached: number | undefined,
			cost: number | undefined,
		) {
			const tokens = sum(...parts);
			if (!target || !(tokens || cost)) return;
			target.updated = Math.max(target.updated, updated);
			target.tokens = sum(target.tokens, tokens);
			target.cached = sum(target.cached, cached);
			target.cost = sum(target.cost, cost);
			totals.set(target.id, target);
		}
		// Lifetime totals already include UsageRecorded. Boundary compactions
		// carry the same spend at their original time; never add both.
		if (whole) {
			const cached = amount(session.cached);
			add(
				[
					amount(session.inp),
					amount(session.out),
					amount(session.reason),
					cached,
					amount(session.written),
				],
				cached,
				amount(session.cost, true),
			);
			continue;
		}
		if (count >= cap) return result(true);
		const remaining = cap - count;
		let walked = 0;
		// Iterate: a page often ends on the reply limit long before the batch does.
		for (const m of messages.iterate(session.id, seq, remaining)) {
			signal.throwIfAborted();
			const prior = seq;
			seq = Number(m.seq);
			count++;
			walked++;
			if (
				(m.type !== "assistant" && m.type !== "compaction") ||
				(session.fork && Number(m.created) < created) ||
				Number(m.created) >= to
			)
				continue;
			const size = Number(m.bytes);
			if (size > MAX_RECORD) {
				partial = true;
				continue;
			}
			let raw: unknown = m.metrics;
			if (!m.hit) {
				if (bytes + size > MAX_BYTES || parsed >= MAX_MESSAGES) {
					seq = prior;
					return result(true);
				}
				bytes += size;
				parsed++;
				raw = usage.get(session.id, seq)?.metrics;
				misses?.push([
					session.id,
					seq,
					String(m.id),
					Number(m.changed),
					size,
					typeof raw === "string" ? raw : null,
				]);
			}
			if (typeof raw !== "string") {
				partial = true;
				continue;
			}
			let fields: ReturnType<typeof JSON.parse>;
			try {
				fields = JSON.parse(raw);
			} catch {
				// A corrupted cache entry must make the cached read fail so the
				// caller can retry from the source database.
				throw new SyntaxError("invalid usage metrics");
			}
			if (!Array.isArray(fields))
				throw new SyntaxError("invalid usage metrics");
			const [
				,
				status,
				providerID,
				rawCredential,
				model,
				price,
				inp,
				out,
				reason,
				read,
				write,
				finish,
			] = fields;
			const compact = m.type === "compaction";
			if (compact && !["completed", "failed", "running"].includes(status)) {
				partial = true;
				continue;
			}
			if (compact && (status === "running" || (days && status !== "completed")))
				continue;
			// The day an answer started, as OpenCode's own statistics count it: both
			// stand side by side in the window.
			const at = Number(m.created);
			if (at < from || at >= to) continue;
			// Failed and unfinished requests record no usage, so nothing is lost.
			// A successful one without usage still makes the page partial.
			if (
				(compact ? status === "failed" : !finish || finish === "error") &&
				[price, inp, out, reason, read, write].every((v) => v === null)
			)
				continue;
			const cost = amount(price, true);
			const inputTokens = amount(inp);
			const output = sum(amount(out), amount(reason));
			const cached = amount(read);
			const written = amount(write);
			const parts = [inputTokens, output, cached, written];
			if (!days) {
				add(parts, cached, cost);
				continue;
			}
			if (!sum(...parts) && !cost) continue;
			// Empty ID is reserved for legacy spend with no account attribution.
			const credentialID = identifier(rawCredential) ? rawCredential : "";
			const estimate =
				!credentialID &&
				rule &&
				providerID === rule.providerID &&
				at >= rule.from &&
				at < rule.to
					? { first: rule.first, second: rule.second, percent: rule.percent }
					: undefined;
			if (!identifier(providerID) || !identifier(model)) {
				partial = true;
				continue;
			}
			let day = 13;
			while (day >= 0 && at < days[day]) day--;
			const key = JSON.stringify([
				providerID,
				credentialID,
				estimate,
				model,
				day,
				cost === undefined ? null : cost > 0,
			]);
			let group = groups.get(key);
			if (!group) {
				group = {
					providerID,
					credentialID,
					...(estimate ? { estimate } : {}),
					model,
					day,
				};
				if (!fits(group)) {
					seq = prior;
					return result(true);
				}
				groups.set(key, group);
			}
			group.cost = sum(group.cost, cost);
			group.input = sum(group.input, inputTokens);
			group.output = sum(group.output, output);
			group.read = sum(group.read, cached);
			group.write = sum(group.write, written);
		}
		if (walked === remaining) return result(true);
	}
	row--;
	seq = -1;
	return result(page.length === sessionLimit && row > 0);
}
