// bun --no-env-file scripts/bench-connections.ts [--rtt 100 --kbps 4000 --runs 3]
// Compare a verified tunnel and the first authenticated list over it. The clock
// starts after setup, at a forced drop, and at a wake with a silent tunnel.
// Uses eight simulated SSH handshake trips. No host or CLI account needed.
import { parseArgs } from "node:util";
import { fakeSsh } from "../test/helpers/fake-ssh";
import { isolate } from "../test/helpers/isolate";
import type { BuildSource } from "../src/servers/build";
import type { ServerEntry } from "../src/servers/store";

const { values } = parseArgs({ options: {
    rtt: { type: "string", default: "100" }, kbps: { type: "string", default: "4000" }, runs: { type: "string", default: "3" },
} });
const rttMs = Number(values.rtt), kbps = Number(values.kbps), runs = Number(values.runs);
if (!(Number.isFinite(rttMs) && rttMs >= 0 && Number.isFinite(kbps) && kbps > 0 && Number.isInteger(runs) && runs > 0)) throw new Error("Check --rtt, --kbps and --runs.");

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
    fake.link({ rttMs, kbps, handshakeRtts: 8 });
    console.log({ rttMs, kbps, runs });
    for (let i = 0; i < runs; i++) {
        // A fresh link for each run so we time independent drops, not a flapping connection.
        let connectedAgain: (() => void) | undefined;
        const link = new ServerLink(entry, {
            desktop: true,
            onState(s) { if (s.state === "connected") connectedAgain?.(); },
        });
        const recover = async (interrupt: () => void) => {
            const back = Promise.withResolvers<void>();
            connectedAgain = back.resolve;
            const timeout = setTimeout(() => back.reject(new Error("The tunnel did not come back")), 30_000);
            try {
                interrupt();
                await back.promise;
                return performance.now();
            } finally {
                clearTimeout(timeout);
                connectedAgain = undefined;
            }
        };
        try {
            const start = performance.now();
            await link.start();
            const connected = performance.now();
            const state = link.state;
            if (state.state !== "connected") throw new Error("No tunnel");
            const token = state.pairing.token ?? await exchangeCode(state.localPort, state.pairing.code);
            const list = await firstList(state.localPort, token);
            const drop = performance.now();
            const restored = await recover(() => {
                if (!fake.dropTunnel()) throw new Error("The test tunnel did not drop");
            });
            const fresh = await firstList(state.localPort, token);
            const wake = performance.now();
            const reconnected = await recover(() => {
                fake.silenceTunnel();
                link.networkReturned();
            });
            const awake = await firstList(state.localPort, token);
            console.log({
                launch: i + 1, connectMs: Math.round(connected - start), firstListMs: Math.round(drop - start),
                reconnectMs: Math.round(restored - drop), freshListMs: Math.round(wake - drop),
                wakeMs: Math.round(reconnected - wake), wakeListMs: Math.round(performance.now() - wake),
            });
            list.close();
            fresh.close();
            awake.close();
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
