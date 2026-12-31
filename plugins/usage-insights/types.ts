/** What the server plugin and OpenCode's own API answer, as far as the window reads it. */

export type Tr = (
	key: string,
	args?: Record<string, string | number>,
) => string;

export interface DaySteps {
	date: string;
	steps: number;
}

/** A page of `my-usage-history`. */
export interface HistoryCursor {
	row: number;
	seq: number;
}
export interface SessionRow {
	id: string;
	title: string;
	updated: number;
	tokens?: number;
	cached?: number;
	cost?: number;
}
export interface AccountRow {
	providerID: string;
	credentialID: string;
	estimate?: { first: string; second: string; percent: number };
	model: string;
	day: number;
	cost?: number;
	input?: number;
	output?: number;
	read?: number;
	write?: number;
}

/** `my-usage-subscriptions`. */
export interface QuotaRow {
	label: string;
	usedPercent?: number;
	remaining: number;
	cap?: number;
	spent?: number;
	unit: "percent" | "usd" | "requests";
	resetsAt: number;
}
export interface ResetEntry {
	id?: string;
	expiresAt: number;
	title?: string;
}
export interface ResetCredits {
	availableCount: number;
	connectionId: string;
	accountId: string;
	availableAt?: number;
	outdatedClient?: boolean;
	requiresLimit?: boolean;
	entries: ResetEntry[];
}
export interface Account {
	providerID: string;
	account: string;
	connectionId?: string;
	accountId?: string;
	rows: QuotaRow[];
	/** Its provider has not answered yet; `rows` are empty or earlier ones. */
	pending?: boolean;
	resetSupported?: boolean;
	resetCredits?: ResetCredits;
}
export interface ModelPrice {
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface Tokens {
	input: number;
	output: number;
	reasoning: number;
	cache: { read: number; write: number };
}

/** `/api/experimental/session/stats` */
export interface StatsModel {
	model: { providerID: string; id: string };
	tokens?: Tokens;
	cost?: number;
	steps?: number;
}
export interface Stats {
	data?: {
		models?: StatsModel[];
		activity?: DaySteps[];
		range?: { from: number; to: number };
		tokens?: Tokens;
		cost?: number;
	};
}

/** `/api/experimental/usage/limits` */
export interface Meter {
	limited?: boolean;
	percent: number;
	resetsAt: number;
}
export interface BudgetModel {
	name?: string;
	spent: number;
}
export interface Budget extends BudgetModel {
	per?: string;
	limit: number;
	resetsAt: number;
	models?: BudgetModel[];
}
export interface Limits {
	go?: { rolling?: Meter; weekly?: Meter; monthly?: Meter };
	budgets?: Budget[];
}

/** `/api/integration` and `/api/provider` */
export interface Integration {
	id: string;
	connections: {
		id: string;
		type: string;
		label?: string;
		status?: { status: string };
	}[];
}
export interface Provider {
	id: string;
	name: string;
	integrationID?: string;
}
