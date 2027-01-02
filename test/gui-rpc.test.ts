import { afterEach, expect, spyOn, test } from "bun:test";
import { Socket } from "./helpers/gui-socket";
import { ConnectionLost, Rpc, RpcError } from "../gui/src/lib/rpc";
import { RpcError as LocalError } from "../src/server/rpc-error";
import { RequestAges, requestNoticeMs } from "../gui/src/lib/request-age";
import { quickRetry } from "../src/util/quick-retry";

test("request notices use 15s / 60s thresholds and clear only when the last slow reply arrives", () => {
    const ages = new RequestAges();
    expect(requestNoticeMs("session.send")).toBe(15_000);
    expect(requestNoticeMs("models.list")).toBe(60_000);
    expect(requestNoticeMs("projects.createWorktree")).toBe(60_000);
    ages.add(1, "settings.get", 0);
    ages.add(2, "session.send", 1000);
    ages.add(3, "models.list", 0);
    expect(ages.slow(14_999)).toBe(false);
    expect(ages.nextDelay(14_999)).toBe(1);
    expect(ages.slow(15_000)).toBe(true);
    ages.remove(1);
    expect(ages.slow(15_000)).toBe(false);
    expect(ages.slow(16_000)).toBe(true);
    ages.remove(2);
    expect(ages.slow(59_999)).toBe(false);
    expect(ages.slow(60_000)).toBe(true);
    ages.clear();
    expect(ages.slow(100_000)).toBe(false);
    expect(ages.nextDelay(100_000)).toBeUndefined();
});

const originalSocket = globalThis.WebSocket;
const originalTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
let restoreNow: (() => void) | undefined;
let rpc: Rpc | undefined;
afterEach(() => {
    rpc?.close();
    rpc = undefined;
    globalThis.WebSocket = originalSocket;
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    restoreNow?.();
});

function setup() {
    let now = 0;
    let id = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    Socket.instances = [];
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
        timers.set(++id, { at: now + ms, fn });
        return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => {
        timers.delete(id);
    }) as unknown as typeof clearTimeout;
    const spy = spyOn(performance, "now").mockImplementation(() => now);
    restoreNow = () => spy.mockRestore();
    rpc = new Rpc(async () => ({ url: "ws://test", token: "test" }));
    return {
        client: rpc,
        advance(ms: number) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= now) {
                    timers.delete(id);
                    timer.fn();
                }
            }
        },
    };
}

test("an unreadable error settles just its own call, even with other replies outstanding", async () => {
    const { client } = setup();
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const bad = client.call("settings.get", {}).catch((e) => e);
    const good = client.call("settings.get", {});
    const id = ws.sent[0]!.id;
    ws.message({ id, error: null });
    ws.message({ id, result: "too late" });
    ws.message(null);
    ws.message({ id: ws.sent[1]!.id, result: { ok: true } });
    expect(await good).toEqual({ ok: true });
    expect(await bad).toBeInstanceOf(RpcError);
    expect((await bad).message).toBe("The server couldn't complete the request.");
});

test("a server's error keeps its details and is distinct from losing the connection", async () => {
    const { client } = setup();
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const fail = (error: unknown) => {
        const answer = client.call("settings.get", {}).catch((e) => e);
        ws.message({ id: ws.sent.at(-1)!.id, error });
        return answer;
    };
    const folder = "/a folder/with  two spaces";
    const trust = await fail({ message: "Trust this folder", code: "needs_trust", folder });
    expect(trust).toBeInstanceOf(RpcError);
    expect(trust).not.toBeInstanceOf(LocalError);
    expect(trust).toMatchObject({ message: "Trust this folder", code: "needs_trust", folder });
    expect((await fail({ message: "Old", code: "unknown_method" })).message).toContain("Update it first");
    const malformed = await fail({ message: 3, code: [], folder: {} });
    expect(malformed.message).toBe("The server couldn't complete the request.");
    expect(malformed.code).toBeUndefined();
    expect(malformed.folder).toBeUndefined();
    const answered = await fail({ code: "disconnected", message: "Another machine stopped" });
    expect(answered).toMatchObject({ message: "Another machine stopped", code: "disconnected" });
    expect(answered).not.toBeInstanceOf(ConnectionLost);
    const lost = client.call("settings.get", {}).catch((e) => e);
    ws.close();
    expect(await lost).toBeInstanceOf(ConnectionLost);
});

test("a dropped window retries immediately once, without replaying a lost call", async () => {
    const { client, advance } = setup();
    await client.connect();
    const first = Socket.instances[0]!;
    first.open();
    const pending = client.call("settings.get", {}).catch((e) => e);
    first.close();
    expect(await pending).toBeInstanceOf(ConnectionLost);
    advance(0);
    await Promise.resolve();
    const next = Socket.instances[1]!;
    next.open();
    expect(next.sent).toEqual([]);
    next.close();
    advance(0);
    await Promise.resolve();
    expect(Socket.instances).toHaveLength(2);
    advance(1000);
    await Promise.resolve();
    expect(Socket.instances).toHaveLength(3);
});

test("one quick retry per connection, even if a flapping line keeps completing handshakes", () => {
    const { advance } = setup();
    const chat = quickRetry(), list = quickRetry();
    expect(chat()).toBe(true);
    expect(list()).toBe(true);
    expect(chat()).toBe(false);
    advance(9999);
    expect(chat()).toBe(false);
    advance(1);
    expect(chat()).toBe(true);
});

test("a first-page hint stays with its request across the open event, even on an older server", async () => {
    const { client } = setup();
    const params = { id: "one", last: 100, budget: 65536, fold: true, historyCounts: true };
    client.resume = () => params;
    await client.connect();
    const s = Socket.instances[0]!;
    s.open();
    // A panel can make a request before the click awaiting the connection resumes.
    const settings = client.call("settings.get", {});
    await Promise.resolve();
    const opened = client.call("session.open", params);
    expect(s.sent[0]!.id).not.toBe(0);
    expect(s.sent[1]).toEqual({ id: 0, method: "session.open", params });
    s.message({ id: 0, result: "one" });
    s.message({ id: s.sent[0]!.id, result: {} });
    await settings;
    expect(await opened).toBe("one");
    const again = client.call("session.open", params);
    expect(s.sent[2]!.id).not.toBe(0);
    s.message({ id: s.sent[2]!.id, result: "again" });
    expect(await again).toBe("again");
});

test("a page that arrived before its opener was ready is requested again with a fresh id", async () => {
    const { client } = setup();
    const params = { id: "one", last: 100, budget: 65536, fold: true, historyCounts: true };
    client.resume = () => params;
    await client.connect();
    const s = Socket.instances[0]!;
    s.open();
    s.message({ id: 0, result: "too soon" });
    const opened = client.call("session.open", params);
    const id = s.sent[0]!.id;
    expect(id).not.toBe(0);
    s.message({ id, result: "fresh" });
    expect(await opened).toBe("fresh");
});

test("switching chats during the handshake can't hand the old chat's updates to the next", async () => {
    const { client } = setup();
    let id = "one";
    client.resume = () => ({ id, since: { epoch: "live", seq: 10 } });
    let opened: Promise<unknown> | undefined;
    client.onState((s) => { if (s === "open") opened = client.call("session.open", client.resume!()!); });
    await client.connect();
    const old = Socket.instances[0]!;
    id = "two";
    old.open();
    await Promise.resolve();
    expect(old.readyState).toBe(3);
    expect(old.sent).toEqual([]);
    const fresh = Socket.instances[1]!;
    fresh.open();
    old.message({ id: 0, result: "old" });
    expect(fresh.sent).toHaveLength(1);
    expect(fresh.sent[0]).toMatchObject({ method: "session.open", params: { id: "two" } });
    fresh.message({ id: fresh.sent[0]!.id, result: "new" });
    expect(await opened).toBe("new");
});

test("slow feedback never cancels work and clears on replies, errors, and disconnect", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const first = client.call("settings.get", {});
    advance(15_000);
    expect(slow).toBe(true);
    ws.message({ id: ws.sent[0]!.id, result: {} });
    await first;
    expect(slow).toBe(false);
    const second = client.call("settings.get", {}).catch((e) => e);
    advance(15_000);
    ws.message({ id: ws.sent[1]!.id, error: { message: "test failure" } });
    expect((await second).message).toBe("test failure");
    expect(slow).toBe(false);
    const third = client.call("session.send", { id: "session", text: "once" }).catch((e) => e);
    advance(15_000);
    expect(slow).toBe(true);
    ws.close();
    expect((await third).code).toBe("disconnected");
    expect(slow).toBe(false);
});

test("reconnect now replaces backoff and stale sockets without replaying mutations", async () => {
    const { client, advance } = setup();
    await client.connect();
    const old = Socket.instances[0]!;
    old.open();
    const sent = client.call("session.send", { id: "s", text: "once" }).catch((e) => e);
    old.close();
    await sent;
    await expect(client.call("session.send", { id: "s", text: "offline" })).rejects.toThrow("Not connected");
    client.reconnectNow();
    await Promise.resolve();
    const stale = Socket.instances[1]!;
    client.reconnectNow();
    await Promise.resolve();
    const current = Socket.instances[2]!;
    stale.open();
    expect(client.state).toBe("reconnecting");
    current.open();
    advance(100_000);
    await Promise.resolve();
    expect(Socket.instances.length).toBe(3);
    expect(current.sent).toEqual([]);
    expect(old.sent.length).toBe(1);
    expect(client.state).toBe("open");
});

test("compaction uses the long threshold regardless of activity display text", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const compact = client.call("session.compact", { id: "s" });
    ws.message({ event: { type: "session.ops", sessionId: "s", ops: [{ op: "state", patch: { activity: { label: "Compacting conversation" } } }] } });
    advance(59_999);
    expect(slow).toBe(false);
    ws.message({ event: { type: "session.ops", sessionId: "s", ops: [{ op: "state", patch: { activity: { label: "Reworded activity" } } }] } });
    advance(1);
    expect(slow).toBe(true);
    ws.message({ id: ws.sent[0]!.id, result: null });
    await compact;
    expect(slow).toBe(false);
});

test("close rejects pending replies, clears feedback, and never reconnects", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const pending = client.call("session.send", { id: "s", text: "once" }).catch((e) => e);
    advance(15_000);
    expect(slow).toBe(true);
    client.close();
    expect((await pending).code).toBe("disconnected");
    expect(slow).toBe(false);
    expect(client.state).toBe("unavailable");
    client.reconnectNow();
    advance(100_000);
    await client.connect();
    expect(Socket.instances).toHaveLength(1);
    await expect(client.call("session.send", { id: "s", text: "offline" })).rejects.toThrow("Not connected");
});

test("closing during credential lookup never opens a socket", async () => {
    setup();
    let resolve!: (value: { url: string; token: string }) => void;
    rpc = new Rpc(
        () =>
            new Promise((r) => {
                resolve = r;
            }),
    );
    const connecting = rpc.connect();
    rpc.close();
    resolve({ url: "ws://test", token: "test" });
    await connecting;
    expect(Socket.instances).toEqual([]);
});

test("reconnect during a one-time credential exchange keeps the successful result", async () => {
    setup();
    let resolve!: (value: { url: string; token: string }) => void;
    let lookups = 0;
    rpc = new Rpc(() => {
        lookups++;
        if (lookups > 1) return Promise.resolve(undefined);
        return new Promise((r) => {
            resolve = r;
        });
    });
    const states: string[] = [];
    rpc.onState((state) => states.push(state));
    const connecting = rpc.connect();
    rpc.reconnectNow();
    rpc.reconnectNow();
    expect(lookups).toBe(1);
    resolve({ url: "ws://test", token: "exchanged-once" });
    await connecting;
    expect(Socket.instances).toHaveLength(1);
    Socket.instances[0]!.open();
    expect(rpc.state).toBe("open");
    expect(states).not.toContain("unauthorized");
});


test("a window presents the same private key after reconnect, only in handshake protocols", async () => {
    setup();
    const handshakes: { url: string; protocols?: string | string[] }[] = [];
    class WindowSocket extends Socket {
        constructor(url: string, protocols?: string | string[]) {
            super();
            handshakes.push({ url, protocols });
        }
    }
    globalThis.WebSocket = WindowSocket as unknown as typeof WebSocket;
    const key = "0123456789abcdef0123456789abcdef";
    rpc = new Rpc(async () => ({ url: "ws://test/ws", token: "test-token" }), () => key);
    await rpc.connect();
    const first = Socket.instances[0]!;
    first.open();
    const list = rpc.call("terminal.list", {});
    first.message({ id: first.sent[0]!.id, result: [] });
    expect(await list).toEqual([]);
    first.close();
    rpc.reconnectNow();
    await Promise.resolve();
    const back = Socket.instances[1]!;
    back.open();
    expect(handshakes).toEqual(Array(2).fill({
        url: "ws://test/ws", protocols: ["cavvy.v1", "auth.test-token", `window.${key}`],
    }));
    expect(JSON.stringify(first.sent)).not.toContain(key);
    expect(back.sent).toEqual([]);
});

// A window on another machine whose link drops is refused the same way a stale token is: it says it's signed out only
// if the server answers.
for (const [what, answers, expected] of [["a link that's down", false, "reconnecting"], ["a server that refuses the token", true, "unauthorized"]] as const) {
    test(`refused before opening, again and again: ${what} → ${expected}`, async () => {
        const { client, advance } = setup();
        const realFetch = globalThis.fetch;
        const asked: string[] = [];
        globalThis.fetch = (async (url: string) => {
            asked.push(String(url));
            if (!answers) throw new TypeError("Failed to fetch");
            return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        try {
            await client.connect();
            for (let i = 0; i < 4; i++) {
                Socket.instances.at(-1)!.close();
                await Promise.resolve();
                advance(20_000);
                await Promise.resolve();
            }
            for (let i = 0; i < 5; i++) await Promise.resolve();
            await new Promise((r) => queueMicrotask(() => r(undefined)));
            expect(asked).toContain("http://test/healthz");
            expect(client.state).toBe(expected);
            const tries = Socket.instances.length;
            advance(20_000);
            await Promise.resolve();
            expect(Socket.instances.length > tries).toBe(!answers);
        } finally {
            globalThis.fetch = realFetch;
        }
    });
}

test("restore from this machine's trash stays here even when Undo would go elsewhere", async () => {
    const { client } = setup();
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    let routed = 0;
    client.route = async () => { routed++; return null; };
    const local = client.call("session.restore", { id: "same" }, "here");
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toMatchObject({ method: "session.restore", params: { id: "same" } });
    ws.message({ id: ws.sent[0]!.id, result: null });
    await local;
    expect(routed).toBe(0);
    await client.call("session.restore", { id: "same" });
    expect(routed).toBe(1);
});
