// The phone, the real server and a synthetic Claude Code store in the test home.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeSession } from "./helpers/cli-stores";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function project(length: number) {
    const m = await startMachine();
    const { saveAgentConfig } = await import("../src/providers/registry");
    const stub = join(m.dir, "test-agent");
    writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    saveAgentConfig("claude-code", { path: stub });
    const turns = Array.from({ length }, (_, i) => ({ prompt: `What about section ${i}?`, reply: `Section ${i}: ${"x".repeat(1500)}` }));
    const { id } = claudeSession(process.env.CLAUDE_CONFIG_DIR!, { cwd: m.cwd, title: "A terminal session", turns });
    const p = startPhone(m, { storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: m.id, platform: "darwin" },
            { key: "Other", name: "Other", id: "second", platform: "linux" },
        ]),
        "phone.project.Mac": m.cwd, "phone.project.Other": m.cwd,
    } });
    const imports: any[] = [], opens: string[] = [];
    const handle = m.engine.handle;
    let hold: Promise<void> | undefined, fail = false;
    m.engine.handle = async (client, method, params) => {
        if (method === "cliSessions.import") {
            imports.push(params);
            if (hold) await hold;
            if (fail) {
                fail = false;
                throw new Error("Folder is unavailable");
            }
        }
        if (method === "session.open") opens.push((params as { id: string }).id);
        return handle.call(m.engine, client, method, params);
    };
    const open = async () => {
        await until(() => p.lists.length >= 2);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", { on: "Mac" });
        p.tell("open", "terminal", "page:cli-sessions", "{}");
        return until(() => row()?.do && row());
    };
    const row = () => p.views.get("terminal")?.sections[0]?.rows[0];
    const tap = (r: any) => p.run(r.do[0], r.do[1]);
    return { m, p, imports, opens, row, tap, open, id, refuse: () => { fail = true; }, pause: (pending: Promise<void>) => { hold = pending; }, end: async () => { p.end(); await m.stop(); } };
}

test("import opens the page it received, with the rest available through Show earlier", async () => {
    const f = await project(120);
    try {
        const row = await f.open();
        expect(row.label).toBe("A terminal session");
        const { open } = await f.tap(row);
        expect(open).toBeString();
        f.p.tell("open", "chat", "session", JSON.stringify({ id: open }));
        const view = () => f.p.views.get("chat");
        await until(() => view()?.turns?.length);
        expect(f.opens).not.toContain(open);
        expect(f.imports).toMatchObject([{ cwd: f.m.cwd, source: "claude-code", id: f.id, budget: 16 * 1024 }]);
        expect(view().earlier).toBeGreaterThan(100);
        const last = view().turns.at(-1);
        await f.p.run("earlier", { id: open, all: true });
        await until(() => !view().earlier);
        expect(view().turns).toHaveLength(121);
        expect(view().turns.at(-1)).toBe(last);
    } finally { await f.end(); }
}, 20_000);

test("a saved button cannot import in the same path on a different machine", async () => {
    const f = await project(1);
    try {
        const row = await f.open();
        await f.p.run("start.on", { on: "Other" });
        await f.tap(row);
        expect(f.imports).toHaveLength(0);
        await until(() => f.row()?.do && f.row().do[1].revision !== row.do[1].revision);
        expect((await f.tap(f.row()))?.open).toBeString();
        expect(f.imports).toHaveLength(1);
    } finally { await f.end(); }
}, 20_000);

for (const leave of ["back", "machine"]) {
    test(`an import sent once for two taps cannot pull the phone back after a change of ${leave}`, async () => {
        const f = await project(1);
        const held = Promise.withResolvers<void>();
        try {
            const row = await f.open();
            f.pause(held.promise);
            const first = f.tap(row), second = f.tap(row);
            await until(() => f.imports.length);
            if (leave === "back") f.p.tell("close", "terminal");
            else await f.p.run("start.on", { on: "Other" });
            held.resolve();
            const answers = await Promise.all([first, second]);
            expect(f.imports).toHaveLength(1);
            expect(answers.every((r) => !r?.open && !r?.close)).toBeTrue();
            expect(f.opens).toHaveLength(0);
            expect(f.p.views.get("home")?.on).toBe(leave === "back" ? "Mac" : "Other");
        } finally { held.resolve(); await f.end(); }
    }, 20_000);
}

for (const change of [false, true]) {
    test(`a failed import is retryable${change ? " and doesn't follow Home to a new machine" : ""}`, async () => {
        const f = await project(2);
        try {
            const before = await f.open();
            const page = () => f.p.views.get("terminal");
            f.refuse();
            expect((await f.tap(before))?.open).toBeUndefined();
            await until(() => page()?.error && !f.row()?.off);
            expect(page().error).toContain("Folder is unavailable");
            if (change) {
                await f.p.run("start.on", { on: "Other" });
                await until(() => f.row()?.do && f.row().do[1].revision !== before.do[1].revision);
                expect(page().error).toBeUndefined();
            }
            expect((await f.tap(f.row()))?.open).toBeString();
            expect(f.imports).toHaveLength(2);
        } finally { await f.end(); }
    }, 20_000);
}
