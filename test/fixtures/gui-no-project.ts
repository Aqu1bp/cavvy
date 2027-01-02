// Home with no project (gui/src/state/no-project.ts, setup.ts firstFolder, go-home.ts), with the real app store and a fake
// Cavvy for this computer and for a server ("box"). Run by gui-home-start.test.ts and gui-home-this-mac.test.ts, once for
// each way a window can start (the first argument).
import assert from "node:assert/strict";
import { Socket } from "../helpers/gui-socket";

const how = process.argv[2] as "local" | "reload" | "saved" | "server" | "old-server" | "box" | "old-box";
const ROOT = "/home/me/cavvy-chats";
const none = (o: object = {}) => ({ path: ROOT, name: "No project", exists: true, trusted: true, needsTrust: [], askTrust: false, git: false, none: true, project: ROOT, startMode: "plan", ...o });
const folder = (path: string) => ({ path, name: path.split("/").at(-1), exists: true, trusted: true, needsTrust: [], git: true, ownWorktree: true });

const switched: unknown[][] = [];
Object.assign(globalThis, { switched });
// What a script can't load (Solid's JSX): the servers screen, and the setup screen, which is its state here.
Bun.plugin({
    name: "screens",
    setup(build) {
        build.onLoad({ filter: /components\/Servers\.tsx$/ }, () => ({ contents: "export const connected = () => {}; export const switchMachine = (...a) => void globalThis.switched.push(a); export const machineCredentials = async () => undefined;", loader: "ts" }));
        build.onLoad({ filter: /components\/Setup\.tsx$/ }, () => ({ contents: 'export { firstFolder, keepFirstFolder } from "../state/setup"; export const drawn = Promise.resolve();', loader: "ts" }));
    },
});
const storage = (values: Map<string, string>) => ({ getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) });
const tab = new Map<string, string>();
const kept = new Map<string, string>();
if (how === "reload") tab.set("cavvy.navigation", JSON.stringify({ homeCwd: ROOT, none: true }));
if (how === "server" || how === "old-server") tab.set("cavvy.machine", "box");
if (how === "local") kept.set("cavvy.firstFolder", ROOT);
Object.assign(globalThis, {
    requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0),
    cancelAnimationFrame: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    sessionStorage: storage(tab),
    localStorage: storage(kept),
    location: { reload() {}, hash: "", href: "http://test/", search: "", pathname: "/" },
    window: Object.assign(new EventTarget(), { cavvyDesktop: new Proxy({}, { get: () => () => undefined }) }),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [] }),
});

const calls: { method: string; params: any; box: boolean }[] = [];
const asked = (method: string) => calls.filter((c) => c.method === method);
/** projects.none waits for this. */
let hold: Promise<void> | undefined;
let old = how.startsWith("old");
let full = false;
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
        const box = this.url.includes("box");
        calls.push({ method, params, box });
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        const fail = (message: string, code: string) => queueMicrotask(() => this.message({ id, error: { message, code } }));
        if (method === "hello" || method === "settings.get") reply({});
        else if (method === "sessions.lists") reply({ sessions: [], archived: [], seq: 0 });
        else if (method === "servers.connect") reply({ status: "connected", url: "ws://box.test/ws", token: "box-token" });
        else if (method === "projects.recent") reply(how === "box" || how === "old-box" ? (box ? [] : [folder("/home/me/web")]) : []);
        // The folder was deleted: "No project" all the same.
        else if (method === "projects.inspect") reply(params.path === ROOT ? none({ exists: false }) : folder(params.path));
        else if (method === "projects.none") old ? fail("Unknown method projects.none", "unknown_method") : void (hold ?? Promise.resolve()).then(() => reply(none()));
        else if (method === "session.create") full ? fail("Couldn't make a folder in ~/cavvy-chats: the disk is full.", "folder_failed") : reply({ seq: 0, epoch: "e", state: { id: "s1", cwd: `${ROOT}/sort-photos`, from: ROOT, projectName: "No project", busy: false, interactions: [] }, turns: [], agents: [] });
        else if (["session.send", "session.close", "session.shown"].includes(method)) reply(null);
        else reply([]);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r)); };

const state = await import("../../gui/src/state/app");
const { app, setApp, rpc, toasts, isNoProject, projectLabel } = state;
const { newSession, openProject, send } = await import("../../gui/src/state/actions");
const { openNoProject } = await import("../../gui/src/state/no-project");
Object.assign(rpc, { credentials: async () => ({ url: how.endsWith("server") ? "ws://box.test/ws" : "ws://local.test/ws", token: "t" }) });
const said = () => toasts.map((t) => t.message);

if (how === "reload") {
    // Before anything has answered: it's never its folder's name.
    assert.equal(app.homeCwd, ROOT);
    assert.equal(projectLabel(app.homeCwd!), "No project");
    assert.equal(state.asksOwnWorktree(ROOT, undefined), true);
}
state.start();
await settle();

if (how === "local") {
    // Chosen while setting up, and Cavvy opened again: there, though its folder is gone.
    assert.deepEqual([app.homeCwd, isNoProject(), projectLabel(ROOT)], [ROOT, true, "No project"]);

    // Chosen in Home's menu: nothing of the last project's stays, and it starts in the mode its server says.
    await openProject("/home/me/web", true);
    assert.deepEqual([app.homeCwd, isNoProject()], ["/home/me/web", false]);
    await openNoProject();
    assert.deepEqual([app.homeCwd, isNoProject(), state.homeOwnOffered(), state.homeStartMode()], [ROOT, true, false, "plan"]);
    assert.equal(JSON.parse(tab.get("cavvy.navigation")!).none, true);

    // The server can't make the folder: the message isn't taken (it stays in the box), and why is said.
    full = true;
    assert.equal(await send("Sort my photos by date"), false);
    assert.deepEqual([said(), app.activeId], [["Couldn't make a folder in ~/cavvy-chats: the disk is full."], undefined]);
    full = false;
    state.dismissToast(toasts[0]!.id);
    // Sent: with what it's about, which names the folder, whatever Home has heard of it.
    assert.equal(await send("Sort my photos by date"), true);
    assert.deepEqual(asked("session.create").at(-1)!.params.worktree, { about: "Sort my photos by date" });
    assert.equal(asked("session.create").at(-1)!.params.cwd, ROOT);
    // New session from it: no project again, not its folder.
    assert.equal(state.homeFolderOf("s1", `${ROOT}/sort-photos`), ROOT);
    await openProject("/home/me/web", true);
    newSession(state.homeFolderOf("s1", `${ROOT}/sort-photos`));
    // Known by its sessions, before the folder's asked about.
    state.setHomeInspected(undefined);
    assert.equal(isNoProject(), false);
    state.upsertSession({ id: "s1", cwd: `${ROOT}/sort-photos`, from: ROOT, projectName: "No project", title: "Sort", createdAt: 1, updatedAt: 1, messages: 1, status: "idle", pinned: false, archived: false, settled: false, live: true } as never);
    state.upsertsFirst();
    assert.equal(isNoProject(), true);

    // Gone elsewhere before it's ready: Home stays there.
    setApp({ homeCwd: "/home/me/web", activeId: undefined });
    let go!: () => void;
    hold = new Promise((r) => (go = r));
    const late = openNoProject();
    await openProject("/home/me/api", true);
    go();
    await late;
    assert.equal(app.homeCwd, "/home/me/api");
    hold = undefined;

    // An older Cavvy: said, and Home stays as it was.
    old = true;
    await openNoProject();
    assert.deepEqual([app.homeCwd, said()], ["/home/me/api", ["Update Cavvy on this computer to start without a project."]]);
} else if (how === "reload") {
    assert.deepEqual([app.homeCwd, isNoProject()], [ROOT, true]);
} else if (how === "saved") {
    const KEY = "cavvy.navigation";
    const saved = () => tab.get(KEY);
    let writes = 0;
    const set = sessionStorage.setItem;
    sessionStorage.setItem = (k: string, v: string) => (writes++, set(k, v));
    /** What's written to this window's storage while `f` runs. */
    const written = (f: () => void) => ((writes = 0), f(), writes);
    let looked = 0;
    const row = (id: string, o: object = {}) => ({
        id, cwd: "/home/me/api", projectName: "api", title: id, createdAt: 1, updatedAt: 1, messages: 1, status: "running", pinned: false, archived: false, settled: false, live: true, ...o,
        // Read only to find out which project a session was started from.
        get from() { return looked++, (o as { from?: string }).from; },
    });
    const put = (...r: Parameters<typeof row>) => (state.upsertSession(row(...r) as never), state.upsertsFirst());

    // A project: nothing about No project, so what's saved is what it always was.
    await openProject("/home/me/web", true);
    assert.equal(saved(), '{"homeCwd":"/home/me/web"}');

    // Another session's row changes, as it does while it replies: nothing is saved, whatever is known of Home's folder.
    put("other");
    const streams = () => { for (let i = 2; i < 12; i++) put("other", { updatedAt: i, title: `other ${i}`, status: i % 2 ? "running" : "waiting" }); };
    const places: [string, () => void][] = [
        ["neither inspected nor in the project list", () => state.setHomeInspected(undefined)],
        ["in the project list", () => setApp("projects", [folder("/home/me/web")] as never)],
        ["inspected", () => state.rememberHomeInspection(state.homeKey("/home/me/web", undefined), folder("/home/me/web") as never)],
    ];
    for (const [name, known] of places) {
        known();
        looked = 0;
        assert.equal(written(streams), 0, name);
        assert.equal(looked, 0, `${name}: the sessions aren't gone through for it`);
        // Nor is anything saved as sessions and projects come and go.
        assert.equal(written(() => (put("new"), state.forgetSession("new"), setApp("projects", (p) => [folder("/home/me/api") as never, ...p]))), 0, `${name}: sessions and projects come and go`);
    }
    assert.equal(saved(), '{"homeCwd":"/home/me/web"}');

    // No project: saved, and there as the window loads again, before anything has answered.
    await openNoProject();
    const NONE = JSON.stringify({ homeCwd: ROOT, none: true });
    assert.equal(saved(), NONE);
    assert.equal(written(streams), 0);
    const again: typeof state = await import(`../../gui/src/state/app.ts?again=${how}`);
    assert.deepEqual([again.app.homeCwd, again.isNoProject(), again.projectLabel(ROOT)], [ROOT, true, "No project"]);
    assert.equal(saved(), NONE, "and still saved, for the next time");

    // Home is there before anything says what the folder is: saved once something does, whichever it is.
    const unknown = () => {
        setApp({ homeCwd: "/home/me/web", projects: [] });
        state.setHomeInspected(undefined);
        setApp("homeCwd", ROOT);
        assert.equal(saved(), JSON.stringify({ homeCwd: ROOT }));
    };
    for (const [name, says] of [
        ["the folder, inspected", () => state.rememberHomeInspection(state.homeKey(ROOT, undefined), none() as never)],
        ["the project list", () => setApp("projects", [none()] as never)],
        ["a session started there", () => put("photos", { cwd: `${ROOT}/photos`, from: ROOT, projectName: "No project" })],
    ] as [string, () => void][]) {
        unknown();
        assert.equal(written(says), 1, name);
        assert.equal(saved(), NONE, name);
    }
} else if (how === "server") {
    // A window on a server with no projects yet.
    assert.deepEqual([app.homeCwd, isNoProject(), said()], [ROOT, true, []]);
} else if (how === "old-server") {
    assert.deepEqual([app.homeCwd, app.projectsLoaded, said()], [undefined, true, []]);
    await openNoProject();
    assert.deepEqual([app.homeCwd, said()], [undefined, ["Update Cavvy on box to start without a project."]]);
} else {
    const { goHomeOn } = await import("../../gui/src/state/go-home");
    assert.equal(app.homeCwd, "/home/me/web");
    await goHomeOn("box");
    await settle();
    if (how === "box") {
        assert.deepEqual([state.homeOn(), app.homeCwd, isNoProject(), switched], ["box", ROOT, true, []]);
        assert.ok(asked("projects.none").every((c) => c.box));
        // And from its menu, while Home's there.
        await openProject("/srv/app", true);
        await openNoProject();
        assert.deepEqual([state.homeOn(), app.homeCwd], ["box", ROOT]);
    } else assert.deepEqual([state.homeOn(), switched], [undefined, [["box"]]], "the window goes there, as before");
}
process.exit(0);
