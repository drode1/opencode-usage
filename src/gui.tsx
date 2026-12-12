import type { OpenCodeClient } from "@opencode/client";
import {
	Command,
	createLatest,
	MenuItem,
	type MountedSession,
	Panel,
	type PanelTab,
	Plugin,
	Style,
	usePlugin,
} from "@opencode/plugin/gui";
import {
	createMemo,
	createSignal,
	For,
	Match,
	type Setter,
	Show,
	Switch,
} from "solid-js";
import wasmUrl from "../dist/usage.wasm?url&inline";
import { cacheProviderRequest } from "./opencode-provider-cache.js";
import { SubscriptionUsage } from "./opencode-subscription-rpc.js";
import {
	activityBounds,
	loadConnectedProviders,
	loadProviderRollup,
	loadSessionUsage,
	openCodeLimitRows,
	tokenTotal,
} from "./opencode-usage.js";
import viewStyles from "./opencode-views.css?inline";
import {
	ActivityView,
	CurrentSessionView,
	counts,
	dollars,
	LimitsView,
	ProviderUsageView,
	SessionUsageView,
} from "./opencode-views.jsx";
import {
	PERIOD_CYCLE,
	parsePeriodArg,
	periodBounds,
	periodLabel,
} from "./period.js";
import type { Period } from "./types.js";
import { DEFAULT_USAGE_TAB, USAGE_TABS } from "./usage-tabs.js";

const VIEWS = [...USAGE_TABS, { id: "activity", label: "Activity" } as const];

let rollup: Awaited<ReturnType<typeof loadProviderRollup>> | undefined;
const limitsCache = cacheProviderRequest(
	async (client: OpenCodeClient, location, signal) => {
		const result = await client.experimental.usage.limits(
			location ? { location } : undefined,
			{ signal },
		);
		return openCodeLimitRows(result.data);
	},
);
const providersCache = cacheProviderRequest(
	(client: OpenCodeClient, location, signal) =>
		loadConnectedProviders(client, location ? { location } : undefined, signal),
);
const subscriptionsCache = cacheProviderRequest(
	(client: OpenCodeClient, location, signal) =>
		client.rpc(SubscriptionUsage).quotas({}, { location, signal }),
);

function UsageView(props: {
	session: MountedSession;
	period: Period;
	setPeriod: Setter<Period>;
}) {
	const ctx = usePlugin();
	const [refresh, setRefresh] = createSignal(0);
	const [view, setView] =
		createSignal<(typeof VIEWS)[number]["id"]>(DEFAULT_USAGE_TAB);
	const stats = createLatest(
		() => ({
			client: props.session.server.client,
			period: props.period,
			refresh: refresh(),
		}),
		async ({ client, period }, signal) => {
			const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
			const data = await client.experimental.session.stats(
				{ ...periodBounds(period, new Date()), timezone, tools: "none" },
				{ signal },
			);
			signal.throwIfAborted();
			rollup ??= await loadProviderRollup(wasmUrl);
			const models = data.models.filter(
				(row) => row.steps > 0 || row.cost > 0 || tokenTotal(row.tokens) > 0,
			);
			return { data, models, providers: rollup(models) };
		},
	);
	const sessions = createLatest(
		() =>
			view() === "session" && {
				client: props.session.server.client,
				period: props.period,
				refresh: refresh(),
			},
		({ client, period }, signal) =>
			loadSessionUsage(client, periodBounds(period, new Date()), signal),
	);
	const activity = createLatest(
		() =>
			view() === "activity" && {
				client: props.session.server.client,
				refresh: refresh(),
			},
		({ client }, signal) =>
			client.experimental.session.stats(
				{
					...activityBounds(new Date()),
					timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					tools: "none",
				},
				{ signal },
			),
	);
	const providerClient = createMemo(() => props.session.server.client);
	const providerDirectory = createMemo(() => props.session.location?.directory);
	const providerRequest = createMemo(
		() =>
			view() === "limits" && {
				client: providerClient(),
				location: providerDirectory()
					? { directory: providerDirectory() }
					: undefined,
				refresh: refresh(),
			},
	);
	const limits = createLatest(providerRequest, ({ client, location }) =>
		limitsCache.get(client, location),
	);
	const connectedProviders = createLatest(
		providerRequest,
		({ client, location }) => providersCache.get(client, location),
	);
	const subscriptions = createLatest(providerRequest, ({ client, location }) =>
		subscriptionsCache.get(client, location),
	);
	const refreshUsage = () => {
		const client = providerClient();
		const location = props.session.location;
		limitsCache.invalidate(client, location);
		providersCache.invalidate(client, location);
		subscriptionsCache.invalidate(client, location);
		setRefresh((revision) => revision + 1);
	};
	const currentInfo = () =>
		props.session.server.data.session.get(props.session.id);

	return (
		<section style={{ padding: "16px", overflow: "auto", height: "100%" }}>
			<h2>Usage</h2>
			<div
				style={{
					display: "flex",
					gap: "8px",
					"align-items": "center",
					"margin-block": "12px",
				}}
			>
				<select
					aria-label="Period"
					value={props.period}
					onChange={(event) =>
						props.setPeriod(parsePeriodArg(event.currentTarget.value))
					}
				>
					<For each={PERIOD_CYCLE}>
						{(period) => <option value={period}>{periodLabel(period)}</option>}
					</For>
				</select>
				<ctx.ui.Button onClick={refreshUsage}>Refresh</ctx.ui.Button>
			</div>
			<Show when={currentInfo()}>
				{(info) => (
					<p>
						This session: {counts.format(tokenTotal(info().tokens))} tokens ·{" "}
						{dollars.format(info().cost)}
					</p>
				)}
			</Show>
			<Show when={!stats.loading && !stats.error && stats.latest}>
				{(summary) => (
					<p style={{ "margin-block": "12px" }}>
						<strong>{counts.format(tokenTotal(summary().data.tokens))}</strong>{" "}
						tokens · {counts.format(summary().data.tokens.cache.read)} cached ·{" "}
						{counts.format(summary().data.tokens.output)} output ·{" "}
						{dollars.format(summary().data.cost)}
					</p>
				)}
			</Show>
			<nav
				aria-label="Usage views"
				style={{
					display: "flex",
					"flex-wrap": "wrap",
					gap: "6px",
					"margin-block": "12px",
				}}
			>
				<For each={VIEWS}>
					{(item) => (
						<ctx.ui.Button
							variant={view() === item.id ? "contrast" : "neutral"}
							aria-pressed={view() === item.id}
							onClick={() => setView(item.id)}
						>
							{item.label}
						</ctx.ui.Button>
					)}
				</For>
			</nav>
			<Switch fallback={<ctx.ui.Loader size="normal" />}>
				<Match when={view() === "current"}>
					<Show when={currentInfo()} fallback={<ctx.ui.Loader size="normal" />}>
						{(info) => <CurrentSessionView info={info()} />}
					</Show>
				</Match>
				<Match when={view() === "session" && sessions.error}>
					<p role="alert">Could not load session usage. Try Refresh.</p>
				</Match>
				<Match
					when={view() === "session" && !sessions.loading && sessions.latest}
				>
					{(rows) => (
						<SessionUsageView
							rows={rows()}
							open={(id) =>
								ctx.tabs.open(
									{ server: props.session.server.id, id },
									{ focus: true },
								)
							}
						/>
					)}
				</Match>
				<Match when={view() === "limits"}>
					<Show
						when={
							limits.loading ||
							connectedProviders.loading ||
							subscriptions.loading
						}
					>
						<ctx.ui.Loader size="normal" />
					</Show>
					<Show when={limits.error}>
						<p role="alert">Could not load OpenCode limits. Try Refresh.</p>
					</Show>
					<Show when={connectedProviders.error}>
						<p role="alert">Could not load connected providers. Try Refresh.</p>
					</Show>
					<LimitsView
						pending={
							limits.loading ||
							connectedProviders.loading ||
							subscriptions.loading
						}
						rows={limits.loading || limits.error ? [] : (limits.latest ?? [])}
						subscriptions={
							subscriptions.loading || subscriptions.error
								? []
								: (subscriptions.latest ?? [])
						}
						providers={
							connectedProviders.loading || connectedProviders.error
								? []
								: (connectedProviders.latest ?? [])
						}
					/>
				</Match>
				<Match when={view() === "provider" && stats.error}>
					<p role="alert">Could not load OpenCode usage. Try Refresh.</p>
				</Match>
				<Match when={view() === "provider" && !stats.loading && stats.latest}>
					{(summary) => (
						<ProviderUsageView
							models={summary().models}
							providers={summary().providers}
						/>
					)}
				</Match>
				<Match when={view() === "activity" && activity.error}>
					<p role="alert">Could not load OpenCode activity. Try Refresh.</p>
				</Match>
				<Match
					when={view() === "activity" && !activity.loading && activity.latest}
				>
					{(summary) => <ActivityView stats={summary()} />}
				</Match>
			</Switch>
		</section>
	);
}

export default Plugin.define({
	icons: {
		usage:
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 13V9m4 4V6m4 7V3"/></svg>',
	},
	setup(ctx) {
		ctx.add(Style, viewStyles);
		const tab: PanelTab = {
			id: "usage",
			title: "Usage",
			closable: "hover",
			label: () => (
				<span
					style={{
						display: "inline-flex",
						"align-items": "center",
						gap: "4px",
					}}
				>
					<ctx.ui.Icon name={ctx.icons.usage} size="small" />
					Usage
				</span>
			),
		};
		const [period, setPeriod] = createSignal<Period>("7d");
		const open = () => {
			const session = ctx.sessions.current();
			if (session)
				ctx.layout.open(`${ctx.id}:${tab.id}`, session, { tab: "select" });
		};

		ctx.add(Panel, {
			id: tab.id,
			region: "side",
			mobile: {
				title: tab.title,
				icon: ctx.icons.usage,
				order: 45,
				kind: "menu",
			},
			list: ({ open }) => (open.includes(tab.id) ? [tab] : []),
			render: (props) => (
				<UsageView
					session={props.session}
					period={period()}
					setPeriod={setPeriod}
				/>
			),
		});
		ctx.add(MenuItem, (): MenuItem => {
			const session = ctx.sessions.current();
			return {
				id: "open",
				menu: "session.panel",
				title: "Usage",
				icon: ctx.icons.usage,
				opened:
					!!session &&
					ctx.layout.state(`${ctx.id}:${tab.id}`, session) !== "closed",
				run: open,
			};
		});
		ctx.add(
			Command,
			(): Command => ({
				id: "open",
				title: "Open Usage",
				slash: { name: "my-usage", arguments: true },
				enabled: !!ctx.sessions.current(),
				run(input) {
					setPeriod(parsePeriodArg(input));
					open();
				},
			}),
		);
	},
});
