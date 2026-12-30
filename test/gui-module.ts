import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const folder = new URL("../plugins/usage-insights/", import.meta.url);

type Tag = string | ((props: object) => unknown);

/** Children as the app's `__rune_jsx` passes them on: flat, without empty ones. */
const flat = (children: unknown[]): unknown[] =>
	children
		.flat(Number.POSITIVE_INFINITY)
		.filter((child) => child != null && typeof child !== "boolean");

/** Sends JSX to the test's `ui`, as `ui.text(words, props)` or `ui.col(props, children)`. */
const jsx =
	(ui: object) =>
	(tag: Tag, props: object | null, ...children: unknown[]) => {
		if (typeof tag === "function") return tag({ ...props, children });
		const node = (ui as Record<string, unknown>)[tag];
		if (typeof node !== "function") throw new Error(`Unknown ui node: ${tag}`);
		const items = flat(children);
		if (tag === "text" || tag === "icon")
			return node(items.length === 1 ? items[0] : items.join(""), props ?? {});
		return items.length ? node(props ?? {}, items) : node(props ?? {});
	};

/**
 * Loads a file of the desktop plugin the way OpenCode Desktop does: types
 * dropped, JSX turned into `__rune_jsx` calls, imports into `require`.
 */
export function loadGui(
	file: string,
	modules: { "@opencode/plugin"?: object; "@opencode/ui"?: object } = {},
	globals: object = {},
): Record<string, unknown> {
	const loaded = new Map<string, { exports: Record<string, unknown> }>();
	const load = (id: string): Record<string, unknown> => {
		if (id in modules) return modules[id as keyof typeof modules] as never;
		const name = id.replace(/^\.\//, "");
		const known = loaded.get(name);
		if (known) return known.exports;
		const path = [".tsx", ".ts"]
			.map((extension) => new URL(name + extension, folder))
			.find((url) => existsSync(url));
		if (!path) throw new Error(`No such plugin file: ${name}`);
		const { code } = transformSync(readFileSync(path, "utf8"), {
			loader: "tsx",
			format: "cjs",
			target: "es2021",
			jsxFactory: "__rune_jsx",
			jsxFragment: "__rune_frag",
		});
		const module = { exports: {} };
		loaded.set(name, module);
		runInNewContext(code, {
			Intl: undefined,
			...globals,
			__rune_jsx: jsx(modules["@opencode/ui"] ?? {}),
			module,
			require: load,
		});
		return module.exports;
	};
	return load(file);
}

/** Fills `{{name}}` in a text, for views loaded without a locale. */
export const plain = (key: string, args: Record<string, unknown> = {}) =>
	key.replace(/{{(\w+)}}/g, (_, name) => String(args[name]));
