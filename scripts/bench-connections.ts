// bun --no-env-file scripts/bench-connections.ts
// Compare ServerLink on a simulated 100 ms link, from setup to a verified tunnel,
// then from a forced drop to the replacement. No real host or CLI account needed.
import { fakeSsh } from "../test/helpers/fake-ssh";
import { isolate } from "../test/helpers/isolate";
import type { BuildSource } from "../src/servers/build";
import type { ServerEntry } from "../src/servers/store";

const iso = isolate();
const fake = fakeSsh();
const { setUpServer } = await import("../src/servers/install");
const { stopRemote } = await import("../src/servers/service");
const { ServerLink } = await import("../src/servers/connect");
const id = "aaaaaaaaaaaa-1";
const source = { id, gui: false, build: async () => fake.bundle(id), compare: (theirs: string) => theirs === id ? "same" : "older" } as BuildSource;
const entry: ServerEntry = { name: "box", destination: "dev@box.example", addedAt: new Date().toISOString() };
fake.trust("box.example");

try {
    await setUpServer(entry, { source });
    fake.link({ rttMs: 100, kbps: 4000, handshakeRtts: 8 });
    for (let i = 0; i < 3; i++) {
        // A fresh link for each run so we time independent drops, not a flapping connection.
        const back = Promise.withResolvers<void>();
        let dropped = false;
        const link = new ServerLink(entry, {
            onState(s) {
                if (s.state === "reconnecting") dropped = true;
                if (dropped && s.state === "connected") back.resolve();
            },
        });
        try {
            const start = performance.now();
            await link.start();
            const connected = performance.now();
            if (!fake.dropTunnel()) throw new Error("The test tunnel did not drop");
            const timeout = setTimeout(() => back.reject(new Error("The tunnel did not come back")), 30_000);
            await back.promise.finally(() => clearTimeout(timeout));
            console.log({ launch: i + 1, connectMs: Math.round(connected - start), reconnectMs: Math.round(performance.now() - connected) });
        } finally {
            await link.stop({ signOut: false });
        }
    }
} finally {
    fake.link();
    await stopRemote(entry).catch(() => undefined);
    fake.cleanup();
    iso.cleanup();
}
