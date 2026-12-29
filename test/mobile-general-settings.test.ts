import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { PageRow } from "../mobile/core/src/page";

async function settings() {
    const m = await startMachine();
    const p = startPhone(m);
    const writes: unknown[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, name, params) => {
        if (name === "settings.update") writes.push((params as any).patch);
        if (name === "editors.list") return { editors: [
            { id: "code", name: "Code", installed: false, lines: false },
            { id: "other", name: "Other", installed: false, lines: false },
            { id: "bundle", name: "App", installed: true, lines: false },
            { id: "finder", name: "Finder", installed: true, lines: false },
            { id: "full", name: "Full", installed: true, lines: true },
        ] } as never;
        const answer = await handle.call(m.engine, client, name, params);
        if (name === "settings.get" || name === "settings.update") {
            return { ...(answer as object), editor: "code", keepAwake: true, keepAwakeUnavailable: true } as never;
        }
        return answer;
    };
    const row = (id: string) => p.views.get("settings")?.sections.flatMap((s: any) => s.rows).find((r: PageRow) => r.id === id);
    const open = async (which: string) => {
        p.tell("open", "settings", `page:${which}`, JSON.stringify({ key: "Mac" }));
        await until(() => row(which === "conversation" ? "editor" : "mode"));
    };
    const close = () => {
        p.tell("close", "settings");
        p.views.delete("settings");
    };
    return {
        open, close, writes, row,
        tap(item: PageRow, change: object) {
            const [name, args] = item.do!;
            return p.run(name, { ...args, ...change });
        },
        async stop() {
            p.end();
            await m.stop();
        },
        ready: () => until(() => p.views.get("list")?.rows.length),
    };
}

test("a mid-turn message can steer or queue, and a stale choice never writes an invalid mode", async () => {
    const s = await settings();
    try {
        await s.ready();
        await s.open("conversation");
        const pick = () => s.row("follow");
        expect(pick().options).toEqual([{ id: "steer", label: "Steer the current turn" }, { id: "queue", label: "Queue for after it" }]);
        for (const value of ["queue", "steer"]) {
            await s.tap(pick(), { value });
            expect(pick().value).toBe(value);
        }
        await s.tap(pick(), { value: "held" });
        expect(s.writes).toEqual([{ followUpBehavior: "queue" }, { followUpBehavior: "steer" }]);
    } finally { await s.stop(); }
}, 30_000);

test("General keeps the missing editor and leaves unavailable options untouched", async () => {
    const s = await settings();
    try {
        await s.ready();
        await s.open("conversation");
        expect(s.row("editor").value).toBe("code");
        expect(s.row("editor").options.map((o: any) => [o.label, o.detail])).toEqual([
            ["None", undefined], ["Code", "(not found)"], ["App", "(without line numbers)"],
            ["Finder", undefined], ["Full", undefined],
        ]);
        expect(s.row("awake")).toMatchObject({ on: false, off: true });
        await s.tap(s.row("awake"), { on: false });
        expect(s.row("settle").options.map((o: any) => o.label)).toEqual(["Off", "1 day", "3 days", "7 days", "14 days"]);
        await s.tap(s.row("settle"), { value: "0" });
        expect(s.row("settle").value).toBe("0");
        await s.tap(s.row("settle"), { value: "1" });
        expect(s.row("settle").value).toBe("1");
        expect(s.writes).toEqual([{ autoSettleDays: 0 }, { autoSettleDays: 1 }]);
    } finally {
        await s.stop();
    }
}, 15_000);

for (const [which, id, change] of [
    ["conversation", "settle", { value: "3" }],
    ["conversation", "compact", { on: false }],
    ["defaults", "mode", { value: "plan" }],
] as const) test(`closing ${which} retires its ${id} action even if another page opens`, async () => {
    const s = await settings();
    try {
        await s.ready();
        await s.open(which);
        const old = s.row(id);
        s.close();
        await s.open(which);
        await expect(s.tap(old, change)).rejects.toThrow("no action");
        expect(s.writes).toEqual([]);
        await s.tap(s.row(id), change);
        expect(s.writes).toHaveLength(1);
    } finally {
        await s.stop();
    }
}, 15_000);

for (const response of ["late", "failed"]) test(`a ${response} provider list never offers a CLI or missing model as a reviewer`, async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const providers = Promise.withResolvers<void>();
    const handle = m.engine.handle;
    const ids = ["claude-code", "claude-code@router", "mock", "gone", "local"];
    const refs = ids.map((id) => `${id}:sample`);
    const writes: unknown[] = [];
    m.engine.handle = async (client, method, params) => {
        if (method === "models.list") return ids.map((provider, i) => ({
            provider, providerName: provider, status: "ok", billing: provider === "local" ? "local" : "api",
            models: [{ provider, id: "sample", name: "Sample", ref: refs[i] }],
        })) as never;
        if (method === "providers.list") {
            await providers.promise;
            if (response === "failed") throw new Error("Could not list providers");
            return [{ id: "claude-code", kind: "agent" }, { id: "mock", kind: "openai" }, { id: "local", kind: "openai" }] as never;
        }
        if (method === "settings.update") writes.push((params as any).patch);
        const result = await handle.call(m.engine, client, method, params);
        return method === "settings.get" ? { ...(result as object), reviewModel: refs[1] } as never : result;
    };
    const row = (id: string) => p.views.get("defaults")?.sections.flatMap((s: any) => s.rows).find((r: PageRow) => r.id === id);
    const choices = (id: string) => row(id)?.options.filter((o: any) => !o.off).map((o: any) => o.id);
    try {
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "defaults", "page:defaults", JSON.stringify({ key: "Mac" }));
        await until(() => choices("small")?.includes("local:sample"));
        expect(choices("model")).toEqual(["", ...refs]);
        expect(choices("small")).toEqual(["", ...refs]);
        expect(choices("review")).toEqual([""]);
        expect(row("review").value).toBe("claude-code@router:sample");
        expect(row("review").options[1]).toMatchObject({ id: "claude-code@router:sample", label: "Sample", off: true });
        providers.resolve();
        if (response === "failed") {
            await until(() => p.views.get("defaults")?.error?.includes("Could not list providers"));
            expect(choices("review")).toEqual([""]);
            expect(choices("small")).toEqual(["", ...refs]);
            expect(writes).toEqual([]);
            return;
        }
        await until(() => choices("review").includes("mock:sample"));
        expect(choices("review")).toEqual(["", "mock:sample", "local:sample"]);
        const [act, args] = row("review").do;
        await p.run(act, { ...args, value: "claude-code:sample" });
        expect(writes).toEqual([]);
        await p.run(act, { ...args, value: "mock:sample" });
        await p.run(act, { ...args, value: "" });
        expect(writes).toEqual([{ reviewModel: "mock:sample" }, { reviewModel: "" }]);
    } finally {
        providers.resolve();
        p.end();
        await m.stop();
    }
}, 15_000);
