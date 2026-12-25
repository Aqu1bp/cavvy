// A lent browser's plain http through the HTTP/2 proxy (desktop-electron/src/lent-front.ts): its certificate, the way
// through a SOCKS5 forward, what's passed on, what a failure says, and the proxy rules that keep the rest on the forward.
// The proxy itself runs in Node, as in the desktop app (test/fixtures/lent-front-node.ts): Bun's http client ignores
// the connection it's given, so here it refuses to start.
import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frontFor, isFrontCert, makeCert, passedOn, SocksError, socksConnect, targetOf } from "../desktop-electron/src/lent-front";

describe("the proxy's certificate", () => {
    test("is a valid self-signed certificate for 127.0.0.1", () => {
        const now = new Date("2026-11-29T00:00:00Z");
        const c = makeCert(now);
        const x = new X509Certificate(c.pem);
        expect(x.subjectAltName).toBe("IP Address:127.0.0.1");
        expect(x.checkIP("127.0.0.1")).toBe("127.0.0.1");
        expect(x.verify(x.publicKey)).toBe(true);
        expect(new Date(x.validFrom).getTime()).toBeLessThan(now.getTime());
        expect(new Date(x.validTo).getTime()).toBeGreaterThan(now.getTime());
        // Trusted is only the one this run's proxy presents.
        expect(isFrontCert(c.pem)).toBe(false);
    });

    test("its number never starts with a zero byte, which OpenSSL can refuse as padding", () => {
        for (let i = 0; i < 40; i++) {
            const first = parseInt(new X509Certificate(makeCert().pem).serialNumber.padStart(32, "0").slice(0, 2), 16);
            expect(first).toBeGreaterThanOrEqual(0x40);
            expect(first).toBeLessThan(0x80);
        }
    });
});

describe("what's passed on", () => {
    test("targets", () => {
        expect(targetOf("localhost:3000")).toEqual({ host: "localhost", port: 3000 });
        expect(targetOf("example.com")).toEqual({ host: "example.com", port: 80 });
        expect(targetOf("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
        expect(targetOf("example.com", 443)).toEqual({ host: "example.com", port: 443 });
        expect(targetOf("a:99999")).toBeUndefined();
        expect(targetOf("a b:80")).toBeUndefined();
    });
    test("the hop's headers stay here", () => {
        expect(passedOn({ ":method": "GET", ":authority": "x", cookie: "a=1", connection: "keep-alive", "proxy-connection": "x", "proxy-authorization": "y", accept: "*/*" })).toEqual({ cookie: "a=1", accept: "*/*" });
    });
});

describe("through a SOCKS forward", () => {
    /** One that answers as ssh -D does: connected, or a close when it can't connect there. */
    async function forward() {
        const server = net.createServer((c) => {
            let buf = Buffer.alloc(0);
            let step = 0;
            c.on("error", () => undefined);
            c.on("data", (d) => {
                buf = Buffer.concat([buf, d as Buffer]);
                if (step === 0 && buf.length >= 3) {
                    buf = buf.subarray(3);
                    step = 1;
                    c.write(Buffer.from([0x05, 0x00]));
                }
                if (step === 1 && buf.length >= 7 + (buf[4] ?? 255)) {
                    const port = buf.readUInt16BE(5 + buf[4]!);
                    step = 2;
                    const up = net.connect(port, "127.0.0.1");
                    up.on("connect", () => {
                        c.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
                        c.pipe(up).pipe(c);
                    });
                    up.on("error", () => c.destroy());
                }
            });
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
    }

    test("a connection to a listening port", async () => {
        const site = http.createServer((_q, s) => s.end("hi"));
        await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
        const f = await forward();
        try {
            const s = await socksConnect(f.port, "localhost", (site.address() as net.AddressInfo).port);
            s.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
            let text = "";
            for await (const c of s) text += c;
            expect(text).toEndWith("hi");
        } finally {
            f.close();
            site.close();
        }
    });

    test("nothing listening: refused, as ssh -D says it (a close)", async () => {
        const f = await forward();
        const free = net.createServer();
        await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
        const port = (free.address() as net.AddressInfo).port;
        free.close();
        try {
            const e = await socksConnect(f.port, "localhost", port).catch((x) => x);
            expect(e).toBeInstanceOf(SocksError);
            expect((e as SocksError).reply).toBe(5);
        } finally {
            f.close();
        }
    });

    test("the forward down", async () => {
        const free = net.createServer();
        await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
        const port = (free.address() as net.AddressInfo).port;
        free.close();
        const e = await socksConnect(port, "localhost", 80).catch((x) => x);
        expect(e).toBeInstanceOf(SocksError);
        expect((e as SocksError).reply).toBeUndefined();
    });
});

describe("the proxy", () => {
    test("refuses to start outside Node, so nothing can go around the forward", async () => {
        expect(frontFor("socks5://127.0.0.1:1080")).rejects.toThrow("Node");
    });

    const node = Bun.which("node");
    test.skipIf(!node)("in Node: through the forward, cookies and bodies both ways, failures as pages", async () => {
        const dir = mkdtempSync(join(tmpdir(), "lent-front-"));
        try {
            const built = await Bun.build({ entrypoints: [join(import.meta.dir, "fixtures/lent-front-node.ts")], target: "node", format: "esm", outdir: dir, naming: "run.mjs" });
            expect(built.success).toBe(true);
            const run = Bun.spawn([node!, join(dir, "run.mjs")], { stdout: "pipe", stderr: "pipe" });
            const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
            expect(stderr).toBe("");
            const out = JSON.parse(stdout);
            expect(out.rules).toBe("http=https://127.0.0.1:<front>;socks=socks5://127.0.0.1:<socks>");
            expect(out.set).toEqual({ status: 200, setCookie: ["sid=abc; Path=/; HttpOnly", "b=2; Path=/"], text: "set" });
            expect(out.echo).toBe("cookie=sid=abc; b=2");
            // The proxy's own authorization stays here.
            expect(out.post).toBe("POST hello localhost:<site> -");
            expect(out.tunnel).toEqual({ status: 200, text: "HTTP/1.1 200 OK" });
            // Every connection the site had came through the forward: the three requests on one kept alive, the tunnel
            // on its own. Nothing else was asked of the forward.
            expect(out.viaSocks).toBe(2);
            expect(out.siteConnections).toBe(2);
            expect(out.askedOther).toEqual([]);
            expect(out.refused).toEqual({ status: 502, text: "Nothing is running at localhost:<port> on the server, or the server can't reach it. If it's a dev server, start it first." });
            expect(out.odd.status).toBe(502);
            expect(out.odd.text).toStartWith("Couldn't reach localhost:<port> through the server");
            expect(out.certTrusted).toBe(true);
            expect(out.otherCertTrusted).toBe(false);
            expect(out.shared).toBe(true);
            expect(out.openWithOneUser).toBe(true);
            expect(out.openWithNone).toBe(false);
            expect(out.down.status).toBe(502);
            expect(out.down.text).toContain("Try again in a moment.");
            expect(out.down.siteHits).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);
});
