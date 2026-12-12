import { Plugin } from "@opencode/plugin";
import { modelPrices } from "./model-prices.js";
import {
	RuneSubscriptions,
	SubscriptionUsage,
} from "./opencode-subscription-rpc.js";
import {
	applyReset,
	loadSubscriptionQuotas,
} from "./opencode-subscription-usage.js";

export default Plugin.define({
	id: "usage",
	async setup(ctx) {
		for (const rpc of [SubscriptionUsage, RuneSubscriptions])
			await ctx.rpc.register(rpc, {
				applyReset: (input, { signal }) =>
					applyReset(ctx.integration, input, signal),
				quotas: (_input, { signal }) =>
					loadSubscriptionQuotas(ctx.integration, signal),
				prices: ({ models }, { signal }) => modelPrices(models, signal),
			});
	},
});
