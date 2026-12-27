const ui = require("@opencode/ui");
const { calendar } = require("./activity");

function localizedViews(tr) {
	function calendarView(today, stats, selectedDate, handler, width = 0) {
		const colors = ["surface-3", "#9be9a8", "#40c463", "#30a14e", "#216e39"];
		// Reserve panel padding, weekday labels and the month header inset; a
		// year spans up to 54 week columns, each one cell plus a 1 px gap.
		const cell =
			width > 0
				? Math.max(8, Math.min(14, Math.floor((width - 84) / 54) - 1))
				: 12;
		const days = calendar(today, stats, tr);
		const weeks = [],
			months = [];
		let cells = [],
			lastMonthWeek = -1;
		for (const day of days) {
			if (day.weekday === 0 && cells.length) {
				weeks.push(ui.col({ w: cell, shrink: false, gap: 1 }, cells));
				cells = [];
			}
			while (cells.length < day.weekday) cells.push(ui.box({ w: cell, h: 20 }));
			if (day.month) {
				const week = weeks.length;
				months.push(
					ui.row(
						{
							w:
								(week - lastMonthWeek) * (cell + 1) +
								(lastMonthWeek === -1 ? 24 : 0),
							shrink: false,
							justify: "end",
						},
						[ui.text(tr(day.month), { size: 11.7, noWrap: true })],
					),
				);
				lastMonthWeek = week;
			}
			cells.push(
				ui.row({ w: cell, h: 20, align: "center" }, [
					ui.box({
						key: day.date,
						w: cell,
						h: cell,
						radius: 2,
						fill: day.level > 0 ? ui.hex(colors[day.level]) : "surface-3",
						label: day.label,
						help: day.label,
						role: "button",
						focusable: true,
						cursor: "pointer",
						outline: day.date === selectedDate ? "text-strong" : undefined,
						onPress: handler?.(day.date),
					}),
				]),
			);
		}
		weeks.push(ui.col({ w: cell, shrink: false, gap: 1 }, cells));
		const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
		return ui.col({ gap: 6 }, [
			ui.row({ gap: 4 }, [
				ui.col({ gap: 1, shrink: false }, [
					ui.row({ h: 24 }),
					...weekdays.map((day) =>
						ui.row({ h: 20 }, [ui.text(tr(day), { size: 11.7 })]),
					),
				]),
				ui.row({ scrollX: true, shrink: true }, [
					ui.col({ shrink: false, gap: 1 }, [
						ui.row({ h: 20 }, months),
						ui.row({ ml: 24, gap: 1 }, weeks),
					]),
				]),
			]),
			ui.row({ gap: 4, align: "center" }, [
				ui.text(tr("Less"), { size: 11.7 }),
				...colors.map((color, i) =>
					ui.box({
						w: cell,
						h: cell,
						radius: 2,
						fill: i ? ui.hex(color) : "surface-3",
					}),
				),
				ui.text(tr("More"), { size: 11.7 }),
			]),
		]);
	}

	function money(value) {
		if (!Number.isFinite(value)) return "—";
		return `$${value.toFixed(4).replace(/(\.\d{2}\d*?)0+$/, "$1")}`;
	}

	function table(headings, widths, rows) {
		function cells(values, header) {
			return ui.row(
				{
					align: "center",
					gap: 8,
					px: 8,
					py: 6,
					fill: header ? "surface-2" : "surface-1",
				},
				values.map((cell, index) =>
					ui.row(
						{ w: widths[index], shrink: false, clip: true, align: "center" },
						[
							typeof cell === "string" || typeof cell === "number"
								? ui.text(String(cell), {
										size: 13.2,
										w: "full",
										wrap: true,
										weight: header ? "semibold" : "regular",
										color: header ? "text-strong" : "text-base",
										mono: !header && index > 0,
									})
								: cell,
						],
					),
				),
			);
		}
		return ui.row({ scrollX: true }, [
			ui.col({ radius: 5 }, [
				cells(
					headings.map((h) => tr(h)),
					true,
				),
				...rows.flatMap((row) => [ui.divider(), cells(row, false)]),
			]),
		]);
	}

	function duration(ms) {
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

	function compactTokens(value) {
		if (!Number.isFinite(value) || value <= 0) return "0";
		/** @type {[number, string][]} */
		const units = [
			[1e9, "B"],
			[1e6, "M"],
			[1e3, "K"],
		];
		for (const [size, suffix] of units) {
			if (value < size) continue;
			const scaled = value / size;
			const text =
				scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1);
			return `${text.replace(/\.0$/, "")}${suffix}`;
		}
		return String(Math.round(value));
	}

	function providerIcon(id) {
		return (
			{
				openai: "provider-openai",
				cursor: "provider-cursor",
				"opencode-go": "provider-go",
				opencode: "provider-go",
				anthropic: "provider-claude",
			}[id] ?? "provider-generic"
		);
	}

	function quotaBar(label, percent, reset, amount) {
		const pct = Math.max(0, Math.min(100, percent));
		const detail = amount ? ` · ${amount}` : "";
		return ui.col({ w: "full", gap: 4 }, [
			ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
				ui.text(`${label}${detail} · ${Math.round(pct)}% ${tr("used")}`, {
					size: 12.5,
					weight: "semibold",
					grow: 1,
					minW: 0,
					shrink: true,
					wrap: true,
				}),
				ui.text(reset, {
					size: 12.5,
					color: "text-weak",
					minW: 0,
					shrink: true,
					wrap: true,
				}),
			]),
			ui.box({ w: "full", h: 6, radius: 3, fill: "surface-3", clip: true }, [
				ui.box({
					w: `${pct}%`,
					h: 6,
					radius: 3,
					fill: ui.hex(
						pct >= 100 ? "#e54545" : pct >= 80 ? "#d59908" : "#2d9c56",
					),
				}),
			]),
		]);
	}

	function sparkline(values) {
		const max = Math.max(1, ...values);
		return ui.row(
			{ gap: 2, align: "end", h: 26, justify: "end", shrink: false },
			values.map((value) =>
				ui.box({
					w: 4,
					h: Math.max(2, Math.round((value / max) * 24)),
					radius: 1,
					fill: value ? "accent" : "surface-3",
				}),
			),
		);
	}

	function firstResetExpiry(entries, now) {
		let first = 0;
		for (const credit of entries) {
			if (!(credit.expiresAt > now)) continue;
			if (!first || credit.expiresAt < first) first = credit.expiresAt;
		}
		return first;
	}

	function nearestCredit(entries, now) {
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

	function usageRow(label, value) {
		return ui.row({ w: "full", align: "center", gap: 8 }, [
			ui.text(label, {
				size: 13.2,
				weight: "semibold",
				grow: 1,
				minW: 0,
				shrink: true,
				wrap: true,
			}),
			typeof value === "string"
				? ui.text(value, {
						size: 13.2,
						mono: true,
						minW: 0,
						shrink: true,
						wrap: true,
					})
				: value,
		]);
	}

	function cardRows(cards, width = 0) {
		if (width > 0 && width < 800)
			return cards.map((card) => ui.row({ w: "full" }, [card]));
		const size = width > 0 ? Math.floor((width - 24 - 8) / 2) : 0;
		const cell = (card) =>
			size > 0
				? ui.box({ w: size, shrink: false }, [card])
				: ui.box({ grow: 1, minW: 0, shrink: true }, [card]);
		const rows = [];
		for (let index = 0; index < cards.length; index += 2)
			rows.push(
				ui.row({ w: "full", gap: 8, align: "stretch" }, [
					cell(cards[index]),
					cell(cards[index + 1] ?? ui.box({})),
				]),
			);
		return rows;
	}

	function usageCard(title, icon, badge, bars, rows) {
		const heading =
			typeof title === "string"
				? ui.text(title, {
						role: "heading",
						size: 15,
						weight: "semibold",
						grow: 1,
						minW: 0,
						shrink: true,
						wrap: true,
					})
				: title;
		return ui.col(
			{
				w: "full",
				shrink: true,
				minW: 0,
				clip: true,
				h: "full",
				gap: 10,
				pad: 12,
				radius: 8,
				fill: "surface-1",
				border: "border-weak",
				borderWidth: 1,
			},
			[
				ui.row({ w: "full", align: "center", gap: 8 }, [
					ui.icon(icon, { w: 18, h: 18, shrink: false }),
					heading,
					badge && ui.text(badge, { size: 12, color: "text-weak" }),
				]),
				...bars,
				ui.col({ w: "full", gap: 6 }, rows),
			],
		);
	}

	function loadingBar(label) {
		return ui.row({ gap: 8, align: "center" }, [
			ui.box({ w: 120, h: 4, radius: 2, fill: "surface-3", clip: true }, [
				ui.box({
					w: 48,
					h: 4,
					radius: 2,
					fill: "accent",
					loop: "blink:1.1:0.35",
				}),
			]),
			ui.text(label, { size: 13.2, color: "text-weak" }),
		]);
	}

	return {
		loadingBar,
		compactTokens,
		providerIcon,
		quotaBar,
		sparkline,
		usageRow,
		nearestCredit,
		firstResetExpiry,
		cardRows,
		usageCard,
		calendarView,
		table,
		money,
		duration,
	};
}
module.exports = {
	localizedViews,
	...localizedViews((key, args) =>
		key.replace(/{{(\w+)}}/g, (_, k) => String(args[k])),
	),
};
