import type { ModelPrice, StatsModel, Tokens } from "./types";

/** Tokens by what they are billed as; output includes reasoning. */
export interface Amounts {
	input: number;
	output: number;
	read: number;
	write: number;
}

/**
 * Cost of some usage. Reported costs add up at once. Unreported ones keep their
 * tokens per `provider/model` and are priced on drawing, so that a list price
 * that loads later still applies.
 */
export interface Spend {
	cost: number;
	priced: boolean;
	unpriced: Map<string, Amounts>;
}

export type PriceOf = (model: string) => ModelPrice | null | undefined;

const newAmounts = (): Amounts => ({ input: 0, output: 0, read: 0, write: 0 });

export const amountsTotal = ({ input, output, read, write }: Amounts) =>
	input + output + read + write;

function addTokens(sum: Amounts, tokens: Tokens) {
	sum.input += tokens.input;
	sum.output += tokens.output + tokens.reasoning;
	sum.read += tokens.cache.read;
	sum.write += tokens.cache.write;
}

export const newSpend = (): Spend => ({
	cost: 0,
	priced: false,
	unpriced: new Map(),
});

export function addSpend(
	spend: Spend,
	model: string,
	tokens: Tokens,
	cost: number | undefined,
) {
	if (cost !== undefined && cost > 0) {
		spend.cost += cost;
		spend.priced = true;
	} else if (cost === 0) {
		const sum = spend.unpriced.get(model) ?? newAmounts();
		addTokens(sum, tokens);
		spend.unpriced.set(model, sum);
	}
}

/** The cost so far; not `complete` when a model with tokens has no price. */
export function spendCost(spend: Spend, priceOf: PriceOf) {
	let { cost, priced } = spend;
	let complete = true;
	for (const [model, sum] of spend.unpriced) {
		const price = priceOf(model);
		if (!price) {
			if (amountsTotal(sum) > 0) complete = false;
			continue;
		}
		cost +=
			(sum.input * price.input +
				sum.output * price.output +
				sum.read * (price.cacheRead ?? 0) +
				sum.write * (price.cacheWrite ?? 0)) /
			1e6;
		priced = true;
	}
	return { cost, priced, complete };
}

/** One model over a period, whichever providers served it. */
export interface ModelTotal extends Amounts {
	id: string;
	providers: string[];
	/** In dollars; nothing when no part of the usage has a price. */
	cost?: number;
	/** Every part of the usage has a price. */
	complete: boolean;
}

/** Adds up models over several ranges, largest first. Models without tokens are left out. */
export function modelTotals(
	ranges: readonly StatsModel[][],
	priceOf: PriceOf,
): ModelTotal[] {
	const totals = new Map<string, Amounts & Spend & { providers: string[] }>();
	for (const { model, tokens, cost } of ranges.flat()) {
		if (!model?.id || !tokens) continue;
		const amounts = newAmounts();
		addTokens(amounts, tokens);
		if (!(amountsTotal(amounts) > 0)) continue;
		const row = totals.get(model.id) ?? {
			...newAmounts(),
			...newSpend(),
			providers: [],
		};
		if (!row.providers.includes(model.providerID))
			row.providers.push(model.providerID);
		addTokens(row, tokens);
		addSpend(row, `${model.providerID}/${model.id}`, tokens, cost ?? 0);
		totals.set(model.id, row);
	}
	return [...totals]
		.map(([id, row]) => {
			const { input, output, read, write, providers } = row;
			const { cost, priced, complete } = spendCost(row, priceOf);
			return {
				id,
				providers,
				input,
				output,
				read,
				write,
				cost: priced ? cost : undefined,
				complete,
			};
		})
		.sort(
			(a, b) => amountsTotal(b) - amountsTotal(a) || (a.id < b.id ? -1 : 1),
		);
}

/** All models together. */
export function sumTotals(totals: readonly ModelTotal[]) {
	const all = { ...newAmounts(), cost: undefined, complete: true } as Omit<
		ModelTotal,
		"id" | "providers"
	>;
	for (const row of totals) {
		all.input += row.input;
		all.output += row.output;
		all.read += row.read;
		all.write += row.write;
		if (row.cost !== undefined) all.cost = (all.cost ?? 0) + row.cost;
		if (!row.complete) all.complete = false;
	}
	return all;
}

const UNITS: [number, string][] = [
	[1e9, "B"],
	[1e6, "M"],
	[1e3, "K"],
];

/** A token count in three significant digits with its unit: 850, 12.4K, 2.50M, 1.20B. */
export function shortTokens(tokens: number) {
	if (!(tokens > 0)) return "0";
	for (const [size, suffix] of UNITS) {
		const value = tokens / size;
		// What would round up to 1000 of a unit reads as 1.00 of the next one.
		if (value < 0.9995) continue;
		return `${value < 999.5 ? value.toPrecision(3) : Math.round(value)}${suffix}`;
	}
	return String(Math.round(tokens));
}

/** An estimated cost; `≥` when a part of the usage has no price. */
export function aboutMoney(cost: number | undefined, complete: boolean) {
	if (cost === undefined || (cost < 0.005 && !complete)) return "—";
	if (cost < 0.005) return "<$0.01";
	const text = cost.toFixed(cost < 999.995 ? 2 : 0);
	return `${complete ? "≈" : "≥"}$${text.replace(/\B(?=(\d{3})+$)/g, ",")}`;
}
