import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("the phone shows every search choice and restores the previous one after a failed save", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const writes: string[] = [];
    m.engine.handle = async (client, method, params) => {
        if (method === "settings.update") {
            const choice = (params as any).patch.webSearch;
            writes.push(choice);
            if (choice === "brave") throw new Error("Read-only settings");
        }
        return handle.call(m.engine, client, method, params);
    };
    const row = () => p.views.get("conversation")?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === "web");
    const pick = (value: string) => p.run(row().do[0], { ...row().do[1], value });
    const show = () => p.tell("open", "conversation", "page:conversation", JSON.stringify({ key: "Mac" }));
    try {
        await until(() => p.views.get("list")?.rows.length);
        show();
        await until(() => row()?.value === "auto");
        expect(row().options.map(({ id, label }: any) => [id, label])).toEqual([
            ["auto", "Automatic"], ["anthropic", "Anthropic (built in)"], ["brave", "Brave"],
            ["tavily", "Tavily"], ["duckduckgo", "DuckDuckGo"], ["off", "Off"],
        ]);
        await pick("off");
        expect(row().value).toBe("off");
        await pick("brave");
        expect(row().value).toBe("off");
        expect(writes).toEqual(["off", "brave"]);
        p.tell("close", "conversation");
        show();
        await until(() => row()?.value === "off");
    } finally {
        p.end();
        await m.stop();
    }
}, 15_000);
