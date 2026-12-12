import { describe, expect, it } from "vitest";
import { indexCatalog, pickPrice } from "../src/model-prices.js";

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

	it("leaves free and unknown models unpriced", () => {
		expect(pickPrice(catalog, "opencode/free")).toBeUndefined();
		expect(pickPrice(catalog, "cursor/composer")).toBeUndefined();
		expect(pickPrice(catalog, "no-slash")).toBeUndefined();
	});
});
