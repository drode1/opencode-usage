import { Plugin } from "@opencode/plugin";
import {
	RuneSubscriptions,
	SubscriptionUsage,
} from "./opencode-subscription-rpc.js";
import {
	applyReset,
	loadSubscriptionQuotas,
} from "./opencode-subscription-usage.js";

export default Plugin.define({
	id: "@eremezov/opencode-usage",
	async setup(ctx) {
		for (const rpc of [SubscriptionUsage, RuneSubscriptions])
			await ctx.rpc.register(rpc, {
				applyReset: (input, { signal }) =>
					applyReset(ctx.integration, input, signal),
				quotas: (_input, { signal }) =>
					loadSubscriptionQuotas(ctx.integration, signal),
			});
	},
});
