import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { runInNewContext } from "node:vm";

const limit = getHeapStatistics().heap_size_limit;
assert.equal(limit, 67108864);
const source = readFileSync("plugins/usage-insights/init.js", "utf8");
const { sessionRows, pageReader } = runInNewContext(
	source + "\n;({sessionRows,pageReader})",
	{ module: {}, require: () => ({ defineWindow: () => {} }) },
);

const sessions = 20000;
const messages = 600;
let peak = 0;
const tokens = {
	input: 13,
	output: 7,
	reasoning: 3,
	cache: { read: 11, write: 5 },
};
function page(path) {
	const url = new URL(path, "https://fixture.invalid");
	const offset = Number(url.searchParams.get("cursor"));
	const size = Number(url.searchParams.get("limit"));
	const list = url.pathname === "/api/session";
	const total = list
		? sessions
		: url.searchParams.get("type") === "assistant"
			? messages
			: 0;
	const data = Array.from(
		{ length: Math.min(size, total - offset) },
		(_, i) => {
			const index = offset + i;
			if (list)
				return {
					id: String(index),
					time: { created: index ? 2 : 0, updated: sessions + 3 - index },
					tokens,
					cost: index / 1024,
				};
			// Materialize distinct payloads, avoiding shared backing strings.
			return {
				type: "assistant",
				time: { created: 2 },
				tokens,
				cost: index / 1024,
				content: JSON.parse(`"${"x".repeat(128 * 1024)}${index}"`),
			};
		},
	);
	peak = Math.max(peak, getHeapStatistics().used_heap_size);
	return {
		data,
		cursor: { next: offset + size < total ? String(offset + size) : null },
	};
}
const server = {
	EncodeUri: encodeURIComponent,
	RequestAsync: async (_, path) => ({ ok: true, json: page(path) }),
};
const rows = await sessionRows(
	server,
	pageReader(server, "owner", () => true),
	"project",
	1,
	sessions + 4,
	() => {},
);
assert.equal(rows.length, sessions);
for (const [index, row] of rows.entries()) {
	const count = index ? 1 : messages;
	assert.deepEqual(
		{ ...row },
		{
			id: String(index),
			title: String(index),
			updated: sessions + 3 - index,
			tokens: 39 * count,
			cached: 11 * count,
			cost: (index || (messages * (messages - 1)) / 2) / 1024,
		},
	);
}
console.log({ limit, peak, sessions, messages });
