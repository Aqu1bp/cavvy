// Plan limits from the agent CLIs (parsed from captured payloads, and through
// the fake CLIs to the turn's error), the Usage view's aggregation over
// synthetic transcripts, and how slash commands are told from messages.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const registry = await import("../src/providers/registry");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const trust = await import("../src/config/trust");
const { parseAgyUsage, parseClaudeRateLimit, parseClaudeUsage, parseCodexRateLimits, mergeLimits, resetPhrase, resetSentence, untilText, limitLines, limitNews, usageResetTime, limitStopReport, limitStopOf, limitPlanTitle, creditsNote } = await import("../src/backends/limits");
const { usageSummary, usageDays, usageBounds, clearUsageCache } = await import("../src/server/usage");
const { slashCommand } = await import("../src/agent/command-text");
const { meterOf, windowLine, windowShort, resetLabel, resetsBrief, limitFor, limitName, nearLimit } = await import("../gui/src/lib/limits");
const { planLimitsOf } = await import("../src/server/limits-store");
const { windowRow } = await import("../gui/src/lib/rail-plans");
const { agyUsage } = await import("../src/backends/acp/agents");
const { costText, windowCaption, emptyText } = await import("../gui/src/lib/usage-limits");
const { planNow, reportedOf, covers } = await import("../src/server/plan-meter");
const { clientAction, slashName } = await import("../gui/src/lib/commands");
const { contextView } = await import("../gui/src/lib/context");
const { cliCommandNames } = await import("../src/agent/command-text");

type AgentEvent = import("../src/agent/agent").AgentEvent;
type PlanLimits = import("../src/server/protocol").PlanLimits;

const FIX = join(import.meta.dir, "fixtures", "limits");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIX, name), "utf-8"));
const bin = tempDir("fake-limits-");
const LOG = join(bin, "log.jsonl");

function wrapper(name: string, fake: string): string {
    const p = join(bin, name);
    writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${join(import.meta.dir, "fixtures", fake)}" "$@"\n`);
    chmodSync(p, 0o755);
    return p;
}
const claudeBin = wrapper("claude", "fake-claude.ts");
const codexBin = wrapper("codex", "fake-codex.ts");

/** A fixture with every resetsAt moved to `at` (ms), for the fakes to send. */
function shifted(name: string, at: number): string {
    const p = join(bin, `${Math.random().toString(36).slice(2)}-${name}`);
    writeFileSync(p, readFileSync(join(FIX, name), "utf-8").replace(/"resetsAt":\d+/g, `"resetsAt":${Math.round(at / 1000)}`));
    return p;
}

afterAll(() => {
    iso.cleanup();
    rmSync(bin, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

// ---------------------------------------------------------------------------

describe("Claude Code's rate_limit_event", () => {
    const at = 1_792_150_000_000;

    test("normal: its windows, with percentages and reset times", () => {
        const r = parseClaudeRateLimit(fixture("claude-normal.json"), at)!;
        expect(r.partial).toBe(false);
        expect(r.limits).toEqual({
            provider: "claude-code",
            accountId: "default",
            windows: [
                // The window the report is about (rateLimitType) is said to be allowed; the other isn't said.
                { id: "five_hour", label: "5-hour", usedPercent: 47, resetsAt: 1792156200_000, reached: false },
                { id: "seven_day", label: "Weekly", usedPercent: 54, resetsAt: 1792526400_000, reached: undefined },
            ],
            reached: false,
            resetsAt: undefined,
            // overageStatus "rejected": no extra usage to go on with.
            credits: false,
            at,
        });
    });

    test("warning: not reached", () => {
        const r = parseClaudeRateLimit(fixture("claude-warning.json"), at)!;
        expect(r.limits.reached).toBe(false);
        expect(r.limits.windows[0]).toMatchObject({ id: "five_hour", usedPercent: 91 });
    });

    test("rejected: the window it names is reached, and when it resets", () => {
        const r = parseClaudeRateLimit(fixture("claude-rejected.json"), at)!;
        expect(r.limits.reached).toBe(true);
        expect(r.limits.resetsAt).toBe(1792156200_000);
        expect(r.limits.windows.find((w) => w.id === "five_hour")).toMatchObject({ usedPercent: 100, reached: true });
        expect(r.limits.windows.find((w) => w.id === "seven_day")?.reached).toBeUndefined();
    });

    test("missing fields: a status alone says reached, with no time and no windows (partial)", () => {
        const r = parseClaudeRateLimit(fixture("claude-missing.json"), at)!;
        expect(r).toEqual({ limits: { provider: "claude-code", accountId: "default", windows: [], reached: true, resetsAt: undefined, at }, partial: true });
        expect(parseClaudeRateLimit({}, at)).toBeUndefined();
        expect(parseClaudeRateLimit(null, at)).toBeUndefined();
        expect(parseClaudeRateLimit({ status: "allowed", unifiedWindows: { five_hour: { utilization: "lots" } } }, at)!.limits.windows).toEqual([{ id: "five_hour", label: "5-hour", usedPercent: undefined, resetsAt: undefined, reached: undefined }]);
    });

    test("rejected without a top-level time: the named window's reset, not another window's", () => {
        const r = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1792156200 }, seven_day: { utilization: 0.4, resetsAt: 1792526400 } } }, at)!;
        expect(r.limits.resetsAt).toBe(1792156200_000);
    });

    test("a rejection naming five-hour still waits for a full weekly window", () => {
        const r = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1792156200, unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1792156200 }, seven_day: { utilization: 1, resetsAt: 1792526400 } } }, at)!;
        expect(r.limits.resetsAt).toBe(1792526400_000);
        expect(meterOf(r.limits, 1792156200_000 + 1)!.reached).toBe(true);
        expect(meterOf(r.limits, 1792526400_000 + 1)!.reached).toBe(false);
    });

    test("a rejection's known five-hour reset cannot promise when an unknown weekly blocker lifts", () => {
        const r = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1792156200, unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1792156200 }, seven_day: { utilization: 1 } } }, at)!;
        expect(r.limits.reached).toBe(true);
        expect(r.limits.resetsAt).toBeUndefined();
        expect(r.limits.windows[0]!.resetsAt).toBe(1792156200_000);
        expect(r.limits.windows[1]!.resetsAt).toBeUndefined();
    });

    test("a partial allowed report does not clear another full window with an unknown reset", () => {
        const prev = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day", unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1792156200 }, seven_day: { utilization: 1 } } }, at)!.limits;
        const next = parseClaudeRateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1792160400 }, at + 1)!;
        const merged = mergeLimits(prev, next.limits, next.partial);
        expect(merged.reached).toBe(true);
        expect(merged.resetsAt).toBeUndefined();
        expect(merged.windows[0]!.resetsAt).toBe(1792160400_000);
    });

    test("a sparse rejection keeps the same window's unexpired reset", () => {
        const reset = at + 3_600_000;
        const detailed = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: reset / 1000 }, at)!.limits;
        const sparse = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour" }, at + 1)!;
        const merged = mergeLimits(detailed, sparse.limits, sparse.partial);
        expect(merged.windows[0]!.resetsAt).toBe(reset);
        expect(merged.resetsAt).toBe(reset);
        expect(meterOf(merged, at + 1)!.resets).toBe(resetLabel(reset, at + 1, true));

        const weekly = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day" }, at + 2)!;
        const blocked = mergeLimits(merged, weekly.limits, weekly.partial);
        expect(blocked.windows[0]!.resetsAt).toBe(reset);
        expect(blocked.windows[1]!.resetsAt).toBeUndefined();
        expect(blocked.resetsAt).toBeUndefined();
        expect(meterOf(blocked, at + 2)!.resets).toBeUndefined();
    });

    test("a sparse rejection does not carry a reset into the next window", () => {
        const reset = at + 3_600_000;
        const detailed = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: reset / 1000 }, at)!.limits;
        const sparse = parseClaudeRateLimit({ status: "rejected", rateLimitType: "five_hour" }, reset)!;
        const merged = mergeLimits(detailed, sparse.limits, sparse.partial);
        expect(merged.reached).toBe(true);
        expect(merged.windows[0]!.resetsAt).toBeUndefined();
        expect(merged.resetsAt).toBeUndefined();
    });

    test("99.6% used is 99%, not a reached limit", () => {
        const r = parseClaudeRateLimit({ status: "allowed_warning", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 0.996, resetsAt: 1792156200 } } }, at)!;
        expect(r.limits.windows[0]).toMatchObject({ usedPercent: 99, reached: false });
        expect(meterOf(r.limits, at)!.reached).toBe(false);
        expect(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 99.7 } } }, { at })!.limits.windows[0]).toMatchObject({ usedPercent: 99, reached: undefined });
    });

    test("rejected on extra usage (#434): reached, and turns go on using credits", () => {
        const r = parseClaudeRateLimit(fixture("claude-overage.json"), at)!;
        expect(r.limits.reached).toBe(true);
        expect(r.limits.credits).toBe(true);
        expect(r.limits.windows.find((w) => w.id === "five_hour")).toMatchObject({ usedPercent: 100, reached: true });
        expect(meterOf(r.limits, at)).toMatchObject({ reached: true, usingCredits: true });
    });

    test("extra usage is read only from isUsingOverage and overageStatus", () => {
        const credits = (info: object) => parseClaudeRateLimit(info, at)?.limits.credits;
        expect(credits(fixture("claude-rejected.json"))).toBe(false);
        expect(credits(fixture("claude-normal.json"))).toBe(false);
        expect(credits(fixture("claude-missing.json"))).toBeUndefined();
        // Available, not needed yet: the meter says nothing of it.
        const allowed = parseClaudeRateLimit({ status: "allowed", overageStatus: "allowed", unifiedWindows: { five_hour: { utilization: 0.3 } } }, at)!.limits;
        expect(allowed.credits).toBe(true);
        expect(meterOf(allowed, at)!.usingCredits).toBe(false);
        // A refusal's record: rejected and not on extra usage, whatever its overage status.
        expect(credits({ status: "rejected", overageStatus: "allowed", isUsingOverage: false })).toBe(false);
        expect(credits({ status: "rejected", isUsingOverage: "yes" })).toBeUndefined();
    });

    test("keeps nothing else, and its strings are bounded and redacted", () => {
        const key = "sk-ant-api03-" + "x".repeat(40);
        const r = parseClaudeRateLimit({ status: "allowed", email: "me@example.com", organizationUuid: "org-1", unifiedWindows: { [`some_${key}_${"y".repeat(80)}`]: { utilization: 0.1 } } }, at)!;
        const json = JSON.stringify(r);
        expect(json).not.toContain("me@example.com");
        expect(json).not.toContain("org-1");
        expect(json).not.toContain(key);
        expect(r.limits.windows[0]!.label.length).toBeLessThanOrEqual(40);
    });
});

describe("Codex's account/rateLimits", () => {
    const at = 1_792_150_000_000;

    test("read (normal, as captured from 0.163.0): the weekly window", () => {
        const r = parseCodexRateLimits(fixture("codex-read.json"), { at })!;
        expect(r).toEqual({ limits: { provider: "codex", accountId: "default", windows: [{ id: "codex:primary", label: "Weekly", usedPercent: 14, resetsAt: 1792652703_000, reached: undefined }], reached: false, resetsAt: undefined, credits: false, at }, partial: false });
    });

    test("read at the limit: reached, resetting when its window does", () => {
        const r = parseCodexRateLimits(fixture("codex-read-reached.json"), { at })!;
        expect(r.limits.reached).toBe(true);
        expect(r.limits.resetsAt).toBe(1792652703_000);
    });

    test("updated (normal): both windows; reached unknown, as it's sparse", () => {
        const r = parseCodexRateLimits(fixture("codex-update-normal.json"), { update: true, at })!;
        expect(r.partial).toBe(true);
        expect(r.limits.reached).toBeUndefined();
        expect(r.limits.windows.map(windowShape)).toEqual([
            ["5-hour", 62, 1792160400_000],
            ["Weekly", 30, 1792652703_000],
        ]);
    });

    test("updated (reached): the full window's reset", () => {
        const r = parseCodexRateLimits(fixture("codex-update-reached.json"), { update: true, at })!;
        expect(r.limits.reached).toBe(true);
        expect(r.limits.resetsAt).toBe(1792160400_000);
        expect(r.limits.windows[0]!.reached).toBe(true);
    });

    test("both read and update leave the overall reset unknown if any full window has no time", () => {
        for (const update of [false, true]) {
            const r = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 100, resetsAt: 1792160400 }, secondary: { usedPercent: 100 } } }, { at, update })!;
            expect(r.limits.reached).toBe(true);
            expect(r.limits.resetsAt).toBeUndefined();
            expect(r.limits.windows[0]!.resetsAt).toBe(1792160400_000);
            expect(r.limits.windows[1]!.resetsAt).toBeUndefined();
        }
    });

    test("sparse merges keep an unknown blocking reset until that window is resolved", () => {
        const known = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 100, resetsAt: 1792160400 } } }, { at })!.limits;
        const unknown = parseCodexRateLimits({ rateLimits: { secondary: { usedPercent: 100 } } }, { update: true, at: at + 1 })!.limits;
        const mixed = mergeLimits(known, unknown, true);
        expect(mixed.reached).toBe(true);
        expect(mixed.resetsAt).toBeUndefined();
        expect(mixed.windows[0]!.resetsAt).toBe(1792160400_000);

        const repeatKnown = { ...known, at: at + 2 };
        expect(mergeLimits(mixed, repeatKnown, true).resetsAt).toBeUndefined();
        const afterReset = mergeLimits(mixed, { provider: "codex", windows: [], at: 1792160400_001 }, true);
        expect(afterReset.reached).toBe(true);
        expect(afterReset.resetsAt).toBeUndefined();

        const resolved = parseCodexRateLimits({ rateLimits: { secondary: { usedPercent: 100, resetsAt: 1792652703 } } }, { update: true, at: at + 3 })!.limits;
        expect(mergeLimits(mixed, resolved, true).resetsAt).toBe(1792652703_000);
        const cleared = parseCodexRateLimits({ rateLimits: { secondary: { usedPercent: 30 } } }, { update: true, at: at + 4 })!.limits;
        expect(mergeLimits(mixed, cleared, true).resetsAt).toBe(1792160400_000);
        const allClear = mergeLimits(afterReset, { ...cleared, at: 1792160400_002 }, true);
        expect(allClear.reached).toBe(false);
        expect(allClear.resetsAt).toBeUndefined();
    });

    test("updated with nothing in it: no windows, and earlier ones still stand", () => {
        const empty = parseCodexRateLimits(fixture("codex-update-missing.json"), { update: true, at: at + 1 })!;
        expect(empty.limits.windows).toEqual([]);
        const read = parseCodexRateLimits(fixture("codex-read.json"), { at })!.limits;
        const merged = mergeLimits(read, empty.limits, empty.partial);
        // Each with when it was reported.
        expect(merged.windows).toEqual(read.windows.map((w) => ({ ...w, at: read.at })));
        expect(merged.reached).toBe(false);
        expect(merged.at).toBe(at + 1);
        expect(parseCodexRateLimits({}, { at })).toBeUndefined();
        expect(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 5 } } }, { at })!.limits.windows).toEqual([{ id: "codex:primary", label: "Primary", usedPercent: 5, resetsAt: undefined, reached: undefined }]);
    });

    test("a full report replaces what was known; a reached limit lifts when a read says so", () => {
        const reached = parseCodexRateLimits(fixture("codex-update-reached.json"), { update: true, at })!;
        const read = parseCodexRateLimits(fixture("codex-read.json"), { at: at + 1 })!;
        expect(mergeLimits(reached.limits, read.limits, read.partial, true)).toEqual(read.limits);
    });

    test("a sparse update after the reset: no longer reached, though Codex's reached type is null", () => {
        const before = parseCodexRateLimits(fixture("codex-update-reached.json"), { update: true, at })!.limits;
        const after = parseCodexRateLimits({ rateLimits: { limitId: "codex", primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1792178400 }, rateLimitReachedType: null } }, { update: true, at: 1792160400_000 + 1 })!;
        const m = mergeLimits(before, after.limits, true);
        expect(m.reached).toBe(false);
        expect(m.resetsAt).toBeUndefined();
    });

    test("a sparse update naming one full window keeps the later reset of another", () => {
        const weekly = { id: "codex:secondary", label: "Weekly", usedPercent: 100, resetsAt: at + 4 * 86_400_000, reached: true };
        const prev: PlanLimits = { provider: "codex", windows: [{ id: "codex:primary", label: "5-hour", usedPercent: 40, resetsAt: at + 3_600_000 }, weekly], reached: true, resetsAt: weekly.resetsAt, at };
        const next = parseCodexRateLimits({ rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.round((at + 2 * 3_600_000) / 1000) }, rateLimitReachedType: "rate_limit_reached" } }, { update: true, at: at + 1 })!;
        const m = mergeLimits(prev, next.limits, true);
        expect(m.reached).toBe(true);
        expect(m.resetsAt).toBe(weekly.resetsAt);
    });

    test("a fresh rejection's later reset isn't lost to an earlier full window's", () => {
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: at + 3_600_000, reached: true }], reached: true, resetsAt: at + 3_600_000, at };
        const next = parseClaudeRateLimit({ status: "rejected", resetsAt: Math.round((at + 2 * 3_600_000) / 1000) }, at + 1)!;
        expect(next.partial).toBe(true);
        expect(mergeLimits(prev, next.limits, true).resetsAt).toBe(at + 2 * 3_600_000);
    });

    test("reached with no window to show for it stands until its reset", () => {
        const prev: PlanLimits = { provider: "codex", windows: [], reached: true, resetsAt: at + 3_600_000, at };
        const update = { provider: "codex", windows: [], at: at + 1 } as PlanLimits;
        expect(mergeLimits(prev, update, true).reached).toBe(true);
        expect(mergeLimits(prev, { ...update, at: at + 3_600_001 }, true).reached).toBe(false);
    });

    test("keeps no account details", () => {
        const r = parseCodexRateLimits({ ...fixture("codex-read.json"), accountId: "acct-123", rateLimits: { ...fixture("codex-read.json").rateLimits, planType: "pro", credits: { hasCredits: true, unlimited: false, balance: "42" } } }, { at })!;
        expect(JSON.stringify(r)).not.toMatch(/acct-123|"pro"|balance/);
    });

    test("Codex reports the account balance separately from whether turns go on (#434)", () => {
        for (const [name, update] of [["codex-read-credits.json", false], ["codex-update-credits.json", true]] as const) {
            const r = parseCodexRateLimits(fixture(name), { at, update })!;
            expect(r.limits).toMatchObject({ reached: true, credits: true, resetsAt: 1792160400_000 });
            expect(meterOf(r.limits, at)).toMatchObject({ reached: true, usingCredits: true });
            expect(r.limits.creditBalance).toEqual({ amount: "917", at });
            expect(limitLines(r.limits, at)).toContain("917 credits remaining");
            expect(JSON.stringify(r)).not.toMatch(/hasCredits|unlimited/);
        }
    });

    test("only reported account credits count, independently of the subscription or a spending cap", () => {
        const read = (balance: unknown, unlimited = false, limitId = "codex") =>
            parseCodexRateLimits({ rateLimits: { limitId, spendControlReached: true, credits: { balance, unlimited, hasCredits: true } } }, { at })!.limits;
        expect(read("15.2500")).toMatchObject({ creditBalance: { amount: "15.25", at }, credits: false, reached: false });
        expect(limitLines(read("0.00"), at)).toEqual(["0 credits remaining"]);
        expect(limitLines(read("0.0001"), at)).toEqual(["<0.01 credits remaining"]);
        expect(limitLines(read("1"), at)).toEqual(["1 credit remaining"]);
        expect(limitLines(read(null, true), at)).toEqual(["Unlimited credits"]);
        expect(read("5", false, "spark").creditBalance).toBeUndefined();
        for (const v of [null, undefined, "", "NaN", "private", "1e9", "9".repeat(100), {}]) expect(read(v).creditBalance).toBeUndefined();
    });

    test("credits as Codex's own TUI decides: hasCredits or unlimited, unless a workspace cap or spend control stopped it", () => {
        const credits = (extra: object, update = false) => parseCodexRateLimits({ rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300 }, rateLimitReachedType: "rate_limit_reached", ...extra } }, { at, update })!.limits.credits;
        expect(credits({ credits: { hasCredits: false, unlimited: true, balance: null } })).toBe(true);
        expect(credits({ credits: { hasCredits: true, unlimited: false, balance: "0" } })).toBe(true);
        expect(credits({ credits: { hasCredits: false, unlimited: false, balance: null } })).toBe(false);
        expect(credits({ credits: { hasCredits: "true" } })).toBe(false);
        expect(credits({ credits: { hasCredits: true, unlimited: false }, spendControlReached: true })).toBe(false);
        for (const t of ["workspace_owner_credits_depleted", "workspace_member_credits_depleted", "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached"]) {
            expect(credits({ credits: { hasCredits: true, unlimited: true }, rateLimitReachedType: t })).toBe(false);
        }
        // A read without credits has none; an update without them didn't say.
        expect(parseCodexRateLimits(fixture("codex-read-reached.json"), { at })!.limits.credits).toBe(false);
        expect(credits({ credits: null })).toBe(false);
        expect(credits({ credits: null }, true)).toBeUndefined();
        expect(credits({ credits: null, spendControlReached: true }, true)).toBe(false);
    });

    test("a model's own limit with no credits stops there, whatever Codex's own limit has", () => {
        const snapshot = (limitId: string, used: number, hasCredits: boolean) => ({ limitId, limitName: limitId === "codex" ? null : "Spark", primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 1792160400 }, credits: { hasCredits, unlimited: false, balance: "5" } });
        const read = parseCodexRateLimits({ rateLimits: snapshot("codex", 30, true), rateLimitsByLimitId: { codex: snapshot("codex", 30, true), spark: snapshot("spark", 100, false) } }, { at })!.limits;
        expect(read.credits).toBe(true);
        expect(read.windows.find((w) => w.id === "spark:primary")).toMatchObject({ reached: true, credits: false });
        expect(read.windows.find((w) => w.id === "codex:primary")?.credits).toBeUndefined();
        expect(meterOf(read, at)).toMatchObject({ reached: true, usingCredits: false });
        // A sparse update about that limit doesn't forget it has none.
        const update = parseCodexRateLimits({ rateLimits: { ...snapshot("spark", 100, false), credits: null } }, { at: at + 1, update: true })!;
        const merged = mergeLimits(read, update.limits, update.partial);
        expect(merged.windows.find((w) => w.id === "spark:primary")?.credits).toBe(false);
        expect(meterOf(merged, at + 1)!.usingCredits).toBe(false);
    });

    test("merging: an update silent on credits keeps them; a read or a hard stop says otherwise", () => {
        const read = parseCodexRateLimits(fixture("codex-read-credits.json"), { at })!.limits;
        const update = parseCodexRateLimits(fixture("codex-update-reached.json"), { update: true, at: at + 1 })!;
        expect(update.limits.credits).toBeUndefined();
        const kept = mergeLimits(read, update.limits, update.partial);
        expect(kept).toMatchObject({ reached: true, credits: true, creditBalance: { amount: "917", at } });
        expect(mergeLimits(kept, { ...update.limits, accountId: "work" }, true).creditBalance).toBeUndefined();
        expect(mergeLimits(kept, parseCodexRateLimits(fixture("codex-read.json"), { at: at + 3 })!.limits, false).creditBalance).toBeUndefined();
        expect(meterOf(kept, at + 1)!.usingCredits).toBe(true);
        // The turn then stops on the limit anyway (the credits ran out): the backend reports a hard stop.
        const stopped = mergeLimits(kept, { provider: "codex", accountId: "default", windows: [], reached: true, credits: false, at: at + 2 }, true);
        expect(stopped.creditBalance).toBeUndefined();
        expect(stopped).toMatchObject({ reached: true, credits: false });
        expect(meterOf(stopped, at + 2)!.usingCredits).toBe(false);
        // A full read replaces it all.
        expect(mergeLimits(kept, parseCodexRateLimits(fixture("codex-read-reached.json"), { at: at + 3 })!.limits, false).credits).toBe(false);
        // Another account's report carries nothing over.
        expect(mergeLimits(kept, { ...update.limits, accountId: "work" }, true).credits).toBeUndefined();
        // Past the reset, no longer reached: nothing to say about credits on the meter.
        expect(meterOf(kept, 1792652703_000 + 1)!.usingCredits).toBe(false);
    });

    function windowShape(w: PlanLimits["windows"][number]) {
        return [w.label, w.usedPercent, w.resetsAt];
    }
});

describe("Claude Code 2.1.322: windows by model, and /usage", () => {
    const at = 1795100000_000;
    const opus = () => parseClaudeRateLimit(fixture("claude-2.1.322-opus.json"), at)!;
    const fable = () => parseClaudeRateLimit(fixture("claude-2.1.322-fable.json"), at + 60_000)!;

    test("each window's own status: allowed isn't reached, rejected is, whatever its share", () => {
        expect(fable().limits.windows.map((w) => [w.id, w.label, w.usedPercent, w.reached])).toEqual([["seven_day", "Weekly", 14, false], ["seven_day_overage_included", "Weekly Fable", 3, false]]);
        const info = fixture("claude-2.1.322-fable.json");
        info.unifiedWindows.seven_day_overage_included = { utilization: 0.97, resetsAt: 1795550400, status: "rejected" };
        info.unifiedWindows.seven_day = { utilization: 1, resetsAt: 1795550400, status: "allowed_warning" };
        const w = parseClaudeRateLimit(info, at)!.limits.windows;
        expect(w.find((x) => x.id === "seven_day_overage_included")!.reached).toBe(true);
        expect(w.find((x) => x.id === "seven_day")!.reached).toBe(false);
    });

    test("the Fable window stays after an Opus turn's report leaves it out, until its own reset", () => {
        const afterFable = mergeLimits(undefined, fable().limits, fable().partial);
        const next = parseClaudeRateLimit(fixture("claude-2.1.322-opus.json"), at + 120_000)!;
        expect(next.partial).toBe(false);
        const merged = mergeLimits(afterFable, next.limits, next.partial);
        expect(merged.windows.map((w) => w.label)).toEqual(["Weekly", "Weekly Fable"]);
        expect(merged.windows[1]!.usedPercent).toBe(3);
        expect(merged.reached).toBe(false);
        // Once its reset has passed, a report that leaves it out drops it.
        const later = parseClaudeRateLimit({ ...fixture("claude-2.1.322-opus.json"), resetsAt: 1796155200, unifiedWindows: { seven_day: { utilization: 0.01, resetsAt: 1796155200, status: "allowed" } } }, 1795550400_000 + 1)!;
        expect(mergeLimits(merged, later.limits, later.partial).windows.map((w) => w.label)).toEqual(["Weekly"]);
    });

    test("a Max plan's 5-hour window stays while a report about the week leaves it out", () => {
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 40, resetsAt: at + 3_600_000 }, { id: "seven_day", label: "Weekly", usedPercent: 10, resetsAt: at + 4 * 86_400_000 }], reached: false, at };
        const next = parseClaudeRateLimit(fixture("claude-2.1.322-opus.json"), at + 1)!;
        expect(mergeLimits(prev, next.limits, next.partial).windows.map((w) => [w.id, w.usedPercent])).toEqual([["five_hour", 40], ["seven_day", 14]]);
        // One with no reset known can't be kept "until it resets": it goes.
        const unknown = { ...prev, windows: [{ id: "five_hour", label: "5-hour", usedPercent: 40 }] };
        expect(mergeLimits(unknown, next.limits, next.partial).windows.map((w) => w.id)).toEqual(["seven_day"]);
        // A whole check of the account replaces what was known.
        expect(mergeLimits(prev, next.limits, false, true).windows.map((w) => w.id)).toEqual(["seven_day"]);
    });

    test("a window left out that's still reached keeps the plan reached until it resets", () => {
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: at + 3_600_000, reached: true }], reached: true, resetsAt: at + 3_600_000, at };
        const next = parseClaudeRateLimit(fixture("claude-2.1.322-opus.json"), at + 1)!;
        const m = mergeLimits(prev, next.limits, next.partial);
        expect(m.reached).toBe(true);
        expect(m.resetsAt).toBe(at + 3_600_000);
    });

    test("/usage: the window lines, read; nothing else", () => {
        const f = fixture("claude-usage-2.1.322-ultra.json");
        const l = parseClaudeUsage(f.result, f.at)!;
        expect(l.provider).toBe("claude-code");
        expect(l.reached).toBeUndefined();
        expect(l.windows).toEqual([
            { id: "seven_day", label: "Weekly", usedPercent: 15, resetsAt: Date.UTC(2026, 10, 24, 19, 59) },
            { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 4, resetsAt: Date.UTC(2026, 10, 24, 19, 59), scope: "fable" },
        ]);
        // Its ids are the rate_limit_event's, so a later turn's report updates the same windows.
        expect(mergeLimits(l, fable().limits, fable().partial).windows.map((w) => w.id)).toEqual(["seven_day", "seven_day_overage_included"]);
    });

    test("/usage: 2.1.325's resets, with \"at\"", () => {
        const f = fixture("claude-usage-2.1.325.json");
        const l = parseClaudeUsage(f.result, f.at)!;
        expect(l.windows).toEqual([
            { id: "seven_day", label: "Weekly", usedPercent: 92, resetsAt: Date.UTC(2026, 11, 1, 20) },
            { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 67, resetsAt: Date.UTC(2026, 11, 1, 20), scope: "fable" },
        ]);
        const now = Date.UTC(2026, 10, 20, 9, 0);
        expect(usageResetTime("Nov 24 at 1:30am (Asia/Kolkata)", now)).toBe(Date.UTC(2026, 10, 23, 20, 0));
        expect(usageResetTime("at 1:59pm (UTC)", now)).toBe(Date.UTC(2026, 10, 20, 13, 59));
        expect(usageResetTime("Nov 24 at at 8pm (UTC)", now)).toBeUndefined();
    });

    test("/usage: a session window, a full one, other zones and times without a date", () => {
        const now = Date.UTC(2026, 10, 20, 9, 0);
        const text = "Current session: 100% used · resets 1:59pm (UTC)\nCurrent week (all models): 56% used · resets Nov 24, 8pm (Europe/London)\nCurrent week (Opus): 2.5% used · resets Nov 24, 8pm (UTC)\nCurrent month (all models): 3% used · resets Dec 1, 12am (UTC)\n\nWhat's contributing to your usage?\n  100%  some tip: 5% used";
        const l = parseClaudeUsage(text, now)!;
        // Whether a window is at its limit isn't said: left unsaid (a full one is taken to be, planNow).
        expect(l.windows).toEqual([
            { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: Date.UTC(2026, 10, 20, 13, 59) },
            { id: "seven_day", label: "Weekly", usedPercent: 56, resetsAt: Date.UTC(2026, 10, 24, 20, 0) },
            { id: "seven_day_opus", label: "Weekly Opus", usedPercent: 3, resetsAt: Date.UTC(2026, 10, 24, 20, 0), scope: "opus" },
        ]);
        expect(meterOf(l, now)!.windows[0]!.reached).toBe(true);
        // Nor whether the plan is at its limit: that follows from its windows.
        expect(l.reached).toBeUndefined();
        expect(meterOf(l, now)!.reached).toBe(true);
        // A time alone that has passed today is tomorrow's; a date near the new year is the nearest one.
        expect(usageResetTime("8:30am (UTC)", now)).toBe(Date.UTC(2026, 10, 21, 8, 30));
        expect(usageResetTime("Jan 2, 9am (UTC)", Date.UTC(2026, 11, 30))).toBe(Date.UTC(2027, 0, 2, 9));
        expect(usageResetTime("Nov 24, 1:30am (Asia/Kolkata)", now)).toBe(Date.UTC(2026, 10, 23, 20, 0));
        expect(usageResetTime("Nov 24, 8pm (Not/AZone)", now)).toBeUndefined();
        expect(usageResetTime("next Tuesday", now)).toBeUndefined();
    });

    test("/usage: a line whose reset can't be placed within its window's length is left out", () => {
        const now = Date.UTC(2026, 10, 20, 9, 0);
        // No reset, or one it can't read: it would stand with no end.
        expect(parseClaudeUsage("Current week (all models): 15% used", now)).toBeUndefined();
        expect(parseClaudeUsage("Current week (all models): 15% used · resets soon-ish", now)).toBeUndefined();
        // A session's time alone more than five hours off (tomorrow's 8:30 at 9:00) isn't its reset.
        expect(parseClaudeUsage("Current session: 5% used · resets 8:30am (UTC)", now)).toBeUndefined();
        expect(parseClaudeUsage("Current session: 5% used · resets 1:30pm (UTC)", now)!.windows[0]!.resetsAt).toBe(Date.UTC(2026, 10, 20, 13, 30));
        // A week's date more than a week off, or past, isn't either.
        expect(parseClaudeUsage("Current week (all models): 15% used · resets Dec 10, 8pm (UTC)", now)).toBeUndefined();
        expect(parseClaudeUsage("Current week (all models): 15% used · resets Nov 18, 8pm (UTC)", now)).toBeUndefined();
        // The others on the page still count.
        expect(parseClaudeUsage("Current session: 5% used · resets 8:30am (UTC)\nCurrent week (all models): 15% used · resets Nov 24, 8pm (UTC)", now)!.windows.map((w) => w.id)).toEqual(["seven_day"]);
    });

    test("a window's own status: allowed isn't reached even at 100%; rejected is at 97%, on every surface", () => {
        const info = fixture("claude-2.1.322-opus.json");
        info.unifiedWindows.seven_day = { utilization: 1, resetsAt: 1795550400, status: "allowed" };
        const allowed = parseClaudeRateLimit(info, at)!.limits;
        expect(allowed.windows[0]!.reached).toBe(false);
        expect(meterOf(allowed, at)!.reached).toBe(false);
        // Not said (2.1.301 has no per-window status): a full window is reached.
        const unsaid = parseClaudeRateLimit({ unifiedWindows: { seven_day: { utilization: 1, resetsAt: 1795550400 } } }, at)!.limits;
        expect(unsaid.windows[0]!.reached).toBe(true);
        const rejected = parseClaudeRateLimit({ ...info, status: "rejected", unifiedWindows: { seven_day: { utilization: 0.97, resetsAt: 1795550400, status: "rejected" } } }, at)!.limits;
        const m = meterOf(rejected, at)!;
        expect(m.reached).toBe(true);
        expect(m.windows[0]).toMatchObject({ pct: 97, reached: true });
    });

    test("/usage, which doesn't say a window is reached, keeps an earlier rejection for the same period", () => {
        const rejectedAt = Date.UTC(2026, 10, 24, 20, 0);
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day", label: "Weekly", usedPercent: 97, resetsAt: rejectedAt, reached: true }], reached: true, resetsAt: rejectedAt, at };
        // /usage rounds to the minute: 7:59pm is the same period's reset.
        const same = parseClaudeUsage("Current week (all models): 97% used · resets Nov 24, 7:59pm (UTC)", at + 60_000)!;
        const m = mergeLimits(prev, same, false, { statusUnsaid: true });
        expect(m.windows[0]!.reached).toBe(true);
        expect(m.reached).toBe(true);
        // And the event's exact reset, not /usage's minute: the rail's watch on it doesn't fire a minute early.
        expect(m.windows[0]!.resetsAt).toBe(rejectedAt);
        // A later period's: no longer.
        const next = parseClaudeUsage("Current week (all models): 3% used · resets Dec 1, 8pm (UTC)", rejectedAt + 60_000)!;
        expect(mergeLimits(prev, next, false, { statusUnsaid: true }).windows[0]!.reached).toBeUndefined();
        // Said to be allowed at 100% (allowed_warning), then /usage at 100% for the same period: still allowed.
        const allowedFull: PlanLimits = { ...prev, windows: [{ ...prev.windows[0]!, usedPercent: 100, reached: false }], reached: false, resetsAt: undefined };
        const full = mergeLimits(allowedFull, parseClaudeUsage("Current week (all models): 100% used · resets Nov 24, 7:59pm (UTC)", at + 60_000)!, false, { statusUnsaid: true });
        expect(full.windows[0]!.reached).toBe(false);
        expect(meterOf(full, at + 120_000)!.reached).toBe(false);
        // A report that says it's allowed: not reached.
        const allowed = parseClaudeRateLimit({ ...fixture("claude-2.1.322-opus.json"), unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: rejectedAt / 1000, status: "allowed" } } }, at + 60_000)!;
        expect(mergeLimits(prev, allowed.limits, allowed.partial).windows[0]!.reached).toBe(false);
    });

    test("a stop with its own reset and no window, then /usage: still reached, and still lifting then", () => {
        const lifts = at + 3 * 3_600_000;
        const stop = parseClaudeRateLimit({ status: "rejected", resetsAt: lifts / 1000 }, at)!;
        const prev = mergeLimits(undefined, stop.limits, stop.partial);
        const usage = parseClaudeUsage("Current week (all models): 30% used · resets Nov 24, 8pm (UTC)", at + 60_000)!;
        const m = mergeLimits(prev, usage, false, { statusUnsaid: true });
        expect(m.reached).toBe(true);
        expect(m.resetsAt).toBe(lifts);
        expect(meterOf(m, lifts + 1)!.reached).toBe(false);
    });

    test("a model's limit (Fable's) reached: the turn's stop keeps its reset; the meter shows the window, not the plan", () => {
        const fableReset = 1795550400_000;
        const info = { status: "rejected", resetsAt: fableReset / 1000, rateLimitType: "seven_day_overage_included", overageStatus: "rejected", isUsingOverage: false, unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: fableReset / 1000, status: "allowed" }, seven_day_overage_included: { utilization: 1, resetsAt: fableReset / 1000, status: "rejected" } } };
        const r = parseClaudeRateLimit(info, at)!.limits;
        // As on main: the turn was stopped, so the report says so, with when it lifts (the error, the resume).
        expect(r).toMatchObject({ reached: true, resetsAt: fableReset, credits: false });
        expect(limitStopOf(r, r.resetsAt)).toEqual({ resetsAt: fableReset, window: "Weekly Fable" });
        expect(r.windows.find((w) => w.id === "seven_day_overage_included")).toMatchObject({ scope: "fable", reached: true });
        // The meter: that stop is the Fable window's (the same period), so the plan isn't at its limit.
        const m = meterOf(r, at)!;
        expect(m.reached).toBe(false);
        expect(m.partly.map((w) => [w.label, w.credits])).toEqual([["Weekly Fable", false]]);
        expect(m.top?.label).toBe("Weekly");
        // A session on Fable runs into it (by the model the CLI served); one served Opus doesn't; an alias not yet
        // served may.
        expect(limitFor(m, { id: "fable", resolved: "claude-fable-1" })).toMatchObject({ window: { scope: "fable" }, credits: false });
        expect(limitFor(m, { id: "default", resolved: "claude-opus-5-5" })).toBeUndefined();
        expect(limitFor(m, { id: "default" })).toMatchObject({ window: { scope: "fable" } });
        expect(covers("fable", { id: "opus" })).toBe(false);
        // The terminal: no plan stop line; the window says it.
        const lines = limitLines(r, at);
        expect(lines.some((l) => l.startsWith("Limit reached"))).toBe(false);
        expect(lines.find((l) => l.startsWith("Weekly Fable"))).toMatch(/^Weekly Fable 100% reached · resets /);
        // A plan-wide rejection after it: the plan is reached.
        const week = parseClaudeRateLimit({ ...info, rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 1, resetsAt: fableReset / 1000, status: "rejected" } } }, at + 1)!;
        expect(meterOf(mergeLimits(r, week.limits, week.partial), at + 2)!.reached).toBe(true);
    });

    test("the windows decide, per model: a model's window for the models it covers, the plan's for all", () => {
        const week = at + 3 * 86_400_000;
        const day = new Date(week).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
        const fable = { id: "fable", resolved: "claude-fable-1" }, opus = { id: "opus", resolved: "claude-opus-5" };
        const reject = (type: string, windows: object) => parseClaudeRateLimit({ status: "rejected", rateLimitType: type, resetsAt: week / 1000, unifiedWindows: windows }, at)!;
        // Fable full, the week at 40%: Fable's turns stop ("Fable limit"), Opus's don't; the plan isn't at its limit.
        const f = reject("seven_day_overage_included", { seven_day: { utilization: 0.4, resetsAt: week / 1000, status: "allowed" }, seven_day_overage_included: { utilization: 1, resetsAt: week / 1000, status: "rejected" } }).limits;
        let m = meterOf(f, at)!;
        expect(m.reached).toBe(false);
        expect(limitName(limitFor(m, fable)!.window!)).toBe("Fable");
        expect(limitFor(m, opus)).toBeUndefined();
        // The week full: every model's ("Weekly limit"); the plan is.
        const w = reject("seven_day", { seven_day: { utilization: 1, resetsAt: week / 1000, status: "rejected" } }).limits;
        m = meterOf(w, at)!;
        expect(m.reached).toBe(true);
        expect([limitName(limitFor(m, fable)!.window!), limitName(limitFor(m, opus)!.window!)]).toEqual(["Weekly", "Weekly"]);
        // A bare rejection, no window reached: every model's, lifting at its own reset.
        const bare = mergeLimits(undefined, parseClaudeRateLimit({ status: "rejected", resetsAt: week / 1000 }, at)!.limits, true);
        m = meterOf(bare, at)!;
        expect(m.reached).toBe(true);
        expect(limitFor(m, opus)).toMatchObject({ resets: resetLabel(week, at, true) });
        expect(limitFor(m, fable)).toBeDefined();
        // A bare stop (a turn's own, no event) while Fable is full: the windows decide: Fable blocked, Opus not (an
        // Opus session's own turn error still shows its stop).
        const usage = parseClaudeUsage(`Current week (all models): 40% used · resets ${day}, 8pm (UTC)\nCurrent week (Fable): 100% used · resets ${day}, 8pm (UTC)`, at)!;
        const stopped = mergeLimits(usage, { ...limitStopReport("claude-code", "default"), at: at + 1 }, true);
        m = meterOf(stopped, at + 2)!;
        expect(m.reached).toBe(false);
        expect(limitFor(m, fable)).toBeDefined();
        expect(limitFor(m, opus)).toBeUndefined();
        // The terminal: a windowless stop has its own line.
        expect(limitLines(bare, at)[0]).toMatch(/^Limit reached · resets /);
    });

    test("credits by the window that says: a Fable rejection without extra usage stays a hard stop for Fable", () => {
        const week = at + 3 * 86_400_000;
        const fableNo = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: week / 1000, overageStatus: "rejected", isUsingOverage: false, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: week / 1000, status: "rejected" } } }, at)!;
        expect(fableNo.limits.windows[0]).toMatchObject({ scope: "fable", credits: false });
        // Then the week reached on Opus, carried by extra usage.
        const opusOn = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day", resetsAt: week / 1000, overageStatus: "allowed", isUsingOverage: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: week / 1000, status: "rejected" } } }, at + 1)!;
        const m = meterOf(mergeLimits(fableNo.limits, opusOn.limits, opusOn.partial), at + 2)!;
        expect(limitFor(m, { id: "opus" })).toMatchObject({ credits: true });
        // Fable's own hard stop wins over the plan's credits.
        expect(limitFor(m, { id: "fable" })).toMatchObject({ credits: false });
    });

    test("an alias served by mode (opusplan) may be under Opus's or Sonnet's limit, served as either; not Fable's", () => {
        expect(covers("opus", { id: "opusplan" })).toBeUndefined();
        expect(covers("sonnet", { id: "opusplan" })).toBeUndefined();
        expect(covers("fable", { id: "opusplan" })).toBe(false);
        // Whatever it was served as last: the next turn may be in the other mode.
        expect(covers("opus", { id: "opusplan", resolved: "claude-sonnet-5" })).toBeUndefined();
    });

    test("/usage doesn't undo a window said to be at its limit with no reset known", () => {
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 97, reached: true, scope: "fable" }], reached: true, at };
        const usage = parseClaudeUsage("Current week (Fable): 97% used · resets Nov 24, 8pm (UTC)", at + 60_000)!;
        expect(mergeLimits(prev, usage, false, { statusUnsaid: true }).windows[0]!.reached).toBe(true);
        // A report that says it's allowed does.
        const allowed = parseClaudeRateLimit({ status: "allowed", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day_overage_included: { utilization: 0.97, status: "allowed" } } }, at + 120_000)!;
        expect(mergeLimits(prev, allowed.limits, allowed.partial).windows[0]!.reached).toBe(false);
    });

    test("a window said to be at its limit with no reset known stays while reports leave it out", () => {
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt: at + 86_400_000 }, { id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 97, reached: true, scope: "fable" }], reached: true, at };
        const opus = parseClaudeRateLimit({ status: "allowed", rateLimitType: "seven_day", unifiedWindows: { seven_day: { utilization: 0.41, resetsAt: (at + 86_400_000) / 1000, status: "allowed" } } }, at + 1)!;
        expect(mergeLimits(prev, opus.limits, opus.partial).windows.find((w) => w.scope === "fable")?.reached).toBe(true);
        const usage = parseClaudeUsage(`Current week (all models): 41% used · resets ${new Date(at + 86_400_000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, 8pm (UTC)`, at + 2)!;
        expect(mergeLimits(prev, usage, false, { statusUnsaid: true }).windows.find((w) => w.scope === "fable")?.reached).toBe(true);
    });

    test("/usage keeps a bare stop's own reset, not a model window's earlier one", () => {
        const mon = at + 86_400_000, tue = at + 2 * 86_400_000;
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable", resetsAt: mon }], reached: true, resetsAt: tue, at };
        const usage: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, scope: "fable", resetsAt: mon }], at: at + 1 };
        expect(mergeLimits(prev, usage, false, { statusUnsaid: true }).resetsAt).toBe(tue);
    });

    test("a Fable rejection's credits stay on Fable's window: the week on extra usage stays on credits", () => {
        const week = at + 3 * 86_400_000;
        const weekly = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day", resetsAt: week / 1000, overageStatus: "allowed", isUsingOverage: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: week / 1000, status: "rejected" } } }, at)!;
        const fable = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: week / 1000, overageStatus: "allowed", isUsingOverage: false, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: week / 1000, status: "rejected" } } }, at + 1)!;
        const l = mergeLimits(weekly.limits, fable.limits, fable.partial);
        const m = meterOf(l, at + 2)!;
        expect(m.usingCredits).toBe(true);
        expect(limitFor(m, { id: "opus" })).toMatchObject({ credits: true });
        expect(limitFor(m, { id: "fable" })).toMatchObject({ credits: false });
        // The turn's notice says the latest rejection's own verdict (Fable's: not on extra usage).
        expect(creditsNote(l)).toBe("");
        // /cost: on credits said on the window it's on.
        const credited = mergeLimits(weekly.limits, parseClaudeRateLimit({ ...fable.limits, status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: week / 1000, overageStatus: "allowed", isUsingOverage: true, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: week / 1000, status: "rejected" } } }, at + 1)!.limits, false);
        expect(limitLines(credited, at + 2).find((x) => x.startsWith("Weekly Fable"))).toMatch(/reached · using credits · resets /);
    });

    test("a window's credits don't carry into its next period, nor past its being allowed", () => {
        const mon = at + 86_400_000;
        const prev: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable", resetsAt: mon, credits: false }], reached: true, resetsAt: mon, at };
        const nextPeriod = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: (mon + 7 * 86_400_000) / 1000, unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: (mon + 7 * 86_400_000) / 1000, status: "rejected" } } }, mon + 1)!;
        expect(mergeLimits(prev, nextPeriod.limits, nextPeriod.partial).windows[0]!.credits).toBeUndefined();
        const allowed = parseClaudeRateLimit({ status: "allowed", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day_overage_included: { utilization: 0.99, resetsAt: mon / 1000, status: "allowed" } } }, at + 1)!;
        expect(mergeLimits(prev, allowed.limits, allowed.partial).windows[0]!.credits).toBeUndefined();
        // The same period, silent on credits: kept.
        const same = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: mon / 1000, status: "rejected" } } }, at + 1)!;
        expect(mergeLimits(prev, same.limits, same.partial).windows[0]!.credits).toBe(false);
    });

    test("credits: a model's own say, else the plan's", () => {
        const base: PlanLimits = { provider: "claude-code", windows: [{ id: "seven_day_overage_included", label: "Weekly Fable", usedPercent: 100, reached: true, scope: "fable", resetsAt: at + 3_600_000 }], reached: true, resetsAt: at + 3_600_000, credits: true, at };
        expect(limitFor(meterOf(base, at), { id: "fable" })?.credits).toBe(true);
        expect(limitFor(meterOf({ ...base, windows: [{ ...base.windows[0]!, credits: false }] }, at), { id: "fable" })?.credits).toBe(false);
    });

    test("Codex: a window below its limit isn't kept reached by an earlier report for the same period", () => {
        const resetsAt = Date.UTC(2026, 10, 20, 14, 0);
        const prev: PlanLimits = { provider: "codex", windows: [{ id: "codex:primary", label: "5-hour", usedPercent: 100, resetsAt, reached: true }], reached: true, resetsAt, at };
        const update = parseCodexRateLimits({ rateLimits: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: resetsAt / 1000 }, rateLimitReachedType: null } }, { update: true, at: at + 60_000 })!;
        const m = mergeLimits(prev, update.limits, update.partial);
        expect(m.windows[0]!.reached).toBeUndefined();
        expect(m.reached).toBe(false);
        expect(meterOf(m, at + 120_000)!.reached).toBe(false);
    });

    test("a window kept from an earlier report keeps that report's time: it can make the plan's figures stale", () => {
        const afterFable = mergeLimits(undefined, fable().limits, fable().partial);
        const later = parseClaudeRateLimit(fixture("claude-2.1.322-opus.json"), fable().limits.at + 20 * 60_000)!;
        const merged = mergeLimits(afterFable, later.limits, later.partial);
        expect(merged.windows.map((w) => w.at)).toEqual([undefined, fable().limits.at]);
        const now = later.limits.at + 60_000;
        expect(reportedOf(merged, now)).toBe(fable().limits.at);
        const m = meterOf(merged, now)!;
        expect(m.asOf).toBeDefined();
        expect(m.reportedAt).toBe(fable().limits.at);
        // Reported again: fresh.
        const again = mergeLimits(merged, fable().limits && { ...fable().limits, at: now }, false);
        expect(meterOf(again, now + 1)!.asOf).toBeUndefined();
    });

    test("/usage it can't read leaves the last report: undefined", () => {
        for (const text of [undefined, "", "You are currently using API usage", "Current week (all models): lots used", "x".repeat(30_000)]) expect(parseClaudeUsage(text, Date.now())).toBeUndefined();
    });
});

describe("Antigravity's /usage: a weekly and a 5-hour limit per model group", () => {
    // agy 1.5.20's `agy -p /usage --output-format json` and `agy models`, captured 2026-12-01.
    const answer = () => fixture("agy-usage-1.5.20.json");
    const listed = readFileSync(join(FIX, "agy-models-1.5.20.txt"), "utf-8").split("\n").flatMap((l) => {
        const m = /^([\w.-]+)\t(.+)$/.exec(l.trim());
        return m ? [{ id: m[1]!, name: m[2]! }] : [];
    });
    const at = Date.parse("2026-12-01T07:46:00Z");
    const parsed = (data = answer().command.data) => parseAgyUsage(data, listed, at)!;
    const gemini = listed.filter((m) => m.id.startsWith("gemini-")).map((m) => m.id);
    const claude = listed.filter((m) => m.id.startsWith("claude-")).map((m) => m.id);
    /** The answer with one group's 5-hour limit used up. */
    const spent = (group: number) => {
        const a = answer();
        const b = a.command.data.groups[group].buckets.find((x: { window: string }) => x.window === "5h");
        b.remaining_fraction = 0;
        return a.command.data;
    };

    test("each group's limits, as windows of the models it names: used share, reset, its own name", () => {
        const l = parsed();
        expect(l.provider).toBe("antigravity");
        expect(l.windows.map((w) => [w.id, w.label, w.usedPercent, w.reached, w.scope])).toEqual([
            ["gemini:5-hour", "Gemini 5-hour", 13, false, "Gemini"],
            ["gemini:weekly", "Gemini weekly", 3, false, "Gemini"],
            ["claude-and-gpt:5-hour", "Claude and GPT 5-hour", 10, false, "Claude and GPT"],
            ["claude-and-gpt:weekly", "Claude and GPT weekly", 5, false, "Claude and GPT"],
        ]);
        expect(l.windows[0]!.resetsAt).toBe(Date.parse("2026-12-01T11:49:36Z"));
        // Shown under its group's name, by its period.
        expect(l.windows.map((w) => windowRow(w))).toEqual([
            { group: "Gemini", label: "5-hour" }, { group: "Gemini", label: "Weekly" },
            { group: "Claude and GPT", label: "5-hour" }, { group: "Claude and GPT", label: "Weekly" },
        ]);
        expect(windowRow({ label: "Weekly Fable", scope: "fable" })).toEqual({ label: "Weekly Fable" });
        // By name without the effort ("Gemini 4 Neon (Medium)"), and the orchestrators by their own ("Orchestrator (Neon)").
        expect(l.windows[0]!.models!.sort()).toEqual(gemini.sort());
        expect(l.windows[0]!.models).toContain("gemini-pro-orchestrator");
        expect(l.windows[2]!.models!.sort()).toEqual(claude.sort());
    });

    test("the plan's figure is its fullest group limit; a group used up stops its own models only", () => {
        let m = meterOf(parsed(), at)!;
        expect(m.reached).toBe(false);
        expect(m.top?.label).toBe("Gemini 5-hour");
        expect(limitFor(m, { id: "gemini-4-neon-medium" })).toBeUndefined();
        expect(nearLimit(m, { id: "gemini-4-neon-medium" })).toBeUndefined();

        m = meterOf(parsed(spent(0)), at)!;
        expect(m.reached).toBe(false);
        expect(m.partly.map((w) => w.label)).toEqual(["Gemini 5-hour"]);
        const st = limitFor(m, { id: "gemini-pro-orchestrator-neon" })!;
        expect(limitName(st.window!)).toBe("Gemini");
        expect(st.resets).toBe(resetLabel(Date.parse("2026-12-01T11:49:36Z"), at, true));
        expect(limitFor(m, { id: "claude-opus-5-5-high" })).toBeUndefined();
        // The figure shown for the plan is the fullest limit that still lets turns run: none of a stopped group's.
        expect(m.top?.label).toBe("Claude and GPT 5-hour");
        const nearly = spent(0);
        nearly.groups[0].buckets.find((x: { window: string }) => x.window === "weekly").remaining_fraction = 0.05;
        expect(meterOf(parsed(nearly), at)!.top?.label).toBe("Claude and GPT 5-hour");
        // The running group's limits all reset since: no figure, not the stopped group's.
        const weekGone = answer().command.data;
        weekGone.groups[0].buckets.find((x: { window: string }) => x.window === "weekly").remaining_fraction = 0;
        expect(meterOf(parsed(weekGone), Date.parse("2026-12-08T05:02:00Z"))!.top).toBeUndefined();
        expect(nearLimit(m, { id: "gemini-4-carbon-low" })).toMatchObject({ reached: true, window: "Gemini 5-hour", scope: "Gemini" });

        // Both groups used up: no model is left, so the plan is at its limit, until the first group's lifts.
        const both = spent(0);
        both.groups[1].buckets[1].remaining_fraction = 0;
        m = meterOf(parsed(both), at)!;
        expect(m.reached).toBe(true);
        expect(m.usingCredits).toBe(false);
        expect(m.partly).toEqual([]);
        expect(m.resets).toBe(resetLabel(Date.parse("2026-12-01T10:01:47Z"), at, true));
        expect(limitName(limitFor(m, { id: "claude-sonnet-5-5-low" })!.window!)).toBe("Claude and GPT");
        expect(limitName(limitFor(m, { id: "gemini-4-neon-low" })!.window!)).toBe("Gemini");
        expect(m.top?.pct).toBe(100);
        // Claude Code's report that names only a model's window isn't a plan of groups: Opus still runs.
        const fableOnly = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day_overage_included", unifiedWindows: { seven_day_overage_included: { utilization: 1, resetsAt: at / 1000 + 86_400, status: "rejected" } } }, at)!.limits;
        expect(meterOf(fableOnly, at)!.reached).toBe(false);
    });

    test("a group's listed models decide: a model it doesn't name isn't under it; an alias may be", () => {
        const w = parsed().windows[0]!;
        expect(covers(w.scope!, { id: "gemini-pro-orchestrator" }, w.models)).toBe(true);
        expect(covers(w.scope!, { id: "claude-opus-5-5-low" }, w.models)).toBe(false);
        expect(covers(w.scope!, { id: "default" }, w.models)).toBeUndefined();
        // A model agy didn't list: not counted against a limit it may not be under.
        expect(covers(w.scope!, { id: "gemini-9-new" }, w.models)).toBe(false);
    });

    test("kept across a restart with its groups and their models", () => {
        const l = parsed(spent(0));
        const back = planLimitsOf(JSON.parse(JSON.stringify(l)))!;
        expect(back.windows).toEqual(l.windows);
        expect(limitName(limitFor(meterOf(back, at)!, { id: "gemini-4-neon-low" })!.window!)).toBe("Gemini");
    });

    test("what it can't read is nothing: no groups, no limits, another shape", () => {
        for (const data of [undefined, {}, { groups: [] }, { groups: [{ name: "Gemini Models", buckets: [{ window: "5h" }] }] }, { groups: "x" }]) expect(parseAgyUsage(data, listed, at)).toBeUndefined();
        // One group's limits unreadable: none, or the other's would stand for the whole plan.
        const half = spent(0);
        half.groups[1].buckets = [{ window: "5h" }];
        expect(parseAgyUsage(half, listed, at)).toBeUndefined();
        const oneBucket = answer().command.data;
        oneBucket.groups[1].buckets[0].remaining_fraction = "x";
        expect(parseAgyUsage(oneBucket, listed, at)).toBeUndefined();
        // A group whose models can't be matched still shows, and stops none.
        const l = parseAgyUsage(spent(0), [], at)!;
        expect(l.windows[0]!.models).toEqual([]);
        expect(limitFor(meterOf(l, at)!, { id: "gemini-4-neon-low" })).toBeUndefined();
    });

    test("agy's own answer only: one that isn't (a turn, tokens) isn't asked for again", async () => {
        const dir = tempDir("fake-agy-");
        const out = join(dir, "usage.json");
        const count = join(dir, "count");
        const agy = join(dir, "agy");
        writeFileSync(agy, `#!/bin/sh\nif [ "$1" = models ]; then cat "${join(FIX, "agy-models-1.5.20.txt")}"; exit 0; fi\necho x >> "${count}"\ncat "${out}"\n`);
        chmodSync(agy, 0o755);
        writeFileSync(out, JSON.stringify(answer()));
        const reasons: string[] = [];
        const l = await agyUsage(agy, undefined, undefined, (r) => reasons.push(r));
        expect(l?.windows.map((w) => w.label)).toEqual(["Gemini 5-hour", "Gemini weekly", "Claude and GPT 5-hour", "Claude and GPT weekly"]);
        // Sent to a model (a turn, tokens): not read, and never asked again while Cavvy runs.
        writeFileSync(out, JSON.stringify({ ...answer(), num_turns: 1, usage: { input_tokens: 9000, total_tokens: 9100 } }));
        expect(await agyUsage(agy, undefined, undefined, (r) => reasons.push(r))).toBeUndefined();
        writeFileSync(out, JSON.stringify(answer()));
        expect(await agyUsage(agy, undefined, undefined, (r) => reasons.push(r))).toBeUndefined();
        expect(readFileSync(count, "utf-8").trim().split("\n")).toHaveLength(2);
        expect(reasons.at(-1)).toMatch(/isn't asked again/);
        // A turn whose reply asks to sign in, or an answer that doesn't say it used no tokens: refused too.
        for (const bad of [{ ...answer(), num_turns: 1, response: "Please sign in to continue" }, { ...answer(), usage: undefined }, { ...answer(), usage: {} }, { ...answer(), usage: { input_tokens: "5", output_tokens: 0 } }, { ...answer(), usage: { input_tokens: 0, output_tokens: 0, total_tokens: "5" }, response: "Please sign in to continue" }]) {
            const other = join(dir, `agy-${reasons.length}`);
            writeFileSync(other, readFileSync(agy, "utf-8"));
            chmodSync(other, 0o755);
            writeFileSync(out, JSON.stringify(bad));
            expect(await agyUsage(other, undefined, undefined, (r) => reasons.push(r))).toBeUndefined();
            expect(reasons.at(-1)).toMatch(/isn't asked again/);
        }
        expect(readFileSync(count, "utf-8").trim().split("\n")).toHaveLength(7);
    });
});

describe("reset times in words", () => {
    const now = new Date(2026, 9, 16, 14, 0).getTime();

    test("the terminal sentence and exact meter agree across units and days", () => {
        const at = new Date(2026, 0, 2, 23, 55).getTime();
        for (const [minutes, phrase] of [[0.3, "1m"], [59.5, "1h"], [125, "2h 5m"], [1439.6, "1d"], [1500, "1d 1h"]] as const) {
            const reset = at + minutes * 60_000;
            expect(resetPhrase(reset, at)).toEndWith(`(in ${phrase})`);
            expect(resetLabel(reset, at, true)).toEndWith(`, in ${phrase}`);
        }
        expect(resetPhrase(at - 10, at)).toContain("may have reset already");
        expect(resetLabel(at - 10, at, true)).not.toContain("in ");
    });

    test("today: the time, and how long", () => {
        expect(untilText(now + 125 * 60_000, now)).toBe("2h 5m");
        expect(resetPhrase(now + 125 * 60_000, now)).toMatch(/^at \S.* \(in 2h 5m\)$/);
        expect(resetSentence(now + 125 * 60_000, "Codex", now)).toMatch(/^It resets (?:at|on) .* \(in 2h 5m\)\.$/);
    });

    test("another day: the day too", () => {
        expect(resetPhrase(now + 3 * 86_400_000, now)).toMatch(/^on .*\(in 3d\)$/);
    });

    test("the terminal's /cost lines", () => {
        const l = parseCodexRateLimits(fixture("codex-update-reached.json"), { update: true, at: now })!.limits;
        const lines = limitLines({ ...l, windows: l.windows.map((w, i) => ({ ...w, resetsAt: now + (i ? 3 * 86_400_000 : 125 * 60_000) })) }, now);
        expect(lines[0]).toMatch(/^5-hour 100% reached · resets (?:at|on) .* \(in 2h 5m\)$/);
        expect(lines[1]).toMatch(/^Weekly 41% · resets on .* \(in 3d\)$/);
        expect(limitLines({ provider: "claude-code", windows: [], reached: true, at: now }, now)).toEqual(["Limit reached"]);
        // On credits (#434): said first, the windows as before.
        const credits = parseCodexRateLimits(fixture("codex-update-credits.json"), { update: true, at: now })!.limits;
        const onCredits = limitLines({ ...credits, windows: credits.windows.map((w, i) => ({ ...w, resetsAt: now + (i ? 3 * 86_400_000 : 125 * 60_000) })) }, now);
        expect(onCredits[0]).toBe("Limit reached · using credits");
        expect(onCredits[1]).toMatch(/^5-hour 100% reached · resets (?:at|on) .* \(in 2h 5m\)$/);
        expect(limitLines({ provider: "claude-code", windows: [], reached: true, credits: true, at: now }, now)).toEqual(["Limit reached · using credits"]);
        // Having credits doesn't mean the account is using them.
        expect(limitLines({ ...credits, reached: false, windows: [] }, now)).toEqual(["917 credits remaining"]);
        // A window whose reset has passed since the report: reset, with no figure, never "resets".
        const passed = limitLines({ provider: "claude-code", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: now - 30 * 60_000, reached: true }, { id: "seven_day", label: "Weekly", usedPercent: 56, resetsAt: now + 3 * 86_400_000 }], reached: true, resetsAt: now - 30 * 60_000, at: now - 3 * 3_600_000 }, now);
        expect(passed[0]).toMatch(/^5-hour · reset at \S/);
        expect(passed[1]).toMatch(/^Weekly 56% · resets on .* \(in 3d\)$/);
        expect(passed.join("\n")).not.toContain("Limit reached");
    });

    test("no time: says so", () => {
        expect(resetSentence(undefined, "Claude Code", now)).toBe("Claude Code didn't say when it resets.");
    });
});

// ---------------------------------------------------------------------------

let cwd: string;
beforeEach(() => {
    const real = tempDir("limits-proj-");
    cwd = `${real}-link`;
    symlinkSync(real, cwd);
    rmSync(LOG, { force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    process.env.FAKE_LOG = LOG;
    registry.saveAgentConfig("claude-code", { path: claudeBin });
    registry.saveAgentConfig("codex", { path: codexBin });
    forgetClient("claude-code");
    forgetClient("codex");
});
// Each turn's live Codex app-server stops with its test: one left running is what a later file's
// codexPlan asks (liveCodexRpcs), with this test's fake settings.
afterEach(async () => {
    await (await import("../src/backends/codex-live")).shutdownCodexLive();
});

async function runTurn(provider: "claude-code" | "codex") {
    const events: AgentEvent[] = [];
    trust.trustForSession(cwd);
    const settings = {};
    let mode: import("../src/permissions/modes").PermissionMode = "bypassPermissions";
    const agent = new Agent({
        session: Session.create(cwd, { persist: false }),
        model: { provider, id: "default" },
        client: await clientFor(provider),
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        host: { drainQueued: () => [], emit: (e) => events.push(e), ui: {} },
    });
    const reason = await agent.run([{ type: "text", text: "hello" }], { signal: new AbortController().signal });
    const notices = events.flatMap((e) => (e.type === "notice" ? [`${e.level}: ${e.message}`] : []));
    const limits = events.flatMap((e) => (e.type === "limits" ? [e.limits] : []));
    return { reason, notices, limits, limitStop: agent.limitStop };
}

const received = () =>
    readFileSync(LOG, "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .flatMap((l) => (l.received ? [l.received] : []));

/** Two hours and five minutes from now (and a little, so the minutes round the same during the turn). */
const soon = () => Date.now() + 125 * 60_000 + 20_000;

describe("a turn that hits the plan's limit says when it resets", () => {
    test("Claude Code: a sparse named rejection retains the same window's reset in the turn error", async () => {
        const reset = Math.round(soon() / 1000);
        const known = join(bin, "claude-named-reset.json");
        const sparse = join(bin, "claude-named-sparse.json");
        writeFileSync(known, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: reset }));
        writeFileSync(sparse, JSON.stringify({ status: "rejected", rateLimitType: "five_hour" }));
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = known;
        process.env.FAKE_RATE_LIMIT_FOLLOWUP = sparse;
        for (const late of ["0", "1"]) {
            process.env.FAKE_RATE_LIMIT_LATE = late;
            const r = await runTurn("claude-code");
            expect(r.reason).toBe("error");
            // Its two window reports, and the hard stop (reached, no credits), wherever the error comes.
            expect(r.limits).toHaveLength(3);
            expect(r.limits.filter((l) => l.credits === false && !l.windows.length)).toHaveLength(1);
            expect(r.notices.find((n) => n.startsWith("error:"))).toContain(resetSentence(reset * 1000, "Claude Code"));
        }
    });

    test("Claude Code: a new blocker without a reset clears a previously known overall time", async () => {
        const short = Math.round(soon() / 1000);
        const known = join(bin, "claude-known-reset.json");
        const unknown = join(bin, "claude-unknown-weekly-reset.json");
        writeFileSync(known, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: short }));
        writeFileSync(unknown, JSON.stringify({ status: "rejected", rateLimitType: "seven_day" }));
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = known;
        process.env.FAKE_RATE_LIMIT_FOLLOWUP = unknown;
        for (const late of ["0", "1"]) {
            process.env.FAKE_RATE_LIMIT_LATE = late;
            const r = await runTurn("claude-code");
            expect(r.reason).toBe("error");
            expect(r.notices.find((n) => n.startsWith("error:"))).toContain("Claude Code didn't say when it resets.");
        }
    });

    test("Codex: mixed known and unknown blocking resets leave the turn's reset unknown", async () => {
        const p = join(bin, "codex-unknown-weekly-reset.json");
        writeFileSync(p, JSON.stringify({ rateLimits: { primary: { usedPercent: 100, resetsAt: Math.round(soon() / 1000) }, secondary: { usedPercent: 100 }, rateLimitReachedType: "rate_limit_reached" } }));
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_UPDATE = p;
        const r = await runTurn("codex");
        expect(r.reason).toBe("error");
        expect(r.notices.find((n) => n.startsWith("error:"))).toContain("Codex didn't say when it resets.");
    });

    test("Claude Code: a partial five-hour rejection keeps the full weekly window's later reset", async () => {
        const short = Math.round(soon() / 1000);
        const weekly = short + 3 * 86_400;
        const detailed = join(bin, "claude-both-reached.json");
        const partial = join(bin, "claude-five-hour-only.json");
        writeFileSync(detailed, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: short, unifiedWindows: { five_hour: { utilization: 1, resetsAt: short }, seven_day: { utilization: 1, resetsAt: weekly } } }));
        writeFileSync(partial, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: short }));
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = detailed;
        process.env.FAKE_RATE_LIMIT_FOLLOWUP = partial;
        for (const late of ["0", "1"]) {
            process.env.FAKE_RATE_LIMIT_LATE = late;
            const r = await runTurn("claude-code");
            expect(r.reason).toBe("error");
            // Its two window reports, and the hard stop (reached, no credits), wherever the error comes.
            expect(r.limits).toHaveLength(3);
            expect(r.limits.filter((l) => l.credits === false && !l.windows.length)).toHaveLength(1);
            expect(r.notices.find((n) => n.startsWith("error:"))).toContain(resetSentence(weekly * 1000, "Claude Code"));
        }
    });

    test("Claude Code: a sparse rejection preserves the detailed rejection's reset", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = shifted("claude-rejected.json", soon());
        process.env.FAKE_RATE_LIMIT_SPARSE = "1";
        for (const late of ["0", "1"]) {
            process.env.FAKE_RATE_LIMIT_LATE = late;
            const r = await runTurn("claude-code");
            expect(r.reason).toBe("error");
            // Its two window reports, and the hard stop (reached, no credits), wherever the error comes.
            expect(r.limits).toHaveLength(3);
            expect(r.limits.filter((l) => l.credits === false && !l.windows.length)).toHaveLength(1);
            expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/It resets (?:at|on) .*\(in 2h 5m\)/);
        }
    });

    test("Codex: a read answered after a newer update cannot overwrite it", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_RATE_LIMITS = join(FIX, "codex-update-normal.json");
        process.env.FAKE_RATE_LIMITS_DELAY = "1";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-reached.json", soon());
        const r = await runTurn("codex");
        expect(r.reason).toBe("error");
        expect(received().filter((m) => m.method === "account/rateLimits/read")).toHaveLength(1);
        // No stale event reaches the engine (only the update, then the hard stop); the local turn also keeps its reset.
        expect(r.limits).toHaveLength(2);
        expect(r.limits[0]!.windows[0]).toMatchObject({ usedPercent: 100, reached: true });
        expect(r.limits[1]).toMatchObject({ windows: [], reached: true, credits: false });
        expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/It resets (?:at|on) .*\(in 2h 5m\)/);
    });

    test("Claude Code: the time from its rate_limit_event (sent before the error)", async () => {
        const at = soon();
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = shifted("claude-rejected.json", at);
        const r = await runTurn("claude-code");
        expect(r.reason).toBe("error");
        const error = r.notices.find((n) => n.startsWith("error:"))!;
        expect(error).toContain(`Claude Code · Default: usage limit reached. It resets ${resetPhrase(Math.round(at / 1000) * 1000)}.`);
        expect(error).toContain("(in 2h 5m)");
        // The notice as the limit was reached says so too, and the meter hears of it.
        expect(r.notices.some((n) => /^warn: Claude Code · Default: 5-hour usage limit reached\. It resets (?:at|on) .*\(in 2h 5m\)\.$/.test(n))).toBe(true);
        expect(r.limits.at(-1)).toMatchObject({ provider: "claude-code", reached: true });
    });

    test("Claude Code: the time from an event that comes after the error", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = shifted("claude-rejected.json", soon());
        process.env.FAKE_RATE_LIMIT_LATE = "1";
        const r = await runTurn("claude-code");
        expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/It resets (?:at|on) .*\(in 2h 5m\)\. Choose another account/);
    });

    test("Claude Code: no time when it didn't report one", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = join(FIX, "claude-missing.json");
        const r = await runTurn("claude-code");
        const error = r.notices.find((n) => n.startsWith("error:"))!;
        expect(error).toContain("Claude Code didn't say when it resets.");
        expect(error).not.toMatch(/resets (?:at|on) /);

        delete process.env.FAKE_RATE_LIMIT;
        const none = await runTurn("claude-code");
        expect(none.notices.find((n) => n.startsWith("error:"))).toContain("Claude Code didn't say when it resets.");
        // A hard stop: whatever credits there were didn't carry the turn.
        expect(none.limits).toEqual([{ provider: "claude-code", accountId: "default", windows: [], reached: true, credits: false, at: expect.any(Number) }]);
    });

    test("Claude Code: a normal turn reports its windows to the meter, with no notice", async () => {
        process.env.FAKE_RATE_LIMIT = join(FIX, "claude-normal.json");
        const r = await runTurn("claude-code");
        expect(r.reason).toBe("done");
        expect(r.limits[0]!.windows.map((w) => [w.label, w.usedPercent])).toEqual([
            ["5-hour", 47],
            ["Weekly", 54],
        ]);
        expect(r.notices.filter((n) => /limit/.test(n))).toEqual([]);
    });

    test("Claude Code: close to a limit is a notice with its reset", async () => {
        process.env.FAKE_RATE_LIMIT = shifted("claude-warning.json", soon());
        const r = await runTurn("claude-code");
        expect(r.notices).toContainEqual(expect.stringMatching(/^info: Claude Code · Default: close to the 5-hour usage limit\. It resets (?:at|on) .*\(in 2h 5m\)\.$/));
    });

    test("Codex: the time from account/rateLimits/updated", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-reached.json", soon());
        const r = await runTurn("codex");
        expect(r.reason).toBe("error");
        const error = r.notices.find((n) => n.startsWith("error:"))!;
        expect(error).toMatch(/^error: Codex · Default: usage limit reached\. It resets (?:at|on) .*\(in 2h 5m\)\. Choose another account with \/account or the plan meter, then send again\.$/);
        expect(r.notices).toContainEqual(expect.stringMatching(/^warn: Codex · Default: usage limit reached \(rate limit reached\)\. It resets (?:at|on) .*\(in 2h 5m\)\.$/));
    });

    test("Codex: read from account/rateLimits/read when no update said", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_RATE_LIMITS = shifted("codex-read-reached.json", soon());
        const r = await runTurn("codex");
        expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/It resets (?:at|on) .*\(in 2h 5m\)\. Choose another account/);
        expect(received().filter((m) => m.method === "account/rateLimits/read").length).toBeGreaterThanOrEqual(1);
    });

    test("Codex: no time when it reported none (an older Codex without the read)", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        const r = await runTurn("codex");
        const error = r.notices.find((n) => n.startsWith("error:"))!;
        expect(error).toContain("Codex didn't say when it resets.");
        expect(error).not.toMatch(/resets (?:at|on) /);
        // Asked twice (as the turn started, and after it failed): an unknown method fails neither.
        expect(received().filter((m) => m.method === "account/rateLimits/read").length).toBe(2);
    });

    test("Codex: a normal turn on a plan reads the limits as it starts; on an API key it doesn't", async () => {
        process.env.FAKE_RATE_LIMITS = join(FIX, "codex-read.json");
        process.env.FAKE_SCENARIO = "rename";
        const r = await runTurn("codex");
        expect(r.reason).toBe("done");
        expect(r.limits[0]!.windows).toEqual([{ id: "codex:primary", label: "Weekly", usedPercent: 14, resetsAt: 1792652703_000, reached: undefined }]);

        rmSync(LOG, { force: true });
        process.env.FAKE_ACCOUNT = "apikey";
        const key = await runTurn("codex");
        expect(key.limits).toEqual([]);
        expect(received().some((m) => m.method === "account/rateLimits/read")).toBe(false);
    });
});

describe("limit notices aren't repeated", () => {
    const close = (n: string[]) => n.filter((x) => x.includes("Claude Code · Default: close to the")).length;
    const reached = (n: string[]) => n.filter((x) => /^warn: .*usage limit reached/.test(x)).length;

    test("Claude Code's warning: once per window and reset, again when its status or reset changes", async () => {
        const at = soon();
        process.env.FAKE_RATE_LIMIT_REPEAT = "6";
        process.env.FAKE_RATE_LIMIT = shifted("claude-warning.json", at);
        // One per request in a turn: said once.
        const first = await runTurn("claude-code");
        expect(close(first.notices)).toBe(1);
        expect(first.limits.length).toBe(6); // the meter still hears each
        // The next turn, nothing changed: not again.
        expect(close((await runTurn("claude-code")).notices)).toBe(0);
        // Fine again, then close again (same reset): said again.
        process.env.FAKE_RATE_LIMIT = shifted("claude-normal.json", at);
        expect(close((await runTurn("claude-code")).notices)).toBe(0);
        process.env.FAKE_RATE_LIMIT = shifted("claude-warning.json", at);
        expect(close((await runTurn("claude-code")).notices)).toBe(1);
        // The window reset (a new reset time): said again.
        process.env.FAKE_RATE_LIMIT = shifted("claude-warning.json", at + 5 * 3_600_000);
        expect(close((await runTurn("claude-code")).notices)).toBe(1);
    }, 15_000);

    test("Claude Code's limit reached: once per turn, and the error still says when", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT_REPEAT = "4";
        process.env.FAKE_RATE_LIMIT = shifted("claude-rejected.json", soon());
        for (let turn = 0; turn < 2; turn++) {
            const r = await runTurn("claude-code");
            expect(reached(r.notices)).toBe(1);
            expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/It resets (?:at|on) .*\(in 2h 5m\)/);
        }
    });

    test("Codex's limit reached: once per turn however many updates say so", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_REPEAT = "4";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-reached.json", soon());
        const r = await runTurn("codex");
        expect(reached(r.notices)).toBe(1);
        expect(r.limits.length).toBeGreaterThanOrEqual(4);
    });

    test("limitNews: by window, status and reset", () => {
        const seen = new Map<string, string>();
        expect(limitNews(seen, "five_hour", "allowed_warning", 1)).toBe(true);
        expect(limitNews(seen, "five_hour", "allowed_warning", 1)).toBe(false);
        expect(limitNews(seen, "seven_day", "allowed_warning", 1)).toBe(true);
        expect(limitNews(seen, "five_hour", "allowed_warning", 2)).toBe(true);
        expect(limitNews(seen, "five_hour", "allowed", 2)).toBe(true);
        expect(limitNews(seen, "five_hour", "allowed_warning", 2)).toBe(true);
        for (let i = 0; i < 100; i++) limitNews(seen, `w${i}`, "allowed", 1);
        expect(seen.size).toBeLessThanOrEqual(50);
    });
});

// ---------------------------------------------------------------------------

describe("usage over 24h, 7d and 30d", () => {
    const H = 3_600_000;
    const D = 24 * H;
    const now = Date.now();
    const dir = join(iso.home, "projects", "Users-me-app");

    function session(name: string, lines: object[], mtime: number) {
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${name}.jsonl`);
        const meta = { t: "meta", id: name, cwd: "/Users/me/app", createdAt: now - 40 * D, version: "1" };
        writeFileSync(file, [meta, { t: "msg", m: { role: "user", content: "hi" } }, ...lines].map((l) => JSON.stringify(l)).join("\n") + "\n");
        utimesSync(file, mtime / 1000, mtime / 1000);
        return file;
    }
    const u = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, extra: object = {}) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, ...extra });

    beforeEach(() => {
        rmSync(join(iso.home, "projects"), { recursive: true, force: true });
        clearUsageCache();
        Object.assign(usageBounds, { maxFiles: 5000, maxBytes: 512 * 1024 * 1024, maxMs: 4000 });
        // s1: today. Sonnet 4.5 ($3 / $15 / $0.30 cache read per 1M); Vertex with no price (marked
        // unknown); Claude Code on a plan (Opus 5.5: $4 / $20 / $0.20); a custom model saved as $0
        // before unpriced usage was marked.
        session("s1", [
            { t: "usage", usage: u(100_000, 10_000, 200_000), cost: 0.51, model: "anthropic:claude-sonnet-4-5", at: now - 1 * H },
            { t: "usage", usage: u(50_000, 5_000), cost: 0, model: "vertex:google/gemini-3.5-flash", unknown: true, at: now - 2 * H },
            { t: "usage", usage: u(10_000, 2_000, 1_000_000, { cost: 0 }), cost: 0, model: "claude-code:claude-opus-5-5", at: now - 3 * H },
            { t: "usage", usage: u(1_000, 100), cost: 0, model: "custom:foo", at: now - 1 * H },
        ], now - 1 * H);
        // s2: an undated record (dated by the next one), then Codex on a plan two days ago
        // (GPT-6 Astra: $10 / $50 / $1 cache read).
        session("s2", [
            { t: "usage", usage: u(50_000, 0), cost: 0.15, model: "anthropic:claude-sonnet-4-5" },
            { t: "usage", usage: u(20_000, 1_000, 100_000, { cost: 0 }), cost: 0, model: "codex:gpt-6-astra", at: now - 2 * D },
        ], now - 2 * D);
        // s4: an old file, undated: placed at its last write, three days ago.
        session("s4", [{ t: "usage", usage: u(10_000, 0), cost: 0.03, model: "anthropic:claude-sonnet-4-5" }], now - 3 * D);
        // s3: ten days ago, and a record from before the month.
        session("s3", [
            { t: "usage", usage: u(1_000, 0), cost: 1, model: "anthropic:claude-sonnet-4-5", at: now - 40 * D },
            { t: "usage", usage: u(2_000, 0), cost: 1, model: "anthropic:claude-sonnet-4-5", at: now - 10 * D },
        ], now - 10 * D);
        // Not a session file, and a torn line.
        writeFileSync(join(dir, "s9.jsonl.lock"), "x");
        writeFileSync(join(dir, "s5.jsonl"), '{"t":"usage","usage":{"inputTokens":5');
    });

    const row = (s: Awaited<ReturnType<typeof usageSummary>>, model: string) => s.rows.find((r) => `${r.provider}:${r.model}` === model)!;
    const cents = (n: number) => Math.round(n * 100) / 100;

    test("24 hours", async () => {
        const s = await usageSummary(1, now);
        expect(s.rows.length).toBe(3);
        expect(row(s, "anthropic:claude-sonnet-4-5")).toMatchObject({ providerName: "Anthropic API", sessions: 1, inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 200_000, cost: 0.51, unknown: false, plan: false });
        // Unpriced: unknown, never $0, whether marked or not.
        expect(row(s, "vertex:google/gemini-3.5-flash")).toMatchObject({ cost: 0, unknown: true });
        expect(row(s, "custom:foo")).toMatchObject({ cost: 0, unknown: true });
        // CLI records here are deliberately ignored: only native transcripts count.
        expect(row(s, "claude-code:claude-opus-5-5")).toBeUndefined();
        expect(cents(s.totals.cost)).toBe(0.51);
        expect(s.totals).toMatchObject({ inputTokens: 151_000, outputTokens: 15_100, cacheReadTokens: 200_000, unknown: true });
        expect(s.sessions).toBe(1);
        expect(s.approxDated).toBe(0);
        expect(costText(row(s, "custom:foo"))).toBe("unknown");
        expect(costText(s.totals)).toBe("$0.51 + unknown");
    });

    test("7 days: undated records at the next dated one's time, or the file's last write", async () => {
        const s = await usageSummary(7, now);
        const sonnet = row(s, "anthropic:claude-sonnet-4-5");
        expect(sonnet).toMatchObject({ sessions: 3, inputTokens: 160_000, outputTokens: 10_000 });
        expect(cents(sonnet.cost)).toBe(0.69); // 0.51 + 0.15 + 0.03
        expect(row(s, "codex:gpt-6-astra")).toBeUndefined();
        expect(cents(s.totals.cost)).toBe(0.69);
        expect(cents(s.totals.planEquivalent)).toBe(0);
        expect(s.sessions).toBe(3);
        expect(s.approxDated).toBe(2);
    });

    test("30 days", async () => {
        const s = await usageSummary(30, now);
        expect(row(s, "anthropic:claude-sonnet-4-5")).toMatchObject({ sessions: 4, inputTokens: 162_000 });
        expect(cents(s.totals.cost)).toBe(1.69);
        expect(s.sessions).toBe(4);
        expect(s.truncated).toBeUndefined();
    });

    test("cached by mtime: a write is read again", async () => {
        expect(cents((await usageSummary(1, now)).totals.cost)).toBe(0.51);
        const file = join(dir, "s1.jsonl");
        writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ t: "usage", usage: u(1, 1), cost: 1, model: "anthropic:claude-sonnet-4-5", at: now - H }) + "\n");
        utimesSync(file, (now - H + 1000) / 1000, (now - H + 1000) / 1000);
        expect(cents((await usageSummary(1, now)).totals.cost)).toBe(1.51);
    });

    test("bounded: past the bounds it says what it left out", async () => {
        usageBounds.maxFiles = 2;
        const s = await usageSummary(30, now);
        expect(s.truncated).toContain("2 transcript files");
        // Directory iteration order is not a recency guarantee. Both discovery
        // and reading are bounded; any partial subset must be labelled.
        expect(s.sessions).toBeLessThanOrEqual(2);
        expect(cents(s.totals.cost)).toBeLessThanOrEqual(1.69);
        clearUsageCache();
        usageBounds.maxFiles = 5000;
        usageBounds.maxBytes = 10;
        expect((await usageSummary(30, now)).truncated).toMatch(/too much to read/);
    });

    test("legacy folded CLI records cannot double count native usage", async () => {
        session("s6", [
            { t: "usage", usage: u(1_000, 100), cost: 8, model: "claude-code:claude-opus-5-5", at: now - H },
            { t: "usage", usage: u(10_000, 2_000, 1_000_000), cost: 0, model: "codex:gpt-6-astra", at: now - H },
        ], now - H);
        const s = await usageSummary(1, now);
        expect(row(s, "claude-code:claude-opus-5-5")).toBeUndefined();
        expect(row(s, "codex:gpt-6-astra")).toBeUndefined();
        expect(cents(s.totals.cost)).toBe(0.51);
        expect(s.totals.planEquivalent).toBe(0);
    });

    test("out of time: says so, and the view doesn't call it no usage", async () => {
        usageBounds.maxMs = -1;
        const s = await usageSummary(30, now);
        expect(s.truncated).toMatch(/took too long/);
        expect(s.rows).toEqual([]);
        expect(emptyText(s)).toBe("Nothing read yet: Reading the sessions took too long; earlier ones are left out.");
        expect(emptyText({ days: 7 })).toBe("No usage in the last 7 days.");
    });

    test("only the offered ranges", () => {
        expect(usageDays(7)).toBe(7);
        for (const bad of [3, "7", 0, -1, 365, undefined, null]) expect(() => usageDays(bad)).toThrow("days must be one of 1, 7, 30, 90");
    });
});

// ---------------------------------------------------------------------------

describe("the plan meter", () => {
    const now = new Date(2026, 9, 16, 14, 0).getTime();
    const limits = (o: Partial<PlanLimits> = {}): PlanLimits => ({
        provider: "codex",
        windows: [
            { id: "codex:primary", label: "5-hour", usedPercent: 62, resetsAt: now + 160 * 60_000 },
            { id: "codex:secondary", label: "Weekly", usedPercent: 30, resetsAt: now + 4 * 86_400_000 },
        ],
        at: now - 60_000,
        ...o,
    });

    test("hidden when nothing is known", () => {
        expect(meterOf(undefined, now)).toBeUndefined();
        expect(meterOf(limits({ windows: [] }), now)).toBeUndefined();
    });

    test("each window: percentage and when it resets", () => {
        const m = meterOf(limits(), now)!;
        expect(m.reached).toBe(false);
        expect(m.asOf).toBeUndefined();
        expect(m.top?.pct).toBe(62);
        expect(windowLine(m.windows[0]!)).toBe(`5-hour 62% · resets ${resetLabel(now + 160 * 60_000, now)}`);
        expect(m.windows[1]!.resets).toBe(new Date(now + 4 * 86_400_000).toLocaleDateString(undefined, { weekday: "short" }));
    });

    test("stale: as of when it was reported", () => {
        expect(meterOf(limits({ at: now - 20 * 60_000 }), now)!.asOf).toMatch(/^as of /);
    });

    test("a full window keeps the meter reached beyond an earlier overall reset", () => {
        const short = now + 60_000;
        const weekly = now + 4 * 86_400_000;
        const l = limits({ reached: true, resetsAt: short, windows: [
            { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: short, reached: true },
            { id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: weekly, reached: true },
        ] });
        const m = meterOf(l, short + 1)!;
        expect(m.reached).toBe(true);
        expect(m.windows.map((w) => w.reached)).toEqual([false, true]);
        expect(m.resets).toBe(resetLabel(weekly, short + 1, true));
        expect(meterOf(l, weekly + 1)!.reached).toBe(false);
    });

    test("an unknown blocking reset suppresses the overall time but keeps each window's time", () => {
        const short = now + 160 * 60_000;
        const l = limits({ reached: true, resetsAt: short, windows: [
            { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: short, reached: true },
            { id: "seven_day", label: "Weekly", usedPercent: 100, reached: true },
        ] });
        for (const when of [now, short + 1]) {
            const m = meterOf(l, when)!;
            expect(m.reached).toBe(true);
            expect(m.resets).toBeUndefined();
            // Before its reset, when it resets; after, when it did.
            expect(when === now ? m.windows[0]!.resets : m.windows[0]!.reset).toBeDefined();
            expect(m.windows[1]!.resets).toBeUndefined();
            expect(m.windows[1]!.reached).toBe(true);
        }
    });

    test("a window whose reset has passed since the report reads as reset: no figure, and when it reset", () => {
        const fiveReset = now - 30 * 60_000;
        const l = limits({ at: now - 3 * 3_600_000, windows: [
            { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: fiveReset, reached: true },
            { id: "seven_day", label: "Weekly", usedPercent: 56, resetsAt: now + 2 * 86_400_000 },
        ] });
        const m = meterOf(l, now)!;
        expect(m.reached).toBe(false);
        expect(m.windows[0]).toEqual({ label: "5-hour", pct: undefined, reached: false, reset: resetLabel(fiveReset, now), resetsAt: fiveReset });
        expect(windowLine(m.windows[0]!)).toBe(`5-hour · reset ${resetLabel(fiveReset, now)}`);
        expect(windowCaption(m.windows[0]!)).toBe(`Reset ${resetLabel(fiveReset, now)}`);
        expect(windowShort(m.windows[0]!)).toBe(`5-hour reset ${resetLabel(fiveReset, now)}`);
        // The fullest window is one that hasn't reset.
        expect(m.top?.label).toBe("Weekly");
        // Every window reset: nothing current to name.
        const all = meterOf(limits({ at: now - 8 * 86_400_000, windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: now - 86_400_000, reached: true }], reached: true, resetsAt: now - 86_400_000 }), now)!;
        expect(all.reached).toBe(false);
        expect(all.top).toBeUndefined();
        expect(all.windows[0]!.pct).toBeUndefined();
    });

    test("a reset a few hours ahead is named by its time, also past midnight; a row's reset leaves out how long until then", () => {
        const h = 3_600_000;
        const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
        const weekday = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short" });
        // 11:40 PM: a 5-hour window resetting at 1:33 AM is tomorrow's, and says when.
        const late = new Date(2026, 10, 30, 23, 40).getTime();
        const soon = new Date(2026, 11, 1, 1, 33).getTime();
        expect(resetLabel(soon, late)).toBe(time(soon));
        // Half a day or more ahead on another day: the day, as a clock time alone could be either.
        expect(resetLabel(late + 13 * h, late)).toBe(weekday(late + 13 * h));
        expect(resetLabel(late + 26 * h, late)).toBe(weekday(late + 26 * h));
        // Passed, on another day: the day.
        expect(resetLabel(soon - 3 * h, soon)).toBe(weekday(soon - 3 * h));
        // A reached window's has the time and how long; its row shows the time.
        const exact = resetLabel(late + 41 * h, late, true);
        expect(exact).toBe(`${weekday(late + 41 * h)} ${time(late + 41 * h)}, in 1d 17h`);
        expect(resetsBrief(exact)).toBe(`${weekday(late + 41 * h)} ${time(late + 41 * h)}`);
        expect(resetsBrief(time(soon))).toBe(time(soon));
    });

    test("a past time is never phrased like a future one", () => {
        const day = 86_400_000;
        // Within a week either way, by weekday (the verb beside it says which way); further back, by date.
        expect(resetLabel(now - 2 * day, now)).toBe(new Date(now - 2 * day).toLocaleDateString(undefined, { weekday: "short" }));
        expect(resetLabel(now - 10 * day, now)).toBe(new Date(now - 10 * day).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
        expect(resetLabel(now + 10 * day, now)).toBe(new Date(now + 10 * day).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
        // No "in ..." for a time that has passed.
        expect(resetLabel(now - 2 * day, now, true)).not.toContain(", in ");
        const m = meterOf(limits({ at: now - 5 * day, windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: now - 4 * day, reached: true }] }), now)!;
        expect(m.windows[0]!.resets).toBeUndefined();
        expect(windowLine(m.windows[0]!)).toMatch(/· reset /);
        expect(windowLine(m.windows[0]!)).not.toMatch(/resets/);
    });

    test("a plan-level stop with its own reset still ahead stands, though every window has reset", () => {
        const l = limits({ reached: true, resetsAt: now + 3_600_000, windows: [{ id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: now - 60_000, reached: true }] });
        expect(planNow(l, now)!.reached).toBe(true);
        expect(planNow(l, now)!.liftsAt).toBe(now + 3_600_000);
        // With no reset of its own, it lifts once every window has reset.
        expect(planNow({ ...l, resetsAt: undefined }, now)!.reached).toBe(false);
        expect(planNow({ ...l, resetsAt: undefined }, now - 120_000)!.reached).toBe(true);
    });

    test("reached: red, with the reset time and how long", () => {
        const at = now + 160 * 60_000;
        const m = meterOf(limits({ reached: true, resetsAt: at, windows: [{ id: "codex:primary", label: "5-hour", usedPercent: 100, resetsAt: at, reached: true }] }), now)!;
        expect(m.reached).toBe(true);
        expect(m.resets).toMatch(/, in 2h 40m$/);
        // Once that time has passed, it isn't shown as reached any more (and the numbers are stale).
        const later = meterOf(limits({ reached: true, resetsAt: at, windows: [{ id: "codex:primary", label: "5-hour", usedPercent: 100, resetsAt: at, reached: true }] }), at + 1)!;
        expect(later.reached).toBe(false);
        expect(later.asOf).toBeDefined();
    });
});

describe("slash commands", () => {
    test("the GUI's own: /cost and /context open what they show, the others as before", () => {
        expect(clientAction("/cost")).toEqual({ action: "usage", args: "" });
        expect(clientAction("/context")?.action).toBe("context");
        expect(clientAction("/model")?.action).toBe("model");
        expect(clientAction("/fork")).toEqual({ action: "fork", args: "" });
        expect(clientAction("  /FoRk  ")).toEqual({ action: "fork", args: "" });
        expect(clientAction("//fork")).toBeUndefined();
        expect(clientAction("/rename My title")).toEqual({ action: "rename", args: "My title" });
        expect(clientAction("/tasks stop task-1")).toEqual({ action: "tasks", args: "stop task-1" });
        expect(clientAction("/clear")?.action).toBe("new");
        expect(clientAction("/nonsense")).toBeUndefined();
        expect(clientAction("/review 12")).toBeUndefined();
    });

    test("an unrecognized name cannot invoke an inherited property as a client action", () => {
        for (const name of ["constructor", "__proto__"]) {
            expect(clientAction(`/${name} check`)).toBeUndefined();
            expect(slashCommand(`/${name} check`)).toEqual({ name, args: "check" });
        }
    });

    test("the name, leading whitespace and multiline arguments agree", () => {
        const text = "   /ReNaMe  Sky\n  and sea  ";
        expect(slashCommand(text)).toEqual({ name: "rename", args: "Sky\n  and sea" });
        expect(clientAction(text)).toEqual({ action: "rename", args: "Sky\n  and sea" });
        for (const input of ["/", "/  alone", " //literal", " /app/ui.ts", "/read.me"]) {
            expect(slashCommand(input)).toBeUndefined();
            expect(slashName(input)).toBeUndefined();
        }
    });

    test("a path or // is a message, not a command", () => {
        for (const t of ["/Users/me/app.ts fails to build", "/tmp/x is full", "/README.md", "//cost", "hello /cost"]) {
            expect(slashName(t)).toBeUndefined();
            expect(slashCommand(t)).toBeUndefined();
        }
        expect(slashName("  /Review 12")).toBe("review");
        expect(slashCommand("/review 12")).toEqual({ name: "review", args: "12" });
        expect(slashCommand("/git:pr")).toEqual({ name: "git:pr", args: "" });
    });
});

describe("/context", () => {
    test("shows the card even before the window's size is known (Claude Code, before its first result)", () => {
        const fresh = { contextTokens: 0, model: { providerName: "Claude Code" } };
        // Nothing drawn until asked for, then the ring and a card that says why there's no number.
        expect(contextView(fresh, false).ring).toBe(false);
        expect(contextView(fresh, true)).toEqual({ ring: true, line: "After the first reply" });
        expect(contextView({ contextTokens: 50_000, model: { contextWindow: 200_000 } }, false)).toEqual({ ring: true, pct: 0.25, full: 200_000, window: 200_000, early: false, line: "50k / 200k" });
        // Measured to where it compacts, when that's before the window is full; never past the window.
        expect(contextView({ contextTokens: 50_000, compactAt: 100_000, model: { contextWindow: 200_000 } }, false)).toEqual({ ring: true, pct: 0.5, full: 100_000, window: 200_000, early: true, line: "50k / 100k" });
        expect(contextView({ contextTokens: 50_000, compactAt: 500_000, model: { contextWindow: 200_000 } }, false)).toMatchObject({ pct: 0.25, full: 200_000, early: false });
        // Where it compacts is known before the window is (a CLI's setting).
        expect(contextView({ contextTokens: 50_000, compactAt: 100_000, model: { providerName: "Codex" } }, false)).toMatchObject({ pct: 0.5, full: 100_000, early: false });
        expect(contextView(undefined, true).ring).toBe(false);
    });
});

describe("Claude Code's listed commands", () => {
    test("names only, bounded and checked", () => {
        expect(cliCommandNames(["code-review", "/Simplify", "design:ux-copy", "__remote-workflow", "bad name", "x".repeat(101), 3, "../etc"])).toEqual(["code-review", "simplify", "design:ux-copy", "__remote-workflow"]);
        expect(cliCommandNames(undefined)).toBeUndefined();
    });
});

describe("a turn stopped by the limit tells the host, so it can resume after the reset", () => {
    test("Claude Code: with the reset time", async () => {
        const at = soon();
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = shifted("claude-rejected.json", at);
        const r = await runTurn("claude-code");
        expect(r.limitStop?.resetsAt).toBe(Math.round(at / 1000) * 1000);
    });

    test("Claude Code: without one", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = join(FIX, "claude-missing.json");
        const r = await runTurn("claude-code");
        expect(r.limitStop).toEqual({ resetsAt: undefined });
    });

    test("Codex: with the reset time", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-reached.json", soon());
        const r = await runTurn("codex");
        expect(r.limitStop?.resetsAt).toBeGreaterThan(Date.now() + 2 * 3_600_000);
    });

    test("a normal turn: nothing", async () => {
        process.env.FAKE_RATE_LIMIT = join(FIX, "claude-normal.json");
        const r = await runTurn("claude-code");
        expect(r.reason).toBe("done");
        expect(r.limitStop).toBeUndefined();
    });
});

describe("past a reached limit on credits (#434), the turn goes on and nothing waits for the reset", () => {
    const hardStop = /Choose another account|won't continue|resume/;

    test("Codex: the meter hears of the credits, the notice says so, and it's no limit stop", async () => {
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-credits.json", soon());
        const r = await runTurn("codex");
        expect(r.reason).toBe("done");
        expect(r.limitStop).toBeUndefined();
        expect(r.limits.at(-1)).toMatchObject({ reached: true, credits: true });
        expect(r.notices).toContainEqual(expect.stringMatching(/^warn: Codex · Default: usage limit reached \(rate limit reached\) · using credits\. Turns go on, billed to credits\. It resets (?:at|on) .*\(in 2h 5m\)\.$/));
        expect(r.notices.join("\n")).not.toMatch(hardStop);
        expect(r.notices.join("\n")).not.toContain("917");
    });

    test("Codex: when the credits run out the turn stops on the limit, as before, and the meter stops saying credits", async () => {
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-credits.json", soon());
        const r = await runTurn("codex");
        expect(r.reason).toBe("error");
        expect(r.limitStop?.resetsAt).toBeGreaterThan(Date.now() + 2 * 3_600_000);
        expect(r.limits.at(-1)).toMatchObject({ reached: true, credits: false });
        expect(r.notices.find((n) => n.startsWith("error:"))).toMatch(/usage limit reached\. It resets .* Choose another account/);
    });

    test("Claude Code: on extra usage", async () => {
        process.env.FAKE_RATE_LIMIT = shifted("claude-overage.json", soon());
        const r = await runTurn("claude-code");
        expect(r.reason).toBe("done");
        expect(r.limitStop).toBeUndefined();
        expect(r.limits.at(-1)).toMatchObject({ reached: true, credits: true });
        expect(r.notices).toContainEqual(expect.stringMatching(/^warn: Claude Code · Default: 5-hour usage limit reached · using credits\. Turns go on, billed to extra usage\. It resets (?:at|on) .*\(in 2h 5m\)\.$/));
        expect(r.notices.join("\n")).not.toMatch(hardStop);
    });

    test("a hard stop always tells the host credits didn't carry it, whatever the backend knew of them", async () => {
        // The host may hold credits from an earlier turn; this backend only saw a reached update silent on them.
        process.env.FAKE_SCENARIO = "usage-limit";
        process.env.FAKE_LIMIT_UPDATE = shifted("codex-update-reached.json", soon());
        const codex = await runTurn("codex");
        expect(codex.reason).toBe("error");
        expect(codex.limits.at(-1)).toMatchObject({ reached: true, credits: false });
        const host = codex.limits.reduce<PlanLimits | undefined>((prev, l, i) => mergeLimits(prev, l, i > 0), { provider: "codex", accountId: "default", windows: [], reached: true, credits: true, at: 0 });
        expect(meterOf(host, Date.now())!.usingCredits).toBe(false);

        delete process.env.FAKE_LIMIT_UPDATE;
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = join(FIX, "claude-missing.json");
        const claude = await runTurn("claude-code");
        expect(claude.reason).toBe("error");
        expect(claude.limits.at(-1)).toMatchObject({ reached: true, credits: false });
    });

    test("Claude Code: extra usage that runs out stops the turn on the limit, as before", async () => {
        process.env.FAKE_SCENARIO = "rate-limit";
        process.env.FAKE_RATE_LIMIT = shifted("claude-overage.json", soon());
        process.env.FAKE_RATE_LIMIT_FOLLOWUP = shifted("claude-rejected.json", soon());
        const r = await runTurn("claude-code");
        expect(r.reason).toBe("error");
        expect(r.limitStop?.resetsAt).toBeGreaterThan(Date.now());
        expect(r.limits.at(-1)).toMatchObject({ reached: true, credits: false });
    });
});
