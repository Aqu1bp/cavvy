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

test("Ask and Start as one require the full selection, on one project, in the order it was picked", async () => {
    const m = await startMachine(), p = startPhone(m);
    const id = m.session;
    const handle = m.engine.handle;
    const row = (key: string, at: number, project = m.cwd): SuggestionRow => ({ session: id, id: key, title: key, project, at });
    let rows = [row("new", 3), row("old", 2), row("other", 1, "/b")];
    let read = 0;
    const gate = Promise.withResolvers<void>();
    m.engine.handle = async (c, method, params) => {
        if (method === "suggestions.list") return { rows, silent: [] } as never;
        if (method === "session.suggestionCard") {
            const task = (params as { suggestionId: string }).suggestionId;
            read++;
            await gate.promise;
            return { suggestion: { id: task, title: task, prompt: "Do " + task, why: "Check", state: "pending", at: 1 }, from: { cwd: m.cwd, git: false } } as never;
        }
        return handle.call(m.engine, c, method, params);
    };
    const pick = (action: string, ...keys: string[]) => p.run("suggested." + action, { keys: keys.map((k) => id + "#" + k) });
    try {
        await until(() => p.views.get("list")?.rows?.some((r: any) => r.id === id));
        p.tell("open", "tasks", "suggested", "{}");
        await until(() => p.views.get("tasks")?.total === 3);
        for (const action of ["ask", "together"]) {
            await expect(pick(action, "old", "other")).rejects.toThrow("one project");
            await expect(pick(action, "old", "gone")).rejects.toThrow("Pick");
            await expect(pick(action, "old", "old")).rejects.toThrow("Pick");
            await expect(p.run("suggested." + action, { keys: [id + "#old", id + "#new"], project: "Other\n" + m.cwd })).rejects.toThrow("Pick");
        }
        await expect(pick("together", "old")).rejects.toThrow("Pick");
        expect(read).toBe(0);
        const pending = pick("together", "old", "new");
        await until(() => read === 2);
        const all = rows;
        rows = [rows[0]!];
        await p.run("suggested.again", {});
        gate.resolve();
        await expect(pending).rejects.toThrow("Pick");
        rows = all;
        await p.run("suggested.again", {});
        const first = await pick("together", "old", "new");
        p.tell("open", "card", "suggestion", JSON.stringify({ id, task: first.task }));
        await until(() => p.views.get("card")?.prompt);
        expect(p.views.get("card").title).toBe("old and 1 more");
        expect(p.views.get("card").prompt).toContain("## 1. old\n\nDo old\n\n## 2. new\n\nDo new");
        p.tell("open", "box", "box", "{}");
        const project = p.views.get("tasks").groups[0].rows[0].project;
        expect(await p.run("suggested.ask", { keys: [id + "#old", id + "#new"], project })).toEqual({ home: true });
        await until(() => p.views.get("box")?.text);
        expect(p.views.get("box").text).toBe('@"old" @"new" ');
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 15_000);
