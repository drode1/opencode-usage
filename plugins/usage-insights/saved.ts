import type { Account, AccountRow, ModelPrice, Stats } from "./types";

/**
 * What the Providers tab showed last, kept between starts of the app so that the
 * next opening has something to draw at once. A throwaway copy: it is dropped
 * when the version differs, and every part of it is read again anyway.
 */
export interface Saved {
	version: typeof SAVED_VERSION;
	at: number;
	accounts: Account[];
	accountsAt: number;
	/** Server reads by path. */
	reads: { slot: string; at: number; json: unknown }[];
	history?: { key: string; rows: AccountRow[]; status: string; at: number };
	prices: ModelPrice[];
}
/** By server. */
export type SavedViews = Record<string, unknown>;

export const SAVED_VERSION = 1;
const SERVERS = 4;
const HISTORY_ROWS = 1500;

export function loadView(views: SavedViews, server: string): Saved | undefined {
	const view = views[server] as Saved | undefined;
	return view?.version === SAVED_VERSION ? view : undefined;
}

/** Statistics carry fields nobody here reads, one entry per day of the period. */
const compact = (json: unknown) => {
	const models = (json as Stats | undefined)?.data?.models;
	if (!Array.isArray(models)) return json;
	return {
		data: {
			models: models.map(({ model, tokens, cost, steps }) => ({
				model: { providerID: model.providerID, id: model.id },
				tokens,
				cost,
				steps,
			})),
		},
	};
};

export function storeView(
	views: SavedViews,
	server: string,
	view: Omit<Saved, "version">,
): SavedViews {
	const saved: Saved = {
		...view,
		version: SAVED_VERSION,
		// The id is what spends a reset, so it is only ever used fresh.
		accounts: view.accounts.map((account) =>
			account.resetCredits
				? {
						...account,
						resetCredits: {
							...account.resetCredits,
							entries: account.resetCredits.entries.map(
								({ id: _id, ...entry }) => entry,
							),
						},
					}
				: account,
		),
		reads: view.reads.map((read) => ({ ...read, json: compact(read.json) })),
		history:
			view.history && view.history.rows.length <= HISTORY_ROWS
				? view.history
				: undefined,
	};
	const others = Object.entries(views)
		.filter(([id]) => id !== server && loadView(views, id))
		.sort(([a], [b]) => at(views, b) - at(views, a))
		.slice(0, SERVERS - 1);
	return { ...Object.fromEntries(others), [server]: saved };
}

const at = (views: SavedViews, server: string) =>
	loadView(views, server)?.at ?? 0;
