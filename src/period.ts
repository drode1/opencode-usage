import type { Period } from "./types.js";

export const PERIOD_CYCLE: Period[] = ["today", "7d", "30d", "month", "all"];

export function parsePeriodArg(raw: string | undefined): Period {
	const value = raw?.trim();
	if (!value) return "7d";
	if (PERIOD_CYCLE.includes(value as Period)) return value as Period;
	return "7d";
}

export const CALENDAR_DAY_MS = 86_400_000;

/** Local calendar date expressed as a UTC day number, independent of DST. */
export function localCalendarDay(date: Date): number {
	return (
		Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) /
		CALENDAR_DAY_MS
	);
}

export function periodBounds(
	period: Period,
	now: Date,
): { from: number; to: number } {
	const to = now.getTime();
	const y = now.getFullYear();
	const m = now.getMonth();
	const d = now.getDate();
	switch (period) {
		case "today":
			return { from: new Date(y, m, d).getTime(), to };
		case "7d":
			return { from: new Date(y, m, d - 6).getTime(), to };
		case "30d":
			return { from: new Date(y, m, d - 29).getTime(), to };
		case "month":
			return { from: new Date(y, m, 1).getTime(), to };
		case "all":
			return { from: 0, to };
	}
}

export function periodLabel(period: Period): string {
	switch (period) {
		case "today":
			return "Today";
		case "7d":
			return "Last 7 days";
		case "30d":
			return "Last 30 days";
		case "month":
			return "This month";
		case "all":
			return "All time";
	}
}
