// The phone listener end to end (src/server/phone-link.ts, server.ts): a window
// asks for a code, a "phone" trades it over TLS for a token, connects with that
// token and is a window like any other; a browser, a wrong token and any other
// path are turned away; removing it closes it out.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { connect } from "tls";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { startServer } = await import("../src/server/server");

const TOKEN = "phone-test-token-0123456789";
const KEY = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 5)]).toString("base64")}`;

let srv: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => {
    srv = await startServer({ token: TOKEN, phoneHost: "127.0.0.1", phonePort: 0 });
});

afterAll(async () => {
    await srv.stop();
    iso.cleanup();
});

/** A WebSocket and its requests, for a window (ws, the GUI token) or a phone (wss, its own token). */
class Conn {
    ws: WebSocket;
    private next = 1;
    private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    events: any[] = [];
    closed: Promise<number>;
    opened: Promise<void>;

    constructor(url: string, token: string) {
        this.ws = new WebSocket(url, { protocols: ["cavvy.v1", `auth.${token}`], tls: { rejectUnauthorized: false } } as any);
        this.opened = new Promise((resolve, reject) => {
            this.ws.onopen = () => resolve();
            this.ws.onerror = () => reject(new Error("refused"));
        });
        this.closed = new Promise((resolve) => (this.ws.onclose = (e) => resolve(e.code)));
        this.ws.onmessage = (e) => {
            const m = JSON.parse(String(e.data));
            if (m.event) this.events.push(m.event);
            else {
                const p = this.pending.get(m.id);
                this.pending.delete(m.id);
                if (m.error) p?.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
                else p?.resolve(m.result);
            }
        };
    }

    call(method: string, params: unknown = {}): Promise<any> {
        const id = this.next++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
}

async function window(): Promise<Conn> {
    const c = new Conn(`ws://127.0.0.1:${srv.port}/ws`, TOKEN);
    await c.opened;
    return c;
}

const until = async (ok: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!ok()) {
        if (Date.now() > end) throw new Error("timed out");
        await Bun.sleep(10);
    }
};

function parse(url: string) {
    const u = new URL(url);
    expect(u.protocol).toBe("cavvy:");
    expect(u.host).toBe("pair");
    return { v: u.searchParams.get("v"), n: u.searchParams.get("n"), h: u.searchParams.get("h")!.split(","), p: Number(u.searchParams.get("p")), f: u.searchParams.get("f")!, c: u.searchParams.get("c")! };
}

const pair = (port: number, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`https://127.0.0.1:${port}/phone/pair`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), tls: { rejectUnauthorized: false } } as any);

describe("phones", () => {
    let code: ReturnType<typeof parse>;
    let phone: { phone: string; token: string; mac: { name: string; user: string } };
    let win: Conn;

    test("no phone, no listening", () => {
        expect(srv.phones?.listening).toBeUndefined();
        expect(existsSync(join(iso.home, "phone", "listen.json"))).toBe(false);
    });

    test("a window asks for a code: a link with where to reach this computer, its certificate's fingerprint and the code", async () => {
        win = await window();
        const r = await win.call("phones.pair");
        expect(r.expiresAt).toBeGreaterThan(Date.now() + 100_000);
        code = parse(r.url);
        expect(code.v).toBe("1");
        expect(code.n!.length).toBeGreaterThan(0);
        expect(code.p).toBe(srv.phones!.listening!);
        expect(code.f).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(code.c).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(statSync(join(iso.home, "phone", "key.pem")).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(join(iso.home, "phone", "listen.json"), "utf-8")).port).toBe(code.p);
    });

    test("the certificate it serves is the one in the code", async () => {
        const raw = await new Promise<Buffer>((resolve, reject) => {
            const s = connect({ host: "127.0.0.1", port: code.p, rejectUnauthorized: false }, () => {
                resolve(s.getPeerCertificate().raw);
                s.end();
            });
            s.on("error", reject);
        });
        expect(createHash("sha256").update(raw).digest("base64url")).toBe(code.f);
    });

    test("a browser is turned away, and so is anything but pairing and the phone's socket", async () => {
        expect((await pair(code.p, { code: code.c, name: "x", platform: "ios", key: KEY }, { Origin: "https://evil.example" })).status).toBe(403);
        expect((await fetch(`https://127.0.0.1:${code.p}/`, { tls: { rejectUnauthorized: false } } as any)).status).toBe(404);
        expect((await fetch(`https://127.0.0.1:${code.p}/auth/exchange`, { method: "POST", body: "{}", tls: { rejectUnauthorized: false } } as any)).status).toBe(404);
        expect((await fetch(`https://127.0.0.1:${code.p}/phone/pair`, { tls: { rejectUnauthorized: false } } as any)).status).toBe(405);
    });

    test("a bad body says so and doesn't use the code up", async () => {
        expect((await pair(code.p, { code: code.c, name: "x", platform: "ios", key: "ssh-rsa AAAA" })).status).toBe(400);
        expect((await pair(code.p, { code: code.c, name: "x", platform: "windows", key: KEY })).status).toBe(400);
        const r = await fetch(`https://127.0.0.1:${code.p}/phone/pair`, { method: "POST", body: "not json", tls: { rejectUnauthorized: false } } as any);
        expect(r.status).toBe(400);
    });

    test("the code for a token, once", async () => {
        const r = await pair(code.p, { code: code.c, name: "Test iPhone", platform: "ios", key: KEY });
        expect(r.status).toBe(200);
        expect(r.headers.get("cache-control")).toBe("no-store");
        phone = await r.json();
        expect(phone.phone).toMatch(/^[0-9a-f]{32}$/);
        expect(phone.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(typeof phone.mac.name).toBe("string");
        expect(typeof phone.mac.user).toBe("string");
        const again = await pair(code.p, { code: code.c, name: "Test iPhone", platform: "ios", key: KEY });
        expect(again.status).toBe(401);
        expect((await again.json()).error).toBe("This code has expired. Show a new one on your Mac.");
        await until(() => win.events.some((e) => e.type === "phones.changed"));
    });

    test("the phone connects with its token and is a window like any other", async () => {
        const p = new Conn(`wss://127.0.0.1:${code.p}/ws`, phone.token);
        await p.opened;
        const hello = await p.call("hello");
        expect(hello.protocol).toBe(1);
        expect(Array.isArray(await p.call("sessions.list", { limit: 5 }))).toBe(true);
        expect(await p.call("phone.servers")).toEqual({ servers: [] });
        const list = await win.call("phones.list");
        expect(list.phones).toEqual([{ id: phone.phone, name: "Test iPhone", platform: "ios", addedAt: expect.any(Number), lastSeen: expect.any(Number), connected: true }]);
        // Only a phone asks for its servers.
        await expect(win.call("phone.servers")).rejects.toThrow("Only a phone asks this.");
        p.ws.close();
        await p.closed;
    });

    test("a phone's socket names the address it dialled as its origin, and that's let in; a page's origin isn't", async () => {
        const open = (origin: string) => {
            const ws = new WebSocket(`wss://127.0.0.1:${code.p}/ws`, { protocols: ["cavvy.v1", `auth.${phone.token}`], headers: { Origin: origin }, tls: { rejectUnauthorized: false } } as any);
            return new Promise<boolean>((resolve) => {
                ws.onopen = () => (ws.close(), resolve(true));
                ws.onerror = () => resolve(false);
            });
        };
        expect(await open(`http://127.0.0.1:${code.p}`)).toBe(true);
        expect(await open(`https://127.0.0.1:${code.p}`)).toBe(false);
        expect(await open(`http://127.0.0.1:${code.p + 1}`)).toBe(false);
        expect(await open("https://evil.example")).toBe(false);
    });

    test("a wrong token, or none, isn't let in", async () => {
        const bad = new Conn(`wss://127.0.0.1:${code.p}/ws`, "A".repeat(43));
        await expect(bad.opened).rejects.toThrow();
        // The GUI's own token is no phone's.
        const gui = new Conn(`wss://127.0.0.1:${code.p}/ws`, TOKEN);
        await expect(gui.opened).rejects.toThrow();
        // And a phone's token isn't the GUI's.
        const swapped = new Conn(`ws://127.0.0.1:${srv.port}/ws`, phone.token);
        await expect(swapped.opened).rejects.toThrow();
    });

    test("removed: its connection closes, its token stops working, and with no phone left nothing listens", async () => {
        const p = new Conn(`wss://127.0.0.1:${code.p}/ws`, phone.token);
        await p.opened;
        await win.call("phones.remove", { id: phone.phone });
        expect(await p.closed).toBe(4001);
        expect((await win.call("phones.list")).phones).toEqual([]);
        expect(srv.phones?.listening).toBeUndefined();
        await expect(fetch(`https://127.0.0.1:${code.p}/`, { tls: { rejectUnauthorized: false } } as any)).rejects.toThrow();
    });

    test("a paired phone is listened for again after a restart, on the port it knows, with the same certificate", async () => {
        const r = await win.call("phones.pair");
        const again = parse(r.url);
        expect(again.p).toBe(code.p);
        expect(again.f).toBe(code.f);
        const paired = await (await pair(again.p, { code: again.c, name: "Second", platform: "android", key: KEY })).json();
        win.ws.close();
        await srv.stop();
        srv = await startServer({ token: TOKEN, phoneHost: "127.0.0.1", phonePort: 0 });
        expect(srv.phones?.listening).toBe(code.p);
        const p = new Conn(`wss://127.0.0.1:${code.p}/ws`, paired.token);
        await p.opened;
        expect((await p.call("hello")).protocol).toBe(1);
        p.ws.close();
        await p.closed;
    });

    test("too many wrong codes, and pairing waits a minute", async () => {
        const w = await window();
        const { url } = await w.call("phones.pair");
        const c = parse(url);
        let last = 0;
        for (let i = 0; i < 21; i++) last = (await pair(c.p, { code: `wrong-${i}`, name: "x", platform: "ios", key: KEY })).status;
        expect(last).toBe(429);
        expect((await pair(c.p, { code: c.c, name: "x", platform: "ios", key: KEY })).status).toBe(429);
        w.ws.close();
    });
});
