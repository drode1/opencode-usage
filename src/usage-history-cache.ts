import { chmodSync, rmSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

// Our own copy of the numbers extracted from immutable-until-rewritten message
// records, so later scans do not parse their JSON again. opencode.db stays the
// source of truth: a row is used only while the message id, time_updated and
// size it was taken from still match, so this file can be deleted at any time.
export const CACHE_FILE = "usage-cache.db";

// Append only. user_version is the number of migrations already applied.
const MIGRATIONS = [
	`CREATE TABLE usage (session_id TEXT NOT NULL, seq INTEGER NOT NULL,
		id TEXT NOT NULL, updated INTEGER NOT NULL, bytes INTEGER NOT NULL,
		metrics TEXT, PRIMARY KEY (session_id, seq)) WITHOUT ROWID`,
];

export type CacheRow = [
	sessionID: string,
	seq: number,
	id: string,
	updated: number,
	bytes: number,
	metrics: string | null,
];

/** SQLITE_CORRUPT, SQLITE_NOTADB, or a value our own writer cannot produce. */
export function corrupt(error: unknown) {
	const code = (error as { errcode?: number }).errcode;
	return (
		error instanceof SyntaxError ||
		(code !== undefined && [11, 26].includes(code & 0xff))
	);
}

export function discard(file: string) {
	for (const suffix of ["", "-wal", "-shm"])
		rmSync(file + suffix, { force: true });
}

/** Returns the writer connection, or nothing for a newer plugin's schema. */
export function openCache(
	Database: typeof DatabaseSync,
	file: string,
): DatabaseSync | undefined {
	// SQLite gives the WAL and shared-memory files the mode of the main file.
	writeFileSync(file, "", { flag: "a", mode: 0o600 });
	chmodSync(file, 0o600);
	const db = new Database(file, { allowExtension: false, timeout: 50 });
	try {
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
		const version = () =>
			Number(db.prepare("PRAGMA user_version").get()?.user_version);
		if (version() < MIGRATIONS.length) {
			db.exec("BEGIN IMMEDIATE");
			// Another process may have migrated while we waited for the lock.
			for (const migration of MIGRATIONS.slice(version())) db.exec(migration);
			db.exec(
				`PRAGMA user_version=${Math.max(version(), MIGRATIONS.length)}; COMMIT`,
			);
		}
		if (version() === MIGRATIONS.length) return db;
		db.close();
	} catch (error) {
		db.close();
		throw error;
	}
}

export function saveRows(db: DatabaseSync, rows: CacheRow[]) {
	if (!rows.length) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		const insert = db.prepare(
			"INSERT OR REPLACE INTO usage VALUES (?,?,?,?,?,?)",
		);
		for (const row of rows) insert.run(...row);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

// Deleted sessions are already absent from the totals, which follow
// opencode.db. This only removes their leftover rows from our file.
export function prune(source: DatabaseSync, db: DatabaseSync) {
	// One index seek per session: DISTINCT would walk every cached record.
	const gone = source
		.prepare(
			`WITH RECURSIVE cached(id) AS (
				SELECT min(session_id) FROM usage_cache.usage
				UNION ALL
				SELECT (SELECT min(session_id) FROM usage_cache.usage WHERE session_id > cached.id)
				FROM cached WHERE cached.id IS NOT NULL)
			SELECT id FROM cached WHERE id IS NOT NULL
			AND id NOT IN (SELECT id FROM main.session_v2)`,
		)
		.all();
	const remove = db.prepare("DELETE FROM usage WHERE session_id=?");
	for (const { id } of gone) remove.run(String(id));
}
