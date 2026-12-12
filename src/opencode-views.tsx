import type { SessionInfo, SessionStatsInfo } from "@opencode/client";
import { usePlugin } from "@opencode/plugin/gui";
import {
	createMemo,
	createSignal,
	For,
	type JSX,
	onCleanup,
	onMount,
	Show,
} from "solid-js";
import { formatDateLast, formatDuration } from "./format.js";
import {
	type QuotaRow,
	type ResetResult,
	type SubscriptionQuota,
	SubscriptionUsage,
} from "./opencode-subscription-rpc.js";
import type {
	loadConnectedProviders,
	loadProviderRollup,
	loadSessionUsage,
	openCodeLimitRows,
} from "./opencode-usage.js";
import { ACTIVITY_DAYS, tokenTotal } from "./opencode-usage.js";
import { CALENDAR_DAY_MS, localCalendarDay } from "./period.js";

export const counts = new Intl.NumberFormat();
export const dollars = new Intl.NumberFormat(undefined, {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 4,
});
const calendarDate = new Intl.DateTimeFormat(undefined, {
	dateStyle: "full",
	timeZone: "UTC",
});
const calendarMonth = new Intl.DateTimeFormat(undefined, {
	month: "short",
	timeZone: "UTC",
});
const LEVELS = [0, 1, 10, 100, 1_000];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function Table(props: {
	kind?: "sessions" | "limits";
	headings: string[];
	children: JSX.Element;
}) {
	return (
		<div class="usage-table-scroll">
			<table
				class={`usage-table ${props.kind ? `usage-table--${props.kind}` : ""}`}
			>
				<thead>
					<tr>
						<For each={props.headings}>
							{(title) => <th scope="col">{title}</th>}
						</For>
					</tr>
				</thead>
				<tbody>{props.children}</tbody>
			</table>
		</div>
	);
}

export function SessionUsageView(props: {
	rows: Awaited<ReturnType<typeof loadSessionUsage>>;
	open: (id: string) => void;
}) {
	return (
		<Show
			when={props.rows.length > 0}
			fallback={<p>No session usage in this period.</p>}
		>
			<Table
				kind="sessions"
				headings={["Session", "Tokens", "Cached", "Cost", "Updated"]}
			>
				<For each={props.rows}>
					{(row) => (
						<tr>
							<td>
								<button
									type="button"
									class="usage-session-title"
									title={`${row.title}\n${row.directory}`}
									onClick={() => props.open(row.id)}
								>
									{row.title}
								</button>
							</td>
							<td>{counts.format(row.tokens)}</td>
							<td>{counts.format(row.cached)}</td>
							<td>{dollars.format(row.cost)}</td>
							<td title={new Date(row.updated).toLocaleString()}>
								{formatDateLast(row.updated)}
							</td>
						</tr>
					)}
				</For>
			</Table>
		</Show>
	);
}

export function CurrentSessionView(props: { info: SessionInfo }) {
	const usage = () => props.info.tokens;
	return (
		<>
			<h3 class="usage-limit-provider">{props.info.title ?? "This session"}</h3>
			<Table
				headings={[
					"Total tokens",
					"Input",
					"Output",
					"Reasoning",
					"Cached",
					"Cache writes",
					"Cost",
				]}
			>
				<tr>
					<td>{counts.format(tokenTotal(usage()))}</td>
					<td>{counts.format(usage().input)}</td>
					<td>{counts.format(usage().output)}</td>
					<td>{counts.format(usage().reasoning)}</td>
					<td>{counts.format(usage().cache.read)}</td>
					<td>{counts.format(usage().cache.write)}</td>
					<td>{dollars.format(props.info.cost)}</td>
				</tr>
			</Table>
		</>
	);
}

export function ProviderUsageView(props: {
	providers: ReturnType<Awaited<ReturnType<typeof loadProviderRollup>>>;
	models: SessionStatsInfo["models"];
}) {
	const modelsByProvider = createMemo(() => {
		const groups = new Map<string, SessionStatsInfo["models"]>();
		for (const row of props.models) {
			const group = groups.get(row.model.providerID);
			if (group) group.push(row);
			else groups.set(row.model.providerID, [row]);
		}
		return groups;
	});
	return (
		<Show
			when={props.providers.length > 0}
			fallback={<p>No provider usage in this period.</p>}
		>
			<For each={props.providers}>
				{(provider) => (
					<details style={{ "margin-bottom": "12px" }}>
						<summary style={{ cursor: "pointer" }}>
							<strong>{provider.provider}</strong> ·{" "}
							{counts.format(provider.tokens)} tokens ·{" "}
							{counts.format(provider.cached)} cached ·{" "}
							{dollars.format(provider.cost)}
						</summary>
						<Table headings={["Model", "Steps", "Tokens", "Cached", "Cost"]}>
							<For each={modelsByProvider().get(provider.provider)}>
								{(row) => (
									<tr>
										<td>
											{row.model.id}
											{row.model.variant ? ` · ${row.model.variant}` : ""}
										</td>
										<td>{counts.format(row.steps)}</td>
										<td>{counts.format(tokenTotal(row.tokens))}</td>
										<td>{counts.format(row.tokens.cache.read)}</td>
										<td>{dollars.format(row.cost)}</td>
									</tr>
								)}
							</For>
						</Table>
					</details>
				)}
			</For>
		</Show>
	);
}

export function ActivityView(props: { stats: SessionStatsInfo }) {
	const [tooltip, setTooltip] = createSignal<{
		label: string;
		x: number;
		y: number;
	}>();
	let panel!: HTMLDivElement;
	const calendar = createMemo(() => {
		const stats = props.stats;
		const last = localCalendarDay(new Date(stats.range.to - 1));
		const first = last - ACTIVITY_DAYS + 1;
		const firstWeekday = new Date(first * CALENDAR_DAY_MS).getUTCDay();
		const activity = new Map(
			stats.activity.map(({ date, steps }) => [date, steps]),
		);
		const months: { label: string; week: number }[] = [];
		const days = Array.from({ length: ACTIVITY_DAYS }, (_, index) => {
			const date = new Date((first + index) * CALENDAR_DAY_MS);
			const steps = activity.get(date.toISOString().slice(0, 10)) ?? 0;
			const week = Math.floor((firstWeekday + index) / 7) + 1;
			if (date.getUTCDate() === 1) {
				months.push({ label: calendarMonth.format(date), week });
			}
			return {
				level: LEVELS.filter((minimum) => steps >= minimum).length - 1,
				weekday: date.getUTCDay() + 1,
				week,
				label: `${calendarDate.format(date)}: ${counts.format(steps)} model steps`,
			};
		});
		return { days, months };
	});
	return (
		<>
			<p>
				Last 365 days · {counts.format(props.stats.activeDays)} active days ·{" "}
				{counts.format(props.stats.steps)} model steps
			</p>
			<div class="usage-calendar" ref={panel}>
				<div class="usage-weekdays" aria-hidden="true">
					<For each={WEEKDAYS}>
						{(day, index) => (
							<span style={{ "grid-row": index() + 2 }}>{day}</span>
						)}
					</For>
				</div>
				<div
					class="usage-calendar-scroll"
					dir="rtl"
					onScroll={() => setTooltip(undefined)}
				>
					<div class="usage-calendar-content" dir="ltr">
						<section
							class="usage-calendar-grid"
							dir="ltr"
							aria-label="Model activity for the last 365 days"
						>
							<For each={calendar().months}>
								{(month) => (
									<span
										class="usage-month"
										style={{ "grid-column": month.week }}
									>
										{month.label}
									</span>
								)}
							</For>
							<For each={calendar().days}>
								{(day) => (
									<span
										role="img"
										class="usage-day"
										data-level={day.level}
										aria-label={day.label}
										onPointerEnter={(event) => {
											if (event.pointerType === "touch") return;
											const cell = event.currentTarget.getBoundingClientRect();
											const bounds = panel.getBoundingClientRect();
											setTooltip({
												label: day.label,
												x: cell.left + cell.width / 2 - bounds.left,
												y: cell.top - bounds.top,
											});
										}}
										onPointerLeave={() => setTooltip(undefined)}
										style={{
											"grid-row": day.weekday + 1,
											"grid-column": day.week,
										}}
									/>
								)}
							</For>
						</section>
						<div class="usage-calendar-key">
							Less
							<For each={LEVELS}>
								{(_, level) => <span class="usage-day" data-level={level()} />}
							</For>
							More
						</div>
					</div>
				</div>
				<Show when={tooltip()}>
					{(tip) => (
						<div
							class="usage-calendar-tooltip"
							role="tooltip"
							aria-hidden="true"
							style={{
								"--usage-tooltip-x": `${tip().x}px`,
								"--usage-tooltip-y": `${tip().y}px`,
							}}
						>
							{tip().label}
						</div>
					)}
				</Show>
			</div>
		</>
	);
}

function LimitTable(props: { rows: readonly QuotaRow[]; now: number }) {
	return (
		<Table
			kind="limits"
			headings={["Limit", "Window", "Used", "Left", "Resets in", "Reset at"]}
		>
			<For each={props.rows}>
				{(row) => (
					<tr>
						<td>{row.label}</td>
						<td>{row.window}</td>
						<td>
							<Show when={row.usedPercent !== undefined} fallback="—">
								<span
									class="usage-used"
									data-tone={
										(row.usedPercent ?? 0) >= 100
											? "limit"
											: (row.usedPercent ?? 0) >= 80
												? "warning"
												: "ok"
									}
								>
									<span class="usage-meter" aria-hidden="true">
										<span style={{ width: `${row.usedPercent}%` }} />
									</span>
									{Math.round(row.usedPercent ?? 0)}%
								</span>
							</Show>
						</td>
						<td>
							{row.unit === "percent"
								? `${Math.round(row.remaining)}%`
								: row.unit === "usd"
									? `${dollars.format(row.remaining)}/${dollars.format(row.cap ?? 0)}`
									: `${counts.format(row.remaining)}/${counts.format(row.cap ?? 0)}`}
						</td>
						<td>
							{row.resetsAt > 0
								? formatDuration(row.resetsAt - props.now)
								: "—"}
						</td>
						<td>{formatDateLast(row.resetsAt, "weekday")}</td>
					</tr>
				)}
			</For>
		</Table>
	);
}

export function createResetControls(
	apply: (id: string) => Promise<ResetResult>,
	refresh: () => Promise<void>,
) {
	const [selected, select] = createSignal<string>();
	const [applying, setApplying] = createSignal<string>();
	const busy = () => applying() !== undefined;
	const [message, setMessage] = createSignal("");
	const [blocked, setBlocked] = createSignal<readonly string[]>([]);
	return {
		selected,
		busy,
		applying,
		message,
		blocked,
		select(id: string) {
			if (!busy() && !blocked().includes(id)) select(id);
		},
		cancel() {
			select(undefined);
		},
		async confirm(id: string) {
			if (selected() !== id || busy()) return;
			select(undefined);
			setApplying(id);
			setMessage("");
			try {
				const result = await apply(id).catch(() => "unknown" as const);
				if (result === "applied" || result === "unknown")
					setBlocked([...blocked(), id]);
				if (result === "applied") {
					try {
						await refresh();
						setMessage("Reset applied.");
					} catch {
						setMessage("Reset applied. Could not update quotas. Use Refresh.");
					}
				} else {
					setMessage(
						{
							unknown: "Reset outcome unknown. Check quotas with Refresh.",
							busy: "This reset is already in progress.",
							unavailable:
								"Could not verify that this reset is available. Use Refresh.",
							rejected: "The provider rejected this reset. Use Refresh.",
						}[result],
					);
				}
			} finally {
				setApplying(undefined);
			}
		},
	};
}

// Share readback with panels that reuse the same cached subscription snapshot.
const refreshedQuotas = new WeakMap<
	SubscriptionQuota,
	ReturnType<typeof createSignal<SubscriptionQuota>>
>();

function SubscriptionLimits(props: {
	initial: SubscriptionQuota;
	now: number;
}) {
	const ctx = usePlugin();
	const session = ctx.sessions.current();
	let state = refreshedQuotas.get(props.initial);
	if (!state) {
		state = createSignal(props.initial);
		refreshedQuotas.set(props.initial, state);
	}
	const [quota, setQuota] = state;
	const controls = createResetControls(
		async (creditId) => {
			const resets = quota().resetCredits;
			const current = ctx.sessions.current();
			if (
				!session ||
				!resets ||
				current?.server.client !== session.server.client ||
				current.location?.directory !== session.location?.directory
			)
				return "unavailable";
			return session.server.client.rpc(SubscriptionUsage).applyReset(
				{
					connectionId: resets.connectionId,
					accountId: resets.accountId,
					creditId,
				},
				{ location: session.location },
			);
		},
		async () => {
			const resets = quota().resetCredits;
			if (!session || !resets) throw Error();
			const fresh = await session.server.client
				.rpc(SubscriptionUsage)
				.quotas({}, { location: session.location });
			const updated = fresh.find(
				(q) =>
					q.resetCredits?.connectionId === resets.connectionId &&
					q.resetCredits.accountId === resets.accountId,
			);
			if (!updated) throw Error();
			setQuota(updated);
		},
	);
	return (
		<section>
			<h3 class="usage-limit-provider">
				{quota().providerID === "cursor" ? "Cursor" : "ChatGPT (Codex)"} ·{" "}
				{quota().account}
			</h3>
			<Show when={quota().rows.length > 0}>
				<LimitTable now={props.now} rows={quota().rows} />
			</Show>
			<Show when={quota().resetCredits}>
				{(resets) => (
					<>
						<p>Resets: {counts.format(resets().availableCount)} available</p>
						<Show when={resets().entries.length}>
							<ul>
								<For each={resets().entries}>
									{(entry) => (
										<li>
											{entry.expiresAt
												? `Expires ${formatDateLast(entry.expiresAt, "weekday")}`
												: "Expiry date unavailable"}{" "}
											<Show
												when={
													(!entry.expiresAt || entry.expiresAt > props.now) &&
													entry.id
												}
											>
												{(id) => (
													<>
														<Show when={controls.selected() === id()}>
															Spend reset {id()} for {quota().account}?{" "}
														</Show>
														<ctx.ui.Button
															busy={controls.applying() === id()}
															disabled={
																controls.busy() ||
																controls.blocked().includes(id())
															}
															onClick={(event) => {
																if (controls.selected() !== id())
																	return controls.select(id());
																if (event.detail <= 1)
																	return controls.confirm(id());
															}}
														>
															{controls.selected() === id()
																? "Confirm"
																: `Use reset ${id()}`}
														</ctx.ui.Button>{" "}
														<Show when={controls.selected() === id()}>
															<button type="button" onClick={controls.cancel}>
																Cancel
															</button>
														</Show>
													</>
												)}
											</Show>
										</li>
									)}
								</For>
							</ul>
						</Show>
						<Show
							when={
								resets().entries.filter((e) => e.id).length <
								resets().availableCount
							}
						>
							<p>Individual details are unavailable for some resets.</p>
						</Show>
						<p role="status">
							{controls.busy() ? "Applying reset…" : controls.message()}
						</p>
					</>
				)}
			</Show>
		</section>
	);
}

export function LimitsView(props: {
	rows: ReturnType<typeof openCodeLimitRows>;
	subscriptions: readonly SubscriptionQuota[];
	providers: Awaited<ReturnType<typeof loadConnectedProviders>>;
	pending?: boolean;
}) {
	const [now, setNow] = createSignal(Date.now());
	onMount(() => {
		const ticker = setInterval(() => setNow(Date.now()), 30_000);
		onCleanup(() => clearInterval(ticker));
	});
	const withoutLimits = () =>
		props.providers.filter(
			(provider) =>
				!props.rows.some((row) => row.providerID === provider.id) &&
				!props.subscriptions.some(
					(quota) => quota.providerID === provider.id,
				) &&
				(!props.pending ||
					(provider.id !== "cursor" && provider.id !== "openai")),
		);
	return (
		<>
			<Show
				when={
					!props.pending &&
					props.rows.length === 0 &&
					props.subscriptions.length === 0 &&
					withoutLimits().length === 0
				}
			>
				<p>No quota data available.</p>
			</Show>
			<For
				each={[
					{ id: "opencode-go", name: "OpenCode Go" },
					{ id: "opencode", name: "OpenCode Console" },
				]}
			>
				{(provider) => (
					<Show when={props.rows.some((row) => row.providerID === provider.id)}>
						<h3 class="usage-limit-provider">{provider.name}</h3>
						<LimitTable
							now={now()}
							rows={props.rows.filter((row) => row.providerID === provider.id)}
						/>
					</Show>
				)}
			</For>
			<For each={props.subscriptions}>
				{(quota) => <SubscriptionLimits initial={quota} now={now()} />}
			</For>
			<Show when={withoutLimits().length > 0}>
				<h3 class="usage-limit-provider">Connected providers</h3>
				<ul>
					<For each={withoutLimits()}>
						{(provider) => <li>{provider.name} · Quota not available</li>}
					</For>
				</ul>
			</Show>
		</>
	);
}
