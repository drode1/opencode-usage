import type { Plugin } from "@opencode/plugin";
import { parseCursorCentsBucket } from "./cursor-limits.js";
import type {
	QuotaRow,
	ResetInput,
	ResetResult,
	SubscriptionQuota,
} from "./opencode-subscription-rpc.js";

const CURSOR_USAGE = "https://api2.cursor.sh/auth/usage";
const CURSOR_SUMMARY = "https://cursor.com/api/usage-summary";
const CURSOR_PLAN =
	"https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESETS =
	"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CLAUDE_USAGE = "https://api.anthropic.com/api/oauth/usage";
/** Claude Code release whose client identity the OAuth usage endpoint expects, as OMP sends it. */
const CLAUDE_CODE_VERSION = "2.1.336";
const CLAUDE_WINDOWS = [
	["five_hour", "5h", "5-hour limit"],
	["seven_day", "7d", "Weekly limit"],
	["seven_day_opus", "7d", "Weekly Opus limit"],
	["seven_day_sonnet", "7d", "Weekly Sonnet limit"],
] as const;

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function number(value: unknown): number | undefined {
	const parsed =
		typeof value === "string" && value.trim() ? Number(value) : value;
	return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0
		? parsed
		: undefined;
}

function timestamp(value: unknown): number {
	const numeric = number(value);
	if (numeric !== undefined) return numeric < 1e12 ? numeric * 1000 : numeric;
	const date = typeof value === "string" ? Date.parse(value) : NaN;
	return Number.isFinite(date) ? date : 0;
}

function percentage(
	label: string,
	window: string,
	value: unknown,
	resetsAt: number,
): QuotaRow[] {
	const used = number(value);
	if (used === undefined) return [];
	return [
		{
			label,
			window,
			usedPercent: Math.min(100, used),
			remaining: Math.max(0, 100 - used),
			unit: "percent",
			resetsAt,
		},
	];
}

function cursorDollars(
	label: string,
	window: string,
	bucket: Record<string, unknown>,
	resetsAt: number,
	useReportedPercent = false,
): QuotaRow[] {
	const amount = parseCursorCentsBucket(bucket);
	if (amount?.limit === undefined || amount.remaining === undefined) return [];
	const used = useReportedPercent ? number(bucket.totalPercentUsed) : undefined;
	const usedPercent = Math.min(
		100,
		used ?? (1 - amount.remaining / amount.limit) * 100,
	);
	return [
		{
			label,
			window,
			usedPercent,
			remaining:
				used === undefined
					? amount.remaining
					: (1 - usedPercent / 100) * amount.limit,
			cap: amount.limit,
			unit: "usd",
			resetsAt,
		},
	];
}

function cursorMonthlyReset(summary: Record<string, unknown>): number {
	const end =
		timestamp(summary.billingCycleEnd) || timestamp(summary.endOfMonth);
	if (end) return end;
	const start =
		timestamp(summary.billingCycleStart) || timestamp(summary.startOfMonth);
	if (!start) return 0;
	const date = new Date(start);
	return date.setUTCMonth(date.getUTCMonth() + 1);
}

export function parseCursorQuotas(value: unknown, weeklyReset = 0): QuotaRow[] {
	const summary = record(value);
	const usage = record(summary.individualUsage);
	const plan = record(usage.plan);
	const onDemand = record(usage.onDemand);
	const monthlyReset = cursorMonthlyReset(summary);
	if (
		typeof summary.membershipType === "string" &&
		summary.membershipType.startsWith("unified_")
	) {
		const pool = cursorDollars(
			"Cursor Models",
			"Weekly",
			plan,
			weeklyReset,
			true,
		);
		return [
			...(pool.length || plan.enabled === false
				? pool
				: percentage(
						"Cursor Models",
						"Weekly",
						plan.totalPercentUsed,
						weeklyReset,
					)),
			...cursorDollars(
				"Other Models (prepaid credit)",
				"Prepaid credit",
				onDemand,
				0,
			),
		];
	}
	const overall = cursorDollars(
		"Personal Usage",
		"Monthly",
		record(usage.overall),
		monthlyReset,
	);
	const split =
		plan.enabled === false
			? []
			: [
					...percentage(
						"Cursor Models",
						"Monthly",
						plan.autoPercentUsed,
						monthlyReset,
					),
					...percentage(
						"Other Models",
						"Monthly",
						plan.apiPercentUsed,
						monthlyReset,
					),
				];
	const included = overall.length
		? overall
		: split.length
			? split
			: cursorDollars("Personal Usage", "Monthly", plan, monthlyReset, true);
	return [
		...included,
		...cursorDollars("On-Demand Usage", "Monthly", onDemand, monthlyReset),
		...Object.entries(record(summary.teamUsage)).flatMap(([key, bucket]) =>
			cursorDollars(`Team ${key}`, "Monthly", record(bucket), monthlyReset),
		),
	];
}

export function parseCodexQuotas(value: unknown, now: number): QuotaRow[] {
	const payload = record(value);
	const windows = (rate: Record<string, unknown>, label: string) =>
		["primary_window", "secondary_window"].flatMap((key, index) => {
			const window = record(rate[key]);
			const seconds = number(window.limit_window_seconds);
			const duration = seconds
				? seconds % 86_400 === 0
					? `${seconds / 86_400}d`
					: `${Math.round(seconds / 3600)}h`
				: index === 0
					? "Primary"
					: "Secondary";
			const after = number(window.reset_after_seconds);
			const resetsAt =
				timestamp(window.reset_at) ||
				(after === undefined ? 0 : now + after * 1000);
			return percentage(label, duration, window.used_percent, resetsAt);
		});
	const additional = Array.isArray(payload.additional_rate_limits)
		? payload.additional_rate_limits
		: [];
	return [
		...windows(record(payload.rate_limit), "Codex"),
		...additional.flatMap((value) => {
			const extra = record(value);
			const label =
				typeof extra.limit_name === "string"
					? extra.limit_name
					: "Additional limit";
			return windows(record(extra.rate_limit), label);
		}),
	];
}

/** Parses `GET /api/oauth/usage`; `utilization` is a percentage and `resets_at` an ISO date. */
export function parseClaudeQuotas(value: unknown): QuotaRow[] {
	const payload = record(value);
	return CLAUDE_WINDOWS.flatMap(([key, window, label]) => {
		const bucket = record(payload[key]);
		return percentage(
			label,
			window,
			bucket.utilization,
			timestamp(bucket.resets_at),
		);
	});
}

function tokenClaims(access: string): Record<string, unknown> {
	try {
		return record(
			JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString()),
		);
	} catch {
		return {};
	}
}

async function lookup(url: string, init: RequestInit, signal: AbortSignal) {
	try {
		const response = await fetch(url, {
			...init,
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		});
		return response.ok ? record(await response.json()) : {};
	} catch {
		signal.throwIfAborted();
		return {};
	}
}

async function cursorQuotas(
	access: string,
	signal: AbortSignal,
): Promise<QuotaRow[]> {
	const sub = tokenClaims(access).sub;
	const user = typeof sub === "string" ? sub.split("|").at(-1) : undefined;
	const headers = {
		Accept: "application/json",
		Authorization: `Bearer ${access}`,
	};
	if (user) {
		const summary = await lookup(
			CURSOR_SUMMARY,
			{
				headers: {
					Accept: "application/json",
					Cookie: `WorkosCursorSessionToken=${encodeURIComponent(`${user}::${access}`)}`,
				},
			},
			signal,
		);
		let weeklyReset = 0;
		if (
			typeof summary.membershipType === "string" &&
			summary.membershipType.startsWith("unified_")
		) {
			const plan = await lookup(
				CURSOR_PLAN,
				{
					method: "POST",
					headers: {
						...headers,
						"Content-Type": "application/json",
						"Connect-Protocol-Version": "1",
					},
					body: "{}",
				},
				signal,
			);
			weeklyReset = timestamp(record(plan.planInfo).includedUsageResetsAt);
		}
		const rows = parseCursorQuotas(summary, weeklyReset);
		if (rows.length) return rows;
	}
	const usage = await lookup(CURSOR_USAGE, { headers }, signal);
	return Object.entries(usage).flatMap(([label, value]) => {
		const bucket = record(value);
		const used = number(bucket.numRequests);
		const cap = number(bucket.maxRequestUsage);
		if (used === undefined || !cap) return [];
		return [
			{
				label,
				window: "Monthly",
				usedPercent: Math.min(100, (100 * used) / cap),
				remaining: Math.max(0, cap - used),
				cap,
				unit: "requests",
				resetsAt: cursorMonthlyReset(usage),
			},
		];
	});
}

function codexHeaders(access: string) {
	const account = record(
		tokenClaims(access)["https://api.openai.com/auth"],
	).chatgpt_account_id;
	if (typeof account !== "string" || !account) return;
	return {
		Authorization: `Bearer ${access}`,
		"ChatGPT-Account-Id": account,
	};
}

function creditEntries(inventory: Record<string, unknown>, accountId: string) {
	const entries: { id?: string; expiresAt: number }[] = [];
	if (!Array.isArray(inventory.credits)) return entries;
	const seen = new Set<string>();
	for (const value of inventory.credits) {
		const credit = record(value);
		if (credit.status !== undefined && credit.status !== "available") continue;
		const expiry =
			typeof credit.expires_at === "string"
				? Date.parse(credit.expires_at)
				: NaN;
		if (expiry <= Date.now()) continue;
		const id =
			typeof credit.id === "string" && credit.id.trim() ? credit.id : undefined;
		if (id && seen.has(id)) continue;
		if (id) seen.add(id);
		if (consumedResets.has(JSON.stringify([accountId, id]))) continue;
		const available =
			credit.status === "available" &&
			(credit.expires_at == null || Number.isFinite(expiry));
		entries.push(
			available && id
				? { id, expiresAt: Number.isFinite(expiry) ? expiry : 0 }
				: { expiresAt: Number.isFinite(expiry) ? expiry : 0 },
		);
	}
	return entries.sort(
		(a, b) =>
			Number(!a.expiresAt) - Number(!b.expiresAt) || a.expiresAt - b.expiresAt,
	);
}

const pendingResets = new Set<string>();
const submittedResets = new Map<string, string>();
const consumedResets = new Set<string>();

export async function applyReset(
	integration: Plugin.Context["integration"],
	input: ResetInput,
	signal: AbortSignal,
): Promise<ResetResult> {
	const { accountId, connectionId, creditId } = input;
	const key = JSON.stringify([accountId, creditId]);
	if (pendingResets.has(key)) return "busy";
	pendingResets.add(key);
	let sent = false;
	try {
		const { data } = await integration.list(undefined, { signal });
		const connection = data
			.find((i) => i.id === "openai")
			?.connections.find(
				(c) => c.type === "credential" && c.id === connectionId,
			);
		if (
			connection?.type !== "credential" ||
			connection.method !== "oauth" ||
			connection.status?.status === "needs_auth"
		)
			return "unavailable";
		const credential = await integration.connection.resolve(connection);
		if (
			credential?.type !== "oauth" ||
			!credential.access ||
			!(credential.expires > Date.now())
		)
			return "unavailable";
		const headers = codexHeaders(credential.access);
		if (!headers || headers["ChatGPT-Account-Id"] !== accountId)
			return "unavailable";
		if (consumedResets.has(key)) return "unavailable";
		const inventory = await lookup(CODEX_RESETS, { headers }, signal);
		if (!creditEntries(inventory, accountId).some((c) => c.id === creditId))
			return "unavailable";
		signal.throwIfAborted();
		const requestId = submittedResets.get(key) ?? crypto.randomUUID();
		const body = JSON.stringify({
			credit_id: creditId,
			redeem_request_id: requestId,
		});
		submittedResets.set(key, requestId);
		sent = true;
		const response = await lookup(
			`${CODEX_RESETS}/consume`,
			{
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body,
			},
			signal,
		);
		if (response.code === "reset" || response.code === "already_redeemed") {
			submittedResets.delete(key);
			consumedResets.add(key);
			return "applied";
		}
		if (response.code === "nothing_to_reset" || response.code === "no_credit") {
			submittedResets.delete(key);
			return "rejected";
		}
		return "unknown";
	} catch {
		return sent ? "unknown" : "unavailable";
	} finally {
		pendingResets.delete(key);
	}
}

async function codexQuotas(
	access: string,
	connectionId: string,
	signal: AbortSignal,
): Promise<Pick<SubscriptionQuota, "rows" | "resetCredits" | "accountId">> {
	const headers = codexHeaders(access);
	if (!headers) return { rows: [] };
	const accountId = headers["ChatGPT-Account-Id"];
	const payload = await lookup(CODEX_USAGE, { headers }, signal);
	const rows = parseCodexQuotas(payload, Date.now());
	const reportedCount = number(
		record(payload.rate_limit_reset_credits).available_count,
	);
	const inventory = await lookup(CODEX_RESETS, { headers }, signal);
	const count = number(inventory.available_count) ?? reportedCount;
	if (count === undefined && !Array.isArray(inventory.credits))
		return { rows, accountId };
	const entries = creditEntries(inventory, accountId);
	return {
		rows,
		accountId,
		resetCredits: {
			availableCount: Math.max(entries.length, Math.trunc(count ?? 0)),
			entries,
			connectionId,
			accountId,
		},
	};
}

async function claudeQuotas(
	access: string,
	signal: AbortSignal,
): Promise<Pick<SubscriptionQuota, "rows" | "resetCredits">> {
	const payload = await lookup(
		CLAUDE_USAGE,
		{
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${access}`,
				"anthropic-beta": "oauth-2025-04-20",
				"User-Agent": `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
			},
		},
		signal,
	);
	return { rows: parseClaudeQuotas(payload) };
}

async function openCodeQuotas(
	integration: Plugin.Context["integration"],
	data: Awaited<ReturnType<Plugin.Context["integration"]["list"]>>["data"],
	signal: AbortSignal,
) {
	const rows = await Promise.all(
		data.flatMap(({ id, connections }) => {
			if (id !== "opencode" && id !== "opencode-go") return [];
			return connections.map(async (connection) => {
				if (
					connection.type !== "credential" ||
					connection.status?.status === "needs_auth" ||
					!["key", "oauth"].includes(connection.method)
				)
					return [];
				const credential = await integration.connection
					.resolve(connection)
					.catch(() => undefined);
				signal.throwIfAborted();
				if (!credential || credential.type === "external") return [];
				const origin = credential.metadata?.server;
				// Do not forward a custom Console's credentials to the public service.
				if (
					origin !== undefined &&
					(typeof origin !== "string" ||
						!/^https:\/\/(?:opencode\.ai\/console|console\.opencode\.ai)\/?$/.test(
							origin,
						))
				)
					return [];
				const org = credential.metadata?.orgID;
				if (
					credential.type === "oauth" &&
					(!org || credential.expires <= Date.now())
				)
					return [];
				const token =
					credential.type === "oauth" ? credential.access : credential.key;
				if (!token) return [];
				const read = async (go: boolean) => {
					const headers: Record<string, string> = {
						Authorization: `Bearer ${token}`,
						Accept: "application/json",
					};
					if (typeof org === "string" && org)
						headers[go ? "x-opencode-org-id" : "x-org-id"] = org;
					try {
						const response = await fetch(
							go
								? "https://opencode.ai/zen/go/v1/usage"
								: "https://opencode.ai/console/api/policies/current-budgets",
							{
								headers,
								redirect: "error",
								signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
							},
						);
						if (response.ok) return await response.json();
					} catch {
						signal.throwIfAborted();
					}
				};
				const [go, budgets] = await Promise.all([
					read(true),
					id === "opencode" ? read(false) : undefined,
				]);
				const usage = record(record(go).usage);
				const meters = [
					["rolling", "5h", "5-hour limit"],
					["weekly", "7d", "Weekly limit"],
					["monthly", "month", "Monthly limit"],
				].flatMap(([key, window, label]) => {
					const meter = record(usage[key]);
					return percentage(
						label,
						window,
						meter.status === "rate-limited" ? 100 : meter.percent,
						timestamp(meter.resetsAt),
					);
				});
				const policies: QuotaRow[] = [];
				if (Array.isArray(budgets))
					for (const [index, item] of budgets.entries()) {
						const budget = record(item);
						const limit = number(budget.limitDollars);
						if (!limit) continue;
						const models = Array.isArray(budget.models)
							? budget.models
									.map(record)
									.filter((m) => number(m.spentDollars) !== undefined)
							: [];
						for (const entry of budget.per === "model" && models.length
							? models
							: [budget]) {
							const spent = number(entry.spentDollars);
							if (spent === undefined) continue;
							const suffix =
								typeof entry.name === "string" ? ` · ${entry.name}` : "";
							policies.push(
								...percentage(
									`Budget ${index + 1}${suffix}`,
									"budget",
									(100 * spent) / limit,
									timestamp(budget.resetsAt),
								),
							);
						}
					}
				const accounts: SubscriptionQuota[] = [];
				const common = {
					account: connection.label,
					connectionId: connection.id,
				};
				if (meters.length)
					accounts.push({ ...common, providerID: "opencode-go", rows: meters });
				if (policies.length)
					accounts.push({ ...common, providerID: "opencode", rows: policies });
				return accounts;
			});
		}),
	);
	return rows.flat();
}
export async function loadSubscriptionQuotas(
	integration: Plugin.Context["integration"],
	signal: AbortSignal,
): Promise<SubscriptionQuota[]> {
	const { data } = await integration.list(undefined, { signal });
	const [openCode, quotas] = await Promise.all([
		openCodeQuotas(integration, data, signal),
		Promise.all(
			data.flatMap(({ id, connections }) => {
				if (id !== "cursor" && id !== "openai" && id !== "anthropic") return [];
				return connections.map(
					async (connection): Promise<SubscriptionQuota | undefined> => {
						if (
							connection.type !== "credential" ||
							connection.method !== "oauth" ||
							connection.status?.status === "needs_auth"
						)
							return;
						const credential = await integration.connection
							.resolve(connection)
							.catch(() => undefined);
						signal.throwIfAborted();
						if (
							credential?.type !== "oauth" ||
							!credential.access ||
							credential.expires <= Date.now()
						)
							return;
						const quota =
							id === "cursor"
								? { rows: await cursorQuotas(credential.access, signal) }
								: id === "anthropic"
									? await claudeQuotas(credential.access, signal)
									: await codexQuotas(credential.access, connection.id, signal);
						if (!quota.rows.length && !quota.resetCredits) return;
						// The label is display text and may repeat. Quotas travel with the
						// credential connection id and, for Codex, the account id from its token.
						return {
							providerID: id,
							account: connection.label,
							connectionId: connection.id,
							...quota,
						};
					},
				);
			}),
		),
	]);
	return [...quotas.filter((quota) => quota !== undefined), ...openCode];
}
