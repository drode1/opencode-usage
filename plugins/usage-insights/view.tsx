import ui from "@opencode/ui";
import { calendar } from "./activity";
import type { DaySteps, ResetEntry, Tr } from "./types";

type Child = UiNode | null | undefined | false;
type DayPress = (date: string) => UiHandler;

const COLORS = ["surface-3", "#9be9a8", "#40c463", "#30a14e", "#216e39"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ICONS: Record<string, string> = {
	openai: "provider-openai",
	cursor: "provider-cursor",
	"opencode-go": "provider-go",
	opencode: "provider-go",
	anthropic: "provider-claude",
};

export function money(value: number | undefined) {
	if (value === undefined || !Number.isFinite(value)) return "—";
	return `$${value.toFixed(4).replace(/(\.\d{2}\d*?)0+$/, "$1")}`;
}

export function compactTokens(value: number) {
	if (!Number.isFinite(value) || value <= 0) return "0";
	const units: [number, string][] = [
		[1e9, "B"],
		[1e6, "M"],
		[1e3, "K"],
	];
	for (const [size, suffix] of units) {
		if (value < size) continue;
		const scaled = value / size;
		const text = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1);
		return `${text.replace(/\.0$/, "")}${suffix}`;
	}
	return String(Math.round(value));
}

export function providerIcon(id: string) {
	return ICONS[id] ?? "provider-generic";
}

export function sparkline(values: number[]) {
	const max = Math.max(1, ...values);
	return (
		<row gap={2} align="end" h={26} justify="end" shrink={false}>
			{values.map((value) => (
				<box
					w={4}
					h={Math.max(2, Math.round((value / max) * 24))}
					radius={1}
					fill={value ? "accent" : "surface-3"}
				/>
			))}
		</row>
	);
}

export function firstResetExpiry(entries: readonly ResetEntry[], now: number) {
	let first = 0;
	for (const credit of entries) {
		if (!(credit.expiresAt > now)) continue;
		if (!first || credit.expiresAt < first) first = credit.expiresAt;
	}
	return first;
}

export function nearestCredit(entries: readonly ResetEntry[], now: number) {
	return entries
		.filter(
			(credit) => credit.id && (!credit.expiresAt || credit.expiresAt > now),
		)
		.sort(
			(a, b) =>
				(a.expiresAt || Number.MAX_SAFE_INTEGER) -
				(b.expiresAt || Number.MAX_SAFE_INTEGER),
		)[0];
}

export type Note = { kind: "info" | "warning" | "error"; text: string };

export const info = (text: string): Note => ({ kind: "info", text });

/** The look of each kind: its own icon, so that color alone does not tell it. */
const NOTES = {
	info: { icon: "info" },
	warning: { icon: "warning", color: "status-warning" },
	error: { icon: "circle-x", color: "status-danger" },
} as const;

/** The most serious kind among the notes. */
function worst(notes: readonly Note[]): Note["kind"] {
	for (const kind of ["error", "warning"] as const)
		if (notes.some((note) => note.kind === kind)) return kind;
	return "info";
}

export function noteLook(notes: readonly Note[]) {
	return NOTES[worst(notes)];
}

/** A tooltip's text. A warning or an error tints the tooltip up to its edges. */
export function noteList(notes: readonly Note[]) {
	const kind = worst(notes);
	const tint =
		kind === "info"
			? {}
			: ({
					mx: -8,
					my: -6,
					px: 8,
					py: 6,
					radius: 6,
					borderWidth: 1,
					border: NOTES[kind].color,
					fill: kind === "error" ? "status-danger-bg" : "status-warning-bg",
				} as const);
	return (
		<col gap={4} maxW={336} {...tint}>
			{notes.map((note) => (
				<text size={12} wrap>
					{note.text}
				</text>
			))}
		</col>
	);
}

/** A message about the whole panel: no card holds it, so its text stays in view. */
export function messageLine(kind: "warning" | "error", text: string) {
	const { icon, color } = NOTES[kind];
	return (
		<row align="center" gap={6}>
			<icon w={16} h={16} color={color} shrink={false}>
				{icon}
			</icon>
			<text minW={0} shrink wrap>
				{text}
			</text>
		</row>
	);
}

export function usageRow(label: string, value: string | UiNode) {
	return (
		<row w="full" align="center" gap={8}>
			<text size={13.2} weight="semibold" grow={1} minW={0} shrink wrap>
				{label}
			</text>
			{typeof value === "string" ? (
				<text size={13.2} mono minW={0} shrink wrap>
					{value}
				</text>
			) : (
				value
			)}
		</row>
	);
}

export function cardRows(cards: UiNode[], width = 0) {
	if (width > 0 && width < 800)
		return cards.map((card) => <row w="full">{card}</row>);
	const size = width > 0 ? Math.floor((width - 24 - 8) / 2) : 0;
	const cell = (card: UiNode) =>
		size > 0 ? (
			<box w={size} shrink={false}>
				{card}
			</box>
		) : (
			<box grow={1} minW={0} shrink>
				{card}
			</box>
		);
	const rows: UiNode[] = [];
	for (let index = 0; index < cards.length; index += 2) {
		const left = cards[index];
		if (left)
			rows.push(
				<row w="full" gap={8} align="stretch">
					{cell(left)}
					{cell(cards[index + 1] ?? <box />)}
				</row>,
			);
	}
	return rows;
}

export function usageCard(
	title: string | UiNode,
	icon: string,
	bars: Child[],
	rows: Child[],
	notes?: Child,
) {
	return (
		<col
			w="full"
			shrink
			minW={0}
			clip
			h="full"
			gap={10}
			pad={12}
			radius={8}
			fill="surface-1"
			border="border-weak"
			borderWidth={1}
		>
			<row w="full" align="center" gap={8}>
				<icon w={18} h={18} shrink={false}>
					{icon}
				</icon>
				{typeof title === "string" ? (
					<row grow={1} minW={0} align="center" gap={4}>
						<text
							role="heading"
							size={15}
							weight="semibold"
							minW={0}
							shrink
							wrap
						>
							{title}
						</text>
						{notes}
					</row>
				) : (
					title
				)}
			</row>
			{bars}
			<col w="full" gap={6}>
				{rows}
			</col>
		</col>
	);
}

export function loadingBar(label: string) {
	return (
		<row gap={8} align="center">
			<box w={120} h={4} radius={2} fill="surface-3" clip>
				<box w={48} h={4} radius={2} fill="accent" loop="blink:1.1:0.35" />
			</box>
			<text size={13.2} color="text-weak">
				{label}
			</text>
		</row>
	);
}

/** The views whose texts depend on the window's language. */
export function localizedViews(tr: Tr) {
	function calendarView(
		today: number,
		stats: DaySteps[] | null,
		selectedDate?: string,
		handler?: DayPress,
		width = 0,
	) {
		// Reserve panel padding, weekday labels and the month header inset; a
		// year spans up to 54 week columns, each one cell plus a 1 px gap.
		const cell =
			width > 0
				? Math.max(8, Math.min(14, Math.floor((width - 84) / 54) - 1))
				: 12;
		const fill = (level: number) =>
			level > 0 ? ui.hex(COLORS[level] ?? "") : "surface-3";
		const days = calendar(today, stats, tr);
		const weeks: UiNode[] = [];
		const months: UiNode[] = [];
		let cells: UiNode[] = [];
		let lastMonthWeek = -1;
		const endWeek = () => {
			weeks.push(
				<col w={cell} shrink={false} gap={1}>
					{cells}
				</col>,
			);
			cells = [];
		};
		for (const day of days) {
			if (day.weekday === 0 && cells.length) endWeek();
			while (cells.length < day.weekday) cells.push(<box w={cell} h={20} />);
			if (day.month) {
				const week = weeks.length;
				months.push(
					<row
						w={
							(week - lastMonthWeek) * (cell + 1) +
							(lastMonthWeek === -1 ? 24 : 0)
						}
						shrink={false}
						justify="end"
					>
						<text size={11.7} noWrap>
							{tr(day.month)}
						</text>
					</row>,
				);
				lastMonthWeek = week;
			}
			cells.push(
				<row w={cell} h={20} align="center">
					<box
						key={day.date}
						w={cell}
						h={cell}
						radius={2}
						fill={fill(day.level)}
						label={day.label}
						help={day.label}
						role="button"
						focusable
						cursor="pointer"
						outline={day.date === selectedDate ? "text-strong" : undefined}
						onPress={handler?.(day.date)}
					/>
				</row>,
			);
		}
		endWeek();
		return (
			<col gap={6}>
				<row gap={4}>
					<col gap={1} shrink={false}>
						<row h={24} />
						{WEEKDAYS.map((day) => (
							<row h={20}>
								<text size={11.7}>{tr(day)}</text>
							</row>
						))}
					</col>
					<row scrollX shrink>
						<col shrink={false} gap={1}>
							<row h={20}>{months}</row>
							<row ml={24} gap={1}>
								{weeks}
							</row>
						</col>
					</row>
				</row>
				<row gap={4} align="center">
					<text size={11.7}>{tr("Less")}</text>
					{COLORS.map((_, level) => (
						<box w={cell} h={cell} radius={2} fill={fill(level)} />
					))}
					<text size={11.7}>{tr("More")}</text>
				</row>
			</col>
		);
	}

	function duration(ms: number) {
		if (ms <= 0) return tr("now");
		const minutes = Math.floor(ms / 60000);
		const hours = Math.floor(minutes / 60);
		const days = Math.floor(hours / 24);
		if (days)
			return `${days}${tr("d")}${hours % 24 ? ` ${hours % 24}${tr("h")}` : ""}`;
		if (hours)
			return `${hours}${tr("h")}${minutes % 60 ? ` ${minutes % 60}${tr("m")}` : ""}`;
		return minutes ? `${minutes}${tr("m")}` : `<1${tr("m")}`;
	}

	function quotaBar(
		label: string,
		percent: number,
		reset: string,
		amount?: string,
	) {
		const pct = Math.max(0, Math.min(100, percent));
		const detail = amount ? ` · ${amount}` : "";
		const color = pct >= 100 ? "#e54545" : pct >= 80 ? "#d59908" : "#2d9c56";
		return (
			<col w="full" gap={4}>
				<row w="full" justify="between" align="center" gap={8}>
					<text size={12.5} weight="semibold" grow={1} minW={0} shrink wrap>
						{`${label}${detail} · ${Math.round(pct)}% ${tr("used")}`}
					</text>
					<text size={12.5} color="text-weak" minW={0} shrink wrap>
						{reset}
					</text>
				</row>
				<box w="full" h={6} radius={3} fill="surface-3" clip>
					<box w={`${pct}%`} h={6} radius={3} fill={ui.hex(color)} />
				</box>
			</col>
		);
	}

	return { calendarView, duration, quotaBar };
}
