import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("Home offers only commands that work there and edits just the token", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    try {
        mkdirSync(join(m.cwd, "team docs"));
        writeFileSync(join(m.cwd, "team docs/index.md"), "Index");
        const home: boolean[] = [];
        const handle = m.engine.handle.bind(m.engine);
        m.engine.handle = async (client, name, params) => {
            if (name === "commands.list") home.push((params as { home: boolean }).home);
            return handle(client, name, params);
        };
        await until(() => p.views.get("list")?.rows.length);
        for (const v of ["home", "box"]) p.tell("open", v, v, "{}");
        await p.run("start.on", {});
        await until(() => p.views.get("home")?.cwd === m.cwd);
        const draft = p.views.get("box").draft;
        p.tell("open", "menu", "completions", JSON.stringify({ draft }));
        const menu = () => p.views.get("menu");
        let rev = 0;
        function ask(text: string, cursor = text.length) {
            p.tell("call", 0, "complete:menu", JSON.stringify({ text, cursor, rev: ++rev }));
        }
        ask("/");
        await until(() => menu()?.picks?.length);
        const names = menu().picks.map((x: any) => x.name);
        expect(names).not.toContain("/compact");
        expect(names).not.toContain("/rewind");
        expect(home).toEqual([true]);
        ask("/co");
        expect(home).toEqual([true]);
        // The previous list is already available before a new server reply can arrive.
        p.tell("close", "menu");
        p.tell("open", "menu", "completions", JSON.stringify({ draft }));
        ask("/");
        expect(menu().picks.map((x: any) => x.name)).toEqual(names);
        expect(home).toEqual([true]);
        const prefix = "📚 " + "please read ".repeat(25);
        ask(prefix + "@team");
        await until(() => menu()?.picks?.some((x: any) => x.name === "team docs/"));
        const dir = menu().picks.find((x: any) => x.name === "team docs/");
        expect(dir.insert).toBe('@"team docs/"');
        expect(dir.at).toBe(prefix.length + dir.insert.length - 1);
        expect(menu().start).toBe(prefix.length);
        expect(JSON.stringify(menu())).not.toContain("please read");
        expect(home).toEqual([true]);
        const text = prefix + '@"team docs/in" next';
        ask(text, text.indexOf('" next'));
        await until(() => menu()?.rev === rev && menu().picks.length && menu().picks[0].name === "team docs/index.md");
        const { start, end, picks } = menu();
        expect(text.slice(0, start) + picks[0].insert + text.slice(end)).toBe(prefix + '@"team docs/index.md" next');
        p.tell("close", "menu");
        await expect(p.run("complete:menu", {})).rejects.toThrow("no action");
    } finally { p.end(); await m.stop(); }
}, 20_000);

test("a full file menu leaves space for resources, rejects late replies and refreshes skills", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const held = Promise.withResolvers<string[]>();
    try {
        const handle = m.engine.handle.bind(m.engine);
        const seen: string[] = [];
        let commands = 0;
        const mcp = [{ name: "docs", status: "connected", source: "project", resources: 1, tools: 0, prompts: 1 }];
        m.engine.handle = async (client, name, raw) => {
            const query = (raw as { query?: string }).query ?? "";
            if (name === "session.open") {
                const snap = await handle(client, name, raw) as any;
                return { ...snap, state: { ...snap.state, mcp } };
            }
            if (name === "commands.list") return [{ name: "pdf" + ++commands, skill: true, description: "Read" }] as never;
            if (name === "session.mcpResources") return [{ server: "docs", uri: "guide", mention: "docs:guide", name: "Guide" }] as never;
            if (name === "suggestions.find") return [] as never;
            if (name === "fs.mentions") {
                seen.push(query);
                if (query === "old") return await held.promise as never;
                return Array.from({ length: 12 }, (_, i) => "src/main" + i) as never;
            }
            return handle(client, name, raw);
        };
        const id = m.session;
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.cwd);
        p.tell("open", "menu", "completions", JSON.stringify({ id, draft: id }));
        const menu = () => p.views.get("menu");
        let rev = 0;
        const ask = (text: string) => p.tell("call", 0, "complete:menu", JSON.stringify({ text, cursor: text.length, rev: ++rev }));
        ask("@old");
        await until(() => seen.includes("old"));
        ask("@m");
        ask("@ma");
        ask("@main");
        await until(() => menu().rev === rev && menu().picks.length === 12);
        expect(menu().picks[11]).toMatchObject({ kind: "resource", name: "Guide", insert: "@docs:guide " });
        expect(seen.at(-1)).toBe("main");
        ask("@docs:");
        await until(() => menu().picks[0]?.name === "Guide");
        const latest = menu();
        held.resolve(["stale.txt"]);
        const socket = [...p.sockets.values()].find((w) => !w.watch && !w.lane)!;
        await until(() => socket.answers.filter((s) => s === "fs.mentions").length === seen.length);
        expect(menu()).toBe(latest);
        ask("use $p");
        await until(() => menu().picks[0]?.name === "$pdf1");
        expect(menu().picks[0].insert).toBe("$pdf1 ");
        const key = [...p.sockets].find(([, w]) => w === socket)![0];
        let seq = 9999;
        const change = (patch: object) => {
            const ops = [{ op: "state", patch: { mcp: [{ ...mcp[0], ...patch }] } }];
            p.tell("socket", key, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, seq: ++seq, ops } }));
        };
        const active = menu();
        change({ status: "connecting", resources: 0 });
        await Bun.sleep(100);
        expect(menu()).toBe(active);
        expect(commands).toBe(1);
        change({ prompts: 2 });
        await until(() => menu().picks[0]?.name === "$pdf2");
        expect(commands).toBe(2);
    } finally { held.resolve([]); p.end(); await m.stop(); }
}, 20_000);
