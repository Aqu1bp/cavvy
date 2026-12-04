// Compile the real Solid dashboard and loader, replacing only rendering/services.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { transformSync } from "../gui/node_modules/@babel/core/lib/index.js";
import solidPreset from "../gui/node_modules/babel-preset-solid/index.js";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import * as usage from "../gui/src/lib/usage";
import * as usageLimits from "../gui/src/lib/usage-limits";
import * as limits from "../gui/src/lib/limits";
import { tokens } from "../gui/src/lib/format";
import { planLimitKey } from "../src/server/protocol";
import type { UsageSummary, UsageTotals } from "../src/server/protocol";
import { libImports } from "./helpers/gui-imports";
// What UsageView.tsx imports from gui/src/lib, by the names it uses; the clock and the window's machine are the fixture's.
const libs = await libImports(new URL("../gui/src/components/UsageView.tsx", import.meta.url), ["../lib/clock", "../lib/platform"]);
const zero = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, planEquivalent: 0, unknown: false, costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unallocated: 0 }, cacheSavings: 0 });
function summary(): UsageSummary {
    const total = { ...zero(), inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 10, cost: 2, planEquivalent: 2, costByType: { input: 1, cacheRead: .2, cacheWrite: .3, output: .5, unallocated: 0 }, cacheSavings: 1 };
    return { days: 7, since: 1_800_000_000_000, totals: total, rows: [{ ...total, provider: "claude-code", providerName: "Claude Code", model: "claude-opus-5-5", plan: true, sessions: 1 }],
        sources: [{ ...total, source: "claude-code", label: "Claude Code plan", sessions: 1 }, { ...zero(), source: "codex", label: "Codex plan", sessions: 0 }, { ...zero(), source: "api", label: "API providers", sessions: 0 }],
        series: [{ ...total, at: 1_800_000_000_000, sessions: 1, sources: { "claude-code": total, codex: zero(), api: zero() } }], interval: "day", accounts: [], buckets: [], limits: [], sessions: 1, approxDated: 0 };
}
function mount(call = async (_method: string, _params: any): Promise<UsageSummary> => summary(), limitReports: any = {}, providers: any[] = [], noModel = false, windowMachine?: string) {
    const requests: any[] = []; const tabs: string[] = []; let limitRefreshes = 0; let limitChecks = 0;
    const renderer = {
        ...solid, effect: solid.createRenderEffect, memo: solid.createMemo,
        createElement: (tag: string) => ({ tag, props: {} as any, children: [] as any[] }),
        createTextNode: (text: string) => text,
        insertNode: (parent: any, child: any) => parent.children.push(child),
        // Solid keeps what setProp returns as the previous value, so it must return the value it set.
        setProp: (node: any, key: string, value: any) => (node.props[key] = value),
        insert: (parent: any, value: any) => { const slot = { current: undefined as any }; parent.children.push(slot); solid.createRenderEffect(() => { slot.current = resolve(value); }); },
    };
    function resolve(v: any): any { return typeof v === "function" ? resolve(v()) : v; }
    const source = readFileSync(new URL("../gui/src/components/UsageView.tsx", import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
    const compiled = transformSync(source, { filename: "UsageView.tsx", parserOpts: { plugins: ["typescript", "jsx"] }, presets: [[solidPreset, { generate: "universal", moduleName: "test-renderer" }]], configFile: false, babelrc: false })!.code!;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(compiled).replace(/import \{ ([\w$]+) as ([\w$]+) \} from "test-renderer";/g, "const $2 = renderer.$1;");
    const scope = { renderer, ...solid, ...libs, planLimitKey, now: () => 1_800_000_000_000,
        app: { limits: limitReports, providers }, windowMachine, refreshLimits: async () => { limitRefreshes++; }, checkLimits: async () => { limitChecks++; },
        noModel: () => noModel, setSettingsTab: (t: string) => void tabs.push(t),
        rpc: { call: (method: string, params: any) => { requests.push({ method, params }); return call(method, params); } },
        RotateCw: () => null, Info: () => null, KeyRound: () => null, Spinner: () => null, ProviderIcon: () => null, Hourglass: () => null,
        Segmented: (p: any) => ({ tag: "segmented", props: p, children: [] }),
    };
    const component = new Function(...Object.keys(scope), `${js}; return UsageView;`)(...Object.values(scope));
    let root: any, dispose!: () => void;
    const render = () => solid.createRoot((d: () => void) => { dispose = d; root = component(); });
    render();
    const walk = (v: any): any[] => {
        v = resolve(v);
        if (Array.isArray(v)) return v.flatMap(walk);
        if (v === undefined || v === null || v === false) return [];
        if (typeof v !== "object") return [v];
        if ("current" in v) return walk(v.current);
        return [v, ...walk(v.children)];
    };
    const nodes = () => walk(root);
    return { tabs, dispose: () => dispose(), remount: () => { dispose(); render(); }, requests, nodes, text: () => nodes().filter(n => typeof n !== "object").join(" "),
        segment: (label: string) => nodes().find(n => n.tag === "segmented" && n.props.label === label).props,
        button: (label: string) => nodes().find(n => n.tag === "button" && n.props["aria-label"] === label).props,
        buttonText: (text: string) => nodes().find(n => n.tag === "button" && walk(n.children).join("") === text).props,
        cls: (c: string) => nodes().filter(n => typeof n === "object" && String(n.props?.class ?? "").split(/\s+/).includes(c)),
        /** A node's own text, run together as the page shows it. */
        inner: (n: any) => walk(n?.children).filter(x => typeof x !== "object").join(""),
        /** The nodes under `n` with class `c`. */
        within: (n: any, c: string) => walk(n?.children).filter(x => typeof x === "object" && String(x.props?.class ?? "").split(/\s+/).includes(c)),
        get limitRefreshes() { return limitRefreshes; }, get limitChecks() { return limitChecks; } };
}
const tick = () => Bun.sleep(0);

test("dashboard: the total, its split by source, a stacked chart, token types and an accessible table", async () => {
    const f = mount();
    try {
        expect(f.text()).toContain("Loading usage…");
        await tick();
        expect(f.text()).toContain("At API prices");
        for (const part of ["In the last", "7 days", "across", "1 session"]) expect(f.text()).toContain(part);
        const calls = f.requests.length;
        f.segment("Usage time range").onChange("7");
        expect(f.requests).toHaveLength(calls);
        expect(f.text()).toContain("Claude Code");
        // Sources with nothing in the range stay out of the bar and the legend.
        expect(f.text()).not.toContain("Codex");
        expect(f.text()).toContain("By token type");
        expect(f.text()).toContain("Cache writes");
        expect(f.text()).toContain("Saved by caching");
        expect(f.cls("chart-col")).toHaveLength(1);
        expect(f.nodes().find(n => n.props?.class === "chart-bars").props.role).toBe("group");
        expect(f.text()).toContain("Busiest day");
        expect(f.nodes().some(n => n.props?.["aria-label"] === "Usage breakdown table")).toBe(true);
        expect(f.segment("Usage time range").options.map((o: any) => o.label)).toEqual(["24h", "7d", "30d", "90d"]);
        // One account per source: no account section.
        expect(f.text()).not.toContain("By account");
        f.segment("Usage view").onChange("tokens"); await tick();
        expect(f.text()).toContain("430 tokens");
        f.segment("Usage breakdown").onChange("time");
        expect(f.text()).toContain("Day (UTC)");
        expect(f.text()).not.toContain("claude-opus-5-5");
    } finally { f.dispose(); }
});

test("by account: shown once a subscription has two, named from the provider, with the plan and weekly limit", async () => {
    const two = summary();
    const row = (accountId: string, cost: number) => ({ ...two.rows[0]!, source: "claude-code" as const, accountId, cost });
    two.accounts = [row("default", 1.5), row("second", 0.5)];
    const providers = [{ id: "claude-code", name: "Claude Code", agentCli: { plan: "Claude subscription", accounts: [{ id: "default", name: "Work", plan: "max" }, { id: "second", name: "Personal" }] } }];
    // Fable's weekly window first: By account's figure is the plan's own weekly window, not a model's.
    const limitReports = { [planLimitKey("claude-code", "default")]: { provider: "claude-code", accountId: "default", at: 1_800_000_000_000, windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 95, scope: "fable" }, { id: "week", label: "Weekly", usedPercent: 31 }] } };
    const f = mount(async () => two, limitReports, providers);
    try {
        await tick();
        expect(f.text()).toContain("By account");
        expect(f.text()).toContain("2 accounts");
        expect(f.text()).toContain("Work");
        // The plan as every surface names it (planTitle); one that hasn't said its plan, by the CLI.
        expect(f.text()).toContain("Claude Code Max, weekly limit 31% used");
        expect(f.text()).toContain("Personal");
        expect(f.text()).not.toContain("Claude subscription");
    } finally { f.dispose(); }
});

test("limits: a model's limit reached is an amber line of its own, not the plan's; bars are tinted as the rail's card; plans named as everywhere", async () => {
    const empty = summary(); empty.rows = []; empty.sessions = 0;
    const providers = [{ id: "claude-code", name: "Claude Code", agentCli: { plan: "Claude subscription", accounts: [{ id: "default", name: "Default", plan: "ultra" }] } }];
    const reports = { [planLimitKey("claude-code")]: { provider: "claude-code", accountId: "default", at: 1_800_000_000_000, reached: false, windows: [
        { id: "seven_day", label: "Weekly", usedPercent: 86, resetsAt: 1_800_000_000_000 + 86_400_000 },
        { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 97, resetsAt: 1_800_000_000_000 + 86_400_000, reached: true, scope: "fable" },
    ] } };
    const f = mount(async () => empty, reports, providers);
    try {
        await tick();
        f.segment("Usage view").onChange("limits"); await tick();
        expect(f.text()).toContain("Claude Code Ultra");
        expect(f.text()).not.toContain("Claude subscription");
        expect(f.text()).toContain("Fable limit reached");
        expect(f.text()).not.toContain("Limit reached");
        expect(f.cls("plan-reached").map((n) => n.props["data-tone"])).toEqual(["amber"]);
        // 86% is amber, as in the card; Fable's reached limit amber too.
        expect(f.cls("limit-row").map((n) => n.props["data-tone"])).toEqual(["warn", "warn"]);
        expect(f.cls("bar").map((n) => n.props["data-tone"])).toEqual(["amber", "amber"]);
        // Rejected at 97%: the bar full, as the rail's card draws it; the figure still says 97%.
        expect(f.cls("bar").map((n) => n.props["aria-valuenow"])).toEqual([86, 100]);
        expect(f.text()).toContain("97%");
        expect(f.text()).toContain("Resets");
    } finally { f.dispose(); }
});

test("limits: the plan's own limit reached and Fable's: both banners", async () => {
    const empty = summary(); empty.rows = []; empty.sessions = 0;
    const providers = [{ id: "claude-code", name: "Claude Code", agentCli: { accounts: [{ id: "default", name: "Default", plan: "ultra" }] } }];
    const reports = { [planLimitKey("claude-code")]: { provider: "claude-code", accountId: "default", at: 1_800_000_000_000, reached: true, resetsAt: 1_800_000_000_000 + 86_400_000, windows: [
        { id: "seven_day", label: "Weekly", usedPercent: 100, reached: true, resetsAt: 1_800_000_000_000 + 86_400_000 },
        { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 97, resetsAt: 1_800_000_000_000 + 86_400_000, reached: true, scope: "fable" },
    ] } };
    const f = mount(async () => empty, reports, providers);
    try {
        await tick();
        f.segment("Usage view").onChange("limits"); await tick();
        expect(f.cls("plan-reached").map((n) => n.props["data-tone"])).toEqual(["red", "amber"]);
        expect(f.text()).toContain("Limit reached");
        expect(f.text()).toContain("Fable limit reached");
    } finally { f.dispose(); }
});

test("range and refresh requests, loading guard, stale replies and inline retry", async () => {
    const gates: ReturnType<typeof Promise.withResolvers<UsageSummary>>[] = [];
    const f = mount(() => { const gate = Promise.withResolvers<UsageSummary>(); gates.push(gate); return gate.promise; });
    try {
        expect(f.button("Refresh usage").disabled).toBe(true);
        f.segment("Usage time range").onChange("90");
        expect(f.requests.at(-1).params.days).toBe(90);
        gates[0]!.resolve({ ...summary(), truncated: "stale response" }); await tick();
        expect(f.text()).not.toContain("stale response");
        gates[1]!.reject(new Error("fixture offline")); await tick();
        expect(f.nodes().some(n => n.props?.role === "alert")).toBe(true);
        expect(f.text()).toContain("fixture offline");
        f.button("Refresh usage").onClick();
        gates[2]!.resolve({ ...summary(), truncated: "file bound" }); await tick();
        expect(f.text()).toContain("Only part of this range is counted:");
        expect(f.text()).toContain("file bound");
        expect(f.text()).not.toContain("fixture offline");
    } finally { f.dispose(); }
});

test("empty state differs from partial/unknown usage; limits displays windows and resets", async () => {
    const empty = summary(); empty.rows = []; empty.sessions = 0;
    const f = mount(async () => empty, { codex: { provider: "codex", at: 1_800_000_000_000, windows: [{ id: "five", label: "5-hour", usedPercent: 40, resetsAt: 1_800_000_060_000 }] } });
    try {
        await tick(); expect(f.text()).toContain("No usage in the last 7 days.");
        f.buttonText("Show the last 90 days").onClick(); await tick();
        expect(f.requests.at(-1).params.days).toBe(90);
        f.segment("Usage time range").onChange("7"); await tick();
        f.segment("Usage view").onChange("limits"); await tick();
        expect(f.text()).toContain("5-hour"); expect(f.text()).toContain("40%"); expect(f.text()).toContain("Resets");
        expect(f.limitRefreshes).toBe(1);
        f.button("Refresh limits").onClick(); await tick(); expect(f.limitRefreshes).toBe(2);
        expect(f.nodes().some(n => n.tag === "segmented" && n.props.label === "Usage time range")).toBe(false);
    } finally { f.dispose(); }
    // Nothing connected: that's why there's nothing, and the way to connect is one click.
    const none = mount(async () => empty, {}, [], true);
    try {
        await tick(); expect(none.text()).toContain("No model connected.");
        expect(none.text()).not.toContain("No usage in the last");
        none.buttonText("Connect a model").onClick();
        expect(none.tabs).toEqual(["providers"]);
    } finally { none.dispose(); }
    const unknown = summary(); unknown.totals.unknown = true; unknown.totals.cost = 0; unknown.rows[0]!.unknown = true; unknown.rows[0]!.cost = 0;
    const g = mount(async () => unknown);
    try {
        // Nothing used has a price: one line saying so, not a dash for a figure over an empty split and chart.
        await tick(); expect(g.text()).toContain("No cost to show");
        expect(g.text()).toContain("No price is known for");
        expect(g.text()).not.toContain("—");
        expect(g.text()).not.toContain("Busiest day");
        g.segment("Usage view").onChange("tokens"); await tick();
        expect(g.text()).toContain("the Tokens view includes it.");
        expect(g.text()).toContain("430 tokens");
    }
    finally { g.dispose(); }
});

test("chart geometry and shares remain finite for empty and zero data", () => {
    expect(usage.share(5, 0)).toBe(0);
    expect(usage.share(20, 10)).toBe(100);
    expect(usage.chartPoints(summary().series, "api", "cost", 0)).toBe("50,180");
    expect(usage.chartPoints([], "api", "tokens", 0)).toBe("");
    expect(usage.niceTop(0)).toBe(1);
    expect(usage.niceTop(471e6)).toBe(500e6);
    expect(usage.niceTop(1.2e9)).toBe(2e9);
    expect(usage.pct(0, 0)).toBe("0%");
    expect(usage.pct(1, 2000)).toBe("<0.1%");
    expect(usage.pct(86, 1000)).toBe("8.6%");
    expect(usage.pct(426, 1000)).toBe("43%");
});

test("token counts roll over to the next unit; costs group thousands", () => {
    expect([999, 1000, 9_949, 9_960, 12_400, 999_499, 999_600, 9_960_000, 854e6, 999.6e6, 1e9, 1.24e9, 12.4e9].map((n) => tokens(n)))
        .toEqual(["999", "1.0k", "9.9k", "10k", "12k", "999k", "1.0M", "10M", "854M", "1.0B", "1.0B", "1.2B", "12B"]);
    expect([854e6, 1.236e9, 999_960].map((n) => tokens(n, 3))).toEqual(["854M", "1.24B", "1M"]);
    expect([0, 0.004, 4.123, 41.2, 99.996, 763.4, 2184.2].map(usageLimits.usd)).toEqual(["$0.00", "<$0.01", "$4.12", "$41.20", "$100", "$763", "$2,184"]);
});

test("axis ticks: every 6 hours, each day of a week, weekly over a month, month starts over 90 days", () => {
    const day = 86_400_000, end = Date.UTC(2026, 9, 25);
    const days = (n: number) => Array.from({ length: n }, (_, i) => ({ at: end - (n - 1 - i) * day }));
    expect(usage.axisTicks(Array.from({ length: 24 }, (_, i) => ({ at: Date.UTC(2026, 9, 24, 16) + i * 3_600_000 })), true).map((t) => t.label)).toEqual(["18:00", "00:00", "06:00", "12:00"]);
    expect(usage.axisTicks(days(8), false)).toHaveLength(8);
    expect(usage.axisTicks(days(31), false).map((t) => t.i)).toEqual([2, 9, 16, 23, 30]);
    expect(usage.axisTicks(days(91), false).map((t) => t.label)).toEqual([usage.periodLabel(Date.UTC(2026, 7, 1), false), usage.periodLabel(Date.UTC(2026, 8, 1), false), usage.periodLabel(Date.UTC(2026, 9, 1), false)]);
});

test("by account: other plans get a card of their own, a line per CLI", async () => {
    const s = summary();
    const row = (source: "claude-code" | "plans", provider: string, providerName: string, accountId: string, model: string, cost: number) => ({ ...s.rows[0]!, source, provider, providerName, accountId, model, cost });
    s.accounts = [
        row("claude-code", "claude-code", "Claude Code", "default", "claude-opus-5-5", 1.5), row("claude-code", "claude-code", "Claude Code", "second", "claude-opus-5-5", 0.5),
        row("plans", "antigravity", "Antigravity", "default", "gemini-4-neon", 2), row("plans", "antigravity", "Antigravity", "default", "claude-opus-5-5", 1), row("plans", "grok", "Grok", "default", "grok-4.7", 0.25),
    ];
    const f = mount(async () => s, {}, [{ id: "claude-code", name: "Claude Code", agentCli: { accounts: [{ id: "default", name: "Work" }, { id: "second", name: "Personal" }] } }]);
    try {
        await tick();
        const cards = f.nodes().filter((n) => n.props?.["data-src"] && String(n.props?.class).includes("set-card")).map((n) => n.props["data-src"]);
        expect(cards).toEqual(["claude-code", "plans"]);
        expect(f.text()).toContain("2 plans");
        expect(f.text()).toContain("Antigravity");
        expect(f.text()).toContain("Grok");
        // Antigravity's two models are one line: $3.00 of the plan's $3.25.
        expect(f.text()).toContain("$3.00");
    } finally { f.dispose(); }
});

test("by account adds up a CLI's models per account and API usage per provider", () => {
    const base = { providerName: "", model: "m", plan: true, sessions: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, cost: 1, planEquivalent: 1, unknown: false };
    const out = usage.byAccount([
        { ...base, source: "claude-code", provider: "claude-code", accountId: "a" },
        { ...base, source: "claude-code", provider: "claude-code", accountId: "a", model: "n", unknown: true },
        { ...base, source: "claude-code", provider: "claude-code", accountId: "b" },
        { ...base, source: "api", provider: "openrouter", providerName: "OpenRouter", accountId: "default", plan: false },
        { ...base, source: "api", provider: "openrouter", providerName: "OpenRouter", accountId: "default", plan: false, model: "n" },
    ]);
    expect(out.map((a) => [a.source, a.accountId, a.provider, a.cost, a.inputTokens, a.unknown])).toEqual([
        ["claude-code", "a", "claude-code", 2, 2, true], ["claude-code", "b", "claude-code", 1, 1, false], ["api", "default", "openrouter", 2, 2, false],
    ]);
});

test("review fixes: shares fill the bars under $1, a cost without tokens counts, unpriced isn't 'No usage', periods sort by time", async () => {
    const s = summary();
    const cents = { ...zero(), inputTokens: 100, cost: 0.06 };
    const api = { ...zero(), cost: 0.04 };
    s.totals = { ...zero(), inputTokens: 100, cost: 0.1 };
    s.sources = [{ ...cents, source: "claude-code", label: "Claude Code plan", sessions: 1 }, { ...zero(), source: "codex", label: "Codex plan", sessions: 0 }, { ...api, source: "api", label: "API providers", sessions: 1 }];
    const unpriced = { ...zero(), inputTokens: 430, unknown: true };
    s.series = [{ ...s.totals, at: 1_800_000_000_000, sessions: 2, sources: { "claude-code": cents, codex: zero(), api } }, { ...unpriced, at: 1_800_086_400_000, sessions: 1, sources: { "claude-code": unpriced, codex: zero(), api: zero() } }];
    const f = mount(async () => s);
    try {
        await tick();
        // A provider-reported cost with no tokens is still in the split.
        expect(f.text()).toContain("API");
        // Weights are shares of 100, so $0.06 + $0.04 fills the bar.
        const grow = (n: any) => Number(n.props.style?.["flex-grow"] ?? 0);
        const hero = f.nodes().filter(n => n.props?.["data-src"] && n.tag === "i" && n.props.style?.["flex-grow"] !== undefined);
        expect(Math.round(hero.slice(0, 2).reduce((a, n) => a + grow(n), 0))).toBe(100);
        // The last day had only unpriced usage: its readout says so.
        f.nodes().find(n => n.props?.class === "chart-bars").props.onKeyDown({ key: "End", preventDefault() {} });
        expect(f.text()).toContain("No known cost");
        f.segment("Usage breakdown").onChange("time");
        const heads = f.nodes().filter(n => n.tag === "th" && n.props.scope === "col");
        expect(heads.map(h => h.props["aria-sort"])).toEqual(["descending", undefined, undefined, undefined, undefined]);
    } finally { f.dispose(); }
});

test("a period known to be free reads $0.00, not an unknown cost", async () => {
    const s = summary();
    const free = { ...zero(), inputTokens: 430 };
    s.series = [s.series[0]!, { ...free, at: 1_800_086_400_000, sessions: 1, sources: { "claude-code": free, codex: zero(), api: zero() } }];
    const f = mount(async () => s);
    try {
        await tick();
        f.nodes().find(n => n.props?.class === "chart-bars").props.onKeyDown({ key: "End", preventDefault() {} });
        const none = f.nodes().find(n => n.props?.class === "chart-read-total none");
        expect(none.children.flat(9).map((c: any) => (typeof c === "object" && c && "current" in c ? c.current : c)).join("")).toBe("$0.00");
    } finally { f.dispose(); }
});

test("switching cost/tokens/limits avoids redundant usage.summary RPCs, passes brief, and remount shows cached summary immediately", async () => {
    const gates: ReturnType<typeof Promise.withResolvers<UsageSummary>>[] = [];
    const f = mount(() => { const gate = Promise.withResolvers<UsageSummary>(); gates.push(gate); return gate.promise; });
    try {
        expect(f.requests).toEqual([{ method: "usage.summary", params: { days: 7, first: true, brief: true } }]);
        // Switching Cost -> Tokens while the initial request is still in flight keeps the same request.
        f.segment("Usage view").onChange("tokens");
        expect(f.requests).toHaveLength(1);
        gates[0]!.resolve(summary()); await tick();
        expect(f.text()).toContain("430 tokens");
        // Switching Tokens -> Cost -> Tokens -> Limits -> Cost makes zero extra usage.summary RPCs.
        f.segment("Usage view").onChange("cost"); await tick();
        expect(f.text()).toContain("$2.00");
        f.segment("Usage view").onChange("tokens"); await tick();
        f.segment("Usage view").onChange("limits"); await tick();
        f.segment("Usage view").onChange("cost"); await tick();
        expect(f.requests).toHaveLength(1);
        // Re-opening Settings -> Usage shows the last summary immediately (no Loading flash) while refreshing in background.
        f.remount();
        expect(f.text()).toContain("$2.00");
        expect(f.text()).not.toContain("Loading usage…");
        expect(f.requests).toHaveLength(2);
        const updated = summary(); updated.totals.cost = 5;
        gates[1]!.resolve(updated); await tick();
        expect(f.text()).toContain("$5.00");
    } finally { f.dispose(); }
});

test("partial summary waiting on remote servers is not cached as complete across remounts", async () => {
    const gates: ReturnType<typeof Promise.withResolvers<UsageSummary>>[] = [];
    const f = mount(() => { const gate = Promise.withResolvers<UsageSummary>(); gates.push(gate); return gate.promise; });
    try {
        gates[0]!.resolve({ ...summary(), waiting: ["box"] }); await tick();
        expect(f.text()).toContain("Adding");
        expect(f.text()).toContain("box");
        // Leave Usage before `rest` answers: remount must not show partial local totals without missing-server context.
        f.remount();
        expect(f.text()).toContain("Loading usage…");
        expect(f.text()).not.toContain("$2.00");
        // Once `rest` completes, the combined summary is cached and shown immediately on remount.
        gates[2]!.resolve({ ...summary(), waiting: ["box"] }); await tick();
        const combined = summary(); combined.totals.cost = 7;
        gates[3]!.resolve(combined); await tick();
        expect(f.text()).toContain("$7.00");
        f.remount();
        expect(f.text()).toContain("$7.00");
        expect(f.text()).not.toContain("Loading usage…");
    } finally { f.dispose(); }
});

// Pinned before the Usage page's rules moved to gui/src/lib/usage-view.ts: what the page shows, exactly. (This
// fixture's renderer puts a node's own text before what's inserted into it: ", ~$2.00+ at API prices1 session".)
const NOW = 1_800_000_000_000;

test("pinned: cost figures, the unpriced models (not the unlisted), and the footnote", async () => {
    const s = summary();
    s.totals = { ...s.totals, unknown: true, estimated: true };
    s.sources[0] = { ...s.sources[0]!, unknown: true, estimated: true };
    const row = (model: string, cost: number, more: object = {}) => ({ ...s.rows[0]!, model, cost, ...more });
    s.rows = [row("claude-opus-5-5", 1.5), row("mystery-1", 0, { unknown: true }), row("codex-auto-review", 0, { unknown: true, unlisted: true }), row("half-priced", 0.5, { unknown: true, estimated: true })];
    s.approxDated = 2; s.approxPriced = 1;
    const f = mount(async () => s);
    try {
        await tick();
        expect(f.inner(f.cls("usage-figure")[0])).toBe("~$2.00+");
        expect(f.inner(f.cls("set-sub")[0])).toBe("At API prices. In the last 7 days, across 1 session. No price is known for mystery-1, half-priced, so their usage isn't in the cost.");
        expect(f.within(f.cls("usage-legend")[0], "num").map(f.inner)).toEqual(["~$2.00+", "100%"]);
        expect(f.inner(f.cls("usage-saved")[0])).toBe("Saved by caching$1.00+");
        expect(f.inner(f.cls("usage-foot")[0])).toBe("Costs are at API list prices, not what a plan bills. Costs leave out unpriced usage; the Tokens view includes it. ~ marks a guessed price. Times are approximate for 2 older records. 1 record may be unpriced.");
        // The table, largest first: a figure for the priced, "No price" (dimmed) for the rest.
        expect(f.nodes().filter(n => n.tag === "tr" && n.props["data-src"]).map(r => f.inner(r))).toEqual([
            "claude-opus-5-5, Claude Codeplan1430$1.5075%", "half-priced, Claude Codeplan1430~$0.50+25%", "mystery-1, Claude Codeplan1430No price0%", "codex-auto-review, Claude Codeplan1430No price0%",
        ]);
        expect(f.nodes().filter(n => n.tag === "td" && /No price/.test(f.inner(n))).map(n => n.props.class)).toEqual(["r num dim", "r num dim"]);
        f.segment("Usage view").onChange("tokens"); await tick();
        expect(f.within(f.cls("usage-legend")[0], "usage-legend-more").map(f.inner)).toEqual([", ~$2.00+ at API prices1 session"]);
    } finally { f.dispose(); }
    // A single estimated figure, nothing unpriced: "~", no "+", and only the first footnote and the "~" one.
    const t = summary(); t.totals = { ...t.totals, estimated: true };
    const g = mount(async () => t);
    try {
        await tick();
        expect(g.inner(g.cls("usage-figure")[0])).toBe("~$2.00");
        expect(g.inner(g.cls("usage-foot")[0])).toBe("Costs are at API list prices, not what a plan bills. ~ marks a guessed price.");
        expect(g.inner(g.cls("set-sub")[0])).toBe("At API prices. In the last 7 days, across 1 session.");
    } finally { g.dispose(); }
    // Nothing priced: one model unpriced, one unlisted; only the first is named.
    const n = summary(); n.totals = { ...n.totals, cost: 0, unknown: true }; n.rows = [{ ...n.rows[0]!, model: "mystery-1", cost: 0, unknown: true }, { ...n.rows[0]!, model: "codex-auto-review", cost: 0, unknown: true, unlisted: true }];
    const h = mount(async () => n);
    try {
        await tick();
        expect(h.inner(h.cls("usage-blank")[0])).toBe("No cost to showNo price is known for .mystery-1");
        h.segment("Usage view").onChange("tokens"); await tick();
        expect(h.inner(h.cls("set-sub")[0])).toBe("In the last 7 days, across 1 session.");
        expect(h.inner(h.cls("usage-figure")[0])).toBe("430 tokens");
    } finally { h.dispose(); }
});

test("pinned: accounts are named and described by source, and the section shows for two of a CLI or another machine's", async () => {
    const s = summary();
    const row = (source: any, provider: string, providerName: string, accountId: string, cost: number) => ({ ...s.rows[0]!, source, provider, providerName, accountId, cost, plan: source !== "api" });
    s.accounts = [
        row("claude-code", "claude-code", "Claude Code", "default", 0.9), row("claude-code", "claude-code", "Claude Code", "abc123", 0.2), row("claude-code", "claude-code", "Claude Code", "named", 0.5),
        row("codex", "codex", "Codex", "me@box", 0.3), row("api", "openrouter", "OpenRouter", "default", 0.1), row("plans", "grok", "Grok", "default", 0.05),
    ];
    s.names = { "claude-code:named": "Laptop" };
    const providers = [{ id: "claude-code", name: "Claude Code", agentCli: { accounts: [{ id: "default", plan: "max" }, { id: "named", name: "Other", plan: "pro" }] } }, { id: "codex", name: "Codex", agentCli: { accounts: [] } }];
    const reports = {
        [planLimitKey("claude-code", "default")]: { provider: "claude-code", accountId: "default", at: NOW, windows: [{ id: "week", label: "Weekly", usedPercent: 31, resetsAt: NOW + 86_400_000 }] },
        [planLimitKey("claude-code", "named")]: { provider: "claude-code", accountId: "named", at: NOW - 7_200_000, windows: [{ id: "week", label: "Weekly", usedPercent: 80, resetsAt: NOW - 3_600_000 }] },
    };
    const rows = (f: ReturnType<typeof mount>) => f.cls("usage-account").map((n) => [f.inner(f.within(n, "row-title")[0]), f.within(n, "row-sub").map(f.inner).join("")]);
    const f = mount(async () => s, reports, providers);
    try {
        await tick();
        expect(rows(f)).toEqual([
            ["Default", "Claude Code Max, weekly limit 31% used"], ["Laptop", `Claude Code Pro, weekly limit reset ${limits.resetLabel(NOW - 3_600_000, NOW)}`], ["abc123", "Claude Code"],
            ["me@box", "Codex"], ["Grok", "Plan"], ["OpenRouter", "API key"],
        ]);
        expect(f.cls("limit-asof").map(f.inner)).toEqual(["3 accounts", "1 account", "1 plan", "1 key"]);
        // The legend links to the accounts only for a CLI with more than one.
        expect(f.within(f.cls("usage-legend")[0], "link-btn").map(f.inner)).toEqual([" accounts3"]);
    } finally { f.dispose(); }
    // In a window on a server, this computer's accounts say nothing of plans or limits; a key and a plan still say what they are.
    const g = mount(async () => s, reports, providers, false, "box");
    try {
        await tick();
        expect(rows(g)).toEqual([["Default", ""], ["Laptop", ""], ["abc123", ""], ["me@box", ""], ["Grok", "Plan"], ["OpenRouter", "API key"]]);
    } finally { g.dispose(); }
    // One account of each CLI, none another machine's: no section, however many keys and plans.
    const one = summary(); one.accounts = [row("claude-code", "claude-code", "Claude Code", "default", 1), row("api", "openrouter", "OpenRouter", "default", 1), row("api", "openai", "OpenAI", "default", 1), row("plans", "grok", "Grok", "default", 1), row("plans", "agy", "Antigravity", "default", 1)];
    const h = mount(async () => one, {}, providers);
    try {
        await tick();
        expect(h.text()).not.toContain("By account");
    } finally { h.dispose(); }
});

test("pinned: limit rows: groups, the percent column, resets, and the bar", async () => {
    const empty = summary(); empty.rows = []; empty.sessions = 0;
    const models = ["m"];
    const reports = {
        codex: { provider: "codex", at: NOW - 7_200_000, windows: [
            { id: "five", label: "5-hour", usedPercent: 40, resetsAt: NOW + 3 * 86_400_000 },
            { id: "week", label: "Weekly", reached: true, resetsAt: NOW + 2 * 86_400_000 },
            { id: "month", label: "Monthly" },
            { id: "day", label: "Daily", usedPercent: 80, resetsAt: NOW - 3_600_000 },
        ] },
        agy: { provider: "agy", at: NOW, windows: [
            { id: "g5", label: "Gemini 5-hour", usedPercent: 10, scope: "Gemini", models },
            { id: "gw", label: "Gemini weekly", usedPercent: 20, scope: "Gemini", models },
            { id: "c5", label: "Claude 5-hour", usedPercent: 30, scope: "Claude", models },
        ] },
    };
    const f = mount(async () => empty, reports, []);
    try {
        await tick();
        f.segment("Usage view").onChange("limits"); await tick();
        // A window's reset as meterOf words it (with the time and how long once it's reached), as a row has room for it.
        const brief = (ms: number, reached = false) => limits.resetsBrief(limits.resetLabel(ms, NOW, reached));
        // Each card's groups and rows in order: label | percent | reset | the meter's value and text | the bar's width.
        const rows = f.cls("limit-card").map((card) => f.within(card, "limit-group").concat(f.within(card, "limit-row")).sort((a, b) => f.nodes().indexOf(a) - f.nodes().indexOf(b)).map((r) => {
            if (r.props.class === "limit-group") return `# ${f.inner(r)}`;
            const bar = f.within(r, "bar")[0];
            const fill = bar.children.find((c: any) => c?.tag === "i");
            return [f.inner(f.within(r, "limit-label")[0]), f.inner(f.within(r, "limit-pct")[0]), f.inner(f.within(r, "limit-reset")[0]), bar.props["aria-valuenow"] ?? "", bar.props["aria-valuetext"] ?? "", fill.props.style.width].join(" | ");
        }));
        expect(rows).toEqual([
            [
                `5-hour | 40% | Resets ${brief(NOW + 3 * 86_400_000)} | 40 |  | 40%`,
                `Weekly | Full | Resets ${brief(NOW + 2 * 86_400_000, true)} | 100 |  | 100%`,
                "Monthly | — |  | 0 |  | 0%",
                `Daily |  | Reset ${limits.resetLabel(NOW - 3_600_000, NOW)} |  | Reset ${limits.resetLabel(NOW - 3_600_000, NOW)} | 0%`,
            ],
            ["# Gemini", "5-hour | 10% |  | 10 |  | 10%", "Weekly | 20% |  | 20 |  | 20%", "# Claude", "5-hour | 30% |  | 30 |  | 30%"],
        ]);
        // A reached window resets "Wed 5:32 PM, in 1d 17h": the row leaves out how long.
        expect(limits.resetLabel(NOW + 2 * 86_400_000, NOW, true)).toContain(", in ");
    } finally { f.dispose(); }
});
