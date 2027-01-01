// A server across a slow link (test/helpers/fake-ssh.ts `link`): a connection that's busy isn't taken for one that's
// gone, and connecting again doesn't wait for one ssh connection before making the next.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { connect } from "net";
import { isolate } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";

setDefaultTimeout(90_000);

const iso = isolate();
const fake = fakeSsh();
const A = "aaaaaaaaaaaa-1";

const { setUpServer } = await import("../src/servers/install");
const { stopRemote } = await import("../src/servers/service");
const { knownPort, ServerLink } = await import("../src/servers/connect");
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

    test("the network returning during a stuck wake dial gets a fresh try", async () => {
        const states: string[] = [];
        const link = new ServerLink(entry, { desktop: true, onState: (s) => states.push(s.state) });
        const until = async (ok: () => boolean) => {
            const start = Date.now();
            while (!ok()) {
                if (Date.now() - start > 6000) throw new Error("wake dial did not progress");
                await Bun.sleep(25);
            }
        };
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
});
