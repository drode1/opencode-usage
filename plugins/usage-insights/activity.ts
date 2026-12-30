import type { DaySteps, Tr } from "./types";

const months = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

function monthDays(year: number) {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
}

/** `today` counts days since 1970-01-01. `rows` are the complete daily statistics, if available. */
export function calendar(
	today: number,
	rows: DaySteps[] | null,
	tr: Tr = (key, args) =>
		key.replace(/{{(\w+)}}/g, (_, k: string) => String(args?.[k])),
) {
	const totals: Record<string, number> = {};
	for (const row of rows ?? []) {
		totals[row.date] = (totals[row.date] ?? 0) + row.steps;
	}
	const first = today - 364;
	let remaining = first;
	let year = 1970;
	let month = 0;
	let lengths = monthDays(year);
	function advanceMonth() {
		month++;
		if (month === 12) {
			month = 0;
			lengths = monthDays(++year);
		}
	}
	const monthLength = () => lengths[month] ?? 31;
	while (remaining >= monthLength()) {
		remaining -= monthLength();
		advanceMonth();
	}
	let day = remaining + 1;
	const days: {
		date: string;
		level: number;
		weekday: number;
		month: string;
		label: string;
	}[] = [];
	for (let i = 0; i < 365; i++) {
		const date = `${year}-${month < 9 ? "0" : ""}${month + 1}-${day < 10 ? "0" : ""}${day}`;
		const partial = rows === null;
		const steps = totals[date] ?? 0;
		const level = partial
			? -1
			: [1, 10, 100, 1000].filter((n) => steps >= n).length;
		days.push({
			date,
			level,
			weekday: (first + i + 4) % 7,
			month: day === 1 ? (months[month] ?? "") : "",
			label:
				level < 0
					? `${String(day).padStart(2, "0")}.${String(month + 1).padStart(2, "0")}.${year}\n${tr("model steps unavailable")}`
					: `${String(day).padStart(2, "0")}.${String(month + 1).padStart(2, "0")}.${year}\n${tr("{{n}} model steps", { n: steps })}`,
		});
		if (++day > monthLength()) {
			day = 1;
			advanceMonth();
		}
	}
	return days;
}

export function localDay(milliseconds: number, offsetSeconds: number) {
	return Math.floor((milliseconds + offsetSeconds * 1000) / 86400000);
}

// Use fixed offsets on either side of clock changes. Psychoscript need not expose Intl.
export function activityRanges(
	today: number,
	offsetAt: (ms: number) => number,
) {
	const dayMs = 86400000;
	// Scan past each edge, then clip each interval at local midnight.
	const start = (today - 365) * dayMs;
	const end = (today + 2) * dayMs;
	const ranges: { from: number; to: number; zone: string }[] = [];
	let from = start;
	let offset = offsetAt(start);
	function add(to: number) {
		const minutes = Math.abs(offset) / 60;
		const hh = Math.floor(minutes / 60);
		const mm = minutes % 60;
		const zone =
			offset === 0
				? "UTC"
				: `${offset < 0 ? "-" : "+"}${hh < 10 ? "0" : ""}${hh}:${mm < 10 ? "0" : ""}${mm}`;
		const first = Math.max(from, (today - 364) * dayMs - offset * 1000);
		const last = Math.min(to, (today + 1) * dayMs - offset * 1000);
		if (first < last) ranges.push({ from: first, to: last, zone });
		from = to;
	}
	for (let sample = start + dayMs; sample <= end; sample += dayMs) {
		const next = offsetAt(sample);
		if (next === offset) continue;
		let lo = (sample - dayMs) / 1000;
		let hi = sample / 1000;
		while (hi - lo > 1) {
			const mid = Math.floor((lo + hi) / 2);
			if (offsetAt(mid * 1000) === offset) lo = mid;
			else hi = mid;
		}
		add(hi * 1000);
		offset = next;
	}
	if (from < end) add(end);
	return ranges;
}
