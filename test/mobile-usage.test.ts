// The built phone on two machines. Hold individual replies to see exactly what's shown in between them.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import { processed } from "../gui/src/lib/usage";
import { tokens } from "../gui/src/lib/format";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => { machine = await startMachine(); }, 60_000);
afterAll(() => machine?.stop());
const servers: ReturnType<typeof serve>[] = [];
afterEach(() => {
    phone?.end();
    for (const s of servers.splice(0)) s.stop(true);
});

const view = () => phone.views.get("usage");
const plans = () => phone.views.get("limits");
const open = (name: string) => phone.tell("open", name, name, "{}");

test("the phone's token total matches the desktop request on a real connection, including a new turn", async () => {
    const dir = join(process.env.CAVVY_HOME!, "projects", "sample");
    mkdirSync(dir, { recursive: true });
    const records = Array.from({ length: 14 }, (_, i) => JSON.stringify({
        t: "usage", at: Date.now() - 1000, model: "mock:test-" + i, cost: 1.25, usage: { inputTokens: 10, outputTokens: 2, cost: 1.25 },
    }));
    writeFileSync(join(dir, "sample.jsonl"), records.join("\n") + "\n");
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows?.some((s: any) => s.id === machine.session && s.status !== "working"));
    open("usage");
    open("limits");
    await until(() => view()?.total || view()?.empty);
    expect(view().total).toContain("$17.50");
    expect(view().models.filter((m: any) => m.name.startsWith("test-"))).toHaveLength(14);
    await phone.run("usage.metric", { metric: "tokens" });
    const desktop = async () => {
        const data = await machine.handle("usage.summary", { days: 7, first: true, brief: true });
        return tokens(processed(data.totals), 3) + " tokens";
    };
    const first = await desktop();
    expect(view().total).toBe(first);
    await machine.handle("session.send", { id: machine.session, text: "Hello again" });
    await until(() => view().total && view().total !== first && !view().busy);
    expect(view().total).toBe(await desktop());
    await until(() => !plans()?.busy);
    machine.limitsReported({ provider: "codex", at: Date.now(), windows: [{ id: "weekly", label: "Weekly", usedPercent: 36 }] }, false);
    await until(() => plans()?.plans[0]?.windows[0]?.pct === "36%");
    expect(phone.sockets.size).toBe(1);
}, 20_000);

type Call = { method: string; params: any; send: (result: unknown) => void; fail: () => void };
function serve(calls: Call[], send: (push: (event: object) => void) => void) {
    return Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(req, server) { if (!server.upgrade(req)) return new Response(null, { status: 400 }); },
        websocket: {
            message(ws, message) {
                const { id, method, params } = JSON.parse(String(message));
                const reply = (result: unknown) => void ws.send(JSON.stringify({ id, result }));
                if (method === "sessions.lists") {
                    send((event) => void ws.send(JSON.stringify({ event })));
                    return reply({ sessions: [], archived: [], seq: 1 });
                }
                calls.push({ method, params, send: reply, fail: () => void ws.send(JSON.stringify({ id, error: { message: "away" } })) });
            },
        },
    });
}
function peer(name: string, letter: string) {
    const calls: Call[] = [];
    let notify: (event: object) => void;
    const server = serve(calls, (push) => { notify = push; });
    servers.push(server);
    return {
        card: { name, key: name, id: letter.repeat(64) }, port: server.port!, calls,
        next: (method = "usage.summary") => until(() => {
            const i = calls.findIndex((c) => c.method === method);
            if (i >= 0) return calls.splice(i, 1)[0];
        }),
        push: (event: object) => notify(event),
    };
}
function two() {
    const mac = peer("Mac", "a"), box = peer("Box", "b");
    phone = startPhone({ ...machine, id: mac.card.id, port: mac.port }, {
        storage: { "phone.machines": JSON.stringify([mac.card, box.card]) }, ports: { [box.card.id]: box.port },
    });
    return { mac, box };
}

function summary(cost: number, days = 7) {
    const totals = { cost, inputTokens: cost, outputTokens: cost, cacheReadTokens: 2 * cost, cacheWriteTokens: cost, costByType: { unallocated: cost } };
    const row = { ...totals, provider: "codex", providerName: "Codex", model: "test", plan: true, sessions: 1 };
    return {
        days, interval: days === 1 ? "hour" : "day", since: Date.now() - days * 86_400_000, totals, rows: [row], sessions: 1,
        accounts: [{ ...row, source: "codex", accountId: "default" }], who: { "codex:default": "me@example.com" },
        sources: [{ ...totals, source: "codex", sessions: 1 }], series: [{ ...totals, at: 0, sessions: 1, sources: { codex: totals } }],
    };
}

test("a slow Mac adds its own usage exactly once, and a partial reading never replaces the last complete one", async () => {
    const { mac, box } = two();
    open("usage");
    const pending = await mac.next();
    expect(pending.params).toEqual({ days: 7, brief: true, alone: true });
    (await box.next()).send(summary(10));
    await until(() => view()?.total === "$10.00");
    expect(view().updating).toContain("Mac");
    expect(view().subtotal).toBe(true);
    pending.send(summary(90));
    await until(() => view().total === "$100");
    expect(view().subtotal).toBeUndefined();
    expect(view().machines.map((m: any) => [m.name, m.value])).toEqual([["Mac", "$90.00"], ["Box", "$10.00"]]);
    expect(view().types.at(-1)).toMatchObject({ name: "Unallocated", value: "$100" });
    expect(view().accounts).toHaveLength(1);
    expect(view().periods[0].value).toBe("$100");
    const saved = phone.storage["cavvy.usage"];
    await phone.run("usage.metric", { metric: "tokens" });
    expect(view().total).toBe("500 tokens");
    expect(mac.calls.concat(box.calls)).toEqual([]);
    phone.tell("line", [mac.card.id], false);
    expect(view()).toMatchObject({ total: "50 tokens", error: expect.stringContaining("Mac"), previous: expect.stringContaining("500 tokens") });
    expect(phone.storage["cavvy.usage"]).toBe(saved);
    phone.tell("line", [], false);
    (await mac.next()).send(summary(91));
    await until(() => view().total === "505 tokens");
    expect(view().error).toBeUndefined();
    expect(box.calls).toEqual([]);
    // Keep the dated full figure during a refresh, until one of the answers actually fails.
    const refreshing = phone.run("usage.refresh", {});
    (await box.next()).send(summary(11));
    const second = await mac.next();
    await until(() => view().updating === "Updating Mac…");
    expect(view().total).toBe("505 tokens");
    second.fail();
    await refreshing;
    expect(view()).toMatchObject({ total: "55 tokens", previous: expect.stringContaining("505 tokens"), error: expect.stringContaining("Mac") });
    phone.tell("close", "usage");
    open("usage");
    expect(view().total).toBe("$101");
    expect(view().asOf).toBeTruthy();
});

test("an earlier range and a removed machine cannot return late, even when the other machine has no usage", async () => {
    const { mac, box } = two();
    open("usage");
    const old = await box.next();
    (await mac.next()).send(summary(100));
    await until(() => view()?.total);
    await phone.run("usage.days", { days: 1 });
    expect(view().total).toBeUndefined();
    const today = await mac.next();
    expect(today.params.days).toBe(1);
    old.send(summary(200));
    (await box.next()).send({ ...summary(0, 1), rows: [], accounts: [], sessions: 0 });
    await until(() => view().empty);
    expect(view().updating).toContain("Mac");
    await phone.run("machine.remove", { key: "Mac" });
    today.send(summary(1, 1));
    await until(() => !view().busy);
    expect(view().total).toBeUndefined();
    expect(view().days).toBe(1);
    expect(view().error).toBeUndefined();
    expect(phone.storage["cavvy.usage"]).not.toContain("Mac");
    phone.tell("close", "usage");
    open("usage");
    expect((await box.next()).params.days).toBe(1);
});

test("limits update before slow checks finish, ignore older replies and say when there is no current reading", async () => {
    const { mac, box } = two();
    open("limits");
    const at = Date.now();
    const report = (pct: number, time: number) => ({ provider: "codex", at: time, windows: [{ id: "week", label: "Weekly", usedPercent: pct, resetsAt: null }] });
    const providers = (email: string) => [{ id: "codex", name: "Codex", agentCli: { accounts: [{ id: "default", email, name: "Default", plan: "plus" }] } }];
    const initial = await mac.next("limits.get");
    const checking = await mac.next("limits.refresh");
    (await mac.next("providers.list")).send(providers("ME@example.com"));
    mac.push({ type: "limits", limits: { ...report(33, at), creditBalance: { at, amount: "25" } } });
    await until(() => plans()?.plans[0]?.windows[0]?.pct === "33%");
    expect(plans().busy).toBe(true);
    expect(plans().plans[0].balance).toContain("25");
    expect(phone.storage["cavvy.limits"]).not.toContain("creditBalance");
    initial.send([report(15, at - 1000)]);
    checking.send(null);
    (await box.next("providers.list")).send(providers("me@example.com"));
    (await box.next("limits.get")).send([report(14, at - 2000)]);
    (await box.next("limits.refresh")).send(null);
    await until(() => !plans().busy);
    expect(plans().plans).toHaveLength(1);
    expect(plans().plans[0]).toMatchObject({ windows: [{ pct: "33%" }], on: "Mac, Box" });
    expect(phone.sockets.size).toBe(2);
    const past = { ...report(100, at + 1), windows: [{ label: "Weekly", usedPercent: 100, resetsAt: at - 100 }] };
    box.push({ type: "limits", limits: past });
    await until(() => plans().plans[0]?.expired);
    expect(plans().plans[0]).toMatchObject({ windows: [], asOf: expect.any(String) });
    box.push({ type: "limits", limits: report(0, at + 2) });
    await until(() => plans().plans[0]?.windows[0]?.pct === "0%");
    expect(plans().plans[0].windows[0].share).toBe(0);
    box.push({ type: "models.changed" });
    (await box.next("providers.list")).send(providers("other@example.com"));
    await until(() => plans().plans.length === 2);
    box.push({ type: "limits", limits: { ...report(0, at + 3), windows: [] } });
    await until(() => plans().plans.length === 1);
    void phone.run("limits.refresh", {});
    expect((await mac.next("limits.refresh")).params).toEqual({ force: true });
    phone.tell("close", "limits");
    const saved = phone.storage["cavvy.limits"];
    mac.push({ type: "limits", limits: report(50, at + 4) });
    (await mac.next("limits.get")).send([report(40, at + 3)]);
    (await mac.next("providers.list")).send(providers("another@example.com"));
    await until(() => [...phone.sockets.values()].some((s) => s.answers.filter((m) => m === "limits.get").length === 2));
    expect(phone.storage["cavvy.limits"]).toBe(saved);
});

test("returning to Usage replaces an interrupted read, and an unpriced or empty subtotal still names the missing machine", async () => {
    const { mac, box } = two();
    open("usage");
    const old = await mac.next();
    (await box.next()).send(summary(10));
    await until(() => view()?.total);
    phone.tell("shown", false);
    phone.tell("shown", true);
    const fresh = await mac.next();
    const newBox = await box.next();
    old.send(summary(100));
    fresh.fail();
    const unpriced = summary(5);
    newBox.send({ ...unpriced, totals: { ...unpriced.totals, cost: 0, unknown: true }, rows: [{ ...unpriced.rows[0], cost: 0, unknown: true }] });
    await until(() => !view().busy);
    expect(view().empty).toContain("No cost");
    expect(view().error).toContain("Mac");
    expect(view().total).toBeUndefined();
    await phone.run("usage.metric", { metric: "tokens" });
    expect(view().total).toBe("25 tokens");
    expect(view().error).toContain("Mac");
    const refresh = phone.run("usage.refresh", {});
    (await mac.next()).send({ days: 7 });
    (await box.next()).send({ ...summary(0), rows: [], accounts: [], sessions: 0, truncated: "Some files could not be read." });
    await refresh;
    expect(view().error).toContain("Mac");
    expect(view().partial).toContain("Some files");
    expect(view().total).toBeUndefined();
});

test("a reset while open asks that machine again, and keeps a failed check distinct from zero", async () => {
    const mac = peer("Mac", "a");
    phone = startPhone({ ...machine, id: mac.card.id, port: mac.port });
    open("limits");
    const initial = await mac.next("limits.get");
    (await mac.next("providers.list")).send([]);
    (await mac.next("limits.refresh")).send(null);
    const at = Date.now();
    const report = { provider: "codex", at, windows: [{ label: "Weekly", usedPercent: 55, resetsAt: at + 1000 }] };
    initial.send([report]);
    await until(() => plans()?.plans[0]?.windows[0]?.pct === "55%");
    const after = await mac.next("limits.refresh");
    expect(plans().plans[0]?.expired).toBe("No reading since reset");
    (await mac.next("limits.get")).send([report]);
    (await mac.next("providers.list")).send([]);
    after.fail();
    await until(() => !plans().busy);
    expect(plans().error).toContain("Mac");
    expect(plans().plans[0]).toMatchObject({ expired: "No reading since reset", windows: [], asOf: expect.any(String) });
    mac.push({ type: "limits", limits: { provider: "codex", at: Date.now(), windows: [{ label: "Weekly", usedPercent: null, resetsAt: null }] } });
    await until(() => plans().plans[0]?.windows[0]?.pct === "—");
    expect(plans().plans[0].windows[0].share).toBeUndefined();
    expect(mac.calls).toEqual([]);
});
