import { expect, test } from "bun:test";
import { ago } from "../gui/src/lib/format";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("recently deleted uses the same date and relative wording as the Mac", async () => {
    const m = await startMachine();
    const phone = startPhone(m);
    try {
        const now = Date.now();
        // A machine can answer with older rows. A calendar date is already complete.
        const dates = [now, now - 300_000, now - 8 * 86_400_000, now - 400 * 86_400_000];
        const handle = m.engine.handle;
        m.engine.handle = async (client, method, params) => {
            if (method === "sessions.trash") return dates.map((deletedAt, i) => ({ id: String(i), title: "Task", deletedAt }));
            return handle.call(m.engine, client, method, params);
        };
        await until(() => phone.views.get("list")?.rows.length);
        phone.tell("open", "trash", "page:deleted", "{}");
        const rows = () => phone.views.get("trash")?.sections[0]?.rows;
        await until(() => rows()?.length === dates.length);
        expect(rows().map((row: any) => row.detail.split("Deleted ").at(-1))).toEqual([
            "just now", "5m ago", ago(dates[2]!, now), ago(dates[3]!, now),
        ]);
    } finally {
        phone.end();
        await m.stop();
    }
});
