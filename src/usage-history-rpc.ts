import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

const Cursor = Schema.Struct({ row: Schema.Number, seq: Schema.Number });
const Input = Schema.Struct({
	sessionID: Schema.String,
	from: Schema.Number,
	to: Schema.Number,
	/** Local midnights for the last 14 days. Omit for project session totals. */
	days: Schema.optional(Schema.Array(Schema.Number)),
	cursor: Schema.optional(Cursor),
	/** Older windows reject session pages with more than 64 rows. */
	sessionRows: Schema.optional(Schema.Number),
	/** The same for account pages. */
	accountRows: Schema.optional(Schema.Number),
});
const Page = Schema.Struct({
	status: Schema.Literals(["ok", "partial", "unavailable"]),
	cursor: Schema.optional(Cursor),
	sessions: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			title: Schema.String,
			updated: Schema.Number,
			tokens: Schema.optional(Schema.Number),
			cached: Schema.optional(Schema.Number),
			cost: Schema.optional(Schema.Number),
		}),
	),
	accounts: Schema.Array(
		Schema.Struct({
			providerID: Schema.String,
			credentialID: Schema.String,
			estimate: Schema.optional(
				Schema.Struct({
					first: Schema.String,
					second: Schema.String,
					percent: Schema.Number,
				}),
			),
			model: Schema.String,
			day: Schema.Number,
			cost: Schema.optional(Schema.Number),
			input: Schema.optional(Schema.Number),
			output: Schema.optional(Schema.Number),
			read: Schema.optional(Schema.Number),
			write: Schema.optional(Schema.Number),
		}),
	),
});
export type HistoryInput = typeof Input.Type;
export type HistoryPage = typeof Page.Type;
export const UsageHistory = Rpc.define({
	id: "my-usage-history",
	methods: {
		page: {
			input: Schema.toStandardSchemaV1(Input),
			output: Schema.toStandardSchemaV1(Page),
		},
	},
	events: {},
});
