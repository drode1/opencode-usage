import type { ProviderListInput } from "@opencode/client";

const MAX_AGE_MS = 5 * 60_000;
type Location = ProviderListInput["location"];

interface Entry<Result> {
	result: Promise<Result>;
	expiresAt: number;
}

export function cacheProviderRequest<Client extends object, Result>(
	load: (
		client: Client,
		location: Location,
		signal: AbortSignal,
	) => Promise<Result>,
) {
	const cache = new WeakMap<Client, Map<string | undefined, Entry<Result>>>();
	return {
		get(client: Client, location: Location) {
			let entries = cache.get(client);
			if (!entries) {
				entries = new Map();
				cache.set(client, entries);
			}
			const key = location?.directory;
			const previous = entries.get(key);
			if (previous && previous.expiresAt > Date.now()) return previous.result;

			// A request survives tab changes, but has its own deadline.
			const entry: Entry<Result> = {
				expiresAt: Infinity,
				result: Promise.resolve()
					.then(() => load(client, location, AbortSignal.timeout(15_000)))
					.then((result) => {
						entry.expiresAt = Date.now() + MAX_AGE_MS;
						return result;
					})
					.catch((error) => {
						if (entries.get(key) === entry) entries.delete(key);
						throw error;
					}),
			};
			entries.set(key, entry);
			return entry.result;
		},
		invalidate(client: Client, location: Location) {
			cache.get(client)?.delete(location?.directory);
		},
	};
}
