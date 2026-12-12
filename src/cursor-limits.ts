/** Money fields of the Cursor `/api/usage-summary` payload, in USD. */
export interface UsageAmountLike {
	used?: number;
	limit?: number;
	remaining?: number;
	unit: "usd";
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

/** Cursor `/api/usage-summary` money fields are USD cents. */
export function parseCursorCentsBucket(
	bucket: Record<string, unknown>,
): UsageAmountLike | null {
	if (bucket.enabled === false) return null;

	const reportedUsed = toNumber(bucket.used);
	const reportedRemaining = toNumber(bucket.remaining);
	const hasValidUsed = reportedUsed !== undefined && reportedUsed >= 0;
	const hasValidRemaining =
		reportedRemaining !== undefined && reportedRemaining >= 0;
	let limit = toNumber(bucket.limit);

	const breakdownRaw = bucket.breakdown;
	const breakdown =
		typeof breakdownRaw === "object" &&
		breakdownRaw !== null &&
		!Array.isArray(breakdownRaw)
			? (breakdownRaw as Record<string, unknown>)
			: null;
	const breakdownTotal = breakdown ? toNumber(breakdown.total) : undefined;
	if (
		breakdownTotal !== undefined &&
		breakdownTotal > 0 &&
		(limit === undefined || breakdownTotal > limit)
	) {
		limit = breakdownTotal;
	}

	if (bucket.limit === null || bucket.limit === undefined) {
		if (!hasValidUsed) return null;
		return { used: reportedUsed / 100, unit: "usd" };
	}

	if (limit === undefined || limit <= 0) return null;
	let used: number;
	if (reportedUsed !== undefined && reportedUsed > 0) {
		used = reportedUsed;
	} else if (hasValidRemaining && reportedRemaining < limit) {
		used = Math.max(0, limit - reportedRemaining);
	} else if (hasValidUsed) {
		used = reportedUsed;
	} else {
		return null;
	}
	return {
		used: used / 100,
		limit: limit / 100,
		remaining: Math.max(0, limit - used) / 100,
		unit: "usd",
	};
}
