import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { McpListInfo, McpServerInfo } from "../src/mcp/info";
import { startMachine, startPhone, until } from "./helpers/phone-core";

const server: McpServerInfo = {
    name: "books", label: "Books", source: "project", transport: "stdio", tools: 0, status: "needs-approval",
    command: "read-books", approval: { state: "needs-approval" }, fingerprint: "one",
};
const list = (s?: McpServerInfo): McpListInfo => ({
    servers: s ? [s] : [], trusted: true, userTrusted: true, omitted: 0, savedIn: "local", meaning: "Review this project",
});
const summary = { ...server, partial: true, command: undefined, fingerprint: undefined };

async function fixture(statuses?: string[]) {
    const m = await startMachine();
    const p = startPhone(m);
    const id = m.session;
    const handle = m.engine.handle;
    const reads: (string | undefined)[] = [], writes: { method: string; name: string; fingerprint?: string }[] = [];
    const reply = {
        read: async (_name?: string) => list(server),
        write: async (_method: string): Promise<unknown> => ({ approved: true, list: list() }),
    };
    m.engine.handle = async (c, method, params) => {
        if (method === "session.open" && statuses) {
            const snap = await handle.call(m.engine, c, method, params) as any;
            const mcp = statuses.map((status, i) => ({ name: `srv-${i}`, source: "project", status, tools: 0 }));
            return { ...snap, state: { ...snap.state, mcp } };
        }
        if (method.startsWith("session.mcp")) {
            const { name, fingerprint } = params as { name: string; fingerprint?: string };
            if (method === "session.mcp") {
                reads.push(name);
                return await reply.read(name) as never;
            }
            writes.push({ method, name, fingerprint });
            return await reply.write(method) as never;
        }
        return handle.call(m.engine, c, method, params);
    };
    const end = async () => { p.end(); await m.stop(); };
    try {
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
    } catch (e) { await end(); throw e; }
    const show = (key = "detail", name = "books") => {
        p.tell("open", key, name ? "page:mcp-server" : "page:mcp", JSON.stringify({ id, name }));
        const page = () => p.views.get(key);
        const row = (k: string) => page()?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === k);
        return { page, row, close: () => p.tell("close", key) };
    };
    const tap = (doIt: [string, object?]) => p.run(doIt[0], doIt[1] ?? {});
    return { reply, reads, writes, show, tap, end, badge: () => p.views.get("session").mcp };
}

test("phone MCP reads a complete card once and a partial one only when selected", async () => {
    const f = await fixture();
    try {
        const a = f.show();
        await until(() => a.row("Command"));
        expect(a.row("Command").value).toBe("read-books");
        expect(f.reads).toEqual([undefined]);
        a.close();
        f.reply.read = async (name) => list(name ? server : summary);
        const b = f.show("index", "");
        await until(() => b.row("books"));
        expect(f.reads).toEqual([undefined, undefined]);
        const detail = f.show();
        await until(() => detail.row("Command"));
        expect(f.reads).toEqual([undefined, undefined, undefined, "books"]);
        expect(detail.row("approve").off).toBe(false);
        expect(JSON.stringify(detail.page())).not.toContain("fingerprint");
    } finally { await f.end(); }
}, 20_000);

test("phone MCP a tap belongs only to the server, opening and description on its card", async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        const a = f.show();
        await until(() => a.row("approve"));
        const tapA = a.row("approve").do;
        a.close();
        f.reply.read = async () => list({ ...server, name: "other", fingerprint: "two" });
        const b = f.show("other", "other");
        await until(() => b.row("approve"));
        await expect(f.tap(tapA)).rejects.toThrow("no action");
        expect(f.writes).toHaveLength(0);

        const tapB = b.row("approve").do;
        f.reply.write = async () => {
            await gate.promise;
            return { approved: false, list: list({ ...server, name: "other", command: "different", fingerprint: "three" }) };
        };
        const first = f.tap(tapB);
        await until(() => b.row("approve")?.off);
        await f.tap(tapB);
        gate.resolve();
        await first;
        await until(() => b.row("Command")?.value === "different");
        await f.tap(tapB);
        expect(f.writes).toEqual([{ method: "session.mcpApprove", name: "other", fingerprint: "two" }]);
        await f.tap(b.row("approve").do);
        expect(f.writes[1]?.fingerprint).toBe("three");
    } finally { gate.resolve(); await f.end(); }
}, 20_000);

test("phone MCP rechecks an overlapping refresh after the server refuses a changed command", async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        const a = f.show();
        await until(() => a.row("approve"));
        const changed = { ...server, command: "read-volume", fingerprint: "two" };
        f.reply.write = async () => {
            await gate.promise;
            return { approved: false, list: list(changed) };
        };
        const submitted = f.tap(a.row("approve").do);
        await until(() => f.writes.length === 1);
        await f.tap(a.page().refresh);
        await until(() => a.row("Command")?.value === "read-books" && a.row("approve")?.off);
        const previous = a.row("approve").do;
        f.reply.read = async () => list(changed);
        gate.resolve();
        await submitted;
        await until(() => a.row("Command")?.value === "read-volume");
        expect(a.row("approve").off).toBe(false);
        expect(f.reads).toHaveLength(3);
        await f.tap(previous);
        expect(f.writes).toHaveLength(1);
    } finally { gate.resolve(); await f.end(); }
}, 20_000);

test("phone MCP a full description cannot survive a new partial list or a missing server", async () => {
    const f = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        f.reply.read = async (name) => list(name ? server : summary);
        const v = f.show();
        await until(() => v.row("Command"));
        const old = v.row("approve").do;
        f.reply.read = async () => { await gate.promise; return list(); };
        f.reply.write = async () => ({ approved: false, list: list(summary) });
        await f.tap(old);
        await until(() => v.page().loading);
        expect(v.row("approve")).toBeUndefined();
        expect(v.row("Command")).toBeUndefined();
        await f.tap(old);
        gate.resolve();
        await until(() => !v.page().loading);
        expect(v.row("approve")).toBeUndefined();
        expect(v.page().empty).toContain("Not there");
        expect(f.writes).toHaveLength(1);
        expect(f.reads).toEqual([undefined, "books", "books"]);
    } finally { gate.resolve(); await f.end(); }
}, 20_000);

test("phone MCP shows a failed detail, recovers on refresh and uses the full resource count", async () => {
    const f = await fixture();
    try {
        f.reply.read = async (name) => {
            if (name) throw new Error("Could not read Books");
            return list(summary);
        };
        const v = f.show();
        await until(() => !v.page()?.loading && f.reads.length >= 2 && v.page());
        expect(v.page().error).toContain("Could not read Books");
        expect(v.row("approve")).toBeUndefined();
        f.reply.read = async (name) => list(name
            ? { ...server, approval: { state: "approved" }, status: "connected", tools: 3, resources: 2, prompts: 1 }
            : { ...summary, approval: { state: "approved" }, status: "connected", tools: 3 });
        await f.tap(v.page().refresh);
        await until(() => v.row("Offers"));
        expect(v.page().error).toBeUndefined();
        expect(v.row("Offers").value).toBe("3 tools · 2 resources · 1 prompt");
        expect(v.row("reconnect")).toBeDefined();
        expect(v.row("revoke")).toBeDefined();
        expect(v.row("approve")).toBeUndefined();
    } finally { await f.end(); }
}, 20_000);

test("phone MCP blocks a disabled approval and a tap from the wrong trust state", async () => {
    const f = await fixture();
    try {
        f.reply.read = async () => list({ ...server, disabledInFile: true });
        const v = f.show();
        await until(() => v.row("approve"));
        expect(v.row("approve").off).toBe(true);
        await f.tap(v.row("approve").do);
        expect(f.writes).toHaveLength(0);
        f.reply.read = async () => ({ ...list(server), userTrusted: false });
        await f.tap(v.page().refresh);
        expect(v.row("approve")).toBeUndefined();
        expect(v.row("trust")).toBeDefined();
        expect(v.row("reject")).toBeDefined();
    } finally { await f.end(); }
}, 20_000);

test("phone MCP counts approvals, failures and sign-ins without requesting server details", async () => {
    const f = await fixture(["needs-approval", "disabled", "connecting", "needs-auth", "connected", "failed"]);
    try {
        expect(f.badge()).toEqual({ all: 6, bad: 3, on: 1 });
        expect(f.reads).toHaveLength(0);
    } finally { await f.end(); }
}, 20_000);

test("an edit on disk after a phone tap requires a new review on the real server", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const id = m.session;
    const release = Promise.withResolvers<void>();
    const save = (arg: string) => writeFileSync(join(m.cwd, ".mcp.json"), JSON.stringify({
        mcpServers: { books: { command: join(m.cwd, "missing-example-command"), args: [arg] } },
    }));
    try {
        await m.handle("projects.trust", { path: m.cwd, trust: true });
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "session", "session", JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
        save("first");
        const initial = await m.handle("session.mcp", { id });
        const shown = initial.servers[0]!.fingerprint;
        expect(shown).toBeTruthy();
        let sent: string | undefined;
        const handle = m.engine.handle;
        m.engine.handle = async (client, method, params) => {
            if (method === "session.mcpApprove") {
                sent = (params as { fingerprint: string }).fingerprint;
                await release.promise;
            }
            return handle.call(m.engine, client, method, params);
        };
        p.tell("open", "detail", "page:mcp-server", JSON.stringify({ id, name: "books" }));
        const row = (k: string) => p.views.get("detail")?.sections.flatMap((s: any) => s.rows).find((r: any) => r.id === k);
        await until(() => row("Arguments")?.value === "first" && row("approve")?.off === false);
        const [name, data] = row("approve").do;
        const submitted = p.run(name, data);
        await until(() => sent !== undefined);
        expect(sent).toBe(shown);
        save("second");
        release.resolve();
        await submitted;
        await until(() => row("Arguments")?.value === "second" && row("approve")?.off === false);
        const next = await m.handle("session.mcp", { id });
        expect(next.servers[0]!.approval.state).toBe("needs-approval");
        expect(next.servers[0]!.fingerprint).not.toBe(shown);
    } finally { release.resolve(); p.end(); await m.stop(); }
}, 20_000);
