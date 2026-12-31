import type { Plugin } from "@opencode/plugin";
import { parseCursorCentsBucket } from "./cursor-limits.js";
import type {
	QuotaRow,
	QuotasInput,
	ResetInput,
	ResetResult,
	SubscriptionQuota,
} from "./opencode-subscription-rpc.js";
import { quotaDollarRow, quotaPercentage } from "./sidecar.js";

const CURSOR_USAGE = "https://api2.cursor.sh/auth/usage";
const CURSOR_SUMMARY = "https://cursor.com/api/usage-summary";
const CURSOR_PLAN =
	"https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESETS =
	"https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CLAUDE_API = "https://api.anthropic.com";
const CLAUDE_USAGE = `${CLAUDE_API}/api/oauth/usage`;
const CLAUDE_PROFILE = `${CLAUDE_API}/api/oauth/profile`;
/** Claude's held resets: grants a user spends with "Reset for free". */
const CLAUDE_SAVED_RESETS = "cedar_ember";
/** Claude's session reset, offered once the 5-hour limit is reached. */
const CLAUDE_SESSION_RESET = "juniper_tide";
const CLAUDE_GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const CLAUDE_ORGANIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Never list more single entries than this for one Claude grant. */
const CLAUDE_GRANT_ENTRIES = 20;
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
	const normalized = quotaPercentage(used);
	return [
		{
			label,
			window,
			usedPercent: normalized.usedPercent,
			remaining: normalized.remaining,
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
	percentField = "totalPercentUsed",
	ignoreBreakdown = false,
): QuotaRow[] {
	let amount = parseCursorCentsBucket(
		ignoreBreakdown ? { ...bucket, breakdown: undefined } : bucket,
	);
	if (!amount && useReportedPercent) {
		const limit = number(bucket.limit);
		if (limit !== undefined && limit > 0)
			amount = {
				used: 0,
				limit: limit / 100,
				remaining: limit / 100,
				unit: "usd",
			};
	}
	if (!amount?.limit || amount.remaining === undefined) return [];
	const used = useReportedPercent ? number(bucket[percentField]) : undefined;
	const normalized = quotaDollarRow(
		amount.limit,
		amount.remaining,
		amount.used ?? 0,
		used,
	);
	return [
		{
			label,
			window,
			usedPercent: normalized.usedPercent,
			remaining: normalized.remaining,
			cap: amount.limit,
			spent: normalized.spent,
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

export function parseCursorQuotas(
	value: unknown,
	weeklyReset = 0,
	includeAmounts = false,
): QuotaRow[] {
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
			: includeAmounts
				? [
						...cursorDollars(
							"Cursor Models",
							"Monthly",
							plan,
							monthlyReset,
							true,
							"autoPercentUsed",
							true,
						),
						...cursorDollars(
							"Other Models",
							"Monthly",
							plan,
							monthlyReset,
							true,
							"apiPercentUsed",
							true,
						),
					]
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

/** Parses `GET /api/oauth/usage`; utilization is a percentage and resets_at an ISO date. */
export function parseClaudeQuotas(value: unknown): QuotaRow[] {
	const payload = record(value);
	const legacy = CLAUDE_WINDOWS.flatMap(([key, window, label]) => {
		const bucket = record(payload[key]);
		return percentage(
			label,
			window,
			bucket.utilization,
			timestamp(bucket.resets_at),
		);
	});
	const rows = [...legacy];
	for (const entry of Array.isArray(payload.limits) ? payload.limits : []) {
		const limit = record(entry);
		const model = record(record(limit.scope).model).display_name;
		const label =
			limit.kind === "session"
				? "5-hour limit"
				: limit.kind === "weekly_all"
					? "Weekly limit"
					: limit.kind === "weekly_scoped" && typeof model === "string" && model
						? `Weekly ${model} limit`
						: undefined;
		// A legacy window already covers its `limits` twin.
		if (!label || rows.some((row) => row.label === label)) continue;
		rows.push(
			...percentage(
				label,
				limit.kind === "session" ? "5h" : "7d",
				limit.percent,
				timestamp(limit.resets_at),
			),
		);
	}
	return rows;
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

/** `lookup` answers this when the provider did not: a network error, a 5xx or a 429. */
const UNREACHABLE: Record<string, unknown> = Object.freeze({});

async function lookup(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
	{
		attempts = 1,
		timeout = 5_000,
	}: { attempts?: number; timeout?: number } = {},
) {
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			const response = await fetch(url, {
				...init,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
			});
			if (response.ok) return record(await response.json());
			if (response.status < 500 && response.status !== 429) return {};
		} catch {
			signal.throwIfAborted();
		}
		if (attempt + 1 < attempts)
			await new Promise((resolve) => setTimeout(resolve, 150));
	}
	signal.throwIfAborted();
	return UNREACHABLE;
}

/** What one connection reported. `unreachable`: the rows are missing, not gone. */
interface Reading {
	quotas: Omit<SubscriptionQuota, "account" | "connectionId">[];
	unreachable: boolean;
}

async function cursorQuotas(
	access: string,
	signal: AbortSignal,
	includeAmounts = false,
): Promise<{ rows: QuotaRow[]; unreachable: boolean }> {
	const sub = tokenClaims(access).sub;
	const user = typeof sub === "string" ? sub.split("|").at(-1) : undefined;
	const headers = {
		Accept: "application/json",
		Authorization: `Bearer ${access}`,
	};
	let unreachable = false;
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
		unreachable = summary === UNREACHABLE;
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
		const rows = parseCursorQuotas(summary, weeklyReset, includeAmounts);
		if (rows.length) return { rows, unreachable };
	}
	const usage = await lookup(CURSOR_USAGE, { headers }, signal);
	const rows = Object.entries(usage).flatMap(([label, value]): QuotaRow[] => {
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
	return { rows, unreachable: unreachable || usage === UNREACHABLE };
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

/** Providers whose held rate limit resets this server reads and spends. */
const RESET_PROVIDERS = new Set(["openai", "anthropic"]);
const pendingResets = new Set<string>();
const submittedResets = new Map<string, string>();
const consumedResets = new Set<string>();

/** Spends a held rate limit reset with the provider that owns it. */
export async function applyReset(
	integration: Plugin.Context["integration"],
	input: ResetInput,
	signal: AbortSignal,
	memory: QuotaMemory = new Map(),
): Promise<ResetResult> {
	const provider = input.providerID ?? "openai";
	const apply = { openai: applyCodexReset, anthropic: applyClaudeReset }[
		provider as string
	];
	if (!apply) return "unavailable";
	try {
		return await apply(integration, input, signal);
	} finally {
		// The limits read before the reset are wrong now.
		memory.delete(memoryKey(provider, input.connectionId));
	}
}

async function applyCodexReset(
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

type AccountQuota = Pick<
	SubscriptionQuota,
	"rows" | "resetCredits" | "accountId"
> & { unreachable: boolean };

async function codexQuotas(
	access: string,
	connectionId: string,
	signal: AbortSignal,
): Promise<AccountQuota> {
	const headers = codexHeaders(access);
	if (!headers) return { rows: [], unreachable: false };
	const accountId = headers["ChatGPT-Account-Id"];
	const [payload, inventory] = await Promise.all([
		// The usage body carries the progress bars. A busy event loop can trip
		// the short timeout even when the response is already on its way, so
		// retry a failed read instead of rendering an empty Codex card.
		lookup(CODEX_USAGE, { headers }, signal, {
			attempts: 2,
			timeout: 8_000,
		}),
		lookup(CODEX_RESETS, { headers }, signal),
	]);
	const rows = parseCodexQuotas(payload, Date.now());
	const unreachable = payload === UNREACHABLE;
	const reportedCount = number(
		record(payload.rate_limit_reset_credits).available_count,
	);
	const count = number(inventory.available_count) ?? reportedCount;
	if (count === undefined && !Array.isArray(inventory.credits))
		return { rows, unreachable, accountId };
	const entries = creditEntries(inventory, accountId);
	return {
		rows,
		unreachable,
		accountId,
		resetCredits: {
			availableCount: Math.max(entries.length, Math.trunc(count ?? 0)),
			entries,
			connectionId,
			accountId,
		},
	};
}

type ResetCredits = NonNullable<SubscriptionQuota["resetCredits"]>;
type ClaudeResets = Pick<
	ResetCredits,
	| "availableCount"
	| "availableAt"
	| "requiresLimit"
	| "entries"
	| "outdatedClient"
>;

/** Claude reports zero resets to a client version it no longer accepts. */
function refusedClient(
	status: Record<string, unknown>,
): ClaudeResets | undefined {
	if (status.eligible === false && status.ineligible_reason === "cli_version")
		return { availableCount: 0, entries: [], outdatedClient: true };
}

function claudeHeaders(access: string): Record<string, string> {
	return {
		Accept: "application/json",
		Authorization: `Bearer ${access}`,
		"anthropic-beta": "oauth-2025-04-20",
		"User-Agent": `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`,
	};
}

/** The usage body lists Claude's limits; a probe query adds reset programs to it. */
function isClaudeUsage(payload: Record<string, unknown>) {
	return (
		CLAUDE_WINDOWS.some(([key]) => key in payload) ||
		parseClaudeQuotas(payload).length > 0
	);
}

/**
 * Parses the `cedar_ember` block of `GET /api/oauth/usage?cedar_ember=1`:
 * the resets Claude grants and the user spends with "Reset for free".
 * Only the grant Claude selects in `next_grant_id` can be spent right now.
 */
export function parseClaudeSavedResets(
	value: unknown,
	now: number,
): ClaudeResets | undefined {
	if (value === null) return { availableCount: 0, entries: [] };
	const status = record(value);
	if (typeof status.eligible !== "boolean") return;
	const refused = refusedClient(status);
	if (refused) return refused;
	const cooldown = timestamp(status.cooldown_until);
	const cooling = cooldown > now;
	const next =
		typeof status.next_grant_id === "string" ? status.next_grant_id : "";
	const entries: ResetCredits["entries"][number][] = [];
	let availableCount = 0;
	let requiresLimit = false;
	for (const value of Array.isArray(status.grants) ? status.grants : []) {
		const grant = record(value);
		if (typeof grant.id !== "string" || !CLAUDE_GRANT_ID.test(grant.id))
			continue;
		const left = number(grant.resets_left);
		if (!left || !Number.isInteger(left)) continue;
		const expiresAt = timestamp(grant.ends_at);
		if (expiresAt && expiresAt <= now) continue;
		availableCount += left;
		const selected = grant.id === next;
		const usable =
			status.eligible &&
			selected &&
			grant.usable_now === true &&
			grant.paused !== true &&
			!cooling;
		if (selected && !usable && grant.use_requires_limit !== false)
			requiresLimit = true;
		const title =
			typeof grant.label === "string" && grant.label.trim()
				? grant.label.trim()
				: undefined;
		for (let index = 0; index < Math.min(left, CLAUDE_GRANT_ENTRIES); index++)
			entries.push({
				...(usable && index === 0
					? { id: `${CLAUDE_SAVED_RESETS}:${grant.id}` }
					: {}),
				expiresAt,
				...(title ? { title } : {}),
			});
	}
	entries.sort(
		(a, b) =>
			Number(!a.id) - Number(!b.id) ||
			Number(!a.expiresAt) - Number(!b.expiresAt) ||
			a.expiresAt - b.expiresAt,
	);
	return {
		availableCount,
		entries,
		...(cooling ? { availableAt: cooldown } : {}),
		...(requiresLimit ? { requiresLimit } : {}),
	};
}

/**
 * Parses the `juniper_tide` block of `GET /api/oauth/usage?at_wall=1`: a session
 * reset Claude offers once the 5-hour limit is reached, valid until the weekly reset.
 */
export function parseClaudeSessionReset(
	value: unknown,
	now: number,
): ClaudeResets | undefined {
	if (value === null) return { availableCount: 0, entries: [] };
	const status = record(value);
	if (typeof status.eligible !== "boolean") return;
	const refused = refusedClient(status);
	if (refused) return refused;
	if (!status.eligible || status.arm !== "reset")
		return { availableCount: 0, entries: [] };
	const available = status.available === true;
	const nextAt = timestamp(status.next_available_at);
	return {
		availableCount: available ? 1 : 0,
		requiresLimit: true,
		entries: available
			? [
					{
						id: CLAUDE_SESSION_RESET,
						expiresAt: timestamp(status.weekly_resets_at),
					},
				]
			: [],
		...(!available && nextAt > now ? { availableAt: nextAt } : {}),
	};
}

/** Reads Claude's held resets from a probed usage body, then its session reset. */
async function claudeResets(
	payload: Record<string, unknown>,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<ClaudeResets | undefined> {
	const now = Date.now();
	const saved = parseClaudeSavedResets(
		payload[CLAUDE_SAVED_RESETS] ?? null,
		now,
	);
	if (saved && (saved.availableCount || saved.entries.some((e) => e.id)))
		return saved;
	const wall = await lookup(
		`${CLAUDE_USAGE}?at_wall=1&skip_spend=1`,
		{ headers },
		signal,
	);
	if (!isClaudeUsage(wall)) return saved;
	const session = parseClaudeSessionReset(
		wall[CLAUDE_SESSION_RESET] ?? null,
		now,
	);
	if (!saved) return session;
	if (!session) return saved;
	return session.availableCount || session.availableAt ? session : saved;
}

async function claudeOrganization(
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<string | undefined> {
	const profile = await lookup(CLAUDE_PROFILE, { headers }, signal);
	const id = record(profile.organization).uuid ?? profile.organization_uuid;
	return typeof id === "string" && CLAUDE_ORGANIZATION_ID.test(id.trim())
		? id.trim()
		: undefined;
}

async function claudeQuotas(
	access: string,
	connectionId: string,
	signal: AbortSignal,
): Promise<AccountQuota> {
	const headers = claudeHeaders(access);
	let payload = await lookup(
		`${CLAUDE_USAGE}?${CLAUDE_SAVED_RESETS}=1&skip_spend=1`,
		{ headers },
		signal,
	);
	const probed = isClaudeUsage(payload);
	if (!probed) payload = await lookup(CLAUDE_USAGE, { headers }, signal);
	const rows = parseClaudeQuotas(payload);
	const resets = probed
		? await claudeResets(payload, headers, signal)
		: undefined;
	const unreachable = payload === UNREACHABLE;
	if (!resets) return { rows, unreachable };
	// A reset is spent per organization, so resolve it only when one can be spent.
	const accountId = resets.entries.some((e) => e.id)
		? await claudeOrganization(headers, signal)
		: undefined;
	return {
		rows,
		unreachable,
		...(accountId ? { accountId } : {}),
		resetCredits: {
			...resets,
			entries: accountId
				? resets.entries
				: resets.entries.map(({ id: _id, ...entry }) => entry),
			connectionId,
			accountId: accountId ?? "",
		},
	};
}

const CLAUDE_REJECTED = new Set([
	"not_limited",
	"nothing_to_reset",
	"no_credit",
	"ineligible",
	"expired",
	"unavailable",
]);

async function applyClaudeReset(
	integration: Plugin.Context["integration"],
	input: ResetInput,
	signal: AbortSignal,
): Promise<ResetResult> {
	const { accountId, connectionId, creditId } = input;
	const key = JSON.stringify(["anthropic", connectionId, creditId]);
	if (pendingResets.has(key)) return "busy";
	pendingResets.add(key);
	let sent = false;
	try {
		const { data } = await integration.list(undefined, { signal });
		const connection = data
			.find((i) => i.id === "anthropic")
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
		const headers = claudeHeaders(credential.access);
		const payload = await lookup(
			`${CLAUDE_USAGE}?${CLAUDE_SAVED_RESETS}=1&skip_spend=1`,
			{ headers },
			signal,
		);
		if (!isClaudeUsage(payload)) return "unavailable";
		const resets = await claudeResets(payload, headers, signal);
		if (!resets?.entries.some((entry) => entry.id === creditId))
			return "unavailable";
		const organization = await claudeOrganization(headers, signal);
		if (!organization || (accountId && organization !== accountId))
			return "unavailable";
		signal.throwIfAborted();
		let body: string;
		if (creditId === CLAUDE_SESSION_RESET)
			body = JSON.stringify({ program: CLAUDE_SESSION_RESET });
		else {
			const requestId = submittedResets.get(key) ?? crypto.randomUUID();
			submittedResets.set(key, requestId);
			body = JSON.stringify({
				program: CLAUDE_SAVED_RESETS,
				grant_id: creditId.slice(CLAUDE_SAVED_RESETS.length + 1),
				request_id: requestId,
			});
		}
		sent = true;
		const response = await fetch(
			`${CLAUDE_API}/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`,
			{
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
			},
		);
		const result = record(await response.json().catch(() => ({}))).result;
		if (!response.ok) {
			// The server refused the request; a timeout or 5xx may still have spent it.
			const refused =
				response.status >= 400 &&
				response.status < 500 &&
				response.status !== 408 &&
				response.status !== 429;
			if (refused) submittedResets.delete(key);
			return refused ? "rejected" : "unknown";
		}
		if (
			result === "reset" ||
			result === "already_used" ||
			result === "already_redeemed"
		) {
			submittedResets.delete(key);
			return "applied";
		}
		if (typeof result === "string" && CLAUDE_REJECTED.has(result)) {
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

type SubscriptionProvider = "cursor" | "grok-bot" | "openai" | "anthropic";
type Integrations = Plugin.Context["integration"];
type Connection = Awaited<
	ReturnType<Integrations["list"]>
>["data"][number]["connections"][number];
type Credential = NonNullable<
	Awaited<ReturnType<Integrations["connection"]["resolve"]>>
>;

async function openCodeQuotas(
	id: string,
	credential: Credential,
	signal: AbortSignal,
): Promise<Reading> {
	const nothing: Reading = { quotas: [], unreachable: false };
	if (credential.type === "external") return nothing;
	const origin = credential.metadata?.server;
	// Do not forward a custom Console's credentials to the public service.
	if (
		origin !== undefined &&
		(typeof origin !== "string" ||
			!/^https:\/\/(?:opencode\.ai\/console|console\.opencode\.ai)\/?$/.test(
				origin,
			))
	)
		return nothing;
	const org = credential.metadata?.orgID;
	if (credential.type === "oauth" && (!org || credential.expires <= Date.now()))
		return nothing;
	const token =
		credential.type === "oauth" ? credential.access : credential.key;
	if (!token) return nothing;
	let unreachable = false;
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
			unreachable ||= response.status >= 500 || response.status === 429;
		} catch {
			signal.throwIfAborted();
			unreachable = true;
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
				const suffix = typeof entry.name === "string" ? ` · ${entry.name}` : "";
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
	const quotas: Reading["quotas"] = [];
	if (meters.length) quotas.push({ providerID: "opencode-go", rows: meters });
	if (policies.length) quotas.push({ providerID: "opencode", rows: policies });
	return { quotas, unreachable };
}

async function subscriptionQuotas(
	id: SubscriptionProvider,
	credential: Credential,
	connectionId: string,
	signal: AbortSignal,
): Promise<Reading> {
	if (
		credential.type !== "oauth" ||
		!credential.access ||
		credential.expires <= Date.now()
	)
		return { quotas: [], unreachable: false };
	const { access } = credential;
	const { unreachable, ...quota }: AccountQuota =
		id === "anthropic"
			? await claudeQuotas(access, connectionId, signal)
			: id === "openai"
				? await codexQuotas(access, connectionId, signal)
				: await cursorQuotas(access, signal, id === "grok-bot");
	return {
		quotas:
			quota.rows.length || quota.resetCredits
				? [
						{
							providerID: id,
							...(RESET_PROVIDERS.has(id) ? { resetSupported: true } : {}),
							...quota,
						},
					]
				: [],
		unreachable,
	};
}

/** Opening the window again within this time asks the providers nothing. */
const REUSE_MS = 60_000;
/** How long an account keeps its last limits while its provider does not answer. */
const KEEP_MS = 15 * 60_000;

interface Remembered {
	at: number;
	quotas: SubscriptionQuota[];
	loading?: Promise<SubscriptionQuota[]>;
	/** What the last read gave, also when the provider failed or has no limits. */
	last?: { at: number; quotas: SubscriptionQuota[] };
}
/** The last answer per connection, shared by every folder and window. */
export type QuotaMemory = Map<string, Remembered>;
const memoryKey = (provider: string, connectionId: string) =>
	JSON.stringify([provider, connectionId]);

function connectionQuotas(
	integration: Integrations,
	id: string,
	connection: Connection & { type: "credential" },
	memory: QuotaMemory,
	/** The window already waits for this read, so a failure counts as its answer too. */
	waiting: boolean,
): Promise<SubscriptionQuota[]> {
	const key = memoryKey(id, connection.id);
	const known: Remembered = memory.get(key) ?? { at: 0, quotas: [] };
	memory.set(key, known);
	if (known.loading) return known.loading;
	if (waiting && known.last && Date.now() - known.last.at < REUSE_MS)
		return Promise.resolve(known.last.quotas);
	if (known.quotas.length && Date.now() - known.at < REUSE_MS)
		return Promise.resolve(known.quotas);
	// Not the caller's signal: closing one window must not fail another one's
	// read. Every request inside has its own deadline.
	const { signal } = new AbortController();
	const read = async () => {
		let reading: Reading;
		try {
			const credential = await integration.connection.resolve(connection);
			reading = !credential
				? { quotas: [], unreachable: false }
				: id === "opencode" || id === "opencode-go"
					? await openCodeQuotas(id, credential, signal)
					: await subscriptionQuotas(
							id as SubscriptionProvider,
							credential,
							connection.id,
							signal,
						);
		} catch {
			reading = { quotas: [], unreachable: true };
		}
		const now = Date.now();
		if (reading.unreachable && known.quotas.length && now - known.at < KEEP_MS)
			return known.quotas.map((quota) => ({
				...quota,
				rows: quota.rows.filter((row) => !row.resetsAt || row.resetsAt > now),
			}));
		// The label is display text and may repeat. Quotas travel with the
		// credential connection id and the provider account id when known:
		// the Codex account from its token, the Claude organization.
		const quotas = reading.quotas.map((quota) => ({
			account: connection.label,
			connectionId: connection.id,
			...quota,
		}));
		if (!reading.unreachable) Object.assign(known, { at: now, quotas });
		return quotas;
	};
	known.loading = read()
		.then((quotas) => {
			known.last = { at: Date.now(), quotas };
			return quotas;
		})
		.finally(() => {
			known.loading = undefined;
		});
	return known.loading;
}

/**
 * The limits of every connected account, answered once all providers did.
 *
 * With `partial` it answers at once and marks the accounts still being read as
 * `pending`. The window then asks again with how many it is `waiting` for, and
 * the answer comes as soon as there are fewer: a slow provider holds back only
 * its own card.
 */
export async function loadSubscriptionQuotas(
	integration: Integrations,
	signal: AbortSignal,
	memory: QuotaMemory = new Map(),
	{ partial, waiting }: QuotasInput = {},
): Promise<SubscriptionQuota[]> {
	const { data } = await integration.list(undefined, { signal });
	const seen = new Set<string>();
	// OpenCode's own limits come last.
	const isOpenCode = (id: string) => id === "opencode" || id === "opencode-go";
	const reads = [...data]
		.sort((a, b) => Number(isOpenCode(a.id)) - Number(isOpenCode(b.id)))
		.flatMap(({ id, connections }) => {
			// Grok Bot signs in with a Grok Build (formerly Cursor) account, so its
			// limits are that account's. The desktop app login has no token here.
			const methods = isOpenCode(id)
				? ["key", "oauth"]
				: ["cursor", "grok-bot", "openai", "anthropic"].includes(id)
					? ["oauth"]
					: [];
			return connections.flatMap((connection) => {
				if (
					connection.type !== "credential" ||
					connection.status?.status === "needs_auth" ||
					!methods.includes(connection.method)
				)
					return [];
				seen.add(memoryKey(id, connection.id));
				const read: { answer: SubscriptionQuota[]; done?: Promise<void> } = {
					answer: [
						{
							providerID: id as SubscriptionQuota["providerID"],
							account: connection.label,
							connectionId: connection.id,
							rows: [],
							pending: true,
						},
					],
				};
				read.done = connectionQuotas(
					integration,
					id,
					connection,
					memory,
					waiting !== undefined,
				).then((quotas) => {
					read.answer = quotas;
					read.done = undefined;
				});
				return [read];
			});
		});
	for (const key of memory.keys()) if (!seen.has(key)) memory.delete(key);
	const pending = () => reads.flatMap(({ done }) => done ?? []);
	// Remembered limits need no request and arrive before this timer.
	await new Promise((resolve) => setTimeout(resolve));
	const enough = partial ? (waiting ?? Number.POSITIVE_INFINITY) : 1;
	while (pending().length >= enough) await Promise.race(pending());
	signal.throwIfAborted();
	return reads.flatMap(({ answer }) => answer);
}
