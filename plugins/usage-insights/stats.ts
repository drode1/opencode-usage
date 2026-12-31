import type { StatsModel } from "./types";

/** Tokens of one model over a period, whichever providers served it. */
export interface ModelTotal {
	id: string;
	providers: string[];
	input: number;
	/** With reasoning. */
	output: number;
	read: number;
	write: number;
	total: number;
}

/** Adds up models over several ranges, largest first. Models without tokens are left out. */
export function modelTotals(ranges: readonly StatsModel[][]): ModelTotal[] {
	const totals = new Map<string, ModelTotal>();
	for (const { model, tokens } of ranges.flat()) {
		if (!model?.id || !tokens) continue;
		const input = tokens.input;
		const output = tokens.output + tokens.reasoning;
		const { read, write } = tokens.cache;
		const total = input + output + read + write;
		if (!(total > 0)) continue;
		const row = totals.get(model.id) ?? {
			id: model.id,
			providers: [],
			input: 0,
			output: 0,
			read: 0,
			write: 0,
			total: 0,
		};
		if (!row.providers.includes(model.providerID))
			row.providers.push(model.providerID);
		row.input += input;
		row.output += output;
		row.read += read;
		row.write += write;
		row.total += total;
		totals.set(model.id, row);
	}
	return [...totals.values()].sort(
		(a, b) => b.total - a.total || (a.id < b.id ? -1 : 1),
	);
}

/** Tokens in millions, with enough digits that a small count does not read as zero. */
export function millions(tokens: number) {
	if (!(tokens > 0)) return "0";
	const value = tokens / 1e6;
	const digits =
		value >= 100 ? 0 : value >= 10 ? 1 : value >= 1 ? 2 : value >= 0.01 ? 3 : 4;
	const text = value.toFixed(digits);
	if (Number(text) === 0) return "<0.0001";
	return text.replace(/^\d+/, (whole) =>
		whole.replace(/\B(?=(\d{3})+$)/g, ","),
	);
}
