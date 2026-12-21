import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

const QuotaRow = Schema.Struct({
	label: Schema.String,
	window: Schema.String,
	usedPercent: Schema.optional(Schema.Number),
	remaining: Schema.Number,
	cap: Schema.optional(Schema.Number),
	unit: Schema.Literals(["percent", "usd", "requests"]),
	resetsAt: Schema.Number,
});

const SubscriptionQuota = Schema.Struct({
	providerID: Schema.Literals([
		"cursor",
		"openai",
		"anthropic",
		"opencode",
		"opencode-go",
	]),
	account: Schema.String,
	/**
	 * Stable identity of the credential connection. Optional so a newer window
	 * keeps reading quotas from an older server package.
	 */
	connectionId: Schema.optional(Schema.String),
	/** Provider account id, such as chatgpt_account_id, when the provider reports one. */
	accountId: Schema.optional(Schema.String),
	rows: Schema.Array(QuotaRow),
	resetCredits: Schema.optional(
		Schema.Struct({
			availableCount: Schema.Number,
			connectionId: Schema.String,
			accountId: Schema.String,
			entries: Schema.Array(
				Schema.Struct({
					id: Schema.optional(Schema.String),
					expiresAt: Schema.Number,
				}),
			),
		}),
	),
});

export type QuotaRow = typeof QuotaRow.Type;
export type SubscriptionQuota = typeof SubscriptionQuota.Type;
const ResetResult = Schema.Literals([
	"applied",
	"unavailable",
	"busy",
	"rejected",
	"unknown",
]);
export type ResetResult = typeof ResetResult.Type;
const ResetInput = Schema.Struct({
	connectionId: Schema.String,
	accountId: Schema.String,
	creditId: Schema.String,
});
export type ResetInput = typeof ResetInput.Type;
const ModelPrice = Schema.Struct({
	/** `provider/model`, as session stats report it. */
	model: Schema.String,
	/** USD per million tokens. */
	input: Schema.Number,
	output: Schema.Number,
	cacheRead: Schema.Number,
	cacheWrite: Schema.Number,
});
export type ModelPrice = typeof ModelPrice.Type;

const subscriptionRpc = (id: string) =>
	Rpc.define({
		id,
		methods: {
			applyReset: {
				input: Schema.toStandardSchemaV1(ResetInput),
				output: Schema.toStandardSchemaV1(ResetResult),
			},
			quotas: {
				input: Schema.toStandardSchemaV1(Schema.Struct({})),
				output: Schema.toStandardSchemaV1(Schema.Array(SubscriptionQuota)),
			},
			prices: {
				input: Schema.toStandardSchemaV1(
					Schema.Struct({ models: Schema.Array(Schema.String) }),
				),
				output: Schema.toStandardSchemaV1(Schema.Array(ModelPrice)),
			},
		},
		events: {},
	});

export const SubscriptionUsage = subscriptionRpc(
	"@eremezov/opencode-usage.subscriptions",
);
export const RuneSubscriptions = subscriptionRpc("my-usage-subscriptions");
