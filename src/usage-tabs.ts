export type UsageTab = "provider" | "session" | "current" | "limits";

export const USAGE_TABS: ReadonlyArray<{ id: UsageTab; label: string }> = [
	{ id: "limits", label: "Providers" },
	{ id: "current", label: "This session" },
	{ id: "session", label: "By session" },
	{ id: "provider", label: "By provider" },
];

export const DEFAULT_USAGE_TAB = USAGE_TABS[0].id;
