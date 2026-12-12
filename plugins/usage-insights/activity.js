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

function monthDays(year) {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
}

/** @param {number} today Days since 1970-01-01.
 * @param {{date:string, steps:number}[] | null} rows Complete daily statistics, if available. */
function calendar(
	today,
	rows,
	tr = (key, args) => key.replace(/{{(\w+)}}/g, (_, k) => String(args[k])),
) {
	const totals = {};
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
	while (remaining >= lengths[month]) {
		remaining -= lengths[month];
		advanceMonth();
	}
	let day = remaining + 1;
	const days = [];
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
			month: day === 1 ? months[month] : "",
			label:
				level < 0
					? `${String(day).padStart(2, "0")}.${String(month + 1).padStart(2, "0")}.${year}\n${tr("model steps unavailable")}`
					: `${String(day).padStart(2, "0")}.${String(month + 1).padStart(2, "0")}.${year}\n${tr("{{n}} model steps", { n: steps })}`,
		});
		if (++day > lengths[month]) {
			day = 1;
			advanceMonth();
		}
	}
	return days;
}

function localDay(milliseconds, offsetSeconds) {
	return Math.floor((milliseconds + offsetSeconds * 1000) / 86400000);
}

// Use fixed offsets on either side of clock changes. Psychoscript need not expose Intl.
function activityRanges(today, offsetAt) {
	const dayMs = 86400000;
	// Scan past each edge, then clip each interval at local midnight.
	const start = (today - 365) * dayMs;
	const end = (today + 2) * dayMs;
	const ranges = [];
	let from = start;
	let offset = offsetAt(start);
	function add(to) {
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

module.exports = { calendar, localDay, activityRanges };
