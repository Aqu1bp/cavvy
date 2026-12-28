import { expect, test } from "bun:test";
import { pluginsReply } from "../scripts/native-search/plugins";
import type { PluginsInfo } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("Discover groups by matching size, stays local, and reindexes a replaced catalog", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const requests: string[] = [];
    m.engine.handle = async (client, method, params) => {
        if (!method.startsWith("plugins.")) return handle.call(m.engine, client, method, params);
        requests.push(method);
        const info: PluginsInfo = JSON.parse(pluginsReply(JSON.stringify({ id: 1, method }))!).result;
        info.plugins[0]!.missing = true;
        info.plugins[1]!.description = "Needle";
        info.plugins[6]!.description = "Needle";
        if (requests.length > 1) {
            info.plugins[199]!.description = "Removed";
            info.trusted = true;
            info.cwd = "/example/project";
        }
        return info;
    };
    const open = (id: string, name: string, extra?: object) => p.tell("open", id, "page:" + name, JSON.stringify({ key: "Mac", ...extra }));
    const rows = (id: string) => p.views.get(id)?.sections.flatMap((s: any) => s.rows);
    const matches = () => rows("listings").map((r: any) => r.label);
    const search = (text: string) => p.run(p.views.get("listings").search.do[0], { text });
    try {
        await until(() => p.views.get("list")?.rows.length);
        open("main", "plugins");
        await until(() => rows("main")?.some((r: any) => r.id === "discover"));
        expect(rows("main")[0]).toMatchObject({ label: "Item 0", detail: "Not installed on this machine" });
        open("listings", "discover");
        expect(matches()).toHaveLength(199);
        expect(matches()).not.toContain("Item 0");
        await search("Testing");
        expect(matches()).toHaveLength(40);
        await search(" needle ");
        expect(matches()).toEqual(["Item 1", "Item 6", "Item 199"]);
        const go = rows("listings")[2].go;
        open("details", go[0], go[1]);
        const scopes = () => rows("details").filter((r: any) => r.do?.[0] === "plugin.scope").map((r: any) => r.id);
        expect(scopes()).toEqual(["user"]);
        expect(requests).toEqual(["plugins.list"]);
        open("refresh", "plugins");
        await until(() => matches().length === 2);
        expect(matches()).toEqual(["Item 1", "Item 6"]);
        expect(scopes()).toEqual(["user", "project", "local"]);
        await search("absent");
        expect(matches()).toEqual([]);
        expect(p.views.get("listings").empty).toContain("absent");
        expect(requests).toEqual(["plugins.list", "plugins.list"]);
    } finally {
        p.end();
        await m.stop();
    }
});
