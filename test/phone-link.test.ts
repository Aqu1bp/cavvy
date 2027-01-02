import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadIroh, type BiStream, type Connection, type Endpoint } from "../src/link/native";
import { LINK_ALPN, PAIR_ALPN, PhoneLink, type LinkHost } from "../src/link/link";
import { MAX_PHONES, readPhones, writePhones } from "../src/link/store";
import { qrCode } from "../gui/src/lib/qr";
import { redactionVersion } from "../src/util/redact";

const enc = new TextEncoder();
const dec = new TextDecoder();
let home: string;
let before: string | undefined;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
    before = process.env.CAVVY_HOME;
    home = mkdtempSync(join(tmpdir(), "cavvy-link-"));
    process.env.CAVVY_HOME = home;
});
afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
    if (before === undefined) delete process.env.CAVVY_HOME;
    else process.env.CAVVY_HOME = before;
    rmSync(home, { recursive: true, force: true });
});

function machine(o: Partial<LinkHost> = {}, now?: () => number, replacedMs?: number) {
    const dropped: string[] = [];
    const link = new PhoneLink({ port: () => 1, name: () => "studio", dropped: (p) => dropped.push(p), ...o }, { local: true, now, replacedMs });
    cleanup.push(() => link.stop());
    return { link, dropped };
}

/** A phone: an endpoint with a key of its own, that knows where the machine is. */
async function phone(link: PhoneLink) {
    const iroh = loadIroh();
    const b = iroh.Endpoint.builder();
    iroh.presetN0DisableRelay(b);
    b.bindAddr("127.0.0.1:0");
    const ep: Endpoint = await b.bind();
    cleanup.push(() => ep.close());
    const at = await link.address();
    const addr = new iroh.EndpointAddr(iroh.EndpointId.fromString(at.id), null, await link.direct());
    return { id: ep.id().toString(), connect: (alpn: string) => ep.connect(addr, enc.encode(alpn)) };
}

async function all(s: BiStream): Promise<string> {
    let out = "";
    for (;;) {
        const d = await s.recv.read(65536);
        if (!d.length) return out;
        out += dec.decode(d);
    }
}
async function ask(c: Connection, v: unknown): Promise<any> {
    const s = await c.openBi();
    await s.send.writeAll(enc.encode(JSON.stringify(v) + "\n"));
    await s.send.finish();
    return JSON.parse(await all(s));
}
const pair = async (p: Awaited<ReturnType<typeof phone>>, code: string, name = "Ada's iPhone") => {
    const c = await p.connect(PAIR_ALPN);
    const r = await ask(c, { code, name });
    c.close(0n, enc.encode("read"));
    return r;
};
const codeOf = (url: string) => new URL(url).searchParams.get("c")!;

test("a code pairs one phone, once, and it's let in from then on", async () => {
    const { link } = machine();
    const p = await phone(link);
    const { url } = await link.showCode();
    expect(url.startsWith("cavvy://pair?")).toBe(true);
    const r = await pair(p, codeOf(url));
    expect(r).toMatchObject({ ok: true, machine: { name: "studio", platform: process.platform, brings: true } });
    expect(link.state().code).toBeUndefined();
    expect(readPhones().map((x) => [x.id, x.name])).toEqual([[p.id, "Ada's iPhone"]]);
    expect(statSync(join(home, "server", "link", "key")).mode & 0o777).toBe(0o600);

    const other = await phone(link);
    expect(await pair(other, codeOf(url))).toEqual({ ok: false, why: "expired" });

    const c = await p.connect(LINK_ALPN);
    const hello = await ask(c, { open: "hello" });
    expect(link.check(hello.token)).toEqual({ machine: p.id });
    expect(link.state().phones[0]!.connected).toBe(true);
});

test("a phone already here gets its pairing answer and sign-in without waiting for a relay", async () => {
    const native = loadIroh();
    let lookups = 0;
    const iroh = {
        ...native,
        presetN0(b: ReturnType<typeof native.Endpoint.builder>) {
            native.presetN0DisableRelay(b);
            b.bindAddr("127.0.0.1:0");
            const bind = b.bind.bind(b);
            b.bind = async () => {
                const ep = await bind();
                ep.online = async () => { lookups++; };
                return ep;
            };
        },
    };
    const link = new PhoneLink({ port: () => 1, name: () => "test", dropped() {} }, { iroh });
    cleanup.push(() => link.stop());
    const p = await phone(link);
    const before = lookups;
    const { url } = await link.showCode();
    expect(lookups).toBe(before + 1);
    expect((await pair(p, codeOf(url))).ok).toBe(true);
    const c = await p.connect(LINK_ALPN);
    expect((await ask(c, { open: "hello" })).ok).toBe(true);
    expect(lookups).toBe(before + 1);
});

test("a phone that isn't paired is hung up on, and gets no sign-in", async () => {
    const { link } = machine();
    const p = await phone(link);
    await link.showCode();
    const c = await p.connect(LINK_ALPN);
    await expect(ask(c, { open: "hello" })).rejects.toThrow();
    expect(await c.closed()).toContain("unknown");
});

test("wrong codes end the one on screen, and an old one doesn't work", async () => {
    let now = 1_000_000;
    const { link } = machine({}, () => now);
    const p = await phone(link);
    const { url } = await link.showCode();
    for (let i = 0; i < 5; i++) expect((await pair(p, "guess")).ok).toBe(false);
    expect((await pair(p, codeOf(url))).ok).toBe(false);
    const second = await link.showCode();
    now += 121_000;
    expect((await pair(p, codeOf(second.url))).ok).toBe(false);
    expect(readPhones()).toEqual([]);
});

test("a dev server that's only on ::1 is reached too", async () => {
    const srv = Bun.serve({ port: 0, hostname: "::1", fetch: () => new Response("six") });
    cleanup.push(() => srv.stop(true));
    const { link } = machine();
    const p = await phone(link);
    await link.allow({ id: p.id, name: "Ada's iPhone" });
    const s = await (await p.connect(LINK_ALPN)).openBi();
    await s.send.writeAll(enc.encode(JSON.stringify({ open: "port", port: srv.port }) + "\nGET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
    const got = await all(s);
    expect(got.startsWith('{"ok":true}\nHTTP/1.1 200')).toBe(true);
    expect(got.endsWith("six")).toBe(true);
});

test("it carries a port's bytes both ways, big ones whole, and says when nothing listens", async () => {
    const big = "x".repeat(3_000_000);
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", maxRequestBodySize: 1e8, async fetch(r) {
        return r.method === "POST" ? new Response(String((await r.text()).length)) : new Response(big);
    } });
    cleanup.push(() => srv.stop(true));
    const { link } = machine({ port: () => srv.port! });
    const p = await phone(link);
    await link.allow({ id: p.id, name: "Ada's iPhone" });
    const c = await p.connect(LINK_ALPN);
    const http = async (open: unknown, req: string) => {
        const s = await c.openBi();
        await s.send.writeAll(enc.encode(JSON.stringify(open) + "\n" + req));
        return all(s);
    };
    const got = await http({ open: "cavvy" }, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
    expect(got.startsWith('{"ok":true}\nHTTP/1.1 200')).toBe(true);
    expect(got.endsWith(big)).toBe(true);
    const posted = await http({ open: "port", port: srv.port }, `POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: ${big.length}\r\n\r\n${big}`);
    expect(posted.endsWith(String(big.length))).toBe(true);
    expect(JSON.parse(await http({ open: "port", port: 1 }, ""))).toEqual({ ok: false, why: "Nothing is listening on port 1." });
    expect(JSON.parse(await http({ open: "later" }, "")).ok).toBe(false);
});

test("removing a phone cuts it off now and for good", async () => {
    const { link, dropped } = machine();
    const p = await phone(link);
    await link.allow({ id: p.id, name: "Ada's iPhone" });
    const keep = await phone(link);
    await link.allow({ id: keep.id, name: "iPad" });
    const c = await p.connect(LINK_ALPN);
    const { token } = await ask(c, { open: "hello" });
    link.remove(p.id);
    expect(link.check(token)).toBeUndefined();
    expect(dropped).toEqual([p.id]);
    expect(await c.closed()).toContain("removed");
    const again = await p.connect(LINK_ALPN);
    await expect(ask(again, { open: "hello" })).rejects.toThrow();
    expect(readPhones().map((x) => x.id)).toEqual([keep.id]);
});

test("a sign-in goes with the connection it was made for", async () => {
    const { link } = machine();
    const p = await phone(link);
    await link.allow({ id: p.id, name: "x" });
    const c = await p.connect(LINK_ALPN);
    const { token } = await ask(c, { open: "hello" });
    c.close(0n, enc.encode("bye"));
    for (let i = 0; i < 100 && link.check(token); i++) await Bun.sleep(20);
    expect(link.check(token)).toBeUndefined();
});

test("a sign-in the phone makes is taken with what it's for, and is only that phone's", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("in") });
    cleanup.push(() => srv.stop(true));
    const { link } = machine({ port: () => srv.port! });
    const [a, b] = [await phone(link), await phone(link)];
    await link.allow({ id: a.id, name: "a" });
    await link.allow({ id: b.id, name: "b" });
    const mine = "ab".repeat(32);
    const get = async (c: Connection, head: object) => {
        const s = await c.openBi();
        // All at once: nothing's waited for before the request.
        await s.send.writeAll(enc.encode(JSON.stringify(head) + "\nGET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
        return all(s);
    };
    const c = await a.connect(LINK_ALPN);
    expect((await ask(c, { open: "hello" })).brings).toBe(true);
    const got = await get(c, { open: "cavvy", token: mine });
    expect(got.startsWith('{"ok":true,"in":true}\nHTTP/1.1 200')).toBe(true);
    expect(link.check(mine)).toEqual({ machine: a.id });
    // Another phone can't take it over, or use one that isn't a whole one.
    const other = await b.connect(LINK_ALPN);
    await get(other, { open: "cavvy", token: mine }).catch(() => "");
    expect(link.check(mine)).toEqual({ machine: a.id });
    expect((await get(other, { open: "cavvy", token: "short" })).startsWith('{"ok":true}\n')).toBe(true);
    expect(link.check("short")).toBeUndefined();
    // A phone from before says none, and is answered as it was.
    expect((await get(other, { open: "cavvy" })).startsWith('{"ok":true}\n')).toBe(true);

    // Connected anew before the old connection is given up: the sign-in goes on with the new one.
    const again = await a.connect(LINK_ALPN);
    expect((await get(again, { open: "cavvy", token: mine })).startsWith('{"ok":true,"in":true}')).toBe(true);
    c.close(0n, enc.encode("bye"));
    await Bun.sleep(200);
    expect(link.check(mine)).toEqual({ machine: a.id });
    // (Asked of it, so it's held until here: one nobody holds is collected, and closed.)
    expect(again.closeReason()).toBeNull();
    link.remove(a.id);
    expect(link.check(mine)).toBeUndefined();
});

test("only the start of a chat gets ahead of the list, and pictures still give way", async () => {
    const big = "example".repeat(12_000);
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(r.url.endsWith("/big") ? big : "ok") });
    cleanup.push(() => srv.stop(true));
    const { link } = machine({ port: () => srv.port! });
    // Observe the priorities on the sending end of the actual iroh stream.
    const host = link as unknown as { stream(c: Connection, phone: string, s: BiStream): Promise<void> };
    const stream = host.stream.bind(link);
    const priorities: number[] = [];
    host.stream = (c, phone, s) => stream(c, phone, {
        recv: s.recv,
        send: {
            setPriority(n) { priorities.push(n); return s.send.setPriority(n); },
            writeAll: (d) => s.send.writeAll(d),
            finish: () => s.send.finish(),
            reset: (code) => s.send.reset(code),
        },
    });
    const p = await phone(link);
    await link.allow({ id: p.id, name: "Phone" });
    const c = await p.connect(LINK_ALPN);
    const read = async (head: object, large = false) => {
        const s = await c.openBi();
        const request = JSON.stringify({ open: "cavvy", ...head }) + "\nGET /" + (large ? "big" : "") + " HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
        await s.send.writeAll(enc.encode(request));
        expect((await all(s)).endsWith(large ? big : "ok")).toBe(true);
        return priorities.splice(0);
    };
    expect(await read({})).toEqual([]);
    expect(await read({ chat: true })).toEqual([1]);
    expect(await read({ chat: true }, true)).toEqual([1, 0]);
    expect(await read({ pictures: true }, true)).toEqual([-1]);
});

test("a phone's window over a new connection ends the one it left without a word, and nobody else's", async () => {
    let open = 0;
    const after = 300;
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("")), websocket: { open: () => void open++, close: () => void open--, message() {} } });
    cleanup.push(() => srv.stop(true));
    const { link } = machine({ port: () => srv.port! }, undefined, after);
    const [a, b] = [await phone(link), await phone(link)];
    await link.allow({ id: a.id, name: "a" });
    await link.allow({ id: b.id, name: "b" });
    // Held until the end: one nobody holds is collected, and closed.
    const held: BiStream[] = [];
    const window = async (c: Connection, head: object = {}) => {
        const was = open;
        const s = await c.openBi();
        held.push(s);
        await s.send.writeAll(enc.encode(JSON.stringify({ open: "cavvy", ...head }) + "\nGET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"));
        for (let i = 0; i < 100 && open === was; i++) await Bun.sleep(10);
    };
    const [left, other] = [await a.connect(LINK_ALPN), await b.connect(LINK_ALPN)];
    await window(left);
    await window(other);
    // An older app may ask for a sign-in on one connection and open its window on the next.
    const asked = await a.connect(LINK_ALPN);
    const { token } = await ask(asked, { open: "hello" });
    // Pictures alone say nothing of where its window is.
    const now = await a.connect(LINK_ALPN);
    await window(now, { pictures: true });
    await Bun.sleep(after * 2);
    expect([open, left.closeReason()]).toEqual([3, null]);
    await window(now);
    // The new window has a moment to say what the old one had; and what's late on the old one ends none after it.
    await window(left);
    expect([open, left.closeReason()]).toEqual([5, null]);
    expect(await left.closed()).toContain("replaced");
    for (let i = 0; i < 100 && open > 3; i++) await Bun.sleep(10);
    await Bun.sleep(after * 2);
    expect(open).toBe(3);
    expect([now, asked, other].map((c) => c.closeReason())).toEqual([null, null, null]);
    expect(link.check(token)).toEqual({ machine: a.id });
    expect(held.length).toBe(5);
});

test("nothing listens until there's a phone or a code, and its key stays the same", async () => {
    const { link } = machine();
    await link.start();
    expect((link as any).ep).toBeUndefined();
    const { id } = await link.address();
    await link.stop();
    const { link: next } = machine();
    expect((await next.address()).id).toBe(id);
});

const ID = (n: number) => n.toString(16).padStart(64, "0");
const LAPTOP = "1".repeat(32);
const DESK = "2".repeat(32);

test("a phone removed by the Cavvy that had them before stays removed for the next one", async () => {
    writePhones([{ id: ID(1), name: "lost", addedAt: 1 }, { id: ID(2), name: "mine", addedAt: 1 }]);
    const { link } = machine();
    // Another Cavvy has this machine's phones (its lock names a process that runs).
    const other = Bun.spawn(["sleep", "30"]);
    cleanup.push(() => other.kill());
    writeFileSync(join(home, "server", "link", "endpoint.lock"), JSON.stringify({ pid: other.pid, at: Date.now() }));
    expect(() => link.remove(ID(1))).toThrow("Another Cavvy");
    await expect(link.allow({ id: ID(3), name: "x" })).rejects.toThrow("Another Cavvy");
    expect(readPhones()).toHaveLength(2);
    // It removes one, and quits.
    writePhones([{ id: ID(2), name: "mine", addedAt: 1 }]);
    expect(link.state().phones.map((p) => p.name)).toEqual(["mine"]);
    other.kill();
    await other.exited;
    await link.allow({ id: ID(3), name: "new" });
    expect(readPhones().map((p) => p.name)).toEqual(["mine", "new"]);
    expect(link.state().phones.map((p) => p.name)).toEqual(["mine", "new"]);
});

test("a phone removed on a server isn't let in again by the pairing it had, only by a new one", async () => {
    const { link } = machine();
    await link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 5 });
    await link.allow({ id: ID(1), name: "x" }, { machine: DESK, pairedAt: 9 });
    link.remove(ID(1));
    await expect(link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 5 })).rejects.toMatchObject({ code: "removed" });
    await expect(link.allow({ id: ID(1), name: "x" }, { machine: DESK, pairedAt: 9 })).rejects.toMatchObject({ code: "removed" });
    expect(readPhones()).toEqual([]);
    await link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 6 });
    expect(readPhones().map((p) => p.id)).toEqual([ID(1)]);
});

test("with its removals unreadable, a server lets nobody in that a computer brings, and a removal still holds", async () => {
    const { link } = machine();
    await link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 5 });
    await link.allow({ id: ID(2), name: "y" }, { machine: LAPTOP, pairedAt: 5 });
    link.remove(ID(1));
    writeFileSync(join(home, "server", "link", "removed.json"), "{ half");
    await expect(link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 5 })).rejects.toThrow("can't be read");
    expect(() => link.remove(ID(2))).toThrow("can't be read");
    expect(readPhones()).toEqual([]);
});

test("a code fits its squares, however long the machine's name", async () => {
    const { link } = machine({ name: () => "漢".repeat(60) });
    const { url } = await link.showCode();
    expect(new URL(url).searchParams.get("n")).toMatch(/^漢+$/);
    expect(qrCode(url).length).toBeGreaterThan(20);
});

test("a computer signed out of a server takes the phones only it had let in", async () => {
    const { link, dropped } = machine();
    await link.allow({ id: ID(1), name: "its" }, { machine: LAPTOP, pairedAt: 5 });
    await link.allow({ id: ID(2), name: "both" }, { machine: LAPTOP, pairedAt: 5 });
    await link.allow({ id: ID(2), name: "both" }, { machine: DESK, pairedAt: 5 });
    const p = await phone(link);
    await pair(p, codeOf((await link.showCode()).url), "here");
    await link.allow({ id: p.id, name: "here" }, { machine: LAPTOP, pairedAt: 5 });
    link.machineGone(LAPTOP);
    expect(readPhones().map((x) => x.name)).toEqual(["both", "here"]);
    expect(dropped).toEqual([ID(1)]);
    link.machineGone(DESK);
    expect(link.state().phones.map((x) => x.name)).toEqual(["here"]);
    expect(Object.keys(link.state().phones[0]!)).not.toContain("by");
    // Put back: it's let in again as before.
    await link.allow({ id: ID(1), name: "its" }, { machine: LAPTOP, pairedAt: 5 });
    expect(readPhones().map((x) => x.name)).toEqual(["here", "its"]);
});

test("one phone too many is told so, and its code comes off the screen", async () => {
    writePhones(Array.from({ length: MAX_PHONES }, (_, i) => ({ id: ID(i + 1), name: "x", addedAt: 1 })));
    let changes = 0;
    const { link } = machine({ changed: () => void changes++ });
    const p = await phone(link);
    const { url } = await link.showCode();
    changes = 0;
    expect(await pair(p, codeOf(url))).toEqual({ ok: false, why: "full" });
    expect(link.state().code).toBeUndefined();
    expect(changes).toBeGreaterThan(0);
});

test("a phone is still let in when the list can't be written, and leaves no connection behind", async () => {
    const { link } = machine();
    const p = await phone(link);
    await link.allow({ id: p.id, name: "x" });
    const real = (link as any).keep;
    (link as any).keep = () => { throw new Error("disk full"); };
    const c = await p.connect(LINK_ALPN);
    expect((await ask(c, { open: "hello" })).ok).toBe(true);
    c.close(0n, enc.encode("bye"));
    for (let i = 0; i < 100 && (link as any).conns.size; i++) await Bun.sleep(20);
    expect((link as any).conns.size).toBe(0);
    (link as any).keep = real;
});

test("a sign-in or a code doesn't make what's kept redacted be read again", async () => {
    const { link } = machine();
    const p = await phone(link);
    const was = redactionVersion();
    await pair(p, codeOf((await link.showCode()).url));
    const c = await p.connect(LINK_ALPN);
    await ask(c, { open: "hello" });
    link.remove(p.id);
    expect(redactionVersion()).toBe(was);
});

test("someone trying codes doesn't keep it listening", async () => {
    const { link } = machine();
    const p = await phone(link);
    await link.showCode();
    link.hideCode();
    const timer = (link as any).restTimer;
    expect(timer).toBeDefined();
    await pair(p, "guess");
    expect((link as any).restTimer).toBe(timer);
});

test("a Cavvy on ::1 is reached there", async () => {
    const srv = Bun.serve({ port: 0, hostname: "::1", fetch: () => new Response("six") });
    cleanup.push(() => srv.stop(true));
    const { link } = machine({ port: () => srv.port!, address: "::1" });
    const p = await phone(link);
    await link.allow({ id: p.id, name: "x" });
    const c = await p.connect(LINK_ALPN);
    const s = await c.openBi();
    await s.send.writeAll(enc.encode('{"open":"cavvy"}\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    expect(await all(s)).toEndWith("six");
});

test("a computer's phones go even when the list can't be written, and it's said", async () => {
    const { link, dropped } = machine();
    await link.address();
    await link.allow({ id: ID(1), name: "its" }, { machine: LAPTOP, pairedAt: 5 });
    (link as any).keep = () => { throw new Error("read-only"); };
    expect(() => link.machineGone(LAPTOP)).toThrow("read-only");
    expect(dropped).toEqual([ID(1)]);
    expect(link.state().phones).toEqual([]);
});

test("a removal is remembered however many come after it", async () => {
    const { link } = machine();
    for (let i = 1; i <= 300; i++) {
        await link.allow({ id: ID(i), name: "x" }, { machine: LAPTOP, pairedAt: i });
        link.remove(ID(i));
    }
    await expect(link.allow({ id: ID(1), name: "x" }, { machine: LAPTOP, pairedAt: 1 })).rejects.toMatchObject({ code: "removed" });
});

test("a new code isn't cut short by the one before it", async () => {
    const { link } = machine();
    await link.showCode();
    link.hideCode();
    expect((link as any).restTimer).toBeDefined();
    await link.showCode();
    expect((link as any).restTimer).toBeUndefined();
});

test("a computer that let no phone in changes nothing", async () => {
    writePhones([{ id: ID(1), name: "x", addedAt: 1 }]);
    const { link } = machine();
    (link as any).keep = () => { throw new Error("written"); };
    link.machineGone(LAPTOP);
    expect(link.state().phones).toHaveLength(1);
});

test("a paired phone has to wait for the Mac to enable speech and removal ends its pending request", async () => {
    const { link } = machine();
    const p = await phone(link);
    const { url } = await link.showCode();
    expect((await pair(p, codeOf(url))).ok).toBe(true);
    const c = await p.connect(LINK_ALPN);
    const request = { open: "speech", peer: p.id };
    expect(await ask(c, request)).toMatchObject({ ok: false });
    const states: boolean[] = [];
    const untilStopped = () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        link.shareSpeech(join(home, "model"), (active) => { states.push(active); if (!active) resolve(); });
        return promise;
    };
    const off = untilStopped();
    expect(await ask(c, { ...request, peer: "invalid" })).toMatchObject({ ok: false });
    expect(await ask(c, request)).toMatchObject({ ok: true });
    expect(await ask(c, request)).toMatchObject({ ok: false, why: "busy" });
    link.shareSpeech(undefined, () => {});
    await off;
    expect(states).toEqual([true, false]);
    expect(await ask(c, request)).toMatchObject({ ok: false, why: "unavailable" });
    expect(await ask(c, { open: "hello" })).toMatchObject({ ok: true });
    const removed = untilStopped();
    expect(await ask(c, request)).toMatchObject({ ok: true });
    link.remove(p.id);
    await removed;
    expect(states).toEqual([true, false, true, false]);
});
