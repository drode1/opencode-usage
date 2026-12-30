import { describe, expect, it } from "vitest";
import {
	providerRollup,
	quotaDollarRow,
	quotaPercentage,
	resolveUsageSidecarPath,
} from "../src/sidecar.js";

describe("packaged Rust Usage sidecar", () => {
	it("executes percentage and dollar normalization through the installed binary", () => {
		expect(resolveUsageSidecarPath()).toContain("dist/sidecar/");
		expect(quotaPercentage(125)).toEqual({
			usedPercent: 100,
			remaining: 0,
		});
		expect(quotaDollarRow(50, 37.5, 12.5)).toEqual({
			usedPercent: 25,
			remaining: 37.5,
			spent: 12.5,
		});
	});

	it("executes provider rollup through the installed binary", () => {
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
