import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
        const discover = rows("main").find((r: any) => r.id === "discover").go;
        open("listings", discover[0], discover[1]);
        expect(matches()).toHaveLength(199);
        expect(matches()).not.toContain("Item 0");
        await search("Testing");
        expect(matches()).toHaveLength(40);
        await search(" needle ");
        expect(matches()).toEqual(["Item 1", "Item 6", "Item 199"]);
        const go = rows("listings")[2].go;
        open("details", go[0], go[1]);
        const scopes = () => rows("details").filter((r: any) => r.do?.[0].startsWith("plugin.scope:")).map((r: any) => r.id);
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

test("reopening Plugins in another project does not expose the previous project's actions while loading or after a refusal", async () => {
    const m = await startMachine();
    const second = join(m.dir, "second");
    mkdirSync(second);
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]),
        "phone.project.Mac": m.cwd,
    } });
    const pending = Promise.withResolvers<void>();
    const actions: string[] = [], reads: string[] = [];
    const handle = m.engine.handle;
    m.engine.handle = async (client, method, params) => {
        if (!method.startsWith("plugins.")) return handle.call(m.engine, client, method, params);
        const { cwd } = params as { cwd: string };
        if (method === "plugins.list") {
            reads.push(cwd);
            if (cwd === second && reads.length === 2) {
                await pending.promise;
                throw new Error("Can't list these plugins");
            }
        } else actions.push(cwd);
        const counts = { commands: 0, agents: 0, skills: 1, hooks: 0, mcpServers: 0, lspServers: 0 };
        const plugin = { name: "Example", id: "example@demo", marketplace: "demo", errors: [], enabled: true, scopes: { project: true }, installed: { version: "1", installedAt: "", lastUpdated: "", counts } };
        return { plugins: [plugin], marketplaces: [], trusted: true, cwd, message: "Changed" };
    };
    const open = () => p.tell("open", "plugins", "page:plugins", JSON.stringify({ key: "Mac" }));
    const view = () => p.views.get("plugins");
    const toggle = () => view()?.sections.flatMap((s: any) => s.rows).find((r: any) => r.k === "toggle")?.do;
    try {
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        await until(() => p.views.get("home")?.cwd === m.cwd && !p.views.get("home").asking);
        open();
        const first = await until(toggle);
        expect(reads).toEqual([m.cwd]);
        p.tell("close", "plugins");
        await p.run("project", { path: second });
        await until(() => p.views.get("home").cwd === second && !p.views.get("home").asking);
        open();
        await until(() => reads.length === 2);
        expect(reads[1]).toBe(second);
        expect(view().loading).toBe(true);
        expect(toggle()).toBeUndefined();
        pending.resolve();
        await until(() => view().error);
        expect(toggle()).toBeUndefined();
        open();
        const next = await until(toggle);
        await expect(p.run(first[0], first[1])).rejects.toThrow("no action " + first[0]);
        expect(actions).toEqual([]);
        await p.run(next[0], next[1]);
        expect(actions).toEqual([second]);
        // The session is in the first checkout even though Home was left on the second.
        await p.run("activate", { id: m.session });
        open();
        const active = await until(toggle);
        expect(reads).toEqual([m.cwd, second, second, m.cwd]);
        await p.run(active[0], active[1]);
        expect(actions).toEqual([second, m.cwd]);
    } finally { pending.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("a late list cannot change the project or permissions on an install and a late install cannot close the next page", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const first = Promise.withResolvers<void>(), install = Promise.withResolvers<void>();
    const handle = m.engine.handle;
    let reads = 0, answered = false;
    const actions: any[] = [];
    m.engine.handle = async (client, method, params) => {
        if (!method.startsWith("plugins.")) return handle.call(m.engine, client, method, params);
        const info: PluginsInfo = JSON.parse(pluginsReply(JSON.stringify({ id: 1, method: "plugins.list" }))!).result;
        if (method === "plugins.list") {
            const n = ++reads;
            if (n === 1) {
                await first.promise;
                answered = true;
            }
            info.plugins[0]!.name = `Listing ${n}`;
            info.trusted = n === 2;
            info.cwd = n === 2 ? "/example/resolved" : "/example/old";
            return info;
        }
        actions.push(params);
        await install.promise;
        return { ...info, message: "Installed" };
    };
    const open = (view: string, [page, params]: any = ["plugins", { key: "Mac" }]) => p.tell("open", view, "page:" + page, JSON.stringify(params));
    const rows = (view: string) => p.views.get(view)?.sections.flatMap((s: any) => s.rows);
    const tap = (button: any) => p.run(button.do[0], button.do[1]);
    try {
        await until(() => p.views.get("list")?.rows.length);
        open("first");
        await until(() => reads === 1);
        open("again");
        const discover = await until(() => rows("again")?.find((r: any) => r.id === "discover"));
        open("catalog", discover.go);
        const entry = rows("catalog").find((r: any) => r.label === "Listing 2");
        open("detail", entry.go);
        await tap(rows("detail").find((r: any) => r.id === "project"));
        const button = () => p.views.get("detail").buttons[0];
        expect(button().label).toBe("Install for this project");
        first.resolve();
        await until(() => answered);
        // A request over the same connection goes behind the old reply.
        await p.run("activate", { id: m.session });
        expect(p.views.get("detail").title).toBe("Listing 2");
        const sent = tap(button());
        await until(() => actions.length === 1);
        expect(button().off).toBe(true);
        await tap(button());
        expect(actions).toEqual([{ id: "item-0@sample", action: "install", scope: "project", cwd: "/example/resolved" }]);
        p.tell("close", "detail");
        open("detail", rows("catalog").find((r: any) => r.id === "item-1@sample").go);
        expect(p.views.get("detail").title).toBe("Item 1");
        install.resolve();
        expect((await sent)?.close).toBeUndefined();
        expect(p.views.get("detail").title).toBe("Item 1");
        expect(actions).toHaveLength(1);
    } finally { first.resolve(); install.resolve(); p.end(); await m.stop(); }
}, 30_000);
