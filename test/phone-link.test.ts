import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadIroh, type BiStream, type Connection, type Endpoint } from "../src/link/native";
import { LINK_ALPN, PAIR_ALPN, PhoneLink, type LinkHost } from "../src/link/link";
import { readPhones } from "../src/link/store";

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

function machine(o: Partial<LinkHost> = {}, now?: () => number) {
    const dropped: string[] = [];
    const link = new PhoneLink({ port: () => 1, name: () => "studio", dropped: (p) => dropped.push(p), ...o }, { local: true, now });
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
    expect(r).toMatchObject({ ok: true, machine: { name: "studio", platform: process.platform } });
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

test("nothing listens until there's a phone or a code, and its key stays the same", async () => {
    const { link } = machine();
    await link.start();
    expect((link as any).ep).toBeUndefined();
    const { id } = await link.address();
    await link.stop();
    const { link: next } = machine();
    expect((await next.address()).id).toBe(id);
});
