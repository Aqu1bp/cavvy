// The phone's plan limits: read back from the wire as the desktop does, and the line under each machine in
// Settings, the desktop rail's.

import { describe, expect, test } from "bun:test";
import { wireReplacer } from "../src/server/timeline";
import type { PlanLimits, ProviderInfo } from "../src/server/protocol";
import { machinePlans, wireLimits, withLimit } from "../mobile/src/settings/plan-limits";

const now = Date.UTC(2026, 9, 28, 9, 0);
const overWire = (l: PlanLimits) => JSON.parse(JSON.stringify(l, wireReplacer)) as PlanLimits;
const restored: PlanLimits = { provider: "claude-code", accountId: "default", windows: [{ id: "five_hour", label: "5-hour", usedPercent: undefined, resetsAt: now + 3_600_000, reached: true }], reached: true, resetsAt: now + 3_600_000, at: now - 60_000 };
const claude = (o: { apiKey?: boolean; signedIn?: boolean } = {}): ProviderInfo =>
    ({ id: "claude-code", name: "Claude Code", configured: true, agentCli: { installed: true, defaultAccount: "default", accounts: [{ id: "default", name: "Default", signedIn: o.signedIn ?? true, ...(o.apiKey ? { apiKey: true } : {}) }] } }) as unknown as ProviderInfo;

describe("the phone's plan limits", () => {
    test("a limit restored after a restart reads as reached, not null%", () => {
        const [back] = wireLimits([overWire(restored)]);
        expect("usedPercent" in back!.windows[0]!).toBe(false);
        const [plan] = machinePlans([back!], [claude()], now);
        expect(plan!.reached).toBe(true);
        expect(plan!.line).toStartWith("Reached");
        expect(plan!.line).not.toContain("null");
        expect(plan!.tone).toBe("danger");
    });

    test("a limits event replaces that plan's report, read back too", () => {
        const first: PlanLimits = { provider: "claude-code", accountId: "default", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 20, resetsAt: now + 3_600_000 }], at: now - 120_000 };
        const next = withLimit([first], overWire(restored));
        expect(next).toHaveLength(1);
        expect(next[0]!.reached).toBe(true);
        expect("usedPercent" in next[0]!.windows[0]!).toBe(false);
    });

    test("the fullest window says the line", () => {
        const l: PlanLimits = { provider: "claude-code", accountId: "default", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 30, resetsAt: now + 3_600_000 }, { id: "seven_day", label: "Weekly", usedPercent: 81, resetsAt: now + 86_400_000 }], at: now - 60_000 };
        const [plan] = machinePlans(wireLimits([overWire(l)]), [claude()], now);
        expect(plan!.line).toBe("81% of the weekly limit");
        expect(plan!.pct).toBe(81);
    });

    test("an API-key account, or one signed out, has no plan line; nor one that hasn't reported", () => {
        expect(machinePlans([restored], [claude({ apiKey: true })], now)).toEqual([]);
        expect(machinePlans([restored], [claude({ signedIn: false })], now)).toEqual([]);
        expect(machinePlans([], [claude()], now)).toEqual([]);
    });
});
