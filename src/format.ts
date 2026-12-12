const MONTHS = [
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

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function formatDateLast(ts: number, detail?: "weekday"): string {
	if (!ts) return "—";
	const d = new Date(ts);
	const day = String(d.getDate()).padStart(2, "0");
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${day} ${MONTHS[d.getMonth()]} ${hh}:${mm}${detail === "weekday" ? ` (${WEEKDAYS[d.getDay()]})` : ""}`;
}

export function formatDuration(ms: number): string {
	if (ms <= 0) return "now";
	const totalMin = Math.floor(ms / 60_000);
	if (totalMin < 1) return "<1m";
	const d = Math.floor(totalMin / 1440);
	const h = Math.floor((totalMin % 1440) / 60);
	const m = totalMin % 60;
	if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
	if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
	return `${m}m`;
}
