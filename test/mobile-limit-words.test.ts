// What the phone says of plan limits before a turn (mobile/src/composer/limit-words.ts), as the desktop's Home pill and
// model picker say it.

import { describe, expect, test } from "bun:test";
import type { PlanLimits, ProviderInfo } from "../src/server/protocol";
import { accountBadge, accountFor, homePill, meterFor, modelStop } from "../mobile/src/composer/limit-words";

const now = Date.UTC(2026, 11, 3, 15, 0);
const cli = { id: "claude-code", name: "Claude Code", agentCli: { defaultAccount: "work", accounts: [{ id: "work", name: "Work", plan: "max" }] } } as unknown as ProviderInfo;
const plan = (windows: PlanLimits["windows"], o: Partial<PlanLimits> = {}): PlanLimits[] => [{ provider: "claude-code", accountId: "work", windows, at: now - 60_000, ...o }];
const weekly = (usedPercent: number) => ({ id: "seven_day", label: "Weekly", usedPercent, resetsAt: now + 86_400_000 });
const opus = { id: "seven_day_opus", label: "Opus", usedPercent: 100, reached: true, resetsAt: now + 3_600_000, scope: "opus" };

describe("plan limits before a turn on the phone", () => {
    test("the account a new session uses is the CLI's default, a session's its own", () => {
        expect(accountFor("claude-code", [cli])).toBe("work");
        expect(accountFor("claude-code", [cli], { "claude-code": "other" })).toBe("other");
    });

    test("under 80%: no pill, no badge", () => {
        const m = meterFor(plan([weekly(60)]), "claude-code", "work", now);
        expect(homePill(m, { id: "sonnet" }, cli, "work")).toBeUndefined();
        expect(accountBadge(m)).toBeUndefined();
    });

    test("near: the fullest window, in the desktop's words and tones", () => {
        const m = meterFor(plan([weekly(94)]), "claude-code", "work", now);
        const pill = homePill(m, { id: "sonnet" }, cli, "work")!;
        expect(pill.text).toBe("94% of weekly limit");
        expect(pill.tone).toBe("danger");
        expect(pill.label).toStartWith("Claude Code Max: 94% of weekly limit, resets");
        expect(accountBadge(m)).toEqual({ text: "94%", reached: false });
        expect(homePill(meterFor(plan([weekly(82)]), "claude-code", "work", now), { id: "sonnet" }, cli, "work")!.tone).toBe("warn");
    });

    test("a model's own limit stops that model only, and marks its row", () => {
        const m = meterFor(plan([weekly(50), opus]), "claude-code", "work", now);
        expect(homePill(m, { id: "opus" }, cli, "work")!.text).toBe("Opus limit reached");
        expect(homePill(m, { id: "sonnet" }, cli, "work")).toBeUndefined();
        expect(modelStop(m, { id: "opus" }, false)).toStartWith("Opus limit reached");
        expect(modelStop(m, { id: "sonnet" }, false)).toBeUndefined();
    });

    test("the plan's stop: the badge says limit; a row says it only where the badge isn't beside it", () => {
        const m = meterFor(plan([{ ...weekly(100), reached: true }], { reached: true }), "claude-code", "work", now);
        expect(accountBadge(m)).toEqual({ text: "limit", reached: true });
        expect(modelStop(m, { id: "sonnet" }, false)).toBeUndefined();
        expect(modelStop(m, { id: "sonnet" }, true)).toStartWith("Weekly limit reached");
        expect(homePill(m, { id: "sonnet" }, cli, "work")!.tone).toBe("warn");
    });

    test("another account's report says nothing of this one", () => {
        expect(meterFor(plan([weekly(99)]), "claude-code", "default", now)).toBeUndefined();
    });
});
