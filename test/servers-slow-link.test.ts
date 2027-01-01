// A server across a slow link (test/helpers/fake-ssh.ts `link`): a connection that's busy isn't taken for one that's
// gone, and connecting again doesn't wait for one ssh connection before making the next.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { connect, createServer, type Socket } from "net";
import { existsSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { isolate } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";

setDefaultTimeout(90_000);

const iso = isolate();
const fake = fakeSsh();
const A = "aaaaaaaaaaaa-1";

const { setUpServer } = await import("../src/servers/install");
const { stopRemote } = await import("../src/servers/service");
const { knownPort, rememberPort, ServerLink } = await import("../src/servers/connect");
import type { BuildSource } from "../src/servers/build";
import type { ServerEntry } from "../src/servers/store";

const source: BuildSource = { id: A, gui: false, build: async () => fake.bundle(A), compare: (theirs: string) => (theirs === A ? "same" : "older") } as BuildSource;
const entry: ServerEntry = { name: "box", destination: "dev@box.example", addedAt: new Date().toISOString() };
fake.trust("box.example");
const setup = await setUpServer(entry, { source });

test("setup gives the first connection a tunnel destination", () => {
    expect(knownPort(entry.name)).toBe(setup.status.port);
});

afterAll(async () => {
    fake.link();
    await stopRemote(entry).catch(() => undefined);
    fake.cleanup();
    iso.cleanup();
});

/** Sends `bytes` up the tunnel at once, as a large message would: the link is busy for as long as they take. */
function fill(port: number, bytes: number): Promise<void> {
    return new Promise((resolve) => {
        const s = connect(port, "127.0.0.1", () => {
            s.write(`POST /nothing HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${bytes}\r\n\r\n`);
            s.end(Buffer.alloc(bytes));
            resolve();
        });
        s.on("error", () => resolve());
    });
}

describe("over a slow link", () => {
    test("a different service at the remembered port receives no bytes before the new port is known", async () => {
        const opened = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
        let bytes = 0;
        const stale = createServer((s) => {
            s.on("data", (chunk) => { bytes += chunk.length; });
            s.on("error", () => s.destroy()).on("close", () => closed.resolve());
            opened.resolve();
        });
        const link = new ServerLink(entry, { desktop: true });
        const login = fake.hold("commands");
        try {
            await new Promise<void>((r) => stale.listen(0, "127.0.0.1", r));
            const at = stale.address();
            if (!at || typeof at !== "object") throw new Error("no test listener");
            rememberPort(entry.name, at.port);
            const starting = link.start();
            await Promise.race([opened.promise, starting.then(() => { throw new Error("didn't prepare a channel"); })]);
            login.release();
            await Promise.all([starting, closed.promise]);
            expect(link.state.state).toBe("connected");
            expect(knownPort(entry.name)).toBe(setup.status.port);
            expect(bytes).toBe(0);
        } finally {
            fake.unhold();
            stale.close();
            await link.stop();
        }
    }, 20_000);

    for (const stale of [false, true]) test(stale
        ? "a mismatched early health reply discards the other channels to that listener"
        : "opening a channel during verification keeps window bytes back until the run matches", async () => {
        const received: string[] = [];
        const writers: Socket[] = [];
        let ok = "";
        const opened: Socket[] = [];
        const health = Promise.withResolvers<Socket>(), spare = Promise.withResolvers<void>(), restored = Promise.withResolvers<void>();
        const server = createServer((s) => {
            opened.push(s);
            if (opened.length === 2) spare.resolve();
            s.on("error", () => s.destroy());
            s.on("data", (data) => {
                received.push(data.toString());
                writers.push(s);
                if (received.length === 1) health.resolve(s);
                else if (data.toString().startsWith("GET /healthz ")) s.end(ok);
                else s.end("HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nyes");
            });
        });
        let dropped = false;
        const link = new ServerLink(entry, { desktop: true, onState(s) {
            if (s.state === "reconnecting") dropped = true;
            if (dropped && s.state === "connected") restored.resolve();
        } });
        try {
            await link.start();
            const before = link.state;
            if (before.state !== "connected") throw new Error("not connected");
            await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
            const at = server.address();
            if (!at || typeof at !== "object") throw new Error("no test listener");
            fake.tunnelTo(at.port);
            const login = fake.hold("commands");
            expect(fake.dropTunnel()).toBe(true);
            const [probe] = await Promise.all([health.promise, spare.promise]);
            expect(link.state.state).toBe("reconnecting");
            await new Promise<void>((done) => {
                const window = connect(before.localPort, "127.0.0.1", () => window.write("window bytes"));
                window.on("error", () => window.destroy()).on("close", () => done());
            });
            expect(received).toEqual([expect.stringMatching(/^GET \/healthz /)]);
            const reply = (body: string) => `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`;
            ok = reply(`ok ${before.pairing.run}`);
            probe.end(stale ? reply("ok different-run") : ok);
            login.release();
            await restored.promise;
            const res = await fetch(`http://127.0.0.1:${before.localPort}/window`);
            expect(await res.text()).toBe("yes");
            expect(received.map((d) => d.split(" ")[1])).toEqual(stale ? ["/healthz", "/healthz", "/window"] : ["/healthz", "/window"]);
            const spareChannel = opened.slice(0, 2).find((s) => s !== probe)!;
            expect(writers.includes(spareChannel)).toBe(!stale);
            expect(opened).toHaveLength(stale ? 4 : 2);
        } finally {
            fake.unhold();
            fake.tunnelTo();
            for (const s of opened) s.destroy();
            server.close();
            await link.stop();
        }
    }, 20_000);

    test("a wake check during an upload lets its answer through on the original connection", async () => {
        fake.link({ rttMs: 40, kbps: 400, handshakeRtts: 2 });
        const states: string[] = [];
        const link = new ServerLink(entry, { desktop: true, onState: (s) => states.push(s.state) });
        try {
            await link.start();
            const was = link.state;
            if (was.state !== "connected") throw new Error("not connected");
            // A valid, single-use request. ssh can take the entire body from loopback
            // before it reaches the server, leaving the wake probe waiting behind it.
            const upload = fetch(`http://127.0.0.1:${was.localPort}/auth/exchange`, {
                method: "POST", body: JSON.stringify({ code: was.pairing.code, padding: "a".repeat(180_000) }),
                signal: AbortSignal.timeout(12_000),
            });
            await Bun.sleep(350);
            link.networkReturned();
            expect((await upload).status).toBe(200);
            expect(states).toEqual(["connected"]);
        } finally {
            fake.link();
            await link.stop();
        }
    });

    const until = async (ok: () => boolean) => {
        const start = Date.now();
        while (!ok()) {
            if (Date.now() - start > 6000) throw new Error("SSH login did not progress");
            await Bun.sleep(25);
        }
    };

    for (const refused of [false, true]) test(refused
        ? "a refused private socket uses the login command and leaves later reconnects on that route"
        : "once a socket works a returning desktop logs in once and removes the socket before opening the window", async () => {
        const link = new ServerLink(entry, { desktop: true, backoffMs: [10] });
        try {
            fake.refuseSocket(refused);
            await link.start();
            for (let drop = 0; drop < 2; drop++) {
                const was = link.state;
                if (was.state !== "connected") throw new Error("not connected");
                const before = fake.calls().length;
                expect(fake.dropTunnel()).toBe(true);
                await until(() => link.state !== was && link.state.state === "connected");
                const next = link.state;
                if (next.state !== "connected") throw new Error("not restored");
                const calls = fake.calls().slice(before);
                expect(calls.filter((c) => c.forward)).toHaveLength(1);
                expect(calls.filter((c) => c.command)).toHaveLength(refused || !drop ? 1 : 0);
                const f = calls.find((c) => c.forward)!;
                if (refused && drop) expect(f.pairForward).toBeUndefined();
                else {
                    const [local, remote] = f.pairForward!.split(":");
                    expect(remote).toBe(join(fake.home, ".cavvy/server/pair.sock"));
                    expect(local!.startsWith(join(iso.home, "server-keys", ".p-"))).toBe(true);
                    expect(f.opts.StreamLocalBindMask).toBe("0177");
                    expect(existsSync(dirname(local!))).toBe(false);
                }
                expect(next.localPort).toBe(was.localPort);
                expect(next.pairing.token).toHaveLength(64);
                expect(next.pairing.token).not.toBe(was.pairing.token);
            }
        } finally {
            fake.refuseSocket();
            await link.stop();
        }
    });

    for (const reconnect of [false, true]) test(`network return interrupts a stuck ${reconnect ? "reconnect" : "initial login"} once`, async () => {
        const states: string[] = [];
        const link = new ServerLink(entry, { desktop: true, onState: (s) => states.push(s.state) });
        let start: Promise<void> | undefined;
        try {
            if (reconnect) await link.start();
            const held = fake.hold();
            const before = fake.calls().length;
            if (reconnect) expect(fake.dropTunnel()).toBe(true);
            else start = link.start();
            await until(() => fake.calls().length >= before + 2);
            held.only();
            // The first login never finishes. Two windows can report the same event.
            link.networkReturned();
            link.networkReturned();
            await until(() => link.state.state === "connected");
            await start;
            expect(states).toEqual(reconnect ? ["connected", "reconnecting", "connected"] : ["connected"]);
            expect(fake.calls().slice(before).filter((c) => c.forward)).toHaveLength(2);
            if (reconnect) expect(readdirSync(join(iso.home, "server-keys")).filter((f) => f.startsWith(".p-"))).toHaveLength(0);
        } finally {
            fake.unhold();
            await link.stop();
            await start?.catch(() => undefined);
        }
    });

    test("disconnect during a network change cancels the pending login and its replacement", async () => {
        const link = new ServerLink(entry, { desktop: true });
        const before = fake.calls().length;
        fake.hold();
        const started = link.start().catch(() => undefined);
        try {
            await until(() => fake.calls().length >= before + 2);
            link.networkReturned();
            await link.stop();
            await started;
            expect(link.state.state).toBe("stopped");
            expect(fake.calls().slice(before).filter((c) => c.forward)).toHaveLength(1);
        } finally {
            fake.unhold();
            await link.stop();
        }
    });

    test("the network returning during a stuck wake dial gets a fresh try", async () => {
        const states: string[] = [];
        const link = new ServerLink(entry, { desktop: true, onState: (s) => states.push(s.state) });
        try {
            await link.start();
            fake.silenceTunnel();
            const held = fake.hold();
            const before = fake.calls().length;
            link.networkReturned();
            await until(() => fake.calls().length >= before + 2);
            held.only();
            link.networkReturned();
            await until(() => states.length === 3);
            expect(states).toEqual(["connected", "reconnecting", "connected"]);
        } finally {
            fake.unhold();
            await link.stop();
        }
    });

    test("a wake check that gets its answer during the new handshake keeps the old connection", async () => {
        // Two round trips to answer a probe. The old answer beats the replacement login.
        fake.link({ rttMs: 400, kbps: 4000, handshakeRtts: 2 });
        const states: string[] = [];
        const link = new ServerLink(entry, { desktop: true, onState: (s) => states.push(s.state) });
        try {
            await link.start();
            const before = link.state;
            if (before.state !== "connected") throw new Error("not connected");
            link.networkReturned();
            // A real response on the same port, after both attempts could have finished.
            await Bun.sleep(2400);
            expect(await fetch(`http://127.0.0.1:${before.localPort}/healthz`).then((r) => r.text())).toBe(`ok ${before.pairing.run}`);
            expect(states).toEqual(["connected"]);
        } finally {
            fake.link();
            await link.stop();
        }
    });

    test("a wakeup interrupts an offline retry's backoff without starting another loop", async () => {
        const waiting = Promise.withResolvers<void>(), back = Promise.withResolvers<void>();
        let dropped = false;
        const link = new ServerLink(entry, {
            desktop: true, backoffMs: [60_000],
            onState(s) {
                if (s.state === "reconnecting") {
                    dropped = true;
                    waiting.resolve();
                } else if (s.state === "connected" && dropped) back.resolve();
            },
        });
        try {
            await link.start();
            const before = link.localPort;
            expect(fake.dropTunnel()).toBe(true);
            await waiting.promise;
            link.networkReturned();
            const timeout = setTimeout(() => back.reject(new Error("still waiting to retry")), 10_000);
            await back.promise.finally(() => clearTimeout(timeout));
            expect(link.state.state).toBe("connected");
            expect(link.localPort).toBe(before);
        } finally {
            await link.stop();
        }
    });

    test("busy for longer than a few checks take, it stays connected; the server is still the one it was", async () => {
        // 50 KB a second: 300 KB holds the link up for six seconds, a dozen checks' worth.
        fake.link({ rttMs: 40, kbps: 400, handshakeRtts: 2 });
        const states: string[] = [];
        const link = new ServerLink(entry, { backoffMs: [50], healthEveryMs: 100, onState: (s) => states.push(s.state) });
        await link.start();
        try {
            const was = link.state;
            if (was.state !== "connected") throw new Error("not connected");
            const t0 = Date.now();
            await fill(was.localPort, 300_000);
            await Bun.sleep(7000);
            expect(Date.now() - t0).toBeGreaterThan(6000);
            expect(states).toEqual(["connected"]);
            const now = link.state;
            expect(now.state === "connected" && now.pairing.run).toBe(was.pairing.run);
        } finally {
            await link.stop();
            fake.link();
        }
    });

    test("connecting again, the tunnel is made while signing in, to the port the server listened on before", async () => {
        // Each ssh connection takes 1.2 s to make (8 round trips of 150 ms), as on a phone's link.
        fake.link({ rttMs: 150, kbps: 4000 });
        try {
            const first = new ServerLink(entry);
            await first.start();
            const port = first.state.state === "connected" ? first.state.pairing.port : 0;
            await first.stop();
            expect(knownPort("box")).toBe(port);

            const again = new ServerLink(entry);
            const t0 = Date.now();
            await again.start();
            const took = Date.now() - t0;
            await again.stop();
            // Made while signing in: about one connection's time, where one after the other is two and more.
            expect(took).toBeLessThan(2 * 1200);
        } finally {
            fake.link();
        }
    });

    test("a port it remembers that's no longer the one: the tunnel goes to the new one", async () => {
        const { writeFileSync } = await import("fs");
        const { join } = await import("path");
        writeFileSync(join(process.env.CAVVY_HOME!, "servers", "box.port"), "1\n");
        const link = new ServerLink(entry);
        await link.start();
        try {
            const s = link.state;
            expect(s.state).toBe("connected");
            expect(s.state === "connected" && (await fetch(`http://127.0.0.1:${s.localPort}/healthz`).then((r) => r.text()))).toBe(`ok ${s.state === "connected" ? s.pairing.run : ""}`);
            expect(knownPort("box")).toBe(s.state === "connected" ? s.pairing.port : 0);
        } finally {
            await link.stop();
        }
    });

    test("a renewal after a restart waits for the tunnel to the new run", async () => {
        const link = new ServerLink(entry, { desktop: true, healthEveryMs: 120_000 });
        try {
            await link.start();
            const before = link.state;
            if (before.state !== "connected") throw new Error("not connected");
            await stopRemote(entry);
            const restarted = await setUpServer(entry, { source });
            expect(restarted.status.startedAt).not.toBe(setup.status.startedAt);
            expect(link.state).toBe(before);
            await expect(link.pair()).rejects.toThrow("restarted");
        } finally {
            await link.stop();
        }
    });
});
