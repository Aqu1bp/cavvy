import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("model search is local to its sheet, matches the hidden id and keeps available favorites in saved order", async () => {
    const models: { provider: string; id: string; name: string; deprecated?: boolean }[] = ["Opus", "Sonnet", "Haiku"].map((name) => ({ id: "mock-" + name.toLowerCase(), provider: "mock", name: "Mock " + name }));
    models.push({ id: "variant-3", provider: "mock", name: "Sky (v9-123)" });
    const m = await startMachine(undefined, { project: initProject, models: () => models.slice() });
    const p = startPhone(m);
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        await until(() => p.views.get("home")?.git && !p.views.get("home").asking);
        p.tell("open", "catalog", "models", "{}");
        const catalog = () => p.views.get("catalog");
        await until(() => catalog()?.groups.some((g: any) => g.provider === "mock" && g.models.some((row: any) => row.name === "Sky")));
        for (const ref of ["mock:variant-3", "mock:gone", "mock:mock-opus"]) await p.run("favorite", { ref });
        expect(catalog().favorites).toEqual(["mock:variant-3", "mock:mock-opus"]);
        const prior = catalog();
        const reads = () => [...p.sockets.values()].flatMap((s) => [...s.asked.values()]).filter((m) => m === "models.list");
        const asked = reads().length;
        p.tell("open", "other", "models", "{}");
        const second = () => p.views.get("other");
        await until(() => second()?.version);
        const find = (v: any, text: string) => p.run(v.ask, { version: v.version, text });
        const refs = async (v: any, text: string) => {
            const result = await find(v, text);
            expect(Object.keys(result).sort()).toEqual(["groups", "text", "version"]);
            expect(result.version).toBe(v.version);
            expect(result.text).toBe(text);
            expect(result.groups.length).toBe(v.groups.length);
            return result.groups.flatMap((rows: number[] | true, i: number) => {
                const all = v.groups[i].models.map((m: any) => m.ref);
                return rows === true ? all : rows.map((j) => all[j]);
            });
        };
        expect(await refs(prior, "SNNT")).toEqual(["mock:mock-sonnet"]);
        expect(await refs(second(), "variant-3")).toEqual(["mock:variant-3"]);
        expect(await refs(prior, "V9123")).toEqual(["mock:variant-3"]);
        expect(await refs(prior, "nothingmatches")).toEqual([]);
        expect(await find(second(), "")).toBeNull();
        expect((await find(prior, "mock")).groups[prior.groups.findIndex((g: any) => g.provider === "mock")]).toBe(true);
        expect(catalog()).toBe(prior);
        await p.run("models.several", { on: true });
        await p.run("models.pick", { ref: "mock:mock-sonnet" });
        expect(catalog().picks).toContain("mock:mock-sonnet");
        expect(catalog().version).toBe(prior.version);
        expect(await refs(prior, "snnt")).toEqual(["mock:mock-sonnet"]);
        expect(reads()).toHaveLength(asked);
        expect(await p.run(second().ask, { text: "snnt", version: prior.version })).toBeNull();
        p.tell("close", "catalog");
        await expect(find(prior, "snnt")).rejects.toThrow("no action");
        const old = second();
        expect(await refs(old, "variant")).toEqual(["mock:variant-3"]);
        models.pop();
        await m.handle("models.list", { refresh: true });
        await until(() => second().version !== old.version);
        expect(await find(old, "variant")).toBeNull();
        expect(await refs(second(), "variant")).toEqual([]);
        expect(second().favorites).toEqual(["mock:mock-opus"]);
        expect(await refs(second(), "snnt")).toEqual(["mock:mock-sonnet"]);
        // Same row count and same refs. A changed alias must invalidate the previous answers too.
        const beforeRename = second();
        models[1] = { ...models[1]!, name: "Blue Bird" };
        await m.handle("models.list", { refresh: true });
        await until(() => second().version !== beforeRename.version);
        expect(await find(beforeRename, "blue")).toBeNull();
        expect(await refs(second(), "blue")).toEqual(["mock:mock-sonnet"]);
        const beforeRetiring = second();
        models[1] = { ...models[1]!, deprecated: true };
        await m.handle("models.list", { refresh: true });
        await until(() => second().version !== beforeRetiring.version);
        expect(await refs(second(), "blue")).toEqual([]);
        expect(await refs(second(), "opus")).toEqual(["mock:mock-opus"]);
    } finally { p.end(); await m.stop(); }
}, 30_000);
