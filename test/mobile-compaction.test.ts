import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("a late idle choice cannot replace the saved preference while automatic compaction is off", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const writes: unknown[] = [];
    m.engine.handle = async (client, method, params) => {
        if (method === "settings.update") writes.push((params as any).patch);
        return handle.call(m.engine, client, method, params);
    };
    const row = (id: string) => p.views.get("general")?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
    const show = () => p.tell("open", "general", "page:conversation", JSON.stringify({ key: "Mac" }));
    const toggle = (on: boolean) => p.run(row("compact").do[0], { ...row("compact").do[1], on });
    try {
        await until(() => p.views.get("list")?.rows.length);
        show();
        await until(() => row("idle")?.value === "hour");
        const [name, args] = row("idle").do;
        const pick = (value: string) => p.run(name, { ...args, value });
        expect(row("idle").options.map((o: any) => o.id)).toEqual(["hour", "always", "off"]);
        await pick("always");
        await toggle(false);
        expect(row("idle")).toMatchObject({ value: "off", off: true });
        await pick("off");
        await toggle(true);
        expect(row("idle").value).toBe("always");
        await pick("off");
        expect(row("idle").value).toBe("off");
        await pick("hour");
        expect(writes).toEqual([
            { idleCompaction: "always" }, { autoCompact: false }, { autoCompact: true },
            { idleCompaction: false }, { idleCompaction: true },
        ]);
        p.tell("close", "general");
        show();
        await until(() => row("idle")?.value === "hour");
    } finally {
        p.end();
        await m.stop();
    }
}, 15_000);
