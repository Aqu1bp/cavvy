// The Usage page's rules (gui/src/lib/usage-view.ts) on their own, for a front end that isn't the desktop's.
// test/gui-usage.test.ts draws the desktop's page with them.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "../gui/src/lib/usage-view";
import { meterOf, resetLabel } from "../gui/src/lib/limits";
import type { PlanLimits } from "../src/server/protocol";

const NOW = 1_800_000_000_000;

test("costs read as figures: '+' for unpriced parts, '~' for guessed prices, '—' when nothing has a price", () => {
    expect(v.costFigure({ cost: 2, unknown: false })).toBe("$2.00");
    expect(v.costFigure({ cost: 2, unknown: true, estimated: true })).toBe("~$2.00+");
    expect(v.costFigure({ cost: 0, unknown: true })).toBe("—");
    expect(v.costFigure({ cost: 0, unknown: false })).toBe("$0.00");
    const r = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 1, unknown: false };
    expect([v.figure(r, "tokens"), v.figure(r, "cost"), v.amount(r, "tokens"), v.amount(r, "cost")]).toEqual(["1.2k", "$1.00", 1200, 1]);
    expect(v.noCostToShow({ cost: 0, unknown: true }, "cost")).toBe(true);
    expect(v.noCostToShow({ cost: 0, unknown: true }, "tokens")).toBe(false);
});

test("unpriced models are named once each, never one with no price to find", () => {
    expect(v.unpricedModels([{ model: "a", unknown: true }, { model: "a", unknown: true }, { model: "b", unknown: true, unlisted: true }, { model: "c", unknown: false }])).toEqual(["a"]);
});

test("the footnote adds what's left out, guessed or approximate", () => {
    const totals = { unknown: false, estimated: false } as never;
    expect(v.usageFootnote({ totals, approxDated: 0 }).join("")).toBe("Costs are at API list prices, not what a plan bills.");
    expect(v.usageFootnote({ totals: { unknown: true, estimated: true } as never, approxDated: 1, approxPriced: 3 }).join(""))
        .toBe("Costs are at API list prices, not what a plan bills. Costs leave out unpriced usage; the Tokens view includes it. ~ marks a guessed price. Times are approximate for 1 older record. 3 records may be unpriced.");
});

test("accounts: named by provider for keys and plans, else by the summary, the CLI, 'Default' or the id; described by kind or plan", () => {
    const a = (source: "claude-code" | "api" | "plans", accountId = "default") => ({ source, accountId, providerName: "OpenRouter" });
    expect(v.accountName(a("api", "x"), { "api:x": "no" }, { name: "no" })).toBe("OpenRouter");
    expect(v.accountName(a("claude-code", "x"), { "claude-code:x": "Laptop" }, { name: "Work" })).toBe("Laptop");
    expect(v.accountName(a("claude-code", "x"), undefined, { name: "Work" })).toBe("Work");
    expect(v.accountName(a("claude-code"), undefined, undefined)).toBe("Default");
    expect(v.accountName(a("claude-code", "x"), undefined, undefined)).toBe("x");
    expect([v.accountKind("api"), v.accountKind("plans"), v.accountKind("codex")]).toEqual(["API key", "Plan", undefined]);
    const cli = { id: "claude-code", name: "Claude Code", agentCli: { accounts: [{ id: "default", name: "Work", plan: "max" }] } } as never;
    const limits = (windows: PlanLimits["windows"], at = NOW): PlanLimits => ({ provider: "claude-code", accountId: "default", at, windows });
    expect(v.accountPlanLine(cli, "default", undefined, NOW)).toBe("Claude Code Max");
    // The plan's own weekly window, not a model's.
    expect(v.accountPlanLine(cli, "default", limits([{ id: "f", label: "Weekly Fable", usedPercent: 90, scope: "fable" }, { id: "w", label: "Weekly", usedPercent: 31 }]), NOW)).toBe("Claude Code Max, weekly limit 31% used");
    expect(v.accountPlanLine(cli, "default", limits([{ id: "w", label: "Weekly", usedPercent: 31, resetsAt: NOW - 3_600_000 }], NOW - 7_200_000), NOW)).toBe(`Claude Code Max, weekly limit reset ${resetLabel(NOW - 3_600_000, NOW)}`);
    expect([v.accountCountLabel("api", 1), v.accountCountLabel("plans", 2), v.accountCountLabel("codex", 3)]).toEqual(["1 key", "2 plans", "3 accounts"]);
    expect(v.showAccounts([{ source: "api", accountId: "a" }, { source: "api", accountId: "b" }, { source: "codex", accountId: "default" }])).toBe(false);
    expect(v.showAccounts([{ source: "codex", accountId: "a" }, { source: "codex", accountId: "b" }])).toBe(true);
    expect(v.showAccounts([{ source: "codex", accountId: "me@box" }])).toBe(true);
});

test("limit rows: a group's heading before its first row, the percent and reset columns, and the bar", () => {
    const models = ["m"];
    const m = meterOf({ provider: "x", accountId: "default", at: NOW - 7_200_000, windows: [
        { id: "a", label: "Gemini 5-hour", usedPercent: 10, scope: "Gemini", models },
        { id: "b", label: "Gemini weekly", reached: true, scope: "Gemini", models, resetsAt: NOW + 86_400_000 },
        { id: "c", label: "Claude 5-hour", scope: "Claude", models },
        { id: "d", label: "Claude weekly", usedPercent: 80, scope: "Claude", models, resetsAt: NOW - 3_600_000 },
    ] }, NOW)!;
    expect(v.limitRows(m.windows)).toEqual([
        { group: "Gemini", label: "5-hour", tone: "normal", percent: "10%", reset: "", bar: 10 },
        { label: "Weekly", tone: "warn", percent: "Full", reset: `Resets ${resetLabel(NOW + 86_400_000, NOW, true).replace(/, in .*$/, "")}`, bar: 100 },
        { group: "Claude", label: "5-hour", tone: "normal", percent: "—", reset: "", bar: 0 },
        { label: "Weekly", tone: "normal", percent: "", reset: `Reset ${resetLabel(NOW - 3_600_000, NOW)}`, bar: 0 },
    ]);
    expect(v.barShare({ pct: 140, reached: false })).toBe(100);
    expect(v.barShare({ pct: -3, reached: false })).toBe(0);
});

test("the rules import nothing of Solid, the app's state or its components", () => {
    const seen = new Set<string>();
    const walk = (file: URL) => {
        if (seen.has(file.pathname)) return;
        seen.add(file.pathname);
        for (const [, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s[^;]*?from\s+"([^"]+)";/gm)) {
            expect(from).not.toMatch(/^solid-js|\/state\/|\/components\/|lucide/);
            if (from!.startsWith(".")) walk(new URL(`${from}.ts`, file));
        }
    };
    walk(new URL("../gui/src/lib/usage-view.ts", import.meta.url));
    expect(seen.size).toBeGreaterThan(1);
});
