import { expect, it } from "vitest";
import { loadGui, plain } from "./gui-module.js";

it("shows one toast for a Cursor retry that several locations report", () => {
	let listener: (event: unknown) => void = () => {};
	const toasts: unknown[] = [];
	const scopes: unknown[] = [];
	const { watchCursorRetries } = loadGui("init", {
		"@opencode/plugin": { defineWindow: () => {} },
		"@opencode/ui": {},
	}) as {
		watchCursorRetries: (ctx: object, server: object, tr: unknown) => void;
	};
	watchCursorRetries(
		{ GetService: () => ({ Show: (spec: unknown) => toasts.push(spec) }) },
		{
			OnEvent: (type: string, scope: unknown) => {
				scopes.push([type, scope]);
				return {
					Connect: (fn: typeof listener) => {
						listener = fn;
					},
				};
			},
		},
		plain,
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
