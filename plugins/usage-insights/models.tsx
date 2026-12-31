import type { ModelTotal } from "./stats";
import { millions } from "./stats";
import type { Tr } from "./types";

/** From this panel width the provider and both kinds of cache have columns of their own. */
const WIDE = 760;
/** Below this one a name has no room beside the numbers and stands above them. */
const NARROW = 520;

type Amounts = Pick<ModelTotal, "input" | "output" | "read" | "write">;

interface Row extends Record<string, string> {
	id: string;
	model: string;
}
interface Column {
	key: string;
	title: string;
}

/** The table for a narrow panel: a line with the name, and its numbers below. */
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
						<text size={12} wrap>
							{row.model}
						</text>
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

/** Usage per model in millions of tokens: all models together, then each of them. */
export function modelTable(
	tr: Tr,
	totals: readonly ModelTotal[],
	width: number,
	name: (model: ModelTotal) => string,
	provider: (model: ModelTotal, id: string) => string,
): UiNode {
	const wide = width === 0 || width >= WIDE;
	const amounts = ({ input, output, read, write }: Amounts) => ({
		input: millions(input, wide),
		output: millions(output, wide),
		read: millions(read, wide),
		write: millions(write, wide),
		cache: millions(read + write, wide),
		total: millions(input + output + read + write, wide),
	});
	const all = totals.reduce<Amounts>(
		(sum, model) => ({
			input: sum.input + model.input,
			output: sum.output + model.output,
			read: sum.read + model.read,
			write: sum.write + model.write,
		}),
		{ input: 0, output: 0, read: 0, write: 0 },
	);
	const providers = (model: ModelTotal) =>
		model.providers.map((id) => provider(model, id)).join(", ");
	const rows: Row[] = [
		{ id: "all", model: tr("All models"), ...amounts(all) },
		...totals.map((model) => ({
			id: `model:${model.id}`,
			model: wide ? name(model) : `${name(model)} · ${providers(model)}`,
			provider: providers(model),
			...amounts(model),
		})),
	];
	const numbers: Column[] = [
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
	if (width > 0 && width < NARROW) return stacked(numbers, rows, width);
	return (
		<table
			key="models"
			w="full"
			selectedKey="all"
			columns={[
				{ key: "model", title: tr("Model") },
				...(wide ? [{ key: "provider", title: tr("Provider") }] : []),
				...numbers.map((column) => ({
					...column,
					width: wide ? 88 : 64,
					align: "end" as const,
					mono: true,
				})),
			]}
			rows={rows}
		/>
	);
}
