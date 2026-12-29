import { expect, test } from "bun:test";
import { providerReply } from "../scripts/native-search/providers";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function setup() {
    const m = await startMachine();
    const p = startPhone(m);
    const handle = m.engine.handle;
    const writes: { method: string; params: unknown }[] = [];
    const read = Promise.withResolvers<void>(), save = Promise.withResolvers<void>();
    let refuse = true;
    m.engine.handle = async (client, method, params) => {
        if (method === "providers.list") await read.promise;
        if (method === "providers.setEnv" || method === "providers.addInstance" || method === "providers.updateInstance") {
            writes.push({ method, params });
            await save.promise;
            if (refuse) throw new Error("Try another name");
            return {};
        }
        const answer = providerReply(JSON.stringify({ id: 1, method, params }));
        return answer ? JSON.parse(answer).result : handle.call(m.engine, client, method, params);
    };
    const open = (type: string) => p.tell("open", "settings", "page:" + type, JSON.stringify({ key: "Mac", provider: "mock" }));
    const page = () => p.views.get("settings");
    const rows = () => page()?.sections.flatMap((s: any) => s.rows);
    const row = (id: string) => rows()?.find((r: any) => r.id === id);
    const fields = () => rows()?.filter((r: any) => r.k === "field");
    const send = (r: any, extra?: object) => p.run(r.do[0], { ...r.do[1], ...extra });
    const submit = () => send(page().buttons[0]);
    const end = async () => { read.resolve(); save.resolve(); p.end(); await m.stop(); };
    return { p, read, save, writes, open, page, row, rows, fields, send, submit, end, allow: () => { refuse = false; } };
}

test("the phone edits variables without fetching saved values or sending an invalid or duplicate save", async () => {
    const { p, read, save, writes, open, page, row, rows, fields, send, submit, end, allow } = await setup();
    try {
        await until(() => p.views.get("list")?.rows.length);
        open("cli-env");
        expect(page().buttons[0].off).toBe(true);
        // Even an old tap that arrives during loading must not clear the saved list.
        const tap = submit();
        read.resolve();
        await until(() => fields()?.length === 4);
        expect(writes).toHaveLength(0);
        await tap;
        expect(fields()[1]).toMatchObject({ secret: true, placeholder: "Saved", value: "" });
        const lock = rows().find((r: any) => r.k === "toggle");
        for (const text of ["", "ANOTHER_KEY"]) {
            await send(fields()[0], { text });
            expect(page().buttons[0].off).toBe(true);
            await submit();
        }
        await send(fields()[0], { text: "SAMPLE_KEY" });
        await send(lock, { on: false });
        expect(page().buttons[0].off).toBe(true);
        await submit();
        await send(lock, { on: true });
        expect(fields()[1]).toMatchObject({ placeholder: "Saved", secret: true });
        expect(page().buttons[0].off).toBe(false);
        await send(row("add"));
        const name = fields()[4];
        const value = fields()[5];
        await send(value, { text: "violet" });
        expect(page().buttons[0].off).toBe(true);
        for (const text of ["COLOR", "2letters", "CAVVY", "CODEX_HOME"]) {
            await send(name, { text });
            expect(page().buttons[0].off).toBe(true);
            await submit();
        }
        expect(writes).toHaveLength(0);
        await send(name, { text: "EXAMPLE_token " });
        expect(fields()[5].secret).toBe(true);
        await send(rows().filter((r: any) => r.k === "toggle")[2], { on: false });
        await send(name, { text: "ANOTHER_KEY" });
        expect(fields()[5].secret).toBe(false);
        await send(rows().filter((r: any) => r.label === "Remove")[2]);
        await send(name, { text: "Late" });
        expect(fields()).toHaveLength(4);
        const pending = submit();
        await until(() => writes.length);
        const repeated = submit();
        save.resolve();
        await Promise.all([pending, repeated]);
        expect(writes).toEqual([{ method: "providers.setEnv", params: { provider: "mock", vars: [{ name: "SAMPLE_KEY", secret: true }, { name: "COLOR", value: "blue" }] } }]);
        expect(row("error").label).toContain("Try another name");
        expect(fields()[3].value).toBe("blue");
        allow();
        expect(await submit()).toEqual({ close: 1 });
        expect(writes).toHaveLength(2);
        const old = page().buttons[0];
        p.tell("close", "settings");
        open("cli-env");
        await until(() => fields()?.length === 4);
        await expect(send(old)).rejects.toThrow("no action");
        expect(writes).toHaveLength(2);
    } finally { await end(); }
}, 30_000);

test("named CLI setups use the same environment editor and strip blank lines", async () => {
    const { p, read, save, writes, open, row, fields, send, submit, end, allow } = await setup();
    try {
        await until(() => p.views.get("list")?.rows.length);
        read.resolve(); save.resolve(); allow();
        open("instance");
        await submit();
        expect(writes).toHaveLength(0);
        await send(row("name"), { text: "  Local  " });
        await send(row("args"), { text: "--small\n\n  --fast  " });
        await send(row("models"), { text: "one\n \n two" });
        await send(fields()[1], { text: "COLOR" });
        await send(fields()[2], { text: "grey" });
        expect(await submit()).toEqual({ close: 1 });
        expect(writes).toEqual([{ method: "providers.addInstance", params: { base: "mock", name: "Local", args: ["--small", "--fast"], models: ["one", "two"], env: [{ name: "COLOR", value: "grey" }] } }]);
    } finally { await end(); }
}, 30_000);

for (const form of ["cli-env", "instance"]) {
    test(`a late ${form} save can't close or edit the next page and a failure is visible`, async () => {
        for (const ok of [true, false]) {
            const { p, read, save, writes, open, page, row, rows, fields, send, submit, end, allow } = await setup();
            try {
                await until(() => p.views.get("list")?.rows.length);
                p.tell("open", "toasts", "toasts", "{}");
                read.resolve();
                if (ok) allow();
                open(form);
                if (form === "instance") await send(row("name"), { text: "Travel" });
                await until(() => fields()?.length > 0);
                const first = fields()[0];
                const pending = submit();
                await until(() => writes.length);
                expect(rows().every((r: any) => r.off)).toBe(true);
                await send(first, { text: "Late" });
                expect(fields()[0].value).toBe(first.value);
                p.tell("close", "settings");
                open(form);
                await until(() => fields()?.length > 0);
                await send(fields()[0], { text: "New" });
                save.resolve();
                expect((await pending)?.close).toBeUndefined();
                expect(fields()[0].value).toBe("New");
                expect(page().buttons[0].busy).toBe(false);
                if (!ok) expect(p.views.get("toasts").some((t: any) => t.text.includes("Try another name"))).toBe(true);
            } finally { await end(); }
        }
    }, 30_000);
}

test("a named instance uses the CLI's default on Home and the session's own account in a chat", async () => {
    const m = await startMachine();
    const handle = m.engine.handle;
    const provider = "codex@studio";
    const accounts = [{ id: "default", name: "Default" }, { id: "p", name: "Personal" }];
    const writes: { method: string; params: unknown }[] = [];
    m.engine.handle = async (client, method, params) => {
        if (method === "models.list") return [{ provider, providerName: "Studio", models: [{ provider, id: "fast", name: "Fast", ref: provider + ":fast" }] }];
        if (method === "providers.list") return [{ id: "codex", name: "Codex", agentCli: { accounts, defaultAccount: "p" } }];
        if (method === "accounts.setDefault" || method === "session.setAccount") {
            writes.push({ method, params });
            return null;
        }
        return handle.call(m.engine, client, method, params);
    };
    const p = startPhone(m);
    try {
        const id = m.session;
        const group = () => p.views.get("models")?.groups.find((g: any) => g.provider === provider);
        const open = (params: object) => p.tell("open", "models", "models", JSON.stringify(params));
        await until(() => p.views.get("list")?.rows.length);
        await p.run("start.on", { on: "Mac" });
        open({});
        await until(() => group());
        expect(group().accounts?.find((a: any) => a.on)?.id).toBe("p");
        await p.run("models.account", { provider, account: "default" });
        expect(writes).toEqual([{ method: "accounts.setDefault", params: { provider: "codex", id: "default" } }]);
        p.tell("close", "models");
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length);
        open({ id });
        expect(group().accounts.find((a: any) => a.on).id).toBe("default");
        await p.run("models.account", { id, provider, account: "p" });
        expect(writes[1]).toEqual({ method: "session.setAccount", params: { id, provider, accountId: "p" } });
    } finally { p.end(); await m.stop(); }
}, 30_000);
