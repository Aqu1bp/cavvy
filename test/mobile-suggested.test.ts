import { expect, test } from "bun:test";
import type { SuggestionRow } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("Suggested filters by project, searches live titles and sorts beyond a search", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const note = (title: string, rank: number) => ({ level: "later", kind: "tests", title, text: "Extra coverage", rank } as const);
    let rows: SuggestionRow[] = [
        { session: "other", id: "a", title: "Original", project: "/a", at: 4, note: note("Other task", 1) },
        { session: m.session, id: "b", title: "Original", project: "/b", at: 3, note: note("Reviewed", 2) },
        { session: "third", id: "c", title: "Fresh", project: "/b", at: 2 },
    ];
    m.engine.handle = async (client, method, params) => {
        if (method === "suggestions.list") return { rows, silent: [] } as never;
        return handle.call(m.engine, client, method, params);
    };
    const page = () => p.views.get("suggested");
    const matches = () => page()?.groups?.flatMap((g: any) => g.rows);
    const open = () => p.tell("open", "suggested", "suggested", "{}");
    try {
        await until(() => p.views.get("list")?.rows?.some((r: any) => r.id === m.session));
        await m.handle("session.rename", { id: m.session, title: "Yellow" });
        open();
        await until(() => page()?.total === 3);
        expect(page().projects.map((x: any) => [x.name, x.n])).toEqual([["b", 2], ["a", 1]]);
        await p.run("suggested.find", { text: "orig EXTRA yellow reviewed" });
        await until(() => matches()?.length === 1);
        expect(matches()[0]).toMatchObject({ n: 2, title: "Reviewed", kind: { label: "Tests" } });
        await m.handle("session.rename", { id: m.session, title: "Purple" });
        await until(() => page().empty === "Nothing matches");
        await p.run("suggested.find", { text: "purple" });
        await p.run("suggested.project", { key: page().projects[0].key });
        await until(() => matches()[0]?.n === 1);
        p.tell("open", "sort", "suggested-sort", "{}");
        await until(() => p.views.get("sort")?.keys);
        expect(p.views.get("sort")).toMatchObject({ title: "Sort 1 task?", keys: ["third#c"] });
        p.tell("close", "sort");
        p.tell("close", "suggested");
        open();
        await until(() => matches()?.length === 2);
        expect(page().project.name).toBe("b");
        rows = rows.slice(0, 1);
        await p.run("suggested.again", {});
        await until(() => page().total === 1);
        expect(page().project).toBeUndefined();
        expect(matches()[0].title).toBe("Other task");
        p.tell("open", "sort", "suggested-sort", "{}");
        await until(() => p.views.get("sort")?.yes === "Check");
        expect(p.views.get("sort")).toMatchObject({ title: "Check 1 task again?", keys: ["other#a"] });
    } finally {
        p.end();
        await m.stop();
    }
}, 30_000);


test("two machines with the same project path have separate task lists", async () => {
    const m = await startMachine();
    const p = startPhone(m, { storage: { "phone.machines": JSON.stringify([
        { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
        { key: "Other", name: "Other", id: "second", platform: "darwin" },
    ]) } });
    const handle = m.engine.handle;
    let n = 0;
    m.engine.handle = async (client, method, params) => {
        if (method !== "suggestions.list") return handle.call(m.engine, client, method, params);
        return { rows: [{ session: "session-" + ++n, id: "a", title: "Task", at: 1, project: "/code" }], silent: [] } as never;
    };
    const page = () => p.views.get("suggested");
    try {
        await until(() => p.lists.length >= 2);
        p.tell("open", "suggested", "suggested", "{}");
        await until(() => page()?.total === 2);
        expect(page().projects.map((x: any) => x.on).sort()).toEqual(["Mac", "Other"]);
        const key = page().projects.find((x: any) => x.on === "Other").key;
        await p.run("suggested.project", { key });
        await until(() => page().project?.key === key);
        expect(page().groups[0].rows).toHaveLength(1);
        expect(page().groups[0].rows[0].project).toBe(key);
    } finally {
        p.end();
        await m.stop();
    }
}, 30_000);
