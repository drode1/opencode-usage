import type {
	OpenCodeClient,
	ProviderListInput,
	SessionInfo,
	SessionStatsModelUsage,
	TokenUsageInfo,
	UsageLimitsInfo,
} from "@opencode/client";

// WASM rows: provider index (input only), total tokens, cache reads, cost.
const METRICS = 3;

interface RollupExports {
	memory: WebAssembly.Memory;
	reserve(modelCount: number, providerCount: number): number;
	rollup(modelCount: number): void;
}

export function tokenTotal(tokens: TokenUsageInfo): number {
	return (
		tokens.input +
		tokens.output +
		tokens.reasoning +
		tokens.cache.read +
		tokens.cache.write
	);
}

export async function loadProviderRollup(wasmUrl: string) {
	const base64 = wasmUrl.slice(wasmUrl.indexOf(",") + 1);
	const bytes = Uint8Array.from(atob(base64), (character) =>
		character.charCodeAt(0),
	);
	const { instance } = await WebAssembly.instantiate(bytes);
	const { memory, reserve, rollup } =
		instance.exports as unknown as RollupExports;

	return (models: readonly SessionStatsModelUsage[]) => {
		if (models.length === 0) return [];

		const groups = new Map<string, number>();
		for (const { model } of models) {
			if (!groups.has(model.providerID))
				groups.set(model.providerID, groups.size);
		}
		const inputLength = models.length * (METRICS + 1);
		const offset = reserve(models.length, groups.size);
		const data = new Float64Array(
			memory.buffer,
			offset,
			inputLength + groups.size * METRICS,
		);
		for (const [index, item] of models.entries()) {
			const { model, tokens, cost } = item;
			data.set(
				[
					groups.get(model.providerID) as number,
					tokenTotal(tokens),
					tokens.cache.read,
					cost,
				],
				index * (METRICS + 1),
			);
		}
		rollup(models.length);
		const totals = [...groups].map(([provider, index]) => {
			const first = inputLength + index * METRICS;
			const [tokens, cached, cost] = data.subarray(first, first + METRICS);
			return { provider, tokens, cached, cost };
		});
		return totals.sort((a, b) => b.tokens - a.tokens);
	};
}

interface UsageTotal {
	tokens: number;
	cached: number;
	cost: number;
}

interface SessionUsage extends UsageTotal {
	id: string;
	title: string;
	directory: string;
	updated: number;
}

interface Range {
	from: number;
	to: number;
}

export const ACTIVITY_DAYS = 365;

export function activityBounds(now: Date): Range {
	return {
		from: new Date(
			now.getFullYear(),
			now.getMonth(),
			now.getDate() - ACTIVITY_DAYS + 1,
		).getTime(),
		to: now.getTime(),
	};
}

function totals(tokens?: TokenUsageInfo, cost = 0): UsageTotal {
	return {
		tokens: tokens ? tokenTotal(tokens) : 0,
		cached: tokens?.cache.read ?? 0,
		cost,
	};
}

function addUsage(total: UsageTotal, part: UsageTotal) {
	total.tokens += part.tokens;
	total.cached += part.cached;
	total.cost += part.cost;
}

async function usageInRange(
	client: Pick<OpenCodeClient, "message">,
	session: SessionInfo,
	{ from, to }: Range,
	signal: AbortSignal,
) {
	if (session.time.created >= from && session.time.updated < to) {
		return totals(session.tokens, session.cost);
	}

	const total = totals();
	for (const type of ["assistant", "compaction"] as const) {
		let cursor: string | undefined;
		do {
			const page = await client.message.list(
				cursor
					? { sessionID: session.id, type, limit: 50, cursor }
					: { sessionID: session.id, type, limit: 50, order: "desc" },
				{ signal },
			);
			for (const message of page.data) {
				if (
					message.type !== "assistant" &&
					!(message.type === "compaction" && message.status !== "running")
				)
					continue;
				const at =
					message.type === "assistant"
						? (message.time.completed ?? message.time.created)
						: message.time.created;
				if (at >= from && at < to)
					addUsage(total, totals(message.tokens, message.cost));
			}
			// Messages are ordered by creation. Boundary sessions need the full scan:
			// a step created before the range can finish inside it.
			cursor = page.cursor.next ?? undefined;
		} while (cursor);
	}
	return total;
}

export async function loadSessionUsage(
	client: Pick<OpenCodeClient, "session" | "message">,
	range: Range,
	signal: AbortSignal,
): Promise<SessionUsage[]> {
	const sessions = new Map<string, SessionInfo>();
	let cursor: string | undefined;
	do {
		const page = await client.session.list(
			cursor ? { limit: 100, cursor } : { limit: 100, order: "desc" },
			{ signal },
		);
		for (const session of page.data) sessions.set(session.id, session);
		cursor = page.cursor.next ?? undefined;
	} while (cursor);

	const active = [...sessions.values()].filter(
		(session) =>
			session.time.updated >= range.from &&
			session.time.created < range.to &&
			(tokenTotal(session.tokens) > 0 || session.cost > 0),
	);
	const rows = new Map<string, SessionUsage>();
	for (let start = 0; start < active.length; start += 4) {
		signal.throwIfAborted();
		await Promise.all(
			active.slice(start, start + 4).map(async (session) => {
				const part = await usageInRange(client, session, range, signal);
				if (part.tokens === 0 && part.cost === 0) return;

				let root = session;
				while (root.parentID) {
					const parent = sessions.get(root.parentID);
					if (!parent) break;
					root = parent;
				}
				let row = rows.get(root.id);
				if (!row) {
					row = {
						...totals(),
						id: root.id,
						title: root.title || root.id,
						directory: root.location.directory,
						updated: session.time.updated,
					};
					rows.set(root.id, row);
				}
				addUsage(row, part);
				row.updated = Math.max(row.updated, session.time.updated);
			}),
		);
	}
	return [...rows.values()].sort(
		(a, b) => b.updated - a.updated || a.id.localeCompare(b.id),
	);
}

export async function loadConnectedProviders(
	client: {
		provider: Pick<OpenCodeClient["provider"], "list">;
		integration: Pick<OpenCodeClient["integration"], "list">;
	},
	input: ProviderListInput | undefined,
	signal: AbortSignal,
) {
	const [providers, integrations] = await Promise.all([
		client.provider.list(input, { signal }),
		client.integration.list(input, { signal }),
	]);
	const connected = new Set(
		integrations.data
			.filter((integration) =>
				integration.connections.some(
					(connection) => connection.status?.status !== "needs_auth",
				),
			)
			.map(({ id }) => id),
	);
	return providers.data
		.filter(
			({ integrationID }) => integrationID && connected.has(integrationID),
		)
		.map(({ id, name }) => ({ id, name }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

interface OpenCodeLimitRow {
	providerID: "opencode-go" | "opencode";
	label: string;
	window: string;
	usedPercent?: number;
	remaining: number;
	cap?: number;
	unit: "percent" | "usd";
	resetsAt: number;
}

export function openCodeLimitRows(
	limits: UsageLimitsInfo | null,
): OpenCodeLimitRow[] {
	if (!limits) return [];
	const go = limits.go;
	const meters = go
		? [
				{ label: "5-hour limit", window: "5h", ...go.rolling },
				{ label: "Weekly limit", window: "Weekly", ...go.weekly },
				{ label: "Monthly limit", window: "Monthly", ...go.monthly },
			]
		: [];
	return [
		...meters.map(
			({ label, window, percent, limited, resetsAt }): OpenCodeLimitRow => {
				const usedPercent = limited ? 100 : Math.min(100, Math.max(0, percent));
				return {
					providerID: "opencode-go",
					label,
					window,
					usedPercent,
					remaining: 100 - usedPercent,
					unit: "percent",
					resetsAt,
				};
			},
		),
		...limits.budgets.flatMap((budget, index) => {
			const namedModels = budget.models.filter(
				(model) => model.spent !== undefined,
			);
			const label = `Budget ${index + 1}`;
			const row = (name: string, spent: number): OpenCodeLimitRow => ({
				providerID: "opencode",
				label: name,
				window: "—",
				usedPercent:
					budget.limit > 0
						? Math.min(100, Math.max(0, (spent / budget.limit) * 100))
						: undefined,
				remaining: Math.max(0, budget.limit - spent),
				cap: budget.limit,
				unit: "usd",
				resetsAt: budget.resetsAt,
			});
			if (budget.per === "model" && namedModels.length > 0) {
				return namedModels.map((model) =>
					row(`${label} · ${model.name}`, model.spent ?? 0),
				);
			}
			return [row(label, budget.spent)];
		}),
	];
}
