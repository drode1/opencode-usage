import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheProviderRequest } from "../src/opencode-provider-cache.js";

const location = { directory: "/project" };

afterEach(() => vi.useRealTimers());

describe("OpenCode provider requests", () => {
	it("shares an in-flight load and reuses its result for five minutes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const client = {};
		let requests = 0;
		const cache = cacheProviderRequest(async () => ++requests);
		const first = cache.get(client, location);
		const second = cache.get(client, { ...location });
		expect(await Promise.all([first, second])).toEqual([1, 1]);
		vi.setSystemTime(299_999);
		expect(await cache.get(client, location)).toBe(1);
		vi.setSystemTime(300_000);
		expect(await cache.get(client, location)).toBe(2);
	});

	it("separates projects and clients and discards the selected entry on Refresh", async () => {
		const client = {};
		const otherClient = {};
		const otherLocation = { directory: "/other" };
		let requests = 0;
		const cache = cacheProviderRequest(async () => ++requests);
		expect(await cache.get(client, location)).toBe(1);
		expect(await cache.get(client, otherLocation)).toBe(2);
		expect(await cache.get(otherClient, location)).toBe(3);
		cache.invalidate(client, location);
		expect(await cache.get(client, location)).toBe(4);
		expect(await cache.get(client, otherLocation)).toBe(2);
		expect(await cache.get(otherClient, location)).toBe(3);
	});

	it("retries a failed load and keeps a Refresh result when an older request fails", async () => {
		const client = {};
		let rejectOld!: (error: Error) => void;
		const first = new Promise<number>((_resolve, reject) => {
			rejectOld = reject;
		});
		let requests = 0;
		const cache = cacheProviderRequest(() => {
			requests++;
			if (requests === 1) return first;
			if (requests === 2) return Promise.reject(new Error("Unavailable"));
			return Promise.resolve(requests);
		});
		const oldRequest = cache.get(client, location);
		cache.invalidate(client, location);
		await expect(cache.get(client, location)).rejects.toThrow("Unavailable");
		expect(await cache.get(client, location)).toBe(3);
		rejectOld(new Error("Old request"));
		await expect(oldRequest).rejects.toThrow("Old request");
		expect(await cache.get(client, location)).toBe(3);
	});
});
