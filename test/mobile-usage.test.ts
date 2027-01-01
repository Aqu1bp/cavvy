import { expect, test } from "bun:test";
import { usageReply } from "../scripts/native-search/usage";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("the phone shows unsplit cost and switches metrics without another summary", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const reads: unknown[] = [];
    m.engine.handle = async (client, method, params) => {
        const reply = usageReply(JSON.stringify({ method, params, id: 1 }));
        if (!reply) return handle.call(m.engine, client, method, params);
        reads.push(params);
        return JSON.parse(reply).result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "usage", "usage", "{}");
        const dashboard = () => p.views.get("usage");
        await until(() => dashboard()?.total);
        expect(dashboard().total).toBe("$12.50");
        expect(dashboard().types[4]).toEqual({ name: "Unallocated", value: "$2.50", pct: "20%", share: 50 });
        expect(dashboard().notes.join(" ")).toContain("web searches");
        await p.run("usage.metric", { metric: "tokens" });
        expect(dashboard().total).toBe("700 tokens");
        expect(dashboard().types.map((t: { name: string }) => t.name)).toEqual(["Cache reads", "Cache writes", "Uncached input", "Output"]);
        expect(dashboard().notes.join(" ")).not.toContain("web searches");
        expect(dashboard().models).toHaveLength(100);
        expect(reads).toEqual([{ days: 7, brief: true, alone: true }]);
        await p.run("usage.days", { days: 1 });
        await until(() => dashboard()?.days === 1 && !dashboard()?.busy);
        expect(reads).toHaveLength(2);
        expect(dashboard().total).toBe("700 tokens");
    } finally { p.end(); await m.stop(); }
}, 30_000);

test("a closed usage page can't overwrite the new page's summary", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const release = Promise.withResolvers<void>();
    let reads = 0;
    m.engine.handle = async (client, method, params) => {
        const reply = usageReply(JSON.stringify({ method, params, id: 1 }));
        if (!reply) return handle.call(m.engine, client, method, params);
        const { result } = JSON.parse(reply);
        if (++reads === 2) {
            await release.promise;
            result.totals.cost = 5;
        }
        return result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        const open = () => p.tell("open", "usage", "usage", "{}");
        open();
        await until(() => p.views.get("usage")?.total);
        const late = p.run("usage.refresh", {});
        await until(() => reads === 2);
        p.tell("close", "usage");
        open();
        await until(() => reads === 3 && !p.views.get("usage")?.busy);
        release.resolve();
        await late;
        expect(p.views.get("usage")?.total).toBe("$12.50");
        expect(JSON.parse(p.storage["cavvy.usage"]!)[0][1].totals.cost).toBe(12.5);
    } finally { release.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("leaving while the first range loads still warms the phone's usage cache", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    let reads = 0;
    m.engine.handle = async (client, method, params) => {
        if (method !== "usage.summary") return handle.call(m.engine, client, method, params);
        await (++reads === 1 ? first : second).promise;
        return JSON.parse(usageReply(JSON.stringify({ method, params, id: 1 }))!).result;
    };
    try {
        await until(() => p.views.get("list")?.rows.length);
        const open = () => p.tell("open", "usage", "usage", "{}");
        open();
        await until(() => reads === 1);
        p.tell("close", "usage");
        first.resolve();
        await until(() => p.storage["cavvy.usage"]);
        open();
        await until(() => reads === 2);
        expect(p.views.get("usage")?.total).toBe("$12.50");
        expect(p.views.get("usage")?.busy).toBe(true);
    } finally { first.resolve(); second.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("forgetting a machine invalidates pending usage from a closed page", async () => {
    const m = await startMachine();
    const p = startPhone(m, { storage: { "phone.machines": JSON.stringify([
        { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
        { key: "Other", name: "Other", id: "second", platform: "darwin" },
    ]) } });
    const handle = m.engine.handle;
    const release = Promise.withResolvers<void>();
    let reads = 0, hold = false;
    m.engine.handle = async (client, method, params) => {
        if (method !== "usage.summary") return handle.call(m.engine, client, method, params);
        if (hold && ++reads === 2) await release.promise;
        return JSON.parse(usageReply(JSON.stringify({ method, params, id: 1 }))!).result;
    };
    try {
        await until(() => p.lists.length >= 2);
        p.tell("open", "usage", "usage", "{}");
        await until(() => p.views.get("usage")?.total === "$25.00");
        hold = true;
        const late = p.run("usage.refresh", {});
        await until(() => reads === 2);
        p.tell("close", "usage");
        await p.run("machine.remove", { key: "Mac" });
        release.resolve();
        await late;
        expect(p.storage["cavvy.usage"]).toBeFalsy();
    } finally { release.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("phone plan limits show a stop below 100%, groups, credits and an expired window", async () => {
    const m = await startMachine();
    const handle = m.engine.handle;
    const at = Date.now() - 2_000;
    m.engine.handle = async (client, method, params) => {
        if (method === "limits.get") return [{ provider: "antigravity", accountId: "default", at, creditBalance: { amount: "3.2", at }, windows: [
            { id: "g1", label: "Gemini weekly", scope: "Gemini", models: ["g"], reached: true, usedPercent: 97 },
            { id: "g2", label: "Gemini daily", scope: "Gemini", models: ["g"], usedPercent: 82, resetsAt: at + 1 },
            { id: "c1", label: "Claude daily", scope: "Claude", models: ["c"], usedPercent: 45 },
        ] }];
        if (method === "limits.refresh") return {};
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "plans", "limits", "{}");
        const page = () => p.views.get("plans");
        await until(() => page()?.plans?.length && !page()?.busy);
        const plan = page().plans[0];
        expect(plan.balance).toBe("3.2 credits remaining");
        expect(plan.partly).toBe("Gemini limit reached");
        expect(plan.reached).toBeUndefined();
        expect(plan.windows[0]).toMatchObject({ group: "Gemini", label: "Weekly", share: 100, pct: "97%", tone: "warn" });
        expect(plan.windows[1]).toMatchObject({ label: "Daily", share: 0, pct: "", tone: "normal" });
        expect(plan.windows[1].group).toBeUndefined();
        expect(plan.windows[1].resets).toMatch(/^Reset /);
        expect(plan.windows[2]).toMatchObject({ group: "Claude", label: "Daily", share: 45, pct: "45%" });
    } finally { p.end(); await m.stop(); }
});

test("a plan opened while connecting loads once ready and ignores missing figures and dates", async () => {
    const m = await startMachine();
    const handle = m.engine.handle;
    let reads = 0, refreshes = 0, percent = 23;
    m.engine.handle = async (client, method, params) => {
        if (method === "limits.get") {
            reads++;
            return [{ provider: "codex", at: Date.now(), windows: [
                { id: "primary", label: "5-hour", usedPercent: undefined, reached: true },
                { id: "other", label: "Weekly", usedPercent: percent, resetsAt: undefined },
            ] }];
        }
        if (method === "limits.refresh") { refreshes++; return {}; }
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    try {
        p.tell("open", "plans", "limits", "{}");
        const page = () => p.views.get("plans");
        await until(() => p.views.get("list")?.rows.length && page()?.loaded && !page()?.busy);
        expect([reads, refreshes]).toEqual([2, 1]);
        expect(page().plans[0].windows[0]).toMatchObject({ share: 100, pct: "Full" });
        expect(page().plans[0].windows[1]).toMatchObject({ share: 23, pct: "23%", resets: "" });

        p.away = true;
        p.tell("line", [m.id], true);
        p.drop();
        await until(() => !p.views.get("list").machines[0].up);
        expect(page().plans[0].windows[1].share).toBe(23);
        percent = 68;
        p.away = false;
        p.tell("line", [], false);
        await until(() => page().plans[0].windows[1].share === 68 && !page().busy);
        expect([reads, refreshes]).toEqual([4, 2]);
    } finally { p.end(); await m.stop(); }
}, 15_000);

test("a saved plan with a null reset time still shows its reported figure offline", async () => {
    const m = await startMachine();
    const p = startPhone(m, { away: true, storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "cavvy.limits": JSON.stringify({ Mac: { providers: [], limits: [
            { provider: "codex", at: 1, windows: [{ id: "weekly", label: "Weekly", usedPercent: 53, resetsAt: null }] },
        ] } }),
    } });
    try {
        p.tell("open", "plans", "limits", "{}");
        await until(() => p.views.get("plans")?.plans.length);
        expect(p.views.get("plans").plans[0].windows[0]).toMatchObject({ pct: "53%", share: 53, resets: "" });
    } finally { p.end(); await m.stop(); }
});

for (const later of ["refreshed", "forgotten"]) test(`a late plan read is discarded after that machine was ${later}`, async () => {
    const m = await startMachine();
    const handle = m.engine.handle;
    let pct = 11;
    const gate = Promise.withResolvers<void>();
    let held = false, holdLast = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "limits.get") {
            const usedPercent = pct;
            if (holdLast) { holdLast = false; held = true; await gate.promise; }
            return [{ provider: "codex", at: Date.now(), windows: [{ id: "primary", label: "5-hour", usedPercent }] }];
        }
        if (method === "limits.refresh") { holdLast = pct === 22; return {}; }
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "plans", "limits", "{}");
        await until(() => p.views.get("plans")?.plans.length && !p.views.get("plans").busy);
        pct = 22;
        const slow = p.run("limits.refresh", {});
        await until(() => held);
        p.tell("close", "plans");
        if (later === "forgotten") await p.run("machine.remove", { key: "Mac" });
        else {
            pct = 33;
            p.tell("open", "new", "limits", "{}");
            await until(() => p.views.get("new")?.plans[0]?.windows[0].share === 33);
        }
        gate.resolve();
        await slow;
        const saved = JSON.parse(p.storage["cavvy.limits"] ?? "{}");
        if (later === "forgotten") expect(saved).not.toHaveProperty("Mac");
        else {
            expect(saved.Mac.limits[0].windows[0].usedPercent).toBe(33);
            expect(p.views.get("new").plans[0].windows[0].share).toBe(33);
        }
    } finally { gate.resolve(); p.end(); await m.stop(); }
}, 15_000);
