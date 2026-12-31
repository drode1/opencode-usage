import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

const QuotaRow = Schema.Struct({
	label: Schema.String,
	window: Schema.String,
	usedPercent: Schema.optional(Schema.Number),
	remaining: Schema.Number,
	cap: Schema.optional(Schema.Number),
	spent: Schema.optional(Schema.Number),
	unit: Schema.Literals(["percent", "usd", "requests"]),
	resetsAt: Schema.Number,
});

const ProviderID = Schema.Literals([
	"cursor",
	"grok-bot",
	"openai",
	"anthropic",
	"cpeopleteam",
	"opencode",
	"opencode-go",
]);

const SubscriptionQuota = Schema.Struct({
	providerID: ProviderID,
	account: Schema.String,
	/**
	 * Stable identity of the credential connection. Optional so a newer window
	 * keeps reading quotas from an older server package.
	 */
	connectionId: Schema.optional(Schema.String),
	/** Provider account id, such as chatgpt_account_id, when the provider reports one. */
	accountId: Schema.optional(Schema.String),
	rows: Schema.Array(QuotaRow),
	/** Set while the provider has not answered yet, only for a `partial` request. */
	pending: Schema.optional(Schema.Boolean),
	/**
	 * True when the provider has rate limit resets and the server can read them.
	 * Older servers omit it; the window then assumes resets only for Codex.
	 */
	resetSupported: Schema.optional(Schema.Boolean),
	resetCredits: Schema.optional(
		Schema.Struct({
			availableCount: Schema.Number,
			connectionId: Schema.String,
			accountId: Schema.String,
			/** When a held reset becomes usable again, such as after a cooldown. */
			availableAt: Schema.optional(Schema.Number),
			/** The provider no longer accepts this client version, so the count is not known. */
			outdatedClient: Schema.optional(Schema.Boolean),
			/** The provider applies a held reset only once a limit is reached. */
			requiresLimit: Schema.optional(Schema.Boolean),
			entries: Schema.Array(
				Schema.Struct({
					id: Schema.optional(Schema.String),
					expiresAt: Schema.Number,
					title: Schema.optional(Schema.String),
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
	/** Provider that owns the reset. Older windows omit it and mean Codex. */
	providerID: Schema.optional(ProviderID),
	connectionId: Schema.String,
	accountId: Schema.String,
	creditId: Schema.String,
});
export type ResetInput = typeof ResetInput.Type;
const QuotasInput = Schema.Struct({
	/** Answer without waiting for every provider. Older servers ignore it and wait. */
	partial: Schema.optional(Schema.Boolean),
	/** With `partial`: answer once fewer accounts than this are pending. */
	waiting: Schema.optional(Schema.Number),
});
export type QuotasInput = typeof QuotasInput.Type;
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
				input: Schema.toStandardSchemaV1(QuotasInput),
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
export const OpenCodeSubscriptions = subscriptionRpc("my-usage-subscriptions");
