// Run in Node by test/electron-lent-front.test.ts (bundled first): the lent browser's HTTP/2 proxy as the desktop app
// runs it, against a SOCKS5 forward like ssh -D's and a site. Prints what each case saw, as JSON.
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { frontFor, isFrontCert } from "../../desktop-electron/src/lent-front";

/** A SOCKS5 forward as ssh -D is one: no authentication, domain names, and a close (no reply) when it can't connect. */
function fakeSocks(): Promise<{ port: number; asked: string[]; close: () => void }> {
    const asked: string[] = [];
    const server = net.createServer((client) => {
        let buf = Buffer.alloc(0);
        let step = 0;
        client.on("error", () => undefined);
        const onData = (d: Buffer) => {
            buf = Buffer.concat([buf, d]);
            if (step === 0 && buf.length >= 3) {
                buf = buf.subarray(3);
                step = 1;
                client.write(Buffer.from([0x05, 0x00]));
            }
            if (step === 1 && buf.length >= 5 && buf.length >= 7 + buf[4]!) {
                const host = buf.subarray(5, 5 + buf[4]!).toString();
                const port = buf.readUInt16BE(5 + buf[4]!);
                const rest = buf.subarray(7 + buf[4]!);
                step = 2;
                asked.push(`${host}:${port}`);
                client.off("data", onData);
                client.pause();
                const up = net.connect(port, host === "localhost" ? "127.0.0.1" : host);
                up.on("connect", () => {
                    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
                    if (rest.length) up.write(rest);
                    client.pipe(up).pipe(client);
                    client.resume();
                });
                up.on("error", () => client.destroy());
            }
        };
        client.on("data", onData);
    });
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as net.AddressInfo).port, asked, close: () => server.close() })));
}

const freePort = async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise((r) => s.close(r));
    return port;
};

/** Asks the front as Chromium does: plain http as an HTTP/2 stream, :scheme http, :authority the site. */
async function ask(rules: string, o: { authority: string; path: string; method?: string; body?: string; headers?: Record<string, string> }) {
    const port = Number(/^http=https:\/\/127\.0\.0\.1:(\d+);/.exec(rules)![1]);
    const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    client.on("error", () => undefined);
    try {
        const stream = client.request({ ":method": o.method ?? "GET", ":scheme": "http", ":authority": o.authority, ":path": o.path, ...o.headers }, { endStream: !o.body });
        if (o.body) stream.end(o.body);
        const headers = await new Promise<http2.IncomingHttpHeaders>((r) => stream.on("response", r));
        let text = "";
        for await (const c of stream) text += c;
        return { status: headers[":status"], setCookie: headers["set-cookie"], text };
    } finally {
        client.close();
    }
}

/** A tunnel through the front (CONNECT), as Chromium makes for a WebSocket: what the site answers on it. */
async function tunnel(rules: string, authority: string, send: string) {
    const port = Number(/^http=https:\/\/127\.0\.0\.1:(\d+);/.exec(rules)![1]);
    const client = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    client.on("error", () => undefined);
    try {
        const stream = client.request({ ":method": "CONNECT", ":authority": authority });
        const status = (await new Promise<http2.IncomingHttpHeaders>((r) => stream.on("response", r)))[":status"];
        stream.write(send);
        let text = "";
        for await (const c of stream) {
            text += c;
            if (text.includes("\r\n\r\n")) break;
        }
        return { status, text: text.split("\r\n")[0] };
    } finally {
        client.close();
    }
}

const isOpen = (port: number) =>
    new Promise<boolean>((r) => {
        const s = net.connect(port, "127.0.0.1");
        s.on("connect", () => (s.destroy(), r(true)));
        s.on("error", () => r(false));
    });

const site = http.createServer((req, res) => {
    if (req.url === "/set") return void res.writeHead(200, { "set-cookie": ["sid=abc; Path=/; HttpOnly", "b=2; Path=/"] }).end("set");
    if (req.url === "/post") {
        let body = "";
        req.on("data", (c) => (body += c));
        return void req.on("end", () => res.end(`${req.method} ${body} ${req.headers.host} ${req.headers["proxy-authorization"] ?? "-"}`));
    }
    res.end(`cookie=${req.headers.cookie ?? "-"}`);
});
const siteConnections = { n: 0 };
site.on("connection", () => siteConnections.n++);
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
const sitePort = (site.address() as net.AddressInfo).port;
const socks = await fakeSocks();
const out: Record<string, unknown> = {};

const lease = await frontFor(`socks5://127.0.0.1:${socks.port}`);
out.rules = lease.rules.replace(String(socks.port), "<socks>").replace(/:\d+;/, ":<front>;");
out.set = await ask(lease.rules, { authority: `localhost:${sitePort}`, path: "/set" });
out.echo = (await ask(lease.rules, { authority: `localhost:${sitePort}`, path: "/", headers: { cookie: "sid=abc; b=2" } })).text;
out.post = (await ask(lease.rules, { authority: `localhost:${sitePort}`, path: "/post", method: "POST", body: "hello", headers: { "proxy-authorization": "Basic eDp5" } })).text.replace(String(sitePort), "<site>");
out.tunnel = await tunnel(lease.rules, `localhost:${sitePort}`, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
out.viaSocks = socks.asked.filter((a) => a === `localhost:${sitePort}`).length;
out.siteConnections = siteConnections.n;
out.askedOther = socks.asked.filter((a) => a !== `localhost:${sitePort}`);
// A status HTTP/1 allows and HTTP/2 can't send: an error page, and the app's process carries on.
const odd = net.createServer((c) => c.on("data", () => c.end("HTTP/1.1 600 Odd\r\nContent-Length: 2\r\n\r\nok")));
await new Promise<void>((r) => odd.listen(0, "127.0.0.1", r));
const oddPort = (odd.address() as net.AddressInfo).port;
const oddAnswer = await ask(lease.rules, { authority: `localhost:${oddPort}`, path: "/" });
out.odd = { status: oddAnswer.status, text: oddAnswer.text.replace(String(oddPort), "<port>") };
odd.close();
const nothing = await freePort();
const refused = await ask(lease.rules, { authority: `localhost:${nothing}`, path: "/" });
out.refused = { status: refused.status, text: refused.text.replace(String(nothing), "<port>") };
const frontPort = Number(/:(\d+);/.exec(lease.rules)![1]);
out.certTrusted = await new Promise<boolean>((resolve) => {
    const s = tls.connect({ port: frontPort, host: "127.0.0.1", rejectUnauthorized: false, ALPNProtocols: ["h2"] }, () => {
        const raw = s.getPeerCertificate().raw;
        s.destroy();
        resolve(isFrontCert(`-----BEGIN CERTIFICATE-----\n${raw.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`));
    });
});
out.otherCertTrusted = isFrontCert("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
// A second user of the same forward shares the front; it closes with its last user.
const again = await frontFor(`socks5://127.0.0.1:${socks.port}`);
out.shared = again.rules === lease.rules;
lease.release();
lease.release();
out.openWithOneUser = await isOpen(frontPort);
again.release();
await new Promise((r) => setTimeout(r, 50));
out.openWithNone = await isOpen(frontPort);

// The forward down: an error page, and nothing reaches the site.
const down = await frontFor(`socks5://127.0.0.1:${await freePort()}`);
const before = socks.asked.length;
const siteHits = { n: 0 };
site.on("request", () => siteHits.n++);
const r = await ask(down.rules, { authority: `localhost:${sitePort}`, path: "/" });
out.down = { status: r.status, text: r.text, siteHits: siteHits.n, socksAsked: socks.asked.length - before };
down.release();

console.log(JSON.stringify(out));
site.close();
socks.close();
process.exit(0);
