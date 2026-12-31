import type { ModelTotal } from "./stats";
import { millions } from "./stats";
import type { Tr } from "./types";
import { providerIcon, usageCard, usageRow } from "./view";

/** Usage per model in millions of tokens: the sum of all models, then each of them. */
export function modelCards(
	tr: Tr,
	totals: readonly ModelTotal[],
	name: (model: ModelTotal) => string,
	provider: (model: ModelTotal, id: string) => string,
): UiNode[] {
	const amount = (tokens: number) => tr("{{n}}M", { n: millions(tokens) });
	const all = (key: "input" | "output" | "read" | "write" | "total") =>
		amount(totals.reduce((sum, model) => sum + model[key], 0));
	return [
		// In a row, or the card would stretch over the free height of the panel.
		<row w="full" align="start">
			{usageCard(
				tr("All models"),
				"usage-chart",
				[],
				[
					usageRow(tr("Total"), all("total")),
					usageRow(tr("Input"), all("input")),
					usageRow(tr("Output"), all("output")),
					usageRow(tr("Cache read"), all("read")),
					usageRow(tr("Cache write"), all("write")),
				],
			)}
		</row>,
		<col
			w="full"
			gap={12}
			pad={12}
			radius={8}
			fill="surface-1"
			border="border-weak"
			borderWidth={1}
		>
			{totals.map((model) => (
				<row key={model.id} w="full" align="start" gap={8}>
					<icon w={18} h={18} shrink={false}>
						{providerIcon(model.providers[0] ?? "")}
					</icon>
					<col grow={1} minW={0} shrink gap={2}>
						<row w="full" align="center" gap={8}>
							<text size={13.2} weight="semibold" grow={1} minW={0} shrink wrap>
								{name(model)}
							</text>
							<text size={13.2} mono weight="semibold" shrink={false}>
								{amount(model.total)}
							</text>
						</row>
						<row w="full" align="start" gap={8}>
							<text size={12} color="text-weak" grow={1} minW={0} shrink wrap>
								{model.providers.map((id) => provider(model, id)).join(", ")}
							</text>
							<text size={12} color="text-weak" minW={0} shrink wrap>
								{tr("in {{input}} · out {{output}} · cache {{cache}}", {
									input: millions(model.input),
									output: millions(model.output),
									cache: millions(model.read + model.write),
								})}
							</text>
						</row>
					</col>
				</row>
			))}
		</col>,
	];
}
