// How Cavvy does over a slow link to a server: this machine's Cavvy and a pretend server (test/helpers/fake-ssh.ts),
// with a network between them that's as slow as asked (a 3G phone's, by default). Times what a window waits for:
//
//   connect    a server that isn't connected: the window's sign-in, its first call answered, the sidebar listing it
//   open       a session there, opened the way a window opens one the first time (its machine's lists with it)
//   diff       a large set of uncommitted changes, asked for by the review pane and its rail at once, as the GUI does
//   reconnect  the connection drops: back, and the session open again
//
// and how many bytes crossed the link for each. A step that fails is tried again the way a window would (it waits
// for the connection to be back), up to a minute; how often the connection was lost meanwhile is counted.
//
//   bun scripts/slow-link-bench.ts [--rtt 300] [--kbps 400] [--runs 3] [--json out.json]
//   bun run gui:build && bun scripts/slow-link-bench.ts --serve      the same server, link and sessions, for a window to
//                                                                    try by hand: open the printed link

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { isolate } from "../test/helpers/isolate";
import { fakeSsh } from "../test/helpers/fake-ssh";

const args = process.argv.slice(2);
const arg = (n: string, d: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1]! : d;
};
const RTT = Number(arg("--rtt", "300"));
const KBPS = Number(arg("--kbps", "400"));
const RUNS = Number(arg("--runs", "3"));
const OUT = args.includes("--json") ? arg("--json", "") : undefined;
const SERVE = args.includes("--serve");
const GIVE_UP_MS = 60_000;

const iso = isolate();
const fake = fakeSsh();
const BUILD = "slowlinkbench-1";
const repo = resolve(import.meta.dir, "..");

const { startMockLlm } = await import("./mock-llm");
const { startServer } = await import("../src/server/server");
const { setUpServer } = await import("../src/servers/install");
const { stopRemote } = await import("../src/servers/service");
const { saveServer } = await import("../src/servers/store");
import type { BuildSource } from "../src/servers/build";
import type { ServerEntry } from "../src/servers/store";

const log = (s: string) => process.stderr.write(s + "\n");

// The server's model: the mock, on this machine.
const mock = startMockLlm({ delayMs: 0 });
mkdirSync(join(fake.home, ".cavvy"), { recursive: true });
writeFileSync(join(fake.home, ".cavvy", "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(fake.home, ".cavvy", "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

// A project there with a large change in progress: 30 files of 400 lines, every other line changed.
const project = join(fake.home, "project");
mkdirSync(project, { recursive: true });
const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], { cwd: project, env: { ...process.env, GIT_AUTHOR_NAME: "me", GIT_AUTHOR_EMAIL: "me@example.com", GIT_COMMITTER_NAME: "me", GIT_COMMITTER_EMAIL: "me@example.com" } });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
};
git("init", "-q", "-b", "main");
// Lines as unalike as real code's (a hash in each): the diff compresses about as much as one of real code does.
const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const line = (f: number, i: number, v: string) => `    const ${v}_${hash(`${f}:${i}`).slice(0, 10)} = await client.request("${hash(`${v}${f}${i}`).slice(0, 24)}", { retries: ${i % 7}, label: "${hash(`l${i}`).slice(0, 8)}" });`;
for (let f = 0; f < 30; f++) writeFileSync(join(project, `module-${f}.ts`), Array.from({ length: 400 }, (_, i) => line(f, i, "old")).join("\n") + "\n");
git("add", ".");
git("commit", "-q", "-m", "start");
for (let f = 0; f < 30; f++) writeFileSync(join(project, `module-${f}.ts`), Array.from({ length: 400 }, (_, i) => line(f, i, i % 2 ? "new" : "old")).join("\n") + "\n");

const source = { id: BUILD, gui: true, build: async () => fake.bundle(BUILD, { gui: true }), compare: (theirs: string) => (theirs === BUILD ? "same" : "older") } as BuildSource;
const entry: ServerEntry = { name: "slow", destination: "dev@slow.example", addedAt: new Date().toISOString() };
fake.trust("slow.example");
await setUpServer(entry, { source });
saveServer(entry);
// Stopped partway (Ctrl+C, or a failure): the pretend server's Cavvy goes too.
const bail = (why: unknown) => {
    if (why instanceof Error) log(`failed: ${why.stack ?? why.message}`);
    fake.link();
    void stopRemote(entry)
        .catch(() => undefined)
        .finally(() => {
            fake.cleanup();
            iso.cleanup();
            process.exit(1);
        });
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, bail);
process.on("uncaughtException", bail);
process.on("unhandledRejection", bail);

/** A window: a WebSocket to a Cavvy, its calls, and what it's told. */
class Window {
    ws: WebSocket;
    events: any[] = [];
    private next = 1;
    private waiting = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
    opened = Promise.withResolvers<boolean>();
    closed = Promise.withResolvers<number>();
    /** Bytes of the replies, as the window got them. */
    received = 0;

    constructor(url: string, token: string) {
        this.ws = new WebSocket(url, ["cavvy.v1", `auth.${token}`]);
        this.ws.onopen = () => this.opened.resolve(true);
        this.ws.onerror = () => this.opened.resolve(false);
        this.ws.onclose = (e) => {
            this.opened.resolve(false);
            this.closed.resolve(e.code);
            for (const w of this.waiting.values()) w({ error: { message: "Disconnected" } });
            this.waiting.clear();
        };
        this.ws.onmessage = (m) => {
            const raw = String(m.data);
            this.received += raw.length;
            const msg = JSON.parse(raw);
            if (typeof msg.id !== "number") {
                if (process.env.BENCH_DEBUG && msg.event?.type?.startsWith("servers.")) log(`    ${Date.now() % 100000} ${msg.event.type} ${msg.event.machine ? msg.event.machine.state + " " + msg.event.machine.sessions.length : (msg.event.state ?? "")}`);
                return void (msg.event && this.events.push(msg.event));
            }
            const w = this.waiting.get(msg.id);
            this.waiting.delete(msg.id);
            setImmediate(() => w?.(msg));
        };
    }

    async call(method: string, params: unknown = {}): Promise<any> {
        if (this.ws.readyState !== WebSocket.OPEN) throw new Error("Disconnected");
        const id = this.next++;
        const reply = new Promise<{ result?: any; error?: { message: string } }>((r) => this.waiting.set(id, r));
        this.ws.send(JSON.stringify({ id, method, params }));
        const m = await reply;
        if (m.error) throw new Error(m.error.message);
        return m.result;
    }

    close() {
        this.ws.close();
    }
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 120_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await ok()) return;
        await Bun.sleep(25);
    }
    throw new Error(`timed out waiting for ${what}`);
}

let mine = await startServer({ token: "mine", serverBuilds: source });
let here = new Window(`ws://127.0.0.1:${mine.port}/ws`, "mine");
await here.opened.promise;
await here.call("hello", { client: "browser" });
await here.call("servers.overview");

/** This machine's Cavvy started again, as the app is: no connection to the server yet. */
async function restartHere() {
    here.close();
    await mine.stop();
    mine = await startServer({ token: "mine", serverBuilds: source });
    here = new Window(`ws://127.0.0.1:${mine.port}/ws`, "mine");
    await here.opened.promise;
    await here.call("hello", { client: "browser" });
}

/** A window signed in to the server, through this machine's Cavvy, as the GUI's machine links are. */
async function windowThere(o: { retry?: boolean } = {}): Promise<Window> {
    const r = await here.call("servers.connect", { name: "slow", link: true, ...(o.retry ? { retry: true } : {}) });
    if (r.status !== "connected") throw new Error(`not connected: ${JSON.stringify(r)}`);
    const w = new Window(r.url, r.token);
    if (!(await w.opened.promise)) throw new Error("the window's socket didn't open");
    await w.call("hello", { client: "browser" });
    return w;
}

// The sessions there: one with a long history in the project, and others beside it for the sidebar to list.
log("setting up the server's sessions…");
const setup = await windowThere();
async function turn(id: string, text: string) {
    const before = Date.now();
    await setup.call("session.send", { id, text });
    await until(`the turn "${text}"`, async () => {
        const list: any[] = await setup.call("sessions.list", { limit: 300 });
        const s = list.find((x) => x.id === id);
        return s && s.status !== "running" && s.updatedAt >= before;
    });
}
const main = (await setup.call("session.create", { cwd: project, mode: "bypassPermissions" })).state.id as string;
for (const t of ["tooldemo", "streamdemo", "cmdrows", "tooldemo", "streamdemo", "repeats", "tooldemo", "streamdemo"]) await turn(main, t);
// For a window to try: an image the model looked at (390 KB), which its row shows small.
if (SERVE) await turn(main, `readimage ${join(import.meta.dir, "..", "design", "logo", "preview.png")}`);
for (let i = 0; i < 60; i++) {
    const s = (await setup.call("session.create", { cwd: project, mode: "bypassPermissions" })).state.id as string;
    await setup.call("session.send", { id: s, text: `a short question number ${i}` });
}
await until("the other sessions to finish", async () => ((await setup.call("sessions.list", { limit: 300 })) as any[]).every((s) => s.status !== "running"));
const sessionCount = ((await setup.call("sessions.list", { limit: 300 })) as any[]).length;
setup.close();
log(`${sessionCount} sessions there`);

// From here on the link is slow; the tunnel is made again so that it is.
fake.link({ rttMs: RTT, kbps: KBPS });
if (SERVE) {
    here.close();
    await mine.stop();
    const token = "slow-link-demo-token";
    const shown = await startServer({ token, port: Number(arg("--port", "4620")), serverBuilds: source, staticDir: join(import.meta.dir, "..", "gui", "dist") });
    // And the server's own page, through a tunnel of its own, as `cavvy gui --server` opens it: this checkout's GUI there.
    const { cpSync } = await import("fs");
    cpSync(join(import.meta.dir, "..", "gui", "dist"), join(fake.home, ".cavvy", "server", "current", "gui"), { recursive: true, force: true });
    const { ServerLink } = await import("../src/servers/connect");
    const far = new ServerLink(entry);
    await far.start();
    const at = far.state.state === "connected" ? `http://127.0.0.1:${far.state.localPort}/#code=${far.state.pairing.code}` : "(not connected)";
    log(`\n  open:   http://127.0.0.1:${shown.port}/#token=${token}\n  or the server's own page: ${at}\n  the server's link: ${RTT} ms, ${KBPS} kbit/s. Ctrl+C ends it.\n`);
    await new Promise(() => {});
}
const linkBytes = () => {
    let up = 0;
    let down = 0;
    for (const f of readdirSync(join(fake.home, ".."))) {
        if (!f.startsWith("link-bytes-")) continue;
        const b = JSON.parse(readFileSync(join(fake.home, "..", f), "utf-8"));
        up += b.up;
        down += b.down;
    }
    return { up, down };
};
const lost = () => here.events.filter((e) => e.type === "servers.link" && e.state === "reconnecting").length;

interface Result {
    ms: number;
    ok: boolean;
    up: number;
    down: number;
    reconnects: number;
    extra?: Record<string, number>;
}
const results: Record<string, Result[]> = { connect: [], sidebar: [], open: [], diff: [], diffBoth: [], reconnect: [] };

/** Runs `step` with a fresh window until it works (as a window tries again once it's connected), or gives up. */
async function measure(name: string, step: (w: Window | undefined, t0: number) => Promise<Record<string, number> | void>, o: { window?: boolean; settle?: boolean } = { window: true }) {
    // The link quiet first, unless what's measured starts with the app (the watch's own traffic is part of it).
    if (o.settle !== false) await Bun.sleep(1500);
    const bytes0 = linkBytes();
    const lost0 = lost();
    const t0 = Date.now();
    let ok = false;
    let extra: Record<string, number> | void;
    while (Date.now() - t0 < GIVE_UP_MS) {
        let w: Window | undefined;
        try {
            if (o.window) w = await windowThere({ retry: true });
            extra = await step(w, t0);
            ok = true;
            break;
        } catch (e) {
            log(`  ${name}: ${(e as Error).message}; trying again`);
            await Bun.sleep(500);
        } finally {
            w?.close();
        }
    }
    const ms = Date.now() - t0;
    await Bun.sleep(400);
    const bytes1 = linkBytes();
    const r: Result = { ms, ok, up: bytes1.up - bytes0.up, down: bytes1.down - bytes0.down, reconnects: lost() - lost0, ...(extra ? { extra } : {}) };
    log(`  ${name}: ${ok ? "" : "GAVE UP after "}${(ms / 1000).toFixed(2)} s, ↓${(r.down / 1024).toFixed(0)} KB ↑${(r.up / 1024).toFixed(0)} KB, lost ${r.reconnects}×${extra ? " " + JSON.stringify(extra) : ""}`);
    return r;
}

const fold = true;
// What the GUI asks for, which may differ between the two checkouts: `--diff '{"lines":2000}'`, `--rail '{"summary":true}'`.
const diffParams = JSON.parse(arg("--diff", "{}")) as Record<string, unknown>;
const railParams = JSON.parse(arg("--rail", "{}")) as Record<string, unknown>;
for (let run = 1; run <= RUNS; run++) {
    log(`run ${run}/${RUNS} (${RTT} ms, ${KBPS} kbit/s)`);

    // Not connected: the app starts, its sidebar asks for the servers' sessions, and the user opens the session.
    await restartHere();
    await here.call("servers.overview");
    let sidebarAt = 0;
    const listed = until(
        "the sidebar to list the server's sessions",
        () => here.events.some((e) => e.type === "servers.overview" && e.machine.name === "slow" && e.machine.state === "connected" && e.machine.sessions.length >= sessionCount),
        GIVE_UP_MS,
    ).then(() => (sidebarAt = Date.now()));
    results.connect!.push(
        await measure(
            "connect",
            async (w) => {
                await w!.call("session.open", { id: main, last: 100, budget: 65536, fold });
            },
            { window: true, settle: false },
        ),
    );
    const t0 = Date.now() - results.connect!.at(-1)!.ms;
    await listed.catch(() => undefined);
    results.sidebar!.push({ ms: sidebarAt ? sidebarAt - t0 : GIVE_UP_MS, ok: sidebarAt > 0, up: 0, down: 0, reconnects: 0 });
    log(`  sidebar: ${sidebarAt ? ((sidebarAt - t0) / 1000).toFixed(2) + " s" : "never"}`);

    // Connected: a window opens the session, its machine's lists asked for first as a window does the first time.
    results.open!.push(
        await measure("open", async (w) => {
            const lists = Promise.all(["models.list", "providers.list", "limits.get", "settings.get"].map((m) => w!.call(m).catch(() => undefined)));
            const snap = await w!.call("session.open", { id: main, last: 100, budget: 65536, fold });
            await lists;
            return { turns: snap.turns?.length ?? 0, bytes: w!.received };
        }),
    );

    // The review pane and its rail ask for the uncommitted changes together; the pane shows when its answer's in.
    let both = 0;
    results.diff!.push(
        await measure("diff", async (w, t0) => {
            await w!.call("session.open", { id: main, last: 100, budget: 65536, fold });
            const pane = w!.call("session.gitChanges", { id: main, scope: "uncommitted", ...diffParams });
            const rail = w!.call("session.gitChanges", { id: main, scope: "uncommitted", ...railParams });
            rail.catch(() => undefined);
            const first: any = await pane;
            const shown = Date.now() - t0;
            await rail;
            both = Date.now() - t0;
            // Then every file left for later, as scrolling through the whole diff asks for them.
            const later = (first.files ?? []).filter((f: any) => f.deferred);
            const rest: any[] = await Promise.all(later.map((f: any) => w!.call("session.gitChanges", { id: main, scope: "uncommitted", path: f.path })));
            const count = (files: any[]) => files.reduce((n: number, f: any) => n + (f.hunks ?? []).reduce((m: number, h: any) => m + (h.lines?.length ?? 0), 0), 0);
            return { files: first.files?.length ?? 0, firstLines: count(first.files ?? []), allLines: count(first.files ?? []) + rest.reduce((n, r) => n + count(r.files ?? []), 0), paneMs: shown, allMs: Date.now() - t0, bytes: w!.received };
        }),
    );
    results.diffBoth!.push({ ms: both, ok: both > 0, up: 0, down: 0, reconnects: 0 });

    // The connection drops (the phone moves between cells): back, and the session open again.
    results.reconnect!.push(
        await measure(
            "reconnect",
            async () => {
                if (!fake.dropTunnel()) throw new Error("no tunnel to drop");
                await until("the link to be lost", () => lost() > 0, 10_000).catch(() => undefined);
                const w = await windowThere({ retry: true });
                try {
                    await w.call("session.open", { id: main, last: 100, budget: 65536, fold });
                } finally {
                    w.close();
                }
            },
            { window: false },
        ),
    );
}

const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};
const summary = Object.fromEntries(
    Object.entries(results).map(([k, rs]) => [k, { medianMs: median(rs.map((r) => r.ms)), maxMs: Math.max(...rs.map((r) => r.ms)), failed: rs.filter((r) => !r.ok).length, medianDownKB: median(rs.map((r) => r.down / 1024)), medianUpKB: median(rs.map((r) => r.up / 1024)), reconnects: rs.reduce((n, r) => n + r.reconnects, 0), runs: rs }]),
);
const diffExtra = (k: string) => median(results.diff!.filter((r) => r.ok).map((r) => r.extra?.[k] ?? NaN));
log("\nmedian over " + RUNS + " runs:");
for (const [k, s] of Object.entries(summary)) log(`  ${k.padEnd(10)} ${(s.medianMs / 1000).toFixed(2).padStart(6)} s  (max ${(s.maxMs / 1000).toFixed(2)} s)  ↓${s.medianDownKB.toFixed(0)} KB ↑${s.medianUpKB.toFixed(0)} KB  lost ${s.reconnects}×  failed ${s.failed}`);
log(`  diff shown ${(diffExtra("paneMs") / 1000).toFixed(2)} s, every file in ${(diffExtra("allMs") / 1000).toFixed(2)} s`);
if (OUT) writeFileSync(OUT, JSON.stringify({ rttMs: RTT, kbps: KBPS, runs: RUNS, diffShownMs: diffExtra("paneMs"), diffAllMs: diffExtra("allMs"), summary }, null, 2));

here.close();
await mine.stop().catch(() => undefined);
// Stopped over a fast link: over the slow one it can take longer than ssh is given, and be left running.
fake.link();
await stopRemote(entry).catch(() => undefined);
mock.stop();
fake.cleanup();
iso.cleanup();
process.exit(0);
