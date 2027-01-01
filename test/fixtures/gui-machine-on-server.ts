// A window on a server ("box"): its own session listed with box's name, and one of this computer's beside it. New
// session from box's own goes Home in its folder; from this computer's, not opened here yet (its connection being made,
// or this computer unreachable), Home on box in its latest project, not in a folder of this computer's.
import assert from "node:assert/strict";
import { Socket } from "../helpers/gui-socket";

// The servers screen (components/Servers.tsx), which a script can't load (Solid's JSX): a stand-in that notes where
// the window was sent (switchMachine: the machine, the session, the folder).
const switched: unknown[][] = [];
Object.assign(globalThis, { switched });
Bun.plugin({
    name: "servers-screen",
    setup(build) {
        build.onLoad({ filter: /components\/Servers\.tsx$/ }, () => ({ contents: "export const connected = () => {}; export const switchMachine = (...a) => void globalThis.switched.push(a); export const machineCredentials = async () => undefined;", loader: "ts" }));
    },
});
let reloads = 0;
const store = new Map<string, string>();
Object.assign(globalThis, {
    requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0),
    cancelAnimationFrame: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    location: { reload: () => void reloads++, hash: "", href: "http://test/", search: "" },
    // The desktop app's bridge: a reload counted, anything else a no-op.
    window: Object.assign(new EventTarget(), { cavvyDesktop: new Proxy({ reloadHeld: () => void reloads++ } as Record<string, unknown>, { get: (t, k) => (typeof k === "string" && k in t ? t[k] : () => undefined) }) }),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null }),
});

const summary = (id: string, o: object = {}) => ({ id, cwd: "/srv/app", projectName: "app", title: id, createdAt: 1, updatedAt: 1, messages: 1, status: "idle", pinned: false, archived: false, settled: false, live: false, ...o });
const opened: { url: string; id: string }[] = [];
/** Where each question about the app's update went. */
const updates: string[] = [];
/** Each search: which Cavvy was asked, and what. */
const searches: [string, any][] = [];
let failSearch = false;
/** This computer's Cavvy never answers a search. */
let hungSearch = false;
/** Where each lookup by folder or path went (fs.*), and what it was. */
const looked: { url: string; method: string }[] = [];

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
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        const onBox = this.url.includes("box");
        if (method === "hello") reply({});
        else if (method === "sessions.lists") reply({ sessions: onBox ? [summary("b1", { status: "running", live: true })] : [summary("l1")], archived: [], seq: 0 });
        else if (method === "servers.overview") reply({ machines: [{ name: "box", state: "connected", sessions: [summary("b1", { status: "running", live: true })] }] });
        else if (method === "servers.connect") reply({ status: "connected", url: "ws://box.test/ws", token: "box-token" });
        else if (method === "session.open") {
            opened.push({ url: this.url, id: params.id });
            reply({ seq: 0, epoch: "e", state: { id: params.id, cwd: "/srv/app", busy: false, interactions: [] }, turns: [{ id: `${params.id}-t`, status: "done", startedAt: 1, prompt: { text: "hi" }, blocks: [] }], agents: [] });
        } else if (method === "models.list") reply(onBox ? [{ provider: "boxp", providerName: "Box's", status: "ok", models: [{ ref: "boxp:only-on-box", id: "only-on-box", name: "Only on box", provider: "boxp" }] }] : []);
        else if (method.startsWith("fs.")) {
            looked.push({ url: this.url, method });
            reply(method === "fs.mentions" ? [] : {});
        } else if (method === "settings.get") reply({});
        else if (method === "projects.recent") reply(onBox ? [] : [{ path: "/home/me/web", name: "web", exists: true, trusted: true, needsTrust: [] }]);
        else if (method === "session.close" || method === "session.shown") reply(null);
        // The window's own Cavvy is box's here (no app to update); this computer's has one.
        // Search: box's own Cavvy finds box's; this computer's, asked for the others, its own and the other servers'.
        else if (method === "sessions.search") searches.push([this.url.includes("mac.test") ? "mac" : "box", params]), hungSearch && this.url.includes("mac.test") ? undefined : reply(this.url.includes("mac.test") ? (failSearch ? undefined : { partial: false, pending: true, hits: [{ id: "m1", at: 30 }, null, { id: "l1", at: 10, machine: "lab" }, { id: "b1", at: 20, machine: "box" }] }) : { partial: false, hits: [{ id: "b1", at: 20, machine: "" }, null] });
        else if (method.startsWith("app.update.")) updates.push(this.url), reply(!this.url.includes("mac.test") ? { unavailable: "not here" } : { current: "abc", checkedAt: 1, asked: method });
        else reply([]);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r)); };
store.set("cavvy.machine", "box");
const { start, rpc, app, activate, upsertSession, setApp, awayUnopened, knownMachineOf, machineOf, restoredFrom } = await import("../../gui/src/state/app");
const { newSession } = await import("../../gui/src/state/actions");
const { machine } = await import("../../gui/src/lib/platform");
Object.assign(rpc, { credentials: async () => ({ url: "ws://local.test/ws", token: "local-token" }) });
start();
await settle();
assert.equal(machine, "box");
assert.deepEqual(app.sessions.map((s: any) => [s.id, s.machine]), [["l1", "box"]]);
await activate("l1");
await settle();
assert.equal(awayUnopened("l1"), false, "the window's own session isn't another machine's");
assert.equal(app.homeCwd, "/srv/app");
newSession(app.homeCwd);
await settle();
assert.equal(app.homeCwd, "/srv/app", "a new session from the window's own: in its folder");
assert.deepEqual(switched, []);
// This computer's session (row machine undefined in a window on a server), not opened here.
upsertSession(summary("m1", { cwd: "/Users/me/macproj", machine: undefined }) as never);
// Don't fall back to the window's machine when the row or a restored chat names this computer.
assert.equal(knownMachineOf("missing"), null);
assert.equal(machineOf("missing"), "box");
assert.equal(knownMachineOf("m1"), undefined);
assert.equal(machineOf("m1"), undefined);
restoredFrom("restored", "");
assert.equal(machineOf("restored"), undefined);
restoredFrom("m1", "box");
assert.equal(machineOf("m1"), undefined, "a current row wins over a hint");
setApp({ activeId: "m1", homeCwd: "/Users/me/macproj" });
assert.equal(awayUnopened("m1"), true, "this computer's, not opened here");
newSession(app.homeCwd);
await settle();
assert.notEqual(app.homeCwd, "/Users/me/macproj", "not in a folder of this computer's");
assert.equal(app.homeCwd, "/home/me/web", "in the window's latest project");
assert.deepEqual(switched, [], "and the window stays where it is");
assert.equal(app.activeId, undefined);
// The app's update is this computer's, asked over the connection to its Cavvy, not of box's (which has no app).
const { home } = await import("../../gui/src/lib/machines");
Object.assign(home!, { credentials: async () => ({ url: "ws://mac.test/ws", token: "mac-token" }) });
void home!.connect();
await settle();
// Asked as that connection opens (and each time it's back), with nothing else asking.
assert.equal((app.update as any)?.unavailable, undefined, "not box's answer");
assert.equal((app.update as any)?.asked, "app.update.get", "this computer's");
// And what the window asks of it (About's Check, the Update button) goes there too, none of it to box.
const { refreshUpdate } = await import("../../gui/src/state/app");
const asked = updates.length;
await refreshUpdate();
assert.equal(updates.length, asked + 1);
// (Before the servers code was loaded, this script's stand-in for it let the first one through to box: in the app
// that code is loaded to connect the window at all.)
assert.ok(updates.slice(asked).every((u) => u.includes("mac.test")), "nothing about the update is asked of box");
// What this computer's Cavvy says of it later is shown; what box's says isn't.
home!.hear({ type: "app.update", info: { current: "def" } } as never);
assert.equal((app.update as any)?.current, "def");
rpc.hear({ type: "app.update", info: { unavailable: "box's" } } as never);
assert.equal((app.update as any)?.current, "def", "box's word on updates isn't the window's");
// Search: box searches its own, this computer's Cavvy the rest (its own and the other servers'); together, newest
// first, each hit named from this window: this computer's as "", box's with no name, another server's by its name.
const found = (await rpc.call("sessions.search", { query: "needle", limit: 20 })) as { hits: { id: string; machine?: string }[]; pending?: boolean };
assert.deepEqual(found.hits.map((h) => [h.id, h.machine]), [["m1", ""], ["b1", undefined], ["l1", "lab"]]);
assert.equal(found.pending, true, "what this computer's Cavvy still waits for is asked for again");
assert.deepEqual(searches.map(([who, p]) => [who, p.others]), [["box", undefined], ["mac", "box"]]);
// This computer's Cavvy answering nothing usable, or not reached: box's own search still answers.
failSearch = true;
assert.deepEqual(((await rpc.call("sessions.search", { query: "needle" })) as typeof found).hits.map((h) => [h.id, h.machine]), [["b1", undefined]]);
// Reached but not answering: box's own hits come once it's been waited on, not never.
hungSearch = true;
const searchAt = Date.now();
assert.deepEqual(((await rpc.call("sessions.search", { query: "needle" })) as typeof found).hits.map((h) => [h.id, h.machine]), [["b1", undefined]]);
assert.ok(Date.now() - searchAt >= 2_900 && Date.now() - searchAt < 6_000, "waited the time a server gets, no longer");
hungSearch = false;
Object.assign(home!, { state: "closed" });
searches.length = 0;
assert.deepEqual(((await rpc.call("sessions.search", { query: "needle" })) as typeof found).hits.map((h) => [h.id, h.machine]), [["b1", undefined]]);
assert.deepEqual(searches.map(([who]) => who), ["box"]);

// Identical checkout paths on the Mac and the server must not cross.
const { branchSearch } = await import("../../gui/src/state/git-branches");
const { createRoot } = await import("../../gui/node_modules/solid-js/dist/solid.js");
createRoot((dispose: () => void) => {
    setApp("sessions", [summary("here", { machine: "box" }), summary("local", { updatedAt: 9 })] as never);
    const list = () => ({ local: [{ name: "app", worktree: "/srv/app" }], remote: [] });
    const own = branchSearch(list, undefined, {});
    const mac = branchSearch(list, undefined, { there: { on: "", link: rpc } });
    const pick = (search: typeof own) => {
        const row = search("app")!.rows[0]!;
        return row.kind === "worktree" && row.session?.id;
    };
    assert.equal(pick(own), "here");
    assert.equal(pick(mac), "local");
    setApp("sessions", 1, { updatedAt: 99, id: "newer" });
    assert.equal(pick(own), "here");
    assert.equal(pick(mac), "newer");
    setApp("sessions", 0, "archived", true);
    assert.equal(pick(own), undefined);
    dispose();
});
process.exit(0);
