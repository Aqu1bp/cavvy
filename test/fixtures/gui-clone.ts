// Cloning for Home (gui/src/state/clone.ts), with the real app store and a fake Cavvy for this computer and for a server
// ("box"). Run by gui-clone-dialog.test.ts.
import assert from "node:assert/strict";
import { Socket } from "../helpers/gui-socket";

const folder = (path: string) => ({ path, name: path.split("/").at(-1), exists: true, trusted: true, needsTrust: [], git: true, ownWorktree: true });
Bun.plugin({
    name: "screens",
    setup(build) {
        build.onLoad({ filter: /components\/Servers\.tsx$/ }, () => ({ contents: "export const connected = () => {}; export const switchMachine = () => { throw new Error('the window went there') }; export const machineCredentials = async () => undefined;", loader: "ts" }));
        build.onLoad({ filter: /components\/Setup\.tsx$/ }, () => ({ contents: 'export { firstFolder, keepFirstFolder } from "../state/setup"; export const drawn = Promise.resolve();', loader: "ts" }));
    },
});
const kept = new Map<string, string>();
const storage = (values: Map<string, string>) => ({ getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) });
Object.assign(globalThis, {
    requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0),
    cancelAnimationFrame: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    sessionStorage: storage(kept),
    localStorage: storage(kept),
    location: { reload() {}, hash: "", href: "http://test/", search: "", pathname: "/" },
    window: Object.assign(new EventTarget(), { cavvyDesktop: new Proxy({}, { get: () => () => undefined }) }),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [] }),
});

const calls: { method: string; params: any; box: boolean }[] = [];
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
        if (method === "hello" || method === "settings.get") reply({});
        else if (method === "sessions.lists") reply({ sessions: [], archived: [], seq: 0 });
        else if (method === "servers.connect") reply({ status: "connected", url: "ws://box.test/ws", token: "box-token" });
        else if (method === "projects.recent") reply([folder(box ? "/srv/app" : "/home/me/web")]);
        else if (method === "projects.inspect") reply(folder(params.path));
        else if (method === "projects.clone") {
            queueMicrotask(() => this.message({ event: { type: "projects.cloning", id: params.id, step: "Receiving", percent: 7 } }));
            setTimeout(() => this.message({ id, result: folder(box ? "/srv/repo" : "/home/me/repo") }), 20);
        } else reply([]);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r)); };

const { app, setApp, rpc, toasts, homeOn, homeDraftKey, runToastAction, start } = await import("../../gui/src/state/app");
const { composerStorage } = await import("../../gui/src/lib/drafts");
const { focusComposer } = await import("../../gui/src/state/ui");
const { askClone, cloneRequest, createClone } = await import("../../gui/src/state/clone");
const { goHomeOn } = await import("../../gui/src/state/go-home");
Object.assign(rpc, { credentials: async () => ({ url: "ws://local.test/ws", token: "t" }) });
const URL_ = "https://me:secret-token@example.com/o/repo";

/** Asked for, and cloning: resolves once it's over. */
const clone = async (meanwhile?: () => void) => {
    askClone();
    const c = createClone(cloneRequest()!);
    c.setUrl(URL_);
    const over = c.clone();
    await settle();
    assert.deepEqual(c.step(), { step: "Receiving", percent: 7 });
    meanwhile?.();
    await over;
    await settle();
    assert.equal(cloneRequest(), undefined);
};
start();
await settle();
assert.equal(app.homeCwd, "/home/me/web");

composerStorage.setDraft(homeDraftKey(), "Fix the login");
let focused = focusComposer();
await clone();
assert.deepEqual([app.homeCwd, composerStorage.draft(homeDraftKey()), focusComposer() > focused], ["/home/me/repo", "Fix the login", true]);

// A session opened meanwhile stays on screen; the toast's Open goes to the folder.
await clone(() => setApp("activeId", "s1"));
assert.deepEqual([app.activeId, toasts.map((t) => [t.message, t.action?.label])], ["s1", [["Cloned repo", "Open"]]]);
setApp("homeCwd", "/home/me/web");
await runToastAction(toasts[0]!.id);
await settle();
assert.deepEqual([app.activeId, app.homeCwd], [undefined, "/home/me/repo"]);

// Home on a server: cloned and opened there, in this window.
await goHomeOn("box");
await settle();
assert.deepEqual([homeOn(), app.homeCwd], ["box", "/srv/app"]);
focused = focusComposer();
await clone();
assert.deepEqual([homeOn(), app.homeCwd, calls.filter((c) => c.method === "projects.clone").map((c) => c.box), focusComposer() > focused], ["box", "/srv/repo", [false, false, true], true]);

// The URL's password is in nothing kept or said.
assert.ok(!JSON.stringify([[...kept], toasts]).includes("secret-token"));
process.exit(0);
