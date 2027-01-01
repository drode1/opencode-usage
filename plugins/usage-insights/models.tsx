import type { Amounts, ModelTotal } from "./stats";
import { aboutMoney, amountsTotal, shortTokens, sumTotals } from "./stats";
import type { Tr } from "./types";

/** From this panel width the provider and both kinds of cache have columns of their own. */
const WIDE = 900;
/** Below this one a name has no room beside the numbers and stands above them. */
const NARROW = 600;

interface Row extends Record<string, string> {
	id: string;
	model: string;
	cost: string;
}
interface Column {
	key: string;
	title: string;
}

/** The table for a narrow panel: a line with the name and cost, and the tokens below. */
function stacked(
	columns: readonly Column[],
	rows: readonly Row[],
	width: number,
) {
	// Without the panel's and the row's padding and the gaps between columns.
	const free = width - 24 - 20 - 8 * (columns.length - 1);
	const size = Math.floor(free / columns.length);
	const line = (cell: (column: Column) => UiNode) => (
		<row w="full" gap={8}>
			{columns.map((column) => (
				<row w={size} shrink={false} justify="end">
					{cell(column)}
				</row>
			))}
		</row>
	);
	return (
		<col w="full">
			<col w="full" px={10} pb={6}>
				{line(({ title }) => (
					<text size={11} color="text-weak" noWrap>
						{title}
					</text>
				))}
			</col>
			{rows.map((row, index) => (
				<col key={row.id} w="full">
					<box w="full" h={1} fill="border-weak" />
					<col
						w="full"
						gap={2}
						px={10}
						py={6}
						fill={index ? undefined : "surface-2"}
					>
						<row w="full" gap={8} justify="between">
							<text size={12} minW={0} shrink wrap>
								{row.model}
							</text>
							<text size={12} mono noWrap>
								{row.cost}
							</text>
						</row>
						{line(({ key }) => (
							<text size={12} mono noWrap>
								{row[key]}
							</text>
						))}
					</col>
				</col>
			))}
		</col>
	);
}

/** Tokens and cost per model: all models together, then each of them. */
export function modelTable(
	tr: Tr,
	totals: readonly ModelTotal[],
	width: number,
	name: (model: ModelTotal) => string,
	provider: (model: ModelTotal, id: string) => string,
): UiNode {
	const wide = width === 0 || width >= WIDE;
	const numbersOf = (
		usage: Amounts & Pick<ModelTotal, "cost" | "complete">,
	) => ({
		input: shortTokens(usage.input),
		output: shortTokens(usage.output),
		read: shortTokens(usage.read),
		write: shortTokens(usage.write),
		cache: shortTokens(usage.read + usage.write),
		total: shortTokens(amountsTotal(usage)),
		cost: aboutMoney(usage.cost, usage.complete),
	});
	const providers = (model: ModelTotal) =>
		model.providers.map((id) => provider(model, id)).join(", ");
	const rows: Row[] = [
		{ id: "all", model: tr("All models"), ...numbersOf(sumTotals(totals)) },
		...totals.map((model) => ({
			id: `model:${model.id}`,
			model: wide ? name(model) : `${name(model)} · ${providers(model)}`,
			provider: providers(model),
			...numbersOf(model),
		})),
	];
	const tokens: Column[] = [
		{ key: "input", title: tr("Input") },
		{ key: "output", title: tr("Output") },
		...(wide
			? [
					{ key: "read", title: tr("Cache read") },
					{ key: "write", title: tr("Cache write") },
				]
			: [{ key: "cache", title: tr("Cache") }]),
		{ key: "total", title: tr("Total") },
	];
	if (width > 0 && width < NARROW) return stacked(tokens, rows, width);
	return (
		<table
			key="models"
			w="full"
			selectedKey="all"
			columns={[
				{ key: "model", title: tr("Model") },
				...(wide ? [{ key: "provider", title: tr("Provider") }] : []),
				...[...tokens, { key: "cost", title: tr("Cost") }].map((column) => ({
					...column,
					width: wide ? 88 : column.key === "cost" ? 80 : 56,
					align: "end" as const,
					mono: true,
				})),
			]}
			rows={rows}
		/>
	);
}
