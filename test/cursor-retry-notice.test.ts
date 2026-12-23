import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync("plugins/usage-insights/init.js", "utf8");
const start = source.indexOf("function watchCursorRetries");
const end = source.indexOf("module.exports = plugin.defineWindow");

it("shows one toast for a Cursor retry that several locations report", () => {
	let listener: (event: unknown) => void = () => {};
	const toasts: unknown[] = [];
	const scopes: unknown[] = [];
	runInNewContext(
		`${source.slice(start, end)}; watchCursorRetries(ctx, server, tr)`,
		{
			Date,
			Map,
			tr: (key: string, args: { seconds: number }) =>
				key.replace("{{seconds}}", String(args.seconds)),
			ctx: {
				GetService: () => ({ Show: (spec: unknown) => toasts.push(spec) }),
			},
			server: {
				OnEvent: (type: string, scope: unknown) => {
					scopes.push([type, scope]);
					return {
						Connect: (fn: typeof listener) => {
							listener = fn;
						},
					};
				},
			},
		},
	);
	listener({ data: { sessionID: "ses", seconds: 30 } });
	listener({ data: { sessionID: "ses", seconds: 30 } });
	listener({ data: {} });
	expect(JSON.stringify(scopes)).toBe(
		JSON.stringify([["rpc.cursor.usage.retry", { server: "local" }]]),
	);
	expect(JSON.stringify(toasts)).toBe(
		JSON.stringify([
			{ title: "Cursor is busy, retrying in 30 s", duration: 30 },
		]),
	);
});
