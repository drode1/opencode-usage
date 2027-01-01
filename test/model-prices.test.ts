import { describe, expect, it, vi } from "vitest";
import { indexCatalog, pickPrice, usagePrices } from "../src/model-prices.js";

const catalog = indexCatalog({
	anthropic: {
		models: {
			"claude-haiku": {
				cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
			},
		},
	},
	openai: { models: { "gpt-sol": {} } },
	opencode: {
		models: {
			"gpt-sol": { cost: { input: 2, output: 10, cache_read: 0.2 } },
			"claude-haiku": { cost: { input: 9, output: 9 } },
			free: { cost: { input: 0, output: 0 } },
		},
	},
	requesty: { models: { "gpt-sol": { cost: { input: 2, output: 10 } } } },
	respan: { models: { "gpt-sol": { cost: { input: 1.8, output: 9 } } } },
});

describe("models.dev list prices", () => {
	it("prefers the provider's own price over resellers", () => {
		expect(pickPrice(catalog, "anthropic/claude-haiku")).toEqual({
			input: 1,
			output: 5,
			cacheRead: 0.1,
			cacheWrite: 1.25,
		});
	});

	it("uses the price most resellers agree on when the provider lists none", () => {
		expect(pickPrice(catalog, "openai/gpt-sol")).toEqual({
			input: 2,
			output: 10,
			cacheRead: 0.2,
			cacheWrite: 0,
		});
	});

	it("prices a mode of a model under the ID OpenCode gives it", () => {
		const modes = indexCatalog({
			openai: {
				models: {
					astra: {
						cost: { input: 8, output: 40, cache_read: 0.4 },
						experimental: {
							modes: {
								fast: { cost: { input: 16, output: 80, cache_read: 0.8 } },
								pro: {},
								listed: { cost: { input: 1, output: 1 } },
							},
						},
					},
					"astra-listed": { cost: { input: 3, output: 4 } },
				},
			},
		});
		expect(pickPrice(modes, "openai/astra-fast")).toEqual({
			input: 16,
			output: 80,
			cacheRead: 0.8,
			cacheWrite: 0,
		});
		expect(pickPrice(modes, "openai/astra")?.input).toBe(8);
		expect(pickPrice(modes, "openai/astra-pro")).toBeUndefined();
		// A model of its own keeps its own price.
		expect(pickPrice(modes, "openai/astra-listed")?.input).toBe(3);
	});

	it("leaves free and unknown models unpriced", () => {
		expect(pickPrice(catalog, "opencode/free")).toBeUndefined();
		expect(pickPrice(catalog, "cursor/composer")).toBeUndefined();
		expect(pickPrice(catalog, "no-slash")).toBeUndefined();
	});
});

it("prefers the matching configured tier, then fills only missing prices from the catalog", async () => {
	const signal = new AbortController().signal;
	const list = vi.fn(async () => ({
		data: [
			{
				providerID: "other",
				modelID: "gpt",
				cost: [{ input: 100, output: 101 }],
			},
			{
				providerID: "openai",
				modelID: "gpt",
				cost: [
					{ input: 2, output: 10, cache: { read: 0.25, write: 1 } },
					{ input: 99, output: 99 },
				],
			},
		],
	}));
	const registry = { list } as unknown as Parameters<typeof usagePrices>[0];
	const fetch = vi.fn(async () => ({
		ok: true,
		json: async () => ({
			openai: {
				models: {
					gpt: { cost: { input: 30, output: 50 } },
					other: {
						cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 0.5 },
					},
				},
			},
		}),
	}));
	vi.stubGlobal("fetch", fetch);
	try {
		expect(
			await usagePrices(registry, Array(65).fill("openai/gpt"), signal),
		).toEqual([]);
		expect(list).not.toHaveBeenCalled();
		const own = {
			model: "openai/gpt",
			input: 2,
			output: 10,
			cacheRead: 0.25,
			cacheWrite: 1,
		};
		expect(await usagePrices(registry, ["openai/gpt"], signal)).toEqual([own]);
		expect(fetch).not.toHaveBeenCalled();
		expect(
			await usagePrices(
				registry,
				["openai/gpt", "openai/other", "openai/gpt"],
				signal,
			),
		).toEqual([
			own,
			{
				model: "openai/other",
				input: 1,
				output: 5,
				cacheRead: 0.1,
				cacheWrite: 0.5,
			},
		]);
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps the catalog request alive when the window that asked first is closed", async () => {
	vi.resetModules();
	const { usagePrices } = await import("../src/model-prices.js");
	let answer = () => {};
	const fetch = vi.fn(
		(_url: string, { signal }: RequestInit) =>
			new Promise((resolve, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason));
				answer = () =>
					resolve(
						Response.json({
							openai: { models: { gpt: { cost: { input: 3, output: 5 } } } },
						}),
					);
			}),
	);
	vi.stubGlobal("fetch", fetch);
	try {
		const registry = {
			list: async () => ({ data: [] }),
		} as unknown as Parameters<typeof usagePrices>[0];
		const closed = new AbortController();
		const first = usagePrices(registry, ["openai/gpt"], closed.signal);
		const second = usagePrices(
			registry,
			["openai/gpt"],
			new AbortController().signal,
		);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		closed.abort(Error("closed"));
		answer();
		await expect(first).rejects.toThrow("closed");
		expect(await second).toMatchObject([{ model: "openai/gpt", input: 3 }]);
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
});
