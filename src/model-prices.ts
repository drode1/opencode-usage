import type { OpenCodeClient } from "@opencode/client";
import type { ModelPrice } from "./opencode-subscription-rpc.js";

const CATALOG = "https://models.dev/api.json";
const TTL = 24 * 60 * 60 * 1000;

type Rate = Omit<ModelPrice, "model">;
type Catalog = Map<string, Map<string, Rate>>;

let cached: { at: number; catalog: Promise<Catalog> } | undefined;

function member(value: unknown, key: string): unknown {
	if (value === null || typeof value !== "object" || !(key in value)) return;
	return Reflect.get(value, key);
}

function rate(cost: unknown): Rate | undefined {
	const field = (key: string) => {
		const n = member(cost, key);
		return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
	};
	const price = {
		input: field("input"),
		output: field("output"),
		cacheRead: field("cache_read"),
		cacheWrite: field("cache_write"),
	};
	return price.input > 0 || price.output > 0 ? price : undefined;
}

/** Indexes the models.dev catalog as model id → provider id → list price. */
export function indexCatalog(value: unknown): Catalog {
	const catalog: Catalog = new Map();
	function add(model: string, provider: string, cost: unknown) {
		const price = rate(cost);
		if (!price) return;
		const byProvider = catalog.get(model) ?? new Map<string, Rate>();
		byProvider.set(provider, price);
		catalog.set(model, byProvider);
	}
	if (value === null || typeof value !== "object") return catalog;
	for (const [provider, entry] of Object.entries(value)) {
		const models = member(entry, "models");
		if (models === null || typeof models !== "object") continue;
		for (const [model, info] of Object.entries(models)) {
			add(model, provider, member(info, "cost"));
			// OpenCode lists each mode as a model of its own, like `gpt-5.5-fast`.
			const modes = member(member(info, "experimental"), "modes");
			if (modes === null || typeof modes !== "object") continue;
			for (const [mode, options] of Object.entries(modes))
				if (!Object.hasOwn(models, `${model}-${mode}`))
					add(`${model}-${mode}`, provider, member(options, "cost"));
		}
	}
	return catalog;
}

/**
 * Picks the list price for `provider/model`: the provider's own entry, else the
 * price most resellers agree on for the same model id, so one discounted or
 * marked-up reseller does not decide it.
 */
export function pickPrice(catalog: Catalog, key: string): Rate | undefined {
	const slash = key.indexOf("/");
	if (slash <= 0) return;
	const byProvider = catalog.get(key.slice(slash + 1));
	if (!byProvider) return;
	const own = byProvider.get(key.slice(0, slash));
	if (own) return own;
	const votes = new Map<string, { price: Rate; count: number }>();
	for (const [, price] of [...byProvider].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const id = `${price.input}:${price.output}`;
		const vote = votes.get(id);
		if (vote) {
			vote.count++;
			// Prefer an entry that also lists cache prices for the same rate.
			if (!vote.price.cacheRead && price.cacheRead) vote.price = price;
		} else votes.set(id, { price, count: 1 });
	}
	let best: { price: Rate; count: number } | undefined;
	for (const vote of votes.values())
		if (!best || vote.count > best.count) best = vote;
	return best?.price;
}

// Shared by all callers, so no caller's signal may stop it.
async function load(): Promise<Catalog> {
	const response = await fetch(CATALOG, {
		redirect: "error",
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok) throw Error(`models.dev ${response.status}`);
	return indexCatalog(await response.json());
}

/** Returns list prices for the requested `provider/model` keys; unknown models are omitted. */
export async function modelPrices(
	models: readonly string[],
	signal: AbortSignal,
): Promise<ModelPrice[]> {
	if (!cached || Date.now() - cached.at > TTL) {
		const entry = {
			at: Date.now(),
			catalog: load().catch((error) => {
				if (cached === entry) cached = undefined;
				throw error;
			}),
		};
		cached = entry;
	}
	const catalog = await cached.catalog;
	signal.throwIfAborted();
	return [...new Set(models)].flatMap((model) => {
		const price = pickPrice(catalog, model);
		return price ? [{ model, ...price }] : [];
	});
}

/** Keep the configured provider's price ahead of the catalog without sending
 * the model registry (including arbitrary provider settings) to the window. */
export async function usagePrices(
	registry: Pick<OpenCodeClient["model"], "list">,
	models: readonly string[],
	signal: AbortSignal,
): Promise<ModelPrice[]> {
	if (models.length > 64 || models.some((model) => model.length > 257))
		return [];
	const missing = new Set(models);
	const result: ModelPrice[] = [];
	try {
		const { data } = await registry.list(undefined, { signal });
		for (const row of data) {
			const model = `${row.providerID}/${row.modelID}`;
			const tier = row.cost?.[0];
			if (
				!tier ||
				!(tier.input > 0 || tier.output > 0) ||
				!missing.delete(model)
			)
				continue;
			result.push({
				model,
				input: tier.input,
				output: tier.output,
				cacheRead: tier.cache?.read ?? 0,
				cacheWrite: tier.cache?.write ?? 0,
			});
		}
	} catch {
		signal.throwIfAborted();
	}
	if (missing.size) {
		try {
			result.push(...(await modelPrices([...missing], signal)));
		} catch {
			signal.throwIfAborted();
		}
	}
	return result;
}
