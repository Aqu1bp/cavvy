import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { PageRow } from "../mobile/core/src/page";

test("only a live deleted row restores, once, and a late reply cannot change a reopened list", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    let finish: (() => void) | undefined;
    try {
        const restored: string[] = [];
        let reads = 0;
        const handle = m.engine.handle;
        m.engine.handle = async (client, name, params) => {
            if (name === "sessions.trash") return [{ id: "same", title: "Deleted", deletedAt: ++reads }] as never;
            if (name === "session.restore") {
                restored.push((params as { id: string }).id);
                if (restored.length === 1) await new Promise<void>((resolve) => finish = resolve);
                return null as never;
            }
            return handle.call(m.engine, client, name, params);
        };
        const row = (): PageRow => p.views.get("trash")?.sections[0]?.rows[0];
        const tap = (button: PageRow) => p.run(button.do![0], button.do![1]);
        const show = async () => {
            p.tell("open", "trash", "page:deleted", "{}");
            await until(() => row()?.value === "Restore");
        };
        await until(() => p.views.get("list")?.rows.length);
        await show();
        const first = row();
        const pending = tap(first);
        await until(() => finish && row().busy);
        await tap(first);
        p.tell("close", "trash");
        p.views.delete("trash");
        await show();
        finish!();
        await pending;
        expect(row().value).toBe("Restore");
        expect(restored).toEqual(["same"]);
        await expect(tap(first)).rejects.toThrow("no action");
        const next = row();
        await tap(next);
        await until(() => row().value === "Open");
        await tap(next);
        expect(restored).toEqual(["same", "same"]);
        expect(await tap(row())).toEqual({ open: "same" });
    } finally {
        finish?.();
        p.end();
        await m.stop();
    }
});

test("opening before connecting still lists, restores and opens a deleted chat", async () => {
    const m = await startMachine();
    try {
        const id = m.session;
        await m.handle("session.rename", { id, title: "Bring this one back" });
        await until(() => m.engine.runtimes.get(id)?.idle);
        await m.handle("session.delete", { id });
        const p = startPhone(m);
        try {
            expect(p.requests).toEqual([]);
            p.tell("open", "trash", "page:deleted", "{}");
            const row = () => p.views.get("trash")?.sections[0]?.rows[0];
            const tap = () => p.run(row().do[0], row().do[1]);
            await until(() => row()?.value === "Restore");
            expect(row().label).toBe("Bring this one back");
            await tap();
            await until(() => row().value === "Open");
            const result = await tap();
            expect(result).toEqual({ open: id });
            await until(() => p.views.get("list")?.rows.some((r: any) => r.id === id));
            p.tell("open", "chat", "session", JSON.stringify({ id }));
            await p.run("activate", { id });
            expect(await until(() => p.views.get("chat")?.turns?.length)).toBeGreaterThan(0);
            expect(await m.handle("sessions.trash", {})).toEqual([]);
        } finally {
            p.end();
        }
    } finally {
        await m.stop();
    }
});
