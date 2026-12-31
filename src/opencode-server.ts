import { Plugin } from "@opencode/plugin";
import { usagePrices } from "./model-prices.js";
import {
	OpenCodeSubscriptions,
	SubscriptionUsage,
} from "./opencode-subscription-rpc.js";
import {
	applyReset,
	loadSubscriptionQuotas,
	type QuotaMemory,
} from "./opencode-subscription-usage.js";
import { historyPage } from "./usage-history.js";
import { UsageHistory } from "./usage-history-rpc.js";

// One per process: every open folder has its own instance of this plugin.
const quotas: QuotaMemory = new Map();

export default Plugin.define({
	id: "usage",
	async setup(ctx) {
		for (const rpc of [SubscriptionUsage, OpenCodeSubscriptions])
			await ctx.rpc.register(rpc, {
				applyReset: (input, { signal }) =>
					applyReset(ctx.integration, input, signal, quotas),
				quotas: (input, { signal }) =>
					loadSubscriptionQuotas(ctx.integration, signal, quotas, input),
				prices: ({ models }, { signal }) =>
					usagePrices(ctx.model, models, signal),
			});
		await ctx.rpc.register(UsageHistory, {
			page: (input, { signal }) => historyPage(ctx, input, signal),
		});
	},
});
