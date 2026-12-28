import { expect, test } from "bun:test";
import { RpcError } from "../src/server/rpc-error";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function setup() {
    const m = await startMachine();
    const handle = m.engine.handle;
    const held = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const calls: string[] = [];
    let failure = "", refreshing = false;
    const account = { id: "default", name: "Default", folder: "", managed: false, signedIn: false };
    const info = {
        id: "mock", name: "Sample", kind: "agent", requiresKey: false, configured: false,
        agentCli: { installed: true, installable: true, install: "", signIn: "", plan: "Demo plan", accounts: [account] },
    };
    m.engine.handle = async (client, method, params) => {
        if (method === "providers.list") {
            if (info.configured) {
                refreshing = true;
                await refresh.promise;
            }
            return [info];
        }
        if (method === "accounts.list") return info.agentCli.accounts;
        if (method === "providers.connectCli") {
            calls.push((params as any).provider);
            await held.promise;
            if (failure) throw new RpcError("Could not connect here", failure);
            info.configured = true;
            return { description: "Signed in", warning: "Billed to the key" };
        }
        if (method.startsWith("terminal.")) {
            calls.push(method);
            return method === "terminal.list" ? [] : null;
        }
        return handle.call(m.engine, client, method, params);
    };
    const phone = startPhone(m);
    const view = (id: string) => phone.views.get(id);
    const row = (id: string, key = "provider") => view(key)?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === id);
    const send = (item: any) => phone.run(item.do[0], item.do[1]);
    const open = async (key = "provider") => {
        phone.tell("open", key, "page:provider", JSON.stringify({ key: "Mac", id: "mock" }));
        await until(() => row("connect", key));
    };
    await until(() => view("list")?.rows.length);
    phone.tell("open", "sheets", "sheets", "{}");
    phone.tell("open", "toast", "toasts", "{}");
    await open();
    return { calls, view, open, row, send, info,
        close: () => phone.tell("close", "provider"),
        release(code = "") { failure = code; held.resolve(); },
        refreshing: () => refreshing, refreshed: () => refresh.resolve(),
        async end() { held.resolve(); refresh.resolve(); phone.end(); await m.stop(); },
    };
}

test("two provider pages on the same phone share a pending connection and its refresh", async () => {
    const f = await setup();
    try {
        const button = f.row("connect");
        const first = f.send(button);
        await until(() => f.calls.length > 0);
        await f.open("again");
        expect(f.row("connect", "again").off).toBe(true);
        const second = f.send(f.row("connect", "again"));
        f.release();
        // The connection succeeded but the new provider list is still on its way.
        await second;
        await until(f.refreshing);
        expect(f.row("connect", "again").off).toBe(true);
        await f.send(f.row("connect", "again"));
        expect(f.calls).toEqual(["mock"]);
        f.refreshed();
        await first;
        await until(() => !f.row("connect") && !f.row("connect", "again"));
        expect(f.calls).toEqual(["mock"]);
        expect(JSON.stringify(f.view("toast"))).toContain("Using your Demo plan");
        expect(JSON.stringify(f.view("toast"))).toContain("Billed to the key");
        // An old tap after configuration changed should not run it again.
        await f.send(button);
        expect(f.calls).toEqual(["mock"]);
    } finally { await f.end(); }
});

test("a sign-out reply for a closed provider page cannot open a login over another page", async () => {
    const f = await setup();
    try {
        const first = f.send(f.row("connect"));
        await until(() => f.calls.length > 0);
        f.close();
        await f.open("elsewhere");
        f.release("not_signed_in");
        await first;
        await until(() => f.calls.includes("terminal.list") || JSON.stringify(f.view("toast")).includes("Could not connect here"));
        expect(f.calls).toEqual(["mock"]);
        expect(f.row("connect", "elsewhere").off).toBe(false);
        expect(JSON.stringify(f.view("toast"))).toContain("Could not connect here");
    } finally { await f.end(); }
});

test("a failed check stays on the current page, a confirmed sign-out opens its terminal", async () => {
    for (const code of ["cli_failed", "not_signed_in"]) {
        const f = await setup();
        try {
            f.release(code);
            await f.send(f.row("connect"));
            if (code === "cli_failed") {
                expect(f.row("error")?.label).toBe("Could not connect here");
                expect(f.calls).toEqual(["mock"]);
            } else {
                await until(() => f.view("sheets").up.some((s: any) => s.page === "terminal"));
                expect(f.calls).toContain("terminal.list");
            }
        } finally { await f.end(); }
    }
});

test("a saved tap cannot sign in an account that disappeared on refresh", async () => {
    const f = await setup();
    try {
        const before = f.row("default");
        f.info.agentCli.accounts = [];
        await f.send(f.row("refresh"));
        await until(() => !f.row("default"));
        await f.send(before);
        expect(f.calls).toEqual([]);
    } finally { await f.end(); }
});

test("a pending Install tap only opens a terminal while the provider still needs installing", async () => {
    for (const stale of [true, false]) {
        const f = await setup();
        try {
            const refresh = f.row("refresh");
            const connect = f.row("connect");
            f.info.agentCli.installed = false;
            await f.send(refresh);
            const install = f.row("install");
            await f.send(connect);
            expect(f.calls).toEqual([]);
            if (stale) {
                f.info.agentCli.installed = true;
                await f.send(refresh);
                expect(f.row("install")).toBeUndefined();
            }
            await f.send(install);
            if (stale) expect(f.calls).toEqual([]);
            else {
                await until(() => f.view("sheets").up.some((s: any) => s.page === "terminal"));
                expect(f.calls).toContain("terminal.list");
            }
        } finally { await f.end(); }
    }
});
