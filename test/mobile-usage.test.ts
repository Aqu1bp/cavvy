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
