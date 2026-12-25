// The sidebar row of the session on screen against the session itself (gui/src/lib/row-check.ts), with the window's
// real state and stood-in servers: this computer's Cavvy, and box's. A row left behind is kept as a problem once
// it's lasted, with what each hop says; one that catches up in time isn't. Prints what the app was told.
import { blankAnswer } from "../helpers/gui-socket";
import assert from "node:assert/strict";
import { Socket } from "../helpers/gui-socket";

const told: string[] = [];
/** Which session each was about, given beside what's said: an id of any shape is kept as its hash, never as words. */
const about: (string | undefined)[] = [];
const store = new Map<string, string>();
// The check waits ten seconds: here, a moment.
const realTimeout = setTimeout;
const WAIT = 60;
Object.assign(globalThis, {
    setTimeout: (f: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => realTimeout(f, ms === 10_000 ? WAIT : ms, ...a),
    requestAnimationFrame: (f: (t: number) => void) => realTimeout(() => f(performance.now()), 0),
    cancelAnimationFrame: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    location: { reload() {}, hash: "", href: "http://test/", search: "" },
    window: Object.assign(new EventTarget(), {
        cavvyDesktop: new Proxy({ sidecarInfo: async () => ({ port: 1, token: "local-token" }), problem: (p: { message: string; session?: string }) => void (told.push(p.message), about.push(p.session)) } as Record<string, unknown>, { get: (t, k) => (typeof k === "string" && !(k in t) ? () => () => {} : t[k as string]) }),
    }),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null }),
});

const summary = (id: string, o: object = {}) => ({ id, cwd: "/srv/app", projectName: "app", title: id, createdAt: 1, updatedAt: 1, messages: 1, status: "idle", pinned: false, archived: false, settled: false, live: false, ...o });
const snapshot = (id: string, status: string) => ({ seq: 0, epoch: "e", state: { id, cwd: "/srv/app", busy: status === "running", status, interactions: [] }, turns: [{ id: `${id}-t`, status: "done", startedAt: 1, prompt: { text: "hi" }, blocks: [] }], agents: [] });

/** How box's Cavvy lists its session, and what this computer's Cavvy holds of it. */
const boxLists = "running";
const held = "idle";
/** How long box takes to say what it lists. */
let boxTakes = 0;

class ServerSocket extends Socket {
    url: string;
    constructor(url: string) {
        super();
        this.url = String(url);
        queueMicrotask(() => this.open());
    }
    send(raw: string) {
        super.send(raw);
        const { id, method, params } = JSON.parse(raw);
        const onBox = this.url.includes("box");
        const reply = (result: unknown) => (onBox && boxTakes && (method === "sessions.list" || method === "sessions.lists") ? void realTimeout(() => this.message({ id, result }), boxTakes) : queueMicrotask(() => this.message({ id, result })));
        if (method === "hello") reply({});
        else if (method === "sessions.list") reply(params?.archived ? [] : onBox ? [summary("b1", { status: boxLists })] : [summary("l1")]);
        else if (method === "sessions.lists") reply({ sessions: onBox ? [summary("b1", { status: boxLists })] : [summary("l1")], archived: [], seq: 0 });
        else if (method === "servers.connect") reply({ status: "connected", url: "ws://box.test/ws", token: "box-token" });
        else if (method === "servers.overview") reply({ machines: [{ name: "box", state: "connected", sessions: [summary("b1", { status: held })] }] });
        else if (method === "session.open") reply(snapshot(params.id, params.id === "b1" ? "running" : "idle"));
        else if (method === "models.list") reply([]);
        else if (method === "settings.get") reply({});
        else reply(blankAnswer(method));
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r)); };
const wait = (ms: number) => new Promise((r) => realTimeout(r, ms));

const { start } = await import("../../gui/src/state/events");
const { rpc, app } = await import("../../gui/src/state/app");
const { activate } = await import("../../gui/src/state/navigation");
const { handleFor } = await import("../../gui/src/state/handles");
const { upsertSession } = await import("../../gui/src/state/sessions");
Object.assign(rpc, { credentials: async () => ({ url: "ws://local.test/ws", token: "local-token" }) });
const { rowProblem } = await import("../../gui/src/lib/row-check");
const boxRow = (status: string) => upsertSession(summary("b1", { machine: "box", status }) as never);

try {
    assert.equal(
        rowProblem({ row: "idle", session: "running", seconds: 10, on: "a server", rowIsThere: false, there: null, held: { status: null, link: "unreachable" } }),
        "the row says idle while its session says running\nfor 10 s or more, on a server\nthe row is that machine's: no\nthat machine's own list says: not listed\nthis computer's Cavvy holds: not listed (server unreachable)",
    );
    assert.equal(rowProblem({ row: "running", session: "idle", seconds: 10, on: "this computer" }), "the row says running while its session says idle\nfor 10 s or more, on this computer\nthat machine's own list says: no answer");

    start();
    await settle();
    // Box's session, listed as done, opened in the window: it's working (a turn started, and the row wasn't told).
    boxRow("idle");
    await settle();
    await activate("b1");
    await settle();
    assert.equal(app.activeId, "b1");
    assert.equal(handleFor("b1")?.view.state.status, "running");
    assert.equal(app.sessions.find((s) => s.id === "b1")?.status, "idle");

    // Told in time, as nearly always: nothing to keep.
    await wait(WAIT / 3);
    boxRow("running");
    await wait(WAIT * 3);
    assert.deepEqual(told, []);

    // Left behind, but this computer is asking the user something for it: its row says what it does on purpose.
    const { far } = await import("../../gui/src/state/actions");
    far.asks = () => ({ id: "x", items: [] });
    boxRow("waiting");
    await wait(WAIT * 4);
    far.asks = undefined;
    boxRow("running");
    // And while the session's own connection is down, what it last said isn't how it is.
    handleFor("b1")!.setReady(false);
    boxRow("idle");
    await wait(WAIT * 4);
    assert.deepEqual(told, []);
    boxRow("running");
    handleFor("b1")!.setReady(true);
    await settle();

    // Left behind again, and it lasts: kept once, with what the row's machine and this computer's Cavvy say.
    boxRow("idle");
    await wait(WAIT * 4);
    await settle();
    const left = "Sidebar: the row says idle while its session says running\nfor 10 s or more, on a server\nthe row is that machine's: yes\nthat machine's own list says: running\nthis computer's Cavvy holds: idle (server connected)";
    assert.deepEqual(told, [left]);
    assert.deepEqual(about, ["b1"]);
    // Still wrong, and still the same thing: not kept again and again.
    await wait(WAIT * 4);
    assert.equal(told.length, 1);

    // It catches up and is left behind the same way again while box is still being asked about the first time:
    // what comes back is about a disagreement that ended, and the new one is kept when it has lasted, once.
    told.length = 0;
    boxRow("running");
    await settle();
    boxTakes = WAIT * 2;
    boxRow("idle");
    await wait(WAIT * 1.5);
    boxRow("running");
    await settle();
    boxRow("idle");
    await wait(WAIT);
    assert.deepEqual(told, []);
    await wait(WAIT * 4);
    boxTakes = 0;
    assert.deepEqual(told, [left]);

    // Never the same, though not the same difference throughout (the row says done, then that it's asking): one
    // row left behind, for as long as the two haven't agreed.
    told.length = 0;
    boxRow("running");
    await settle();
    for (let i = 0; i < 8; i++) {
        boxRow(i % 2 ? "waiting" : "idle");
        await wait(WAIT / 2);
    }
    assert.equal(told.length, 1);
    assert.match(told[0]!, /^Sidebar: the row says (idle|waiting) while its session says running\n/);

    // Archived, its row is in the other list: still its row.
    told.length = 0;
    boxRow("running");
    await settle();
    upsertSession(summary("b1", { machine: "box", status: "idle", archived: true }) as never);
    await wait(WAIT * 4);
    await settle();
    assert.equal(app.archived.find((s) => s.id === "b1")?.status, "idle");
    assert.deepEqual(told, [left]);
    upsertSession(summary("b1", { machine: "box", status: "running" }) as never);
    await settle();

    // One of this computer's sessions: its row says working, it says it's done. Nothing watches it but its own Cavvy.
    told.length = 0;
    boxRow("running");
    await activate("l1");
    await settle();
    await wait(WAIT * 3);
    assert.deepEqual(told, []);
    upsertSession(summary("l1", { status: "running" }) as never);
    await wait(WAIT * 4);
    await settle();
    assert.deepEqual(told, ["Sidebar: the row says running while its session says idle\nfor 10 s or more, on this computer\nthe row is that machine's: yes\nthat machine's own list says: idle"]);
    process.stdout.write("ok");
    process.exit(0);
} catch (e) {
    console.error(e);
    process.exit(1);
}
