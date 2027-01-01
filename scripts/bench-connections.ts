// bun --no-env-file scripts/bench-connections.ts
// Compare a verified tunnel and the first authenticated list over it. The clock
// starts after setup, then again at a forced drop. No real host or CLI account needed.
import { fakeSsh } from "../test/helpers/fake-ssh";
import { isolate } from "../test/helpers/isolate";
import type { BuildSource } from "../src/servers/build";
import type { ServerEntry } from "../src/servers/store";

const iso = isolate();
const fake = fakeSsh();
const { setUpServer } = await import("../src/servers/install");
const { stopRemote } = await import("../src/servers/service");
const { ServerLink, exchangeCode } = await import("../src/servers/connect");
const { listSocket, socketProtocols, RPC_PATH } = await import("../src/server/socket-wire");
const id = "aaaaaaaaaaaa-1";
const source = { id, gui: false, build: async () => fake.bundle(id), compare: (theirs: string) => theirs === id ? "same" : "older" } as BuildSource;
const entry: ServerEntry = { name: "box", destination: "dev@box.example", addedAt: new Date().toISOString() };
fake.trust("box.example");

function firstList(port: number, token: string) {
    const first = JSON.stringify({ id: 1, method: "sessions.lists", params: { since: "" } });
    const ws = new WebSocket(listSocket(port, RPC_PATH, first), socketProtocols(token));
    return new Promise<WebSocket>((resolve, reject) => {
        const timeout = setTimeout(() => ws.close(), 15_000);
        ws.onopen = () => ws.send(first); // Also works on a server without the upgrade hint.
        ws.onmessage = (e) => {
            const answer = JSON.parse(String(e.data));
            if (answer.id !== 1) return;
            clearTimeout(timeout);
            if (answer.result) resolve(ws);
            else ws.close();
        };
        ws.onclose = () => {
            clearTimeout(timeout);
            reject(new Error("No authenticated list"));
        };
    });
}

try {
    await setUpServer(entry, { source });
    fake.link({ rttMs: 100, kbps: 4000, handshakeRtts: 8 });
    for (let i = 0; i < 3; i++) {
        // A fresh link for each run so we time independent drops, not a flapping connection.
        const back = Promise.withResolvers<void>();
        let dropped = false;
        const link = new ServerLink(entry, {
            desktop: true,
            onState(s) {
                if (s.state === "reconnecting") dropped = true;
                if (dropped && s.state === "connected") back.resolve();
            },
        });
        try {
            const start = performance.now();
            await link.start();
            const connected = performance.now();
            const state = link.state;
            if (state.state !== "connected") throw new Error("No tunnel");
            const token = state.pairing.token ?? await exchangeCode(state.localPort, state.pairing.code);
            const list = await firstList(state.localPort, token);
            const drop = performance.now();
            if (!fake.dropTunnel()) throw new Error("The test tunnel did not drop");
            const timeout = setTimeout(() => back.reject(new Error("The tunnel did not come back")), 30_000);
            await back.promise.finally(() => clearTimeout(timeout));
            const restored = performance.now();
            const fresh = await firstList(state.localPort, token);
            console.log({
                launch: i + 1, connectMs: Math.round(connected - start), firstListMs: Math.round(drop - start),
                reconnectMs: Math.round(restored - drop), freshListMs: Math.round(performance.now() - drop),
            });
            list.close();
            fresh.close();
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
