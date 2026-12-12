import type { JSX } from "solid-js";
import { renderToString } from "solid-js/web";
import { expect, it, vi } from "vitest";
import type { SubscriptionQuota } from "../src/opencode-subscription-rpc.js";
import { createResetControls, LimitsView } from "../src/opencode-views.jsx";

type ButtonProps = {
	children: JSX.Element;
	onClick: (event: { detail: number }) => unknown;
};
const buttons: ButtonProps[] = [];
const rpc = { applyReset: vi.fn(), quotas: vi.fn() };
const session = { server: { client: { rpc: () => rpc } } };
vi.mock("@opencode/plugin/gui", () => ({
	usePlugin: () => ({
		sessions: { current: () => session },
		ui: {
			Button(props: ButtonProps) {
				buttons.push(props);
				return <button type="button">{props.children}</button>;
			},
		},
	}),
}));

function renderResetPanel(quota: SubscriptionQuota) {
	return renderToString(() => (
		<LimitsView providers={[]} rows={[]} subscriptions={[quota]} />
	));
}

it("replaces the selected row with the refreshed count after Use reset and Confirm", async () => {
	const initial = {
		providerID: "openai" as const,
		account: "Fixture",
		rows: [],
		resetCredits: {
			accountId: "account",
			connectionId: "connection",
			availableCount: 1,
			entries: [{ id: "second", expiresAt: 0 }],
		},
	};
	rpc.applyReset.mockResolvedValue("applied");
	rpc.quotas.mockResolvedValue([
		{
			...initial,
			resetCredits: { ...initial.resetCredits, availableCount: 3, entries: [] },
		},
	]);
	const render = () => renderResetPanel(initial);
	buttons.length = 0;
	expect(render()).toContain("Use reset second");
	const click = async (label: string) => {
		const button = buttons.find((b) => b.children === label);
		expect(button, label).toBeDefined();
		await button?.onClick({ detail: 1 });
	};
	await click("Use reset second");
	expect(rpc.applyReset).not.toHaveBeenCalled();
	await click("Confirm");
	expect(rpc.applyReset).toHaveBeenCalledTimes(1);
	expect(rpc.quotas).toHaveBeenCalledTimes(1);
	const html = render();
	expect(html).toMatch(/3(?:<!--.*?-->)* available/);
	expect(html).toContain("Individual details are unavailable");
	expect(html).not.toContain("<button");
});

it.each([0, 2])(
	"shows one action per identified credit (%i), none for the missing entry",
	(count) => {
		const entries = ["first", "second"]
			.slice(0, count)
			.map((id) => ({ id, expiresAt: 0 }));
		const html = renderToString(() => (
			<LimitsView
				providers={[]}
				rows={[]}
				subscriptions={[
					{
						providerID: "openai",
						account: "Fixture",
						rows: [],
						resetCredits: {
							accountId: "account",
							connectionId: "connection",
							availableCount: 3,
							entries,
						},
					},
				]}
			/>
		));
		expect(html.match(/<button\b/g) ?? []).toHaveLength(count);
		expect(html).toContain("Individual details are unavailable");
		for (const entry of entries)
			expect(html).toContain(`Use reset ${entry.id}`);
	},
);

it("confirms the selected credit, supports cancel and refreshes only once", async () => {
	const apply = vi.fn(async (_id: string) => "applied" as const);
	const refresh = vi.fn(async () => {});
	const controls = createResetControls(apply, refresh);
	controls.select("first");
	controls.cancel();
	await controls.confirm("first");
	expect(apply).not.toHaveBeenCalled();
	controls.select("second");
	const pending = controls.confirm("second");
	expect(controls.busy()).toBe(true);
	await controls.confirm("second");
	await pending;
	expect(apply.mock.calls).toEqual([["second"]]);
	expect(refresh).toHaveBeenCalledTimes(1);
});

it.each(["disconnect", "refresh", "rejected"])(
	"distinguishes %s without retrying",
	async (failure) => {
		const apply = vi.fn(async () => {
			if (failure === "disconnect") throw Error("private error");
			return failure === "rejected"
				? ("rejected" as const)
				: ("applied" as const);
		});
		const refresh = vi.fn(async () => {
			throw Error("private error");
		});
		const controls = createResetControls(apply, refresh);
		controls.select("second");
		await controls.confirm("second");
		expect(controls.message()).toMatch(
			failure === "refresh"
				? /applied.*refresh/i
				: failure === "disconnect"
					? /unknown/i
					: /rejected/i,
		);
		expect(refresh).toHaveBeenCalledTimes(failure === "refresh" ? 1 : 0);
		await controls.confirm("second");
		expect(apply).toHaveBeenCalledTimes(1);
	},
);
