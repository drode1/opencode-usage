import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		accessSync: () => {
			throw new Error("sidecar is unavailable");
		},
	};
});

import {
	providerRollup,
	quotaDollarRow,
	quotaPercentage,
	resolveUsageSidecarPath,
} from "../src/sidecar.js";

describe("TypeScript fallback when the Rust sidecar is unavailable", () => {
	it("normalizes percentages and Cursor money rows", () => {
		expect(() => resolveUsageSidecarPath()).toThrow("unavailable");
		expect(quotaPercentage(125)).toEqual({
			usedPercent: 100,
			remaining: 0,
		});
		expect(quotaPercentage(25)).toEqual({
			usedPercent: 25,
			remaining: 75,
		});
		expect(quotaDollarRow(50, 37.5, 12.5)).toEqual({
			usedPercent: 25,
			remaining: 37.5,
			spent: 12.5,
		});
		expect(quotaDollarRow(50, 37.5, 12.5, 50)).toEqual({
			usedPercent: 50,
			remaining: 25,
			spent: 25,
		});
	});

	it("rolls up providers in descending token order", () => {
		expect(
			providerRollup([
				{ provider: "cursor", tokens: 10, cached: 2, cost: 0.5 },
				{ provider: "openai", tokens: 20, cached: 3, cost: 0.25 },
				{ provider: "cursor", tokens: 5, cached: 1, cost: 0.125 },
			]),
		).toEqual([
			{ provider: "openai", tokens: 20, cached: 3, cost: 0.25 },
			{ provider: "cursor", tokens: 15, cached: 3, cost: 0.625 },
		]);
	});
});
