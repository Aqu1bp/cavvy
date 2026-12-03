// Switching between sessions on different machines (gui/src/state/app.ts activate): a desktop window on this computer,
// one session of its own, and a server ("box") with one of its own, listed beside it. Picking box's session opens it
// in the same page, over a connection to box's Cavvy (asked of this computer's: servers.connect), as picking another
// of the window's own would: the page isn't loaded again, and no row leaves the sidebar on the way.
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
const local = new Map<string, string>();
Object.assign(globalThis, {
    requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(performance.now()), 0),
    cancelAnimationFrame: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
    sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    localStorage: { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v), removeItem: (k: string) => void local.delete(k) },
    location: { reload: () => void reloads++, hash: "", href: "http://test/", search: "" },
    // The desktop app's bridge: a reload counted, anything else a no-op.
    window: Object.assign(new EventTarget(), { cavvyDesktop: new Proxy({ reloadHeld: () => void reloads++ } as Record<string, unknown>, { get: (t, k) => (typeof k === "string" && k in t ? t[k] : () => undefined) }) }),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null }),
});

const summary = (id: string, o: object = {}) => ({ id, cwd: "/srv/app", projectName: "app", title: id, createdAt: 1, updatedAt: 1, messages: 1, status: "idle", pinned: false, archived: false, settled: false, live: false, ...o });
const opened: { url: string; id: string }[] = [];
/** RPC methods sent to each remote host, in exact send order. */
const remoteMethods: { url: string; method: string; params: any }[] = [];
/** Sessions made (session.create), and messages sent (session.send): where each went. */
const made: { url: string; cwd: string; mode?: string }[] = [];
const sent: { url: string; id: string; text: string }[] = [];
/** Account picks (session.setAccount, accounts.setDefault): where each went. */
const picked: { url: string; method: string; accountId: string }[] = [];
const cli = (accounts: { id: string; name: string }[]) => [{ id: "claude-code", name: "Claude Code", kind: "agent", configured: true, requiresKey: false, agentCli: { accounts, defaultAccount: "default", installed: true, multiAccount: true } }];
/** Folders asked about (projects.inspect), and settings changed (settings.update): where each went. */
const inspected: { url: string; path: string }[] = [];
const updated: { url: string; patch: Record<string, unknown> }[] = [];
/** Where each lookup by folder or path went (fs.*), and what it was. */
const looked: { url: string; method: string }[] = [];

let holdNextSocketOpen = false;
/** A machine whose settings.get isn't answered until heldSettings() is called. */
let holdSettingsOn: string | undefined;
let heldSettings: (() => void) | undefined;
let releaseSocketOpen: (() => void) | undefined;

class ServerSocket extends Socket {
    url: string;
    protocols: string[];
    constructor(url: string, protocols?: string | string[]) {
        super();
        this.url = String(url);
        this.protocols = Array.isArray(protocols) ? protocols : protocols ? [protocols] : [];
        if (holdNextSocketOpen && this.url.includes("pod")) {
            holdNextSocketOpen = false;
            releaseSocketOpen = () => this.open();
        } else queueMicrotask(() => this.open());
    }
    send(raw: string) {
        super.send(raw);
        const { id, method, params } = JSON.parse(raw);
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        const onBox = this.url.includes("box");
        if (!this.url.includes("local")) remoteMethods.push({ url: this.url, method, params });
        if (method === "hello") reply({});
        else if (method === "sessions.list") reply(params?.archived ? [] : onBox ? [summary("b1", { status: "running", live: true })] : [summary("l1")]);
        else if (method === "servers.overview") reply({ machines: [{ name: "box", state: "connected", sessions: [summary("b1", { status: "running", live: true })] }] });
        else if (method === "servers.connect") reply(params?.name === "gone" ? { status: "failed", problem: { message: "no route to gone" } } : { status: "connected", url: `ws://${params?.name}.test/ws`, token: `${params?.name}-token` });
        else if (method === "session.open") {
            opened.push({ url: this.url, id: params.id });
            reply({ seq: 0, epoch: "e", state: { id: params.id, cwd: "/srv/app", busy: false, interactions: [] }, turns: [{ id: `${params.id}-t`, status: "done", startedAt: 1, prompt: { text: "hi" }, blocks: [] }], agents: [] });
        } else if (method === "models.list") reply(onBox ? [{ provider: "boxp", providerName: "Box's", status: "ok", models: [{ ref: "boxp:only-on-box", id: "only-on-box", name: "Only on box", provider: "boxp" }] }] : []);
        else if (method === "limits.get") reply(onBox ? [{ provider: "claude-code", accountId: "default", windows: [{ label: "Weekly", usedPercent: 91 }], reached: false, at: 1 }] : []);
        else if (method === "providers.list") reply(cli(onBox ? [{ id: "default", name: "Default" }, { id: "work", name: "Work on box" }] : [{ id: "default", name: "Default" }]));
        else if (method === "session.setAccount" || method === "accounts.setDefault") {
            picked.push({ url: this.url, method, accountId: params.accountId ?? params.id });
            reply(null);
        } else if (method.startsWith("fs.")) {
            looked.push({ url: this.url, method });
            reply(method === "fs.mentions" ? [] : {});
        } else if (method === "settings.get" && holdSettingsOn && this.url.includes(holdSettingsOn)) heldSettings = () => reply({});
        else if (method === "settings.get") reply(onBox ? { model: "boxp:only-on-box" } : {});
        else if (method === "projects.recent") reply(onBox ? [{ path: "/srv/app", name: "app", exists: true, trusted: true, needsTrust: [] }, { path: "/srv/api", name: "api", exists: true, trusted: true, needsTrust: [] }] : [{ path: "/home/me/web", name: "web", exists: true, trusted: true, needsTrust: [] }]);
        else if (method === "projects.inspect") {
            inspected.push({ url: this.url, path: params.path });
            reply({ path: params.path, exists: true });
        } else if (method === "settings.update") {
            updated.push({ url: this.url, patch: params.patch });
            reply(params.patch);
        }
        else if (method === "session.create") {
            made.push({ url: this.url, cwd: params.cwd, mode: params.mode });
            reply({ seq: 0, epoch: "e", state: { id: `made-${made.length}`, cwd: params.cwd, busy: false, interactions: [] }, turns: [], agents: [] });
        } else if (method === "session.send") {
            sent.push({ url: this.url, id: params.id, text: params.text });
            reply(null);
        } else if (method === "session.close" || method === "session.shown") reply(null);
        else reply([]);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r)); };

const { start, rpc, app, activate, connFor, forgetSession, handleFor, upsertSession, setApp, modelsFor, providersFor, limitsFor, rpcFor, warmFor, warmLink, homeOn, homeSettings, homeUnsure, machineFor, homeModeOf, homeProjects, homeDraftKey, machineLink } = await import("../../gui/src/state/app");
const { folderPickerOpen } = await import("../../gui/src/state/ui");
Object.assign(rpc, { credentials: async () => ({ url: "ws://local.test/ws", token: "local-token" }) });
try {
    start();
    await settle();
    await activate("l1");
    await settle();
    // Box's session in the list, as the servers code puts it there (components/OtherMachines.tsx, which a script can't
    // load: it's the page's own, Solid's JSX).
    upsertSession(summary("b1", { status: "running", live: true, machine: "box" }) as never);
    await settle();
    assert.ok(app.sessions.some((s) => s.id === "b1" && s.machine === "box"), "box's session is listed beside the window's own");
    // Every row there is, from here on: none may leave on the way.
    const rows = () => new Set(app.sessions.map((s) => s.id));
    const before = rows();
    let lost: string[] = [];
    const watch = setInterval(() => { for (const id of before) if (!rows().has(id)) lost.push(id); }, 0);

    // The pointer on its row: box is connected to then, nothing opened yet; the click has only the session to open.
    warmFor("b1");
    await settle();
    assert.ok(Socket.instances.some((x) => (x as ServerSocket).url.includes("box") && x.readyState === 1), "connected to box as the pointer came to its row");
    assert.equal(opened.filter((o) => o.id === "b1").length, 0, "nothing opened on the way");
    // The pointer rests there: the session is fetched ahead, so the click shows it without waiting on the network.
    await new Promise((r) => setTimeout(r, 200));
    await settle();
    assert.equal(opened.filter((o) => o.id === "b1").length, 1, "fetched once the pointer rested on it");
    await activate("b1");
    await settle();
    clearInterval(watch);
    assert.equal(reloads, 0, "switching to another machine's session doesn't load the page again");
    assert.deepEqual(lost, [], "no row left the sidebar");
    assert.equal(app.activeId, "b1");
    assert.deepEqual(opened.filter((o) => o.id === "b1").map((o) => o.url.includes("box")), [true], "opened over a connection to box");
    assert.ok(handleFor("b1"), "box's session has a handle in this page");
    // What its composer offers and looks up is box's: its models, the files in its folder, the paths in what it says.
    assert.deepEqual(modelsFor("b1").flatMap((g) => g.models.map((m) => m.ref)), ["boxp:only-on-box"]);
    assert.deepEqual(modelsFor("l1"), app.models);
    // Its accounts too: the ones signed in on box, and a pick switches the session there.
    const names = (id: string | undefined) => providersFor(id).flatMap((p) => p.agentCli?.accounts.map((a) => a.name) ?? []);
    assert.deepEqual(names("b1"), ["Default", "Work on box"], "box's accounts for box's session");
    assert.deepEqual(names("l1"), ["Default"], "this computer's for its own");
    // And its accounts' plan limits: box's "Default" isn't this computer's.
    assert.deepEqual(Object.values(limitsFor("b1")).map((l) => l.windows[0]?.usedPercent), [91], "box's limits for box's session");
    assert.equal(limitsFor("l1"), app.limits);
    const { setAccount } = await import("../../gui/src/state/actions");
    await setAccount("claude-code", "work");
    assert.deepEqual(picked.map((x) => [x.method, x.url.includes("box"), x.accountId]), [["session.setAccount", true, "work"]], "the pick goes to box");
    await rpcFor("b1").call("fs.mentions", { cwd: "/srv/app", query: "rea" });
    await rpc.call("fs.exists", { sessionId: "b1", paths: ["README.md"] } as never);
    await rpcFor("l1").call("fs.mentions", { cwd: "/srv/app", query: "rea" });
    assert.deepEqual(looked.map((l) => [l.method, l.url.includes("box") ? "box" : "here"]), [["fs.mentions", "box"], ["fs.exists", "box"], ["fs.mentions", "here"]]);

    // First RPC sent on a fresh remote link when opening a session is session.open (never blocked behind models.list/settings.get).
    const boxMethods = remoteMethods.filter((m) => m.url.includes("box")).map((m) => m.method);
    assert.equal(boxMethods[0], "session.open", `session.open must be sent first on remote link, got: ${boxMethods.join(", ")}`);

    // Opening an uncached second thread on an already-linked server also sends session.open before session.shown (S1).
    upsertSession(summary("b-second", { machine: "box" }) as never);
    const boxCallsBeforeSecond = remoteMethods.filter((m) => m.url.includes("box")).length;
    await activate("b-second");
    await settle();
    const boxAfterSecond = remoteMethods.filter((m) => m.url.includes("box")).slice(boxCallsBeforeSecond).map((m) => m.method);
    assert.equal(boxAfterSecond[0], "session.open", `second uncached remote open must send session.open before session.shown, got: ${boxAfterSecond.join(", ")}`);
    assert.equal(boxAfterSecond.includes("session.shown"), true, "session.shown is sent after session.open");

    // Pointerdown (warmFor(id, true)) starts opening immediately even right after hover (without waiting 120 ms).
    upsertSession(summary("b-fast", { machine: "box" }) as never);
    warmFor("b-fast");
    await settle();
    assert.equal(opened.filter((o) => o.id === "b-fast").length, 0, "hover waits before opening");
    warmFor("b-fast", true);
    await settle();
    assert.equal(opened.filter((o) => o.id === "b-fast").length, 1, "pointerdown starts session.open immediately");

    // Pre-warming a connected server opens its WS and loads models in the background without stealing another
    // window's left terminal tabs (S4) or prematurely caching settings.get (S9). Speculative hover/pointerdown
    // prefetches also leave left tabs alone until foreground navigation commits.
    const oldWinKey = "a".repeat(32);
    local.set("cavvy.terminals.left", JSON.stringify({ den: { [oldWinKey]: { saved: { tabs: [{ id: "t1", cwd: "/srv/app", number: 1, terminal: "term-1" }], next: 2, open: true }, at: Date.now() } } }));
    warmLink("den");
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    const denWarmSock = Socket.instances.findLast((x) => (x as ServerSocket).url.includes("den")) as ServerSocket;
    assert.equal(denWarmSock?.readyState, 1, "warmLink opens WS ahead of click");
    assert.ok(local.get("cavvy.terminals.left")?.includes(oldWinKey), "background warmLink does not steal left terminal tabs");
    assert.ok(!denWarmSock.protocols.includes(`window.${oldWinKey}`), "pre-warmed socket uses this window's own key");
    const denBefore = remoteMethods.filter((m) => m.url.includes("den")).map((m) => m.method);
    assert.ok(denBefore.includes("models.list"), `warmLink preloads models.list: ${denBefore.join(", ")}`);
    assert.ok(!denBefore.includes("settings.get"), `warmLink does not prematurely cache settings.get: ${denBefore.join(", ")}`);
    // Calling warmLink again when already open does not duplicate metadata calls.
    warmLink("den");
    await settle();
    assert.equal(remoteMethods.filter((m) => m.url.includes("den") && m.method === "models.list").length, 1, "models.list not duplicated");
    // Pointerdown prefetch on den opens the thread speculatively WITHOUT stealing left terminal tabs (S4).
    upsertSession(summary("d1", { machine: "den" }) as never);
    warmFor("d1", true);
    await settle();
    assert.ok(handleFor("d1"), "pointerdown prefetched d1");
    assert.ok(local.get("cavvy.terminals.left")?.includes(oldWinKey), "speculative pointerdown prefetch does not steal left terminal tabs");
    // Foreground activation on den claims the left tabs, reconnects under the inherited window key, and fetches fresh settings.get (S4, S9).
    await activate("d1");
    await settle();
    const denActiveSock = Socket.instances.findLast((x) => (x as ServerSocket).url.includes("den")) as ServerSocket;
    assert.notEqual(denActiveSock, denWarmSock, "foreground use reconnected after claiming left tabs");
    assert.ok(denActiveSock.protocols.includes(`window.${oldWinKey}`), "claimed socket connects with inherited window key");
    assert.equal(local.get("cavvy.terminals.left"), undefined, "left tabs claimed on foreground use");
    assert.ok(remoteMethods.some((m) => m.url.includes("den") && m.method === "settings.get"), "foreground use fetches fresh settings.get");

    // Pre-warming a server with no left tabs reuses the already-open pre-warmed socket with zero reconnect,
    // sends session.open first, and fetches fresh settings.get afterward (S9).
    warmLink("lab");
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    const labWarmSock = Socket.instances.findLast((x) => (x as ServerSocket).url.includes("lab")) as ServerSocket;
    assert.equal(labWarmSock?.readyState, 1);
    upsertSession(summary("lab1", { machine: "lab" }) as never);
    const labCallsBeforeClick = remoteMethods.filter((m) => m.url.includes("lab")).length;
    await activate("lab1");
    await settle();
    assert.equal(Socket.instances.findLast((x) => (x as ServerSocket).url.includes("lab")), labWarmSock, "reuses warm socket when no left tabs exist");
    const labAfterClick = remoteMethods.filter((m) => m.url.includes("lab")).slice(labCallsBeforeClick).map((m) => m.method);
    assert.equal(labAfterClick[0], "session.open", `session.open precedes settings.get on reused warm socket: ${labAfterClick.join(", ")}`);
    assert.ok(labAfterClick.includes("settings.get"), "foreground open fetches fresh settings.get after session.open");
    assert.equal(remoteMethods.filter((m) => m.url.includes("lab") && m.method === "models.list").length, 1);

    // And back: the window's own, at once (its handle kept), and box's still there for next time.
    lost = [];
    await activate("l1");
    await settle();
    assert.equal(reloads, 0);
    assert.equal(app.activeId, "l1");
    assert.ok(handleFor("b1"), "box's session is kept open, for going back to it");

    // New session with box's session on screen: Home on box, in its folder, in this window at once (not the window
    // sent there and loaded again, which took 0.2-0.5 s, what was typed meanwhile going astray), nor on this computer
    // in a folder of box's. With the window's own on screen, here.
    const { newSession, setArchived, send } = await import("../../gui/src/state/actions");
    newSession(app.homeCwd);
    assert.deepEqual(switched, [], "a new session from the window's own stays here");
    assert.equal(app.activeId, undefined);
    await activate("b1");
    await settle();
    const looking = looked.length;
    newSession(app.homeCwd);
    // Home, in the same moment: what's typed next goes in its composer.
    assert.equal(app.activeId, undefined, "Home at once");
    assert.equal(app.homeCwd, "/srv/app", "in box's folder");
    assert.equal(homeOn(), "box", "on box");
    await settle();
    assert.deepEqual(switched, [], "the window stays where it is");
    assert.equal(reloads, 0, "and isn't loaded again");
    // What Home offers and looks up is box's: its models, its settings, the files in its folder.
    assert.deepEqual(modelsFor(undefined).flatMap((g) => g.models.map((m) => m.ref)), ["boxp:only-on-box"]);
    assert.equal(homeSettings().model, "boxp:only-on-box");
    // And box's accounts: the one picked on its Home is box's default, not this computer's.
    assert.deepEqual(names(undefined), ["Default", "Work on box"]);
    picked.length = 0;
    await setAccount("claude-code", "work");
    assert.deepEqual(picked.map((x) => [x.method, x.url.includes("box"), x.accountId]), [["accounts.setDefault", true, "work"]], "Home's pick goes to box");
    await rpcFor(undefined).call("fs.mentions", { cwd: "/srv/app", query: "rea" });
    assert.deepEqual(looked.slice(looking).map((l) => l.url.includes("box")), [true], "Home's lookups go to box");
    // Sent: made on box, in its folder, with box's own permission mode (none picked here), and opened here as box's.
    assert.ok(await send("hello from home"));
    assert.deepEqual(made.map((m) => [m.url.includes("box"), m.cwd, m.mode]), [[true, "/srv/app", undefined]], "made on box");
    assert.equal(app.activeId, "made-1", "and shown");
    assert.deepEqual(sent.map((m) => [m.url.includes("box"), m.id, m.text]), [[true, "made-1", "hello from home"]], "sent to box");
    assert.deepEqual(machineFor("made-1"), { machine: "box" });
    // New session from it: Home on box again. From the window's own: Home here.
    newSession(app.homeCwd);
    assert.equal(homeOn(), "box");
    // Each machine's Home keeps what's picked on it, for the window's life: the permission mode (box's isn't put back
    // to its default by going Home on it again, nor this computer's by box's), and its own draft.
    const { setMode, chooseProject, openProject } = await import("../../gui/src/state/actions");
    await setMode("default");
    assert.equal(homeModeOf(), "default", "Manual picked on box's Home");
    assert.equal(homeDraftKey(), "home@box", "box's Home has its own draft");
    await settle();
    // Box's projects, not this computer's; and its folders to choose from, not this computer's picker.
    assert.deepEqual(homeProjects().map((p) => p.path), ["/srv/app", "/srv/api"], "box's projects");
    void chooseProject(true);
    const looking2 = looked.length;
    await folderPickerOpen()!.link!.call("fs.dirs", { path: "~" });
    assert.deepEqual(looked.slice(looking2).map((l) => l.url.includes("box")), [true], "box's folders");
    folderPickerOpen()!.then(undefined);
    // A project picked there: Home stays on box, in that folder.
    await openProject("/srv/api", true);
    assert.equal(homeOn(), "box", "Home stays on box");
    assert.equal(app.homeCwd, "/srv/api");
    assert.deepEqual(switched, [], "and the window stays here");
    newSession(app.homeCwd);
    assert.equal(homeModeOf(), "default", "box's pick kept after a new session there");
    await activate("l1");
    newSession(app.homeCwd);
    assert.equal(homeOn(), undefined, "Home on this computer");
    assert.equal(homeModeOf(), undefined, "this computer's Home isn't given box's pick");
    assert.equal(homeDraftKey(), "home", "nor its draft");
    assert.deepEqual(homeProjects().map((p) => p.path), ["/home/me/web"], "and lists this computer's projects");
    assert.deepEqual(modelsFor(undefined), app.models);
    await activate("made-1");
    newSession(app.homeCwd);
    assert.equal(homeOn(), "box");
    assert.equal(homeModeOf(), "default", "box's pick kept after a visit to this computer's session");
    await activate("l1");
    newSession(app.homeCwd);
    await activate("b1");
    await settle();
    // One of box's on screen but not opened here (its connection still being made, or box unreachable): Home here, in
    // this computer's latest project, not in a folder of box's (nor the window sent to a box it may not reach).
    upsertSession(summary("b8", { machine: "box", cwd: "/srv/other" }) as never);
    setApp({ activeId: "b8", homeCwd: "/srv/other" });
    newSession(app.homeCwd);
    await settle();
    assert.equal(switched.length, 0, "the window stays here");
    assert.equal(app.activeId, undefined);
    assert.equal(app.homeCwd, "/home/me/web", "in this computer's latest project");
    await activate("b1");
    await settle();
    // Archived while on screen: Home here, in this computer's latest project (box's folder names nothing here).
    assert.ok(await setArchived("b1", true));
    assert.equal(app.activeId, undefined);
    assert.equal(app.homeCwd, "/home/me/web");
    assert.equal(switched.length, 0, "and the window stays where it is");
    // Deleted while on screen (here or in another window): the same.
    await activate("b1");
    assert.equal(app.homeCwd, "/srv/app");
    forgetSession("b1");
    assert.equal(app.activeId, undefined);
    assert.equal(app.homeCwd, "/home/me/web");

    // The list of machines on Home (components/Servers.tsx goTo): Home goes to box in this window, in box's latest
    // project, with whether it's trusted asked of box first, so the screen changes once. The window isn't loaded
    // again on box, which showed a half-drawn screen on the way (a project chooser, an empty sidebar).
    const { goHomeOn, goingTo } = await import("../../gui/src/state/go-home");
    const asked = inspected.length;
    const going = goHomeOn("box");
    assert.deepEqual(goingTo(), { name: "box" }, "the picked machine is named at once, while Home gets there");
    await going;
    await settle();
    assert.equal(homeOn(), "box", "Home on box");
    assert.equal(app.homeCwd, "/srv/app", "in its latest project");
    assert.equal(goingTo(), undefined);
    assert.ok(inspected.slice(asked).some((x) => x.url.includes("box") && x.path === "/srv/app"), "its folder asked about on box");
    assert.deepEqual(switched, [], "the window stays here");
    assert.equal(reloads, 0, "and isn't loaded again");
    // And back to this computer: in its latest project, at once.
    await goHomeOn(undefined);
    assert.equal(homeOn(), undefined);
    assert.equal(app.homeCwd, "/home/me/web");
    // What the composer has picked goes along, where that machine has the model (lib/picked.ts), as it did when the
    // window went there: here it hasn't box's only model, so this computer's settings aren't touched.
    assert.deepEqual(updated.filter((u) => !u.url.includes("box")), [], "box's pick isn't put on a machine without its model");
    await goHomeOn("box");
    assert.equal(homeOn(), "box", "box again");
    // A machine that can't be reached: the window goes there, where its cover says why, as before.
    await goHomeOn("gone");
    await settle();
    assert.deepEqual(switched, [["gone"]], "sent there, to be told why");

    // S9 + S10: a speculatively-opened handle on a warm socket reconnecting does NOT prematurely cache settings.get;
    // then clicking the project's New session (homeOnMachine) promotes the link (claiming left terminal tabs) so Home,
    // machineLink, and session.create all share the new live socket and fetch fresh settings.get.
    const podWinKey = "b".repeat(32);
    local.set("cavvy.terminals.left", JSON.stringify({ pod: { [podWinKey]: { saved: { tabs: [{ id: "t2", cwd: "/srv/app", number: 1, terminal: "term-2" }], next: 2, open: true }, at: Date.now() } } }));
    warmLink("pod");
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    upsertSession(summary("p1", { machine: "pod" }) as never);
    warmFor("p1", true);
    await settle();
    assert.ok(handleFor("p1"), "speculatively prefetched p1");
    const podWarmSock = Socket.instances.findLast((x) => (x as ServerSocket).url.includes("pod")) as ServerSocket;
    podWarmSock.close();
    const waitReady = Date.now() + 3000;
    while (!handleFor("p1")!.ready() && Date.now() < waitReady) await new Promise((r) => setTimeout(r, 20));
    await settle();
    assert.equal(handleFor("p1")!.ready(), true, "warm socket reconnected and reopened p1");
    assert.ok(!remoteMethods.some((m) => m.url.includes("pod") && m.method === "settings.get"), "warm reconnect does not fetch settings.get before foreground use");
    assert.ok(local.get("cavvy.terminals.left")?.includes(podWinKey), "warm reconnect leaves left terminal tabs unclaimed");
    const podMadeBefore = made.length;
    holdNextSocketOpen = true;
    newSession("/srv/app", { machine: "pod" });
    assert.equal(homeOn(), "pod", "Home on pod immediately");
    assert.equal(connFor(), "connecting", "S11: Home sees replacement socket is still connecting (not app.conn)");
    // Not asked for yet (the link isn't open), and not known: once it opens, its settings come after its sessions reopen.
    assert.equal(homeUnsure(), true, "Home on pod is unsure before its settings are even asked for");
    assert.equal(local.get("cavvy.terminals.left"), undefined, "homeOnMachine promoted link and claimed left terminal tabs");
    const podHomeLink = rpcFor(undefined);
    assert.equal(await machineLink("pod"), podHomeLink, "Home and terminal panel share the promoted link");
    await settle();
    assert.equal(connFor(), "connecting", "replacement socket stays connecting until open");
    assert.ok(releaseSocketOpen, "delayed replacement socket captured");
    holdSettingsOn = "pod";
    releaseSocketOpen!();
    releaseSocketOpen = undefined;
    await settle();
    assert.equal(connFor(), "open", "S11: connFor() flips to open once replacement socket opens");
    // Its settings still on their way: Home names this computer's meanwhile, so nothing is sent from it (Composer off()).
    assert.ok(heldSettings, "Home asked pod for its settings");
    assert.equal(homeUnsure(), true, "Home on pod is unsure while its settings are on their way");
    holdSettingsOn = undefined;
    heldSettings!();
    await settle();
    assert.equal(homeUnsure(), false, "Home on pod is sure once its settings are in");
    const podActiveSock = Socket.instances.findLast((x) => (x as ServerSocket).url.includes("pod")) as ServerSocket;
    assert.ok(podActiveSock.protocols.includes(`window.${podWinKey}`), "promoted Home link connects with inherited window key");
    assert.equal(podActiveSock.readyState, 1, "promoted Home link is open");
    assert.ok(remoteMethods.some((m) => m.url.includes("pod") && m.method === "settings.get"), "foreground Home fetches fresh settings.get");
    assert.ok(remoteMethods.some((m) => m.url.includes("pod") && m.method === "projects.recent"), "promoted Home loads projects.recent once open");
    assert.ok(await send("hello pod"), "session.create succeeds on promoted Home link");
    assert.equal(made.length, podMadeBefore + 1);
    assert.ok(made.at(-1)!.url.includes("pod"), "new session created on pod");
} catch (e) {
    console.error(e);
    process.exit(1);
}
process.exit(0);
