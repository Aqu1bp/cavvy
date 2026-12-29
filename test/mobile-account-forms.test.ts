import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function forms() {
    const m = await startMachine();
    const release = Promise.withResolvers<void>();
    const writes: { method: string; params: any }[] = [];
    const logins: any[] = [];
    const handle = m.engine.handle;
    let error: string | undefined;
    m.engine.handle = async (client, method, params) => {
        if (method === "accounts.add" || method === "accounts.rename") {
            writes.push({ method, params });
            await release.promise;
            if (error) throw new Error(error);
            return method === "accounts.add" ? { ...(params as object), managed: true } : null;
        }
        if (method.startsWith("terminal.")) {
            if (method === "terminal.open") logins.push((params as any).login);
            return method === "terminal.list" ? [] : null;
        }
        return handle.call(m.engine, client, method, params);
    };
    const phone = startPhone(m);
    phone.tell("open", "sheets", "sheets", "{}");
    phone.tell("open", "toasts", "toasts", "{}");
    await until(() => phone.views.get("list")?.rows.length);
    const send = (row: any, extra?: object) => phone.run(row.do[0], { ...row.do[1], ...extra });
    const open = (page = "form", provider = "codex", id?: string) => {
        phone.tell("open", page, "page:account", JSON.stringify({ key: "Mac", provider, id, name: id ? "First" : undefined }));
        const view = () => phone.views.get(page);
        const row = (id: string) => view().sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
        const save = view().buttons[0];
        return { row, submit: () => send(save), button: () => view().buttons[0], edit: (id: string, text: string, edit = 1) => send(row(id), { text, edit }), close: () => phone.tell("close", page) };
    };
    const terminal = () => phone.views.get("sheets").up.find((s: any) => s.page === "terminal");
    const toasts = () => phone.views.get("toasts").map((t: any) => t.text).join("\n");
    return { phone, open, terminal, toasts, release, writes, logins, refuse: (why?: string) => error = why,
        async end() { release.resolve(); phone.end(); await m.stop(); } };
}

test("each account form sends only its own edits and a retired Save cannot reach a different account", async () => {
    const f = await forms();
    try {
        const first = f.open();
        const next = f.open("next", "claude-code", "work");
        await first.edit("name", "Team");
        expect(first.row("name").value).toBe("Team");
        expect(next.row("name").value).toBe("First");
        first.close();
        f.release.resolve();
        await expect(first.submit()).rejects.toThrow("no action");
        expect(f.writes).toEqual([]);
        await next.edit("name", "Office");
        expect(await next.submit()).toEqual({ close: 1 });
        expect(f.writes).toEqual([{ method: "accounts.rename", params: { provider: "claude-code", id: "work", name: "Office" } }]);
        expect(f.terminal()).toBeUndefined();
    } finally { await f.end(); }
});

test("a phone account refuses bad folders before writing, keeps a rejected draft and signs in exactly once", async () => {
    const f = await forms();
    try {
        const a = f.open();
        f.release.resolve();
        await a.edit("name", "Bad..name");
        await a.submit();
        expect(a.row("error").label).toContain("plain characters");
        await a.edit("name", "Office", 2);
        for (const [i, folder] of ["relative", "/account/../other", "/account:other", "/" + "a".repeat(1024)].entries()) {
            await a.edit("folder", folder, i + 1);
            await a.submit();
            expect(f.writes).toHaveLength(0);
            expect(a.row("error").label).toContain("absolute");
        }
        await a.edit("folder", "/my folder", 5);
        expect(a.row("name")).toMatchObject({ value: "Office", ack: 2 });
        expect(a.row("folder")).toMatchObject({ value: "/my folder", ack: 5 });
        f.refuse("Account folders must be outside projects");
        await a.submit();
        expect(a.row("error").label).toContain("outside projects");
        expect(a.row("folder").value).toBe("/my folder");
        expect(f.terminal()).toBeUndefined();
        f.refuse();
        await a.edit("folder", "", 6);
        expect(a.row("error")).toBeUndefined();
        expect(await a.submit()).toEqual({ close: 1 });
        await a.submit();
        expect(f.writes).toHaveLength(2);
        const { id, ...other } = f.writes[1]!.params;
        expect(other).toEqual({ provider: "codex", name: "Office" });
        expect(id).toBeTruthy();
        await until(f.terminal);
        const tab = f.terminal().params.tab;
        await f.phone.run("term.size", { tab, cols: 100, rows: 34 });
        await until(() => f.logins.length);
        expect(f.logins).toEqual([{ provider: "codex", accountId: id, name: "Office" }]);
    } finally { await f.end(); }
});

for (const id of [undefined, "work"]) {
    const label = id ? "rename" : "creation";
    test(`an account ${label} in flight blocks duplicates across a remount and cannot close the new page`, async () => {
        const f = await forms();
        try {
            const a = f.open("form", "codex", id);
            await a.edit("name", "My work");
            const first = a.submit();
            await until(() => f.writes.length === 1);
            const second = a.submit();
            const held = a.row("name").off && (id || a.row("folder").off) && a.button().off;
            a.close();
            const b = f.open("other", "codex", id);
            await b.edit("name", "Another");
            const guarded = b.button().off;
            const third = b.submit();
            f.release.resolve();
            const answers = await Promise.all([first, second, third]);
            expect(f.writes).toHaveLength(1);
            expect(held).toBe(true);
            expect(guarded).toBe(true);
            expect(answers.some((r) => r?.close)).toBe(false);
            expect(b.row("name").value).toBe("Another");
            expect(b.button().off).toBe(false);
            expect(f.terminal()).toBeUndefined();
        } finally { await f.end(); }
    });

    test(`a late account ${label} refusal is visible after leaving the form`, async () => {
        const f = await forms();
        try {
            const a = f.open("form", "codex", id);
            await a.edit("name", "My work");
            f.refuse("Could not update this account");
            const answer = a.submit();
            await until(() => f.writes.length === 1);
            a.close();
            f.release.resolve();
            expect((await answer)?.close).toBeUndefined();
            expect(f.toasts()).toContain("Could not update this account");
        } finally { await f.end(); }
    });
}
