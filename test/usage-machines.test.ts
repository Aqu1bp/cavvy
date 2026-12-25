// Usage across the user's machines (src/server/usage-machines.ts): this computer's summary with each server's added,
// which accounts are the same one, which servers weren't counted, and what's kept of a server's answer.

import { expect, test } from "bun:test";
import { machineSummary, usageEverywhere } from "../src/server/usage-machines";
import type { UsageSummary, UsageTotals } from "../src/server/protocol";

const t = (cost: number, tokens = cost * 1000): UsageTotals => ({ inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost, planEquivalent: cost, unknown: false, costByType: { input: cost, cacheRead: 0, cacheWrite: 0, output: 0, unallocated: 0 }, cacheSavings: 0 });
const HOUR = 3_600_000;
/** One machine's summary of a day: `cost` on Claude Code's `accountId`, all in the hour at `at`. */
function summary(cost: number, accountId: string, who: Record<string, string> = {}, at = 10 * HOUR): UsageSummary {
    const r = { ...t(cost), provider: "claude-code", providerName: "Claude Code", model: "opus", plan: true, sessions: 2 };
    const none = () => t(0);
    return {
        days: 1, since: 0, interval: "hour", totals: t(cost), rows: [r], sessions: 2, approxDated: 0, limits: [], who,
        sources: [{ ...t(cost), source: "claude-code", label: "Claude Code plan", sessions: 2 }, { ...none(), source: "codex", label: "Codex plan", sessions: 0 }, { ...none(), source: "api", label: "API providers", sessions: 0 }],
        accounts: [{ ...r, source: "claude-code", accountId }],
        buckets: [{ ...r, source: "claude-code", accountId, at }],
        series: [{ ...t(cost), at, sessions: 2, sources: { plans: none(), "claude-code": t(cost), codex: none(), api: none() } }],
    };
}
const server = (answer: unknown) => ({ ask: async () => answer });
const wire = (s: UsageSummary) => JSON.parse(JSON.stringify(s));

test("each connected server's usage is added to this computer's; the same sign-in on two machines is one account", async () => {
    const own = summary(300, "default", { "claude-code:default": "Me@Example.com" });
    const box = summary(500, "default", { "claude-code:default": "me@example.com" });
    const all = await usageEverywhere(1, Promise.resolve(own), { names: ["box"], connected: new Map([["box", server(wire(box))]]) });
    expect(all.totals.cost).toBe(800);
    expect(all.totals.inputTokens).toBe(800_000);
    expect(all.sessions).toBe(4);
    expect(all.sources.find((s) => s.source === "claude-code")).toMatchObject({ cost: 800, sessions: 4 });
    expect(all.rows.map((r) => [r.model, r.cost, r.sessions])).toEqual([["opus", 800, 4]]);
    expect(all.series.map((s) => [s.cost, s.sources["claude-code"].cost])).toEqual([[800, 800]]);
    // One account: the server's "default" is the one signed in here.
    expect(all.accounts.map((a) => [a.accountId, a.cost])).toEqual([["default", 800]]);
    // The detail by hour and account stays this computer's: nothing shown reads another machine's.
    expect(all.buckets.map((b) => [b.accountId, b.cost])).toEqual([["default", 300]]);
    expect(all.uncounted).toBeUndefined();
});

test("an account not known to be this computer's is a row of its own, named with its server", async () => {
    // Another sign-in there, and one whose CLI hasn't said who it is: neither is this computer's "default".
    const own = summary(300, "default", { "claude-code:default": "me@example.com" });
    const box = summary(500, "default", { "claude-code:default": "other@example.com" });
    // One the user named there is shown by that name, not by its id.
    const den = { ...summary(20, "9db7-id"), names: { "claude-code:9db7-id": "work" } };
    const all = await usageEverywhere(1, Promise.resolve(own), { names: ["box", "den"], connected: new Map([["box", server(wire(box))], ["den", server(wire(den))]]) });
    expect(all.totals.cost).toBe(820);
    expect(all.accounts.map((a) => [a.accountId, a.cost])).toEqual([["default", 300], ["default@box", 500], ["9db7-id@den", 20]]);
    expect(all.names).toEqual({ "claude-code:default@box": "Default on box", "claude-code:9db7-id@den": "work on den" });
});

test("a server that isn't connected, fails, or answers with something else is named as not counted", async () => {
    const own = summary(300, "default");
    const all = await usageEverywhere(1, Promise.resolve(own), {
        names: ["off", "broken", "odd", "box"],
        connected: new Map([["broken", { ask: async () => { throw new Error("no"); } }], ["odd", server({ days: 1, interval: "hour" })], ["box", server(wire(summary(5, "default")))]]),
    });
    expect(all.uncounted).toEqual(["off", "broken", "odd"]);
    expect(all.totals.cost).toBe(305);
    // No servers: this computer's as it is.
    expect(await usageEverywhere(1, Promise.resolve(own), { names: [], connected: new Map() })).toBe(own);
});

test("two accounts of a server's with one name stay two rows; each server is asked once, without its detail", async () => {
    const box = summary(5, "a");
    box.accounts.push({ ...box.accounts[0]!, accountId: "b", cost: 7 });
    box.names = { "claude-code:a": "Work", "claude-code:b": "Work" };
    const asked: unknown[] = [];
    const all = await usageEverywhere(1, Promise.resolve(summary(1, "default")), { names: ["box"], connected: new Map([["box", { ask: async (...a: unknown[]) => (asked.push(a.slice(0, 2)), wire(box)) }]]) });
    expect(all.accounts.map((a) => [a.accountId, a.cost])).toEqual([["default", 1], ["a@box", 5], ["b@box", 7]]);
    expect(asked).toEqual([["usage.summary", { days: 1, brief: true }]]);
});

test("only numbers and short names are kept of what a server says", () => {
    const said = wire(summary(5, "default"));
    said.totals.planEquivalent = "1e9";
    said.rows[0].cost = 1e308;
    said.totals.inputTokens = -4;
    said.totals.outputTokens = Infinity;
    said.rows[0].model = "m".repeat(5000);
    said.rows[0].extra = { nested: true };
    said.accounts.push({ source: "elsewhere", accountId: "x", cost: 9 });
    said.who = { "claude-code:default": "not an address", "codex:default": "A@B.c" };
    said.names = { "claude-code:x": "n".repeat(500), "codex:y": 7 };
    said.limits = [{ provider: "claude-code", windows: [] }];
    said.uncounted = ["mac"];
    const s = machineSummary(said, 1)!;
    expect([s.totals.planEquivalent, s.totals.inputTokens, s.totals.outputTokens]).toEqual([0, 0, 0]);
    expect(s.rows[0]!.model.length).toBe(200);
    expect(s.rows[0]!.cost).toBe(1e15);
    expect(s.buckets).toEqual([]);
    expect("extra" in s.rows[0]!).toBe(false);
    expect(s.accounts).toHaveLength(1);
    expect(s.who).toEqual({ "codex:default": "a@b.c" });
    expect(s.names).toEqual({ "claude-code:x": "n".repeat(60) });
    expect(s.limits).toEqual([]);
    expect(s.uncounted).toBeUndefined();
    expect(machineSummary(null, 1)).toBeUndefined();
    expect(machineSummary(said, 7)).toBeUndefined();
    // Not a summary: an answer with the range and nothing else isn't a server with no usage.
    expect(machineSummary({ days: 1, interval: "hour" }, 1)).toBeUndefined();
    expect(machineSummary({ ...said, totals: {} }, 1)).toBeUndefined();
    expect(machineSummary({ ...said, interval: "day" }, 1)).toBeUndefined();
});

test("a slow server doesn't hold this computer's own figures: they're answered at once as its own so far, and the rest brings the server's", async () => {
    const { isolate } = await import("./helpers/isolate");
    const iso = isolate();
    const { Engine } = await import("../src/server/engine");
    const engine = new Engine({});
    const client = { subs: new Set<string>(), send() {} };
    engine.clients.add(client as never);
    let asked = 0;
    let answer!: (v: unknown) => void;
    // Each asking, as it happens: the engine asks a server only after reading this computer's own, which takes a while.
    let onAsk = () => {};
    const slow = { ask: () => (asked++, onAsk(), new Promise((r) => (answer = r))) };
    (engine as any).machines.serverLinks = { stopWatching() {}, list: () => [{ name: "box" }], connectedServers: () => new Map([["box", slow]]) };
    try {
        const first = (await engine.handle(client as never, "usage.summary", { days: 1, first: true } as never)) as { waiting?: string[]; uncounted?: string[] };
        expect([first.waiting, first.uncounted, asked]).toEqual([["box"], undefined, 1]);
        // The rest of it: the same asking, waited for; a server with nothing usable to say is named.
        const rest = engine.handle(client as never, "usage.summary", { days: 1, rest: true } as never) as Promise<{ waiting?: string[]; uncounted?: string[] }>;
        answer({ not: "a summary" });
        expect([(await rest).waiting, (await rest).uncounted, asked]).toEqual([undefined, ["box"], 1]);
        // Asked afresh, the server is asked again. A window that doesn't ask for its own first waits for the whole.
        const askedAgain = new Promise<void>((r) => (onAsk = r));
        const whole = engine.handle(client as never, "usage.summary", { days: 1 }) as Promise<{ waiting?: string[]; uncounted?: string[] }>;
        await askedAgain;
        expect(asked).toBe(2);
        answer({});
        expect([(await whole).waiting, (await whole).uncounted]).toEqual([undefined, ["box"]]);
    } finally {
        (engine as any).machines.serverLinks = undefined;
        await engine.stop();
        iso.cleanup();
    }
});

test("a model on its plan here and on a key on a server is two rows, each saying which", async () => {
    const own = summary(300, "default");
    const box = summary(500, "default");
    box.rows[0]!.plan = false;
    const all = await usageEverywhere(1, Promise.resolve(own), { names: ["box"], connected: new Map([["box", server(wire(box))]]) });
    expect(all.rows.map((r) => [r.model, r.plan, r.cost]).sort((a, b) => Number(a[2]) - Number(b[2]))).toEqual([["opus", true, 300], ["opus", false, 500]]);
    expect(all.totals.cost).toBe(800);
});

test("a model with no price to find keeps that on its row when a server says it", async () => {
    const own = summary(300, "default");
    const box = summary(0, "default");
    Object.assign(box.rows[0]!, { provider: "codex", model: "codex-auto-review", unknown: true, unlisted: true });
    const all = await usageEverywhere(1, Promise.resolve(own), { names: ["box"], connected: new Map([["box", server(wire(box))]]) });
    expect(all.rows.find((r) => r.model === "codex-auto-review")).toMatchObject({ unknown: true, unlisted: true });
});

test("usage.summary rest:true reuses the first call's local scan without scanning again", async () => {
    const { isolate } = await import("./helpers/isolate");
    const { mkdirSync, writeFileSync } = await import("fs");
    const { join } = await import("path");
    const iso = isolate();
    const { Engine } = await import("../src/server/engine");
    const { clearUsageCache } = await import("../src/server/usage");
    const { scanUsage } = await import("../src/server/usage-reader");
    const engine = new Engine({});
    const client = { subs: new Set<string>(), send() {} };
    engine.clients.add(client as never);
    let answer!: (v: unknown) => void;
    const slow = { ask: () => new Promise((r) => (answer = r)) };
    (engine as any).machines.serverLinks = { stopWatching() {}, list: () => [{ name: "box" }], connectedServers: () => new Map([["box", slow]]) };
    const dir = join(iso.home, "projects/p");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "s.jsonl");
    writeFileSync(file, JSON.stringify({ t: "usage", at: Date.now() - 1000, model: "openrouter:m", cost: 1, usage: { inputTokens: 10, outputTokens: 5 } }) + "\n");
    clearUsageCache();
    try {
        const first = (await engine.handle(client as never, "usage.summary", { days: 1, first: true, brief: true } as never)) as UsageSummary;
        expect(first.waiting).toEqual(["box"]);
        expect(first.buckets).toEqual([]);
        expect(first.totals.cost).toBe(1);
        // Write a new file on disk after `first`: `rest` must reuse `first`'s local summary rather than triggering a second scan.
        writeFileSync(join(dir, "after.jsonl"), JSON.stringify({ t: "usage", at: Date.now() - 500, model: "openrouter:m", cost: 50, usage: { inputTokens: 10, outputTokens: 5 } }) + "\n");
        const restP = engine.handle(client as never, "usage.summary", { days: 1, rest: true, brief: true } as never) as Promise<UsageSummary>;
        answer(wire(summary(2, "default")));
        const rest = await restP;
        expect(rest.waiting).toBeUndefined();
        expect(rest.totals.cost).toBe(3);
        // `after.jsonl` must not have been scanned by a throwaway background scan during `rest`.
        expect((await scanUsage(Date.now() - 86_400_000)).bytesRead).toBeGreaterThan(0);
    } finally {
        (engine as any).machines.serverLinks = undefined;
        await engine.stop();
        clearUsageCache();
        iso.cleanup();
    }
});
