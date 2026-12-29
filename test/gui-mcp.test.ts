import { readFileSync } from "node:fs";
import { mcpChoices } from "../src/mcp/presentation";
import { expect, test } from "bun:test";
import { SessionRequestGate } from "../gui/src/lib/session-request-gate";
import { mergeMcpStatus } from "../gui/src/lib/mcp";
import { componentCode } from "./gui-component-harness";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
}

test("late dialog responses cannot replace another session or a later opening", async () => {
    let active = "A";
    let shown = "";
    const gate = new SessionRequestGate(() => active);
    const request = async (response: Promise<string>) => {
        const captured = gate.capture()!;
        const result = await response;
        if (captured.current()) shown = result;
    };
    gate.open("A");
    const old = deferred<string>();
    const a = request(old.promise);
    active = "B";
    gate.open("B");
    await request(Promise.resolve("B's servers"));
    old.resolve("A's servers");
    await a;
    expect(shown).toBe("B's servers");

    const earlier = deferred<string>();
    const b = request(earlier.promise);
    gate.open();
    gate.open("B");
    await request(Promise.resolve("B reopened"));
    earlier.resolve("B's obsolete response");
    await b;
    expect(shown).toBe("B reopened");
});

test("a session switch invalidates requests before the dialog's close effect runs", () => {
    let active = "A";
    const gate = new SessionRequestGate(() => active);
    gate.open("A");
    const request = gate.capture()!;
    active = "B";
    expect(request.current()).toBe(false);
    expect(gate.capture()).toBeUndefined();
    gate.open();
    active = "A";
    expect(request.current()).toBe(false);
});

test("a connected server's live tool warning reaches the dialog and clears when resolved", () => {
    const server = { name: "srv", label: "srv", source: "project" as const, transport: "http" as const, status: "connecting" as const, tools: 0 };
    const live = { name: "srv", status: "connected" as const, tools: 2, error: "1 tool was hidden because its name contains a configured secret." };
    const merged = mergeMcpStatus(server, live);
    expect(merged.error).toBe(live.error);
    expect(mergeMcpStatus(merged, { ...live, error: undefined }).error).toBeUndefined();
});

test("live failed status preserves the detail response's multiline error", () => {
    const error = "server is not running\n[REDACTED env TOKEN]\nfixture told to fail";
    const server = { name: "srv", label: "srv", source: "project" as const, transport: "stdio" as const, status: "failed" as const, tools: 0, error };
    expect(mergeMcpStatus(server, { name: "srv", status: "failed", tools: 0, error: "server is not running" }).error).toBe(error);
});

const flushResponses = async () => { await Promise.resolve(); await Promise.resolve(); };
const emptyList = (meaning: string) => ({ servers: [], meaning, trusted: true, userTrusted: true, omitted: 0, savedIn: "local" });

const srv = { name: "srv", label: "Books", source: "project", status: "needs-approval", approval: { state: "needs-approval" }, fingerprint: "displayed", tools: 0, transport: "stdio" };
const one = (meaning: string, server: object = srv) => ({ ...emptyList(meaning), servers: [server] });
const needsSignIn = { ...srv, source: "settings", approval: undefined, status: "needs-auth", transport: "http" };
const url = "https://example.com/authorize";

function reactiveDialog(connected = true, machine?: string, remote?: string) {
    const [conn, setConn] = solid.createSignal(connected ? "open" : "closed");
    const [ready, setReady] = solid.createSignal(connected);
    const [opened, setOpened] = solid.createSignal<{ focus?: string }>();
    const [handleVersion, setHandleVersion] = solid.createSignal(0);
    const [mcp, setMcp] = solid.createSignal<any[]>([]);
    const [session, setSession] = solid.createSignal("A");
    const app = { get activeId() { return session(); }, get conn() { return conn(); } };
    const handle = { ready, view: { state: { cwd: "/project", get mcp() { return mcp(); } } } };
    const calls: (ReturnType<typeof Promise.withResolvers<any>> & { method: string; params: any; local: boolean })[] = [];
    const notices: unknown[] = [], trustRequests: any[][] = [];
    const local = (local: boolean) => ({ call(method: string, params: any) {
        const response = Promise.withResolvers<any>();
        calls.push({ ...response, method, params, local });
        if (app.conn !== "open") response.reject(new Error("Not connected"));
        return response.promise;
    } });
    const tab = { opener: {} as unknown, location: { href: "" }, closed: false, close() { this.closed = true; } };
    const injected = {
        ...solid, app, SessionRequestGate, mergeMcpStatus, mcpChoices, machine,
        mcpOpen: opened, setMcpOpen: setOpened,
        handleFor: (id: string | undefined) => { handleVersion(); return id === app.activeId ? handle : undefined; },
        sessionReadReady: (h: typeof handle) => app.conn === "open" && h.ready(),
        rpc: local(false), home: machine ? local(true) : undefined,
        rpcFor: (id: string) => ({ linkFor: id }),
        awayMachine: () => remote,
        reportError: (error: unknown) => notices.push(error),
        requestTrust: (...args: any[]) => trustRequests.push(args),
        window: { open: () => tab },
        toast: (message: string) => notices.push(message),
    };
    const source = readFileSync(new URL("../gui/src/state/mcp.ts", import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
    const mcpPanel = new Function(...Object.keys(injected), `${js}\nreturn mcpPanel;`)(...Object.values(injected));
    const McpDialog = componentCode("McpDialog", { ...injected, mcpPanel }, ["list", "card", "choose", "run", "busy", "refresh", "error", "detailError", "close", "servers"]);
    let dispose!: () => void;
    const handlers = solid.createRoot((d: () => void) => { dispose = d; return McpDialog(); });
    const open = (id = "A", focus?: string) => {
        setSession(id);
        setOpened({ focus });
    };
    const act = (what: string) => handlers.run(what, handlers.card()!.key);
    return { ...handlers, act, calls, notices, trustRequests, tab, setConn, setReady, setMcp, setHandleVersion, open, dispose };
}

test("McpDialog retries an offline opening once the session is ready", async () => {
    const d = reactiveDialog(false);
    try {
        d.open();
        await flushResponses();
        expect(d.list()).toBeUndefined();
        expect(d.calls).toHaveLength(1);

        d.setConn("open");
        expect(d.calls).toHaveLength(1); // A socket opens before the session is adopted.
        d.setReady(true);
        expect(d.calls).toHaveLength(2);
        d.calls[1]!.resolve(emptyList("reconnected"));
        await flushResponses();
        expect(d.list()?.meaning).toBe("reconnected");
        expect(d.notices).toEqual([]);

        d.setConn("closed");
        d.setReady(false);
        d.setConn("open");
        d.setReady(true);
        expect(d.calls).toHaveLength(2); // An existing list does not need this retry.
    } finally { d.dispose(); }
});

test("McpDialog loads an online opening only once and reports online errors", async () => {
    const d = reactiveDialog(true);
    try {
        d.open();
        expect(d.calls).toHaveLength(1);
        d.setHandleVersion(1); // Another session's adoption invalidates handleFor, not readiness.
        expect(d.calls).toHaveLength(1);
        d.calls[0]!.resolve(emptyList("online"));
        await flushResponses();
        expect(d.list()?.meaning).toBe("online");
        expect(d.calls).toHaveLength(1);

        d.close();
        d.open();
        const error = new Error("Read failed");
        d.calls[1]!.reject(error);
        await flushResponses();
        expect(d.notices).toEqual([error]);
        expect(d.calls).toHaveLength(2);
    } finally { d.dispose(); }
});

test("McpDialog reconnect retries stay scoped to an opening", async () => {
    const d = reactiveDialog(false);
    try {
        d.open();
        await flushResponses();
        d.close();
        d.setConn("open");
        d.setReady(true);
        expect(d.calls).toHaveLength(1); // A closed dialog must not retry.

        d.setConn("closed");
        d.setReady(false);
        d.open();
        await flushResponses();
        d.setConn("open");
        d.setReady(true);
        expect(d.calls).toHaveLength(3);
        d.close();
        d.open();
        d.calls[3]!.resolve(emptyList("new opening"));
        await flushResponses();
        d.calls[2]!.resolve(emptyList("stale retry"));
        await flushResponses();
        expect(d.list()?.meaning).toBe("new opening");
        expect(d.notices).toEqual([]);
    } finally { d.dispose(); }
});

test("McpDialog wires its list and action responses to the captured opening", async () => {
    const d = reactiveDialog();
    try {
        d.open("A");
        d.open("B", "srv");
        expect(d.calls.map((call: any) => call.params.id)).toEqual(["A", "B"]);
        d.calls[1]!.resolve(one("B", { ...srv, approval: { state: "approved" } }));
        await flushResponses();
        d.calls[0]!.resolve(emptyList("A"));
        await flushResponses();
        expect(d.list().meaning).toBe("B");

        const oldAction = d.act("revoke");
        d.open("B", "srv");
        d.calls[3]!.resolve(one("B reopened"));
        await flushResponses();
        const newAction = d.act("approve");
        expect(d.calls[4]!.params).toEqual({ id: "B", name: "srv", fingerprint: "displayed" });
        d.calls[2]!.resolve(emptyList("old revoke"));
        await oldAction;
        expect(d.list().meaning).toBe("B reopened");
        expect(d.busy()).toBe(true);
        d.calls[4]!.resolve({ list: one("new approval", { ...srv }), approved: true });
        await newAction;
        expect(d.list().meaning).toBe("new approval");
        expect(d.busy()).toBe(false);

        const lateApproval = d.act("approve");
        d.open("C");
        d.calls[6]!.resolve(emptyList("C"));
        await flushResponses();
        d.calls[5]!.resolve({ list: emptyList("old approval"), approved: false });
        await lateApproval;
        expect(d.list().meaning).toBe("C");
        expect(d.notices).toEqual([]);
    } finally { d.dispose(); }
});

test("McpDialog discards late details and requests the cancel-only MCP trust flow", async () => {
    const d = reactiveDialog(true, undefined, "on A");
    try {
        d.open("A");
        d.calls[0]!.resolve(one("A", { ...srv, partial: true, fingerprint: undefined }));
        await flushResponses();
        d.choose("srv");
        expect(d.calls[1]!.params).toEqual({ id: "A", name: "srv" });
        d.choose(undefined);
        d.choose("srv");
        d.calls[2]!.resolve({ ...one("A", { ...srv, command: "current" }), userTrusted: false });
        d.calls[1]!.resolve(one("old", { ...srv, command: "old" }));
        await flushResponses();
        expect(d.card().server.command).toBe("current");
        await d.act("trust");
        expect(d.trustRequests[0]![0]).toBe("/project");
        expect(d.trustRequests[0]![2]).toBe("mcp-approval");
        expect(d.trustRequests[0]![4]).toEqual({ linkFor: "A" });
        expect(d.trustRequests[0]![5]).toBe("on A");
        const held = d.refresh();
        d.calls[3]!.resolve(one("again", { ...srv, partial: true }));
        await held;
        expect(d.calls[4]!.params).toEqual({ id: "A", name: "srv" });
        d.open("B");
        d.calls[5]!.resolve(emptyList("B"));
        await flushResponses();
        d.calls[4]!.resolve(one("old", { ...srv, command: "stale" }));
        await flushResponses();
        expect(d.card()).toBeUndefined();
        d.trustRequests[0]![1]();
        expect(d.calls).toHaveLength(6);
    } finally { d.dispose(); }
});

test("McpDialog ignores an older list or failure even in the same opening, and retries a failed partial card", async () => {
    const d = reactiveDialog();
    try {
        d.open("A", "srv");
        const older = d.refresh();
        const newest = d.refresh();
        d.calls[2]!.resolve(one("new", { ...srv, partial: true }));
        await newest;
        d.calls[1]!.reject(new Error("obsolete"));
        d.calls[0]!.resolve(one("old"));
        await older;
        expect(d.card()).toBeUndefined();
        d.calls[3]!.reject(new Error("Detail missing"));
        await flushResponses();
        expect(d.detailError()).toBe("Detail missing");
        expect(d.notices).toEqual([]);
        const again = d.refresh();
        d.calls[4]!.resolve(one("complete"));
        await again;
        expect(d.detailError()).toBeUndefined();
        expect(d.card().server).toEqual(srv);
        expect(d.calls).toHaveLength(5);
        const tap = d.card().key;
        const rejected = d.act("reject");
        const newer = d.refresh();
        d.calls[6]!.resolve(one("updated", { ...srv, fingerprint: "changed" }));
        await newer;
        d.calls[5]!.resolve(emptyList("after rejection"));
        await rejected;
        expect(d.list()).toBeUndefined();
        expect(d.calls[7]!.params).toEqual({ id: "A" });
        d.calls[7]!.resolve(one("updated", { ...srv, fingerprint: "changed" }));
        await flushResponses();
        await d.run("approve", tap);
        expect(d.calls).toHaveLength(8);
        expect(d.card().server.fingerprint).toBe("changed");
        expect(d.busy()).toBe(false);
    } finally { d.dispose(); }
});

test("McpDialog updates tool counts in place and reloads when the user must sign in", async () => {
    const d = reactiveDialog();
    try {
        const connected = { ...needsSignIn, status: "connected" };
        d.setMcp([connected]);
        d.open("A", "srv");
        d.calls[0]!.resolve(one("connected", connected));
        await flushResponses();
        d.setMcp([{ ...connected, resources: 4, prompts: 1, error: "A warning" }]);
        expect(d.calls).toHaveLength(1);
        expect(d.card().server).toMatchObject({ resources: 4, prompts: 1, error: "A warning" });
        expect(d.servers()[0].resources).toBe(4);
        d.setMcp([needsSignIn]);
        expect(d.calls).toHaveLength(2);
        expect(d.card()).toBeUndefined();
        d.calls[1]!.resolve(one("new", needsSignIn));
        await flushResponses();
        expect(d.card().choices.signin).toBe(true);
    } finally { d.dispose(); }
});

for (const [machine, remote, at] of [[undefined, "box", "box"], ["box", undefined, "box"], ["box", "", undefined], [undefined, undefined, undefined]]) {
    test(`MCP sign-in on ${machine ?? "local"}, session on ${remote ?? "(here)"}: prepare the right callback before navigating`, async () => {
        const d = reactiveDialog(true, machine, remote);
        try {
            d.open("A", "srv");
            d.calls[0]!.resolve(one("sign in", needsSignIn));
            await flushResponses();
            const sign = d.act("signin");
            expect(d.calls[1]!.method).toBe("session.mcpSignIn");
            d.calls[1]!.resolve({ url });
            await flushResponses();
            if (at) {
                expect(d.tab.location.href).toBe("");
                expect(d.calls[2]).toMatchObject({ local: Boolean(machine), method: "servers.mcpCallback", params: { name: at, url } });
                d.calls[2]!.resolve(null);
            } else expect(d.calls).toHaveLength(2);
            await sign;
            expect(d.tab.location.href).toBe(url);
            expect(d.tab.opener).toBeNull();
            expect(d.card().link).toBe(url);
            d.open("A", "srv");
            d.calls.at(-1)!.resolve(one("fresh", { ...needsSignIn }));
            await flushResponses();
            expect(d.card().link).toBeUndefined();
        } finally { d.dispose(); }
    });
}

test("McpDialog closes the reserved tab on a bad link or after a switch during forwarding", async () => {
    for (const bad of [true, false]) {
        const d = reactiveDialog(true, undefined, "box");
        try {
            d.open("A", "srv");
            d.calls[0]!.resolve(one("sign in", needsSignIn));
            await flushResponses();
            const sign = d.act("signin");
            d.calls[1]!.resolve({ url: bad ? "file:///example" : url });
            await flushResponses();
            if (!bad) {
                d.open("B");
                d.calls[2]!.resolve(null);
            }
            await sign;
            expect(d.tab.location.href).toBe("");
            expect(d.tab.closed).toBe(true);
            expect(d.notices.length).toBe(bad ? 1 : 0);
            if (bad) expect(d.calls).toHaveLength(2);
        } finally { d.dispose(); }
    }
});

test("leaving a server during sign-in closes its blank tab even when the user returns to it", async () => {
    const d = reactiveDialog();
    try {
        d.open("A", "srv");
        d.calls[0]!.resolve(one("sign in", needsSignIn));
        await flushResponses();
        const sign = d.act("signin");
        d.choose(undefined);
        expect(d.tab.closed).toBe(true);
        d.choose("srv");
        d.calls[1]!.resolve({ url });
        await sign;
        expect(d.tab.location.href).toBe("");
        expect(d.card().link).toBeUndefined();
        expect(d.notices).toEqual([]);
    } finally { d.dispose(); }
});

test("a changed partial approval never emits the old description to a rendering client", async () => {
    const d = reactiveDialog();
    const drawn: (string | undefined)[] = [];
    const stop = solid.createRoot((dispose) => {
        solid.createRenderEffect(() => { drawn.push(d.card()?.server.fingerprint); });
        return dispose;
    });
    try {
        d.open("A", "srv");
        const partial = { ...srv, partial: true, fingerprint: undefined };
        d.calls[0]!.resolve(one("first", partial));
        await flushResponses();
        d.calls[1]!.resolve(one("full"));
        await flushResponses();
        expect(drawn.at(-1)).toBe("displayed");
        const pending = d.act("approve");
        drawn.length = 0;
        d.calls[2]!.resolve({ list: one("changed", { ...partial }), approved: false });
        await pending;
        expect(drawn).not.toContain("displayed");
        expect(d.card()).toBeUndefined();
        d.calls[3]!.resolve(one("full", { ...srv, fingerprint: "new" }));
        await flushResponses();
        expect(drawn.at(-1)).toBe("new");
    } finally { stop(); d.dispose(); }
});
