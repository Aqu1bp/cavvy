// The engine's parts on their own (src/server/peer-hub.ts and others), each with only the few things it asks of the engine.
import { afterEach, expect, jest, test } from "bun:test";
import { isolate } from "./helpers/isolate";

isolate();
const { PeerHub } = await import("../src/server/peer-hub");
const { PEERS_WAIT_MS } = await import("../src/server/far-peers");

afterEach(() => jest.useRealTimers());

/** A client that keeps what it's sent. */
function computer() {
    const calls: { callId: string; op: string; params: unknown }[] = [];
    return { calls, send: (e: any) => e.type === "peers.call" && calls.push(e) } as any;
}
const onServer = () => new PeerHub({ isAway: () => true, connectedServers: () => new Map() });

test("a server's question goes to the computer that joined last, and only its answer counts", async () => {
    const hub = onServer();
    const [first, last] = [computer(), computer()];
    hub.join(last);
    hub.join(first);
    hub.join(last);
    const listed = hub.farPeers()!.list({ limit: 5 });
    expect([first.calls.length, last.calls.length]).toEqual([0, 1]);
    const { callId } = last.calls[0];
    hub.answer(first, callId, { error: "not yours to answer" });
    hub.answer(last, "another", { result: [] });
    hub.answer(last, callId, { result: [{ id: "mac/s1", title: "One", cwd: "/w", status: "idle", updatedAt: 1, machine: "mac" }] });
    expect((await listed).map((s) => s.id)).toEqual(["mac/s1"]);
    // Answered twice: the second is nothing.
    hub.answer(last, callId, { error: "late" });
});

test("a computer that leaves fails what it was asked, and nothing else", async () => {
    const hub = onServer();
    const [stays, goes] = [computer(), computer()];
    hub.join(stays);
    const kept = hub.farPeers()!.list({ limit: 5 });
    hub.join(goes);
    const lost = hub.farPeers()!.list({ limit: 5 });
    hub.leave(goes);
    await expect(lost).rejects.toThrow("Cavvy on your computer went away before it answered.");
    hub.answer(stays, stays.calls[0].callId, { result: [] });
    expect(await kept).toEqual([]);
    hub.leave(stays);
    await expect(hub.farPeers()!.list({ limit: 5 })).rejects.toThrow("isn't connected to this server right now");
});

test("a computer that never answers is given up on, and what it says later is nothing", async () => {
    jest.useFakeTimers();
    const hub = onServer();
    const mac = computer();
    hub.join(mac);
    const asked = hub.farPeers()!.list({ limit: 5 }).then(() => "answered", (e) => e.message);
    jest.advanceTimersByTime(PEERS_WAIT_MS + 1);
    expect(await asked).toBe("Cavvy on your computer didn't answer in time.");
    hub.answer(mac, mac.calls[0].callId, { result: [] });
});

test("a computer with no servers has no other machines to ask", () => {
    expect(new PeerHub({ isAway: () => false, connectedServers: () => new Map() }).farPeers()).toBeUndefined();
});

/** What a part tells the windows. */
function told() {
    const sent: any[] = [];
    return { sent, broadcast: (e: any) => void sent.push(e) };
}
const { PlanUsage } = await import("../src/server/plan-usage");
const plan = (accountId: string, usedPercent: number, at: number) => ({ provider: "codex", accountId, windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt: at + 3_600_000 }], at }) as any;

test("a plan's meter keeps to its account, and an older report never replaces a newer one", () => {
    const { sent, broadcast } = told();
    const plans = new PlanUsage({ broadcast, clients: new Set(), failed: () => {}, log: () => {}, o: {}, stopping: false } as any);
    const now = Date.now();
    plans.limitsReported(plan("default", 40, now), false);
    plans.limitsReported(plan("work", 90, now - 5_000), false);
    plans.limitsReported(plan("default", 5, now - 1), false);
    expect([...plans.limits.values()].map((l) => [l.accountId, l.windows[0]!.usedPercent])).toEqual([["default", 40], ["work", 90]]);
    expect(sent.map((e) => [e.type, e.limits.accountId])).toEqual([["limits", "default"], ["limits", "work"]]);
});

const { Lending } = await import("../src/server/lending");
const lendingHost = () => ({ browsers: { macBrowsing: new Map(), macBrowserLost: new Set(), sendBrowser() {} }, clients: new Set(), machines: {}, notifyTitle: () => "A session", o: {}, runtimes: new Map() }) as any;
const session = { id: "s1", toolState: {} } as any;

test("a lent call goes to the machine that lent last; one that leaves fails its own calls and the rest go on", async () => {
    const lending = new Lending(lendingHost());
    const [mac, laptop] = [[] as any[], [] as any[]].map((got) => ({ got, send: (e: any) => got.push(e) })) as any[];
    lending.setLender(mac, ["simulator"]);
    const kept = lending.borrow(session, "SimulatorSnapshot", {}, new AbortController().signal, "default");
    lending.setLender(laptop, ["simulator"]);
    const lost = lending.borrow(session, "SimulatorSnapshot", {}, new AbortController().signal, "default");
    expect([mac.got.length, laptop.got.length]).toEqual([1, 1]);
    lending.setLender(laptop, [], true);
    expect(await lost).toEqual({ content: "Your Mac's Cavvy went away before it answered.", isError: true });
    // Stopped, not left: it still answers what it has, and the agent's stop reaches it.
    lending.setLender(mac, []);
    const stop = new AbortController();
    expect((await lending.borrow(session, "SimulatorSnapshot", {}, stop.signal, "default")).content).toContain("isn't connected to this machine right now");
    [...lending.lentCalls.values()][0]!.done({ content: "a screen" });
    expect(await kept).toEqual({ content: "a screen" });
    expect(lending.lentCalls.size).toBe(0);
});

test("a call stopped here is withdrawn there, and one decided while nothing was lent isn't sent", async () => {
    const lending = new Lending(lendingHost());
    const got: any[] = [];
    lending.setLender({ send: (e: any) => got.push(e) } as any, ["simulator"]);
    expect((await lending.borrow(session, "SimulatorSnapshot", {}, new AbortController().signal)).content).toContain("connected to this machine only just now");
    expect(got).toEqual([]);
    const stop = new AbortController();
    const call = lending.borrow(session, "SimulatorSnapshot", {}, stop.signal, "default");
    stop.abort();
    expect(await call).toEqual({ content: "Interrupted by user", isError: true });
    expect(got.map((e) => [e.type, e.callId === got[0].callId])).toEqual([["offers.call", true], ["offers.cancel", true]]);
});

const { SessionStanding } = await import("../src/server/session-standing");
const { readStore } = await import("../src/server/gui-store");

test("seen is written once per news, and never while the session works", () => {
    const { broadcast } = told();
    let now = 1_000;
    const row = { id: "s1", updatedAt: 900, seenAt: undefined as number | undefined };
    const changed: string[] = [];
    const rt = { id: "s1", status: "running" } as any;
    const flags = new SessionStanding({ broadcast, clients: new Set(), listSessions: () => [], log() {}, now: () => now, o: {}, runtimes: new Map([["s1", rt]]), sessionChanged: (r: any) => changed.push(r.id), sideChats: {}, stopping: false, summaryOf: () => row, summarySent: new Map() } as any);
    flags.noteSeen(rt);
    expect(readStore().seen?.s1).toBeUndefined();
    rt.status = "idle";
    flags.noteSeen(rt);
    expect(readStore().seen?.s1).toBe(1_000);
    row.seenAt = 1_000;
    now = 2_000;
    flags.noteSeen(rt);
    expect([readStore().seen?.s1, changed]).toEqual([1_000, ["s1"]]);
    row.updatedAt = 1_500;
    flags.noteSeen(rt);
    expect([readStore().seen?.s1, changed.length]).toEqual([2_000, 2]);
});
