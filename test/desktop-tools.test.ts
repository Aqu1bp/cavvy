// The Desktop tools (src/tools/desktop-tools.ts) without touching the Mac: which apps are never offered, what the
// session sends the helper (only approved apps' pids), what the helper's refusals become, the person taking over,
// stale refs, missing macOS grants, how the permission checker and the agent treat each call, and the setting.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { DesktopActTool, DesktopControlTool, DesktopScreenshotTool, DesktopSnapshotTool, DESKTOP_TOOLS, desktopAvailable, desktopServerTools, nativeDesktopCall, servedDesktopName, servedDesktopTool } = await import("../src/tools/desktop-tools");
const { stopServer } = await import("../src/mcp/server");
const { DesktopSession, setDesktopHelperStarter, setDesktopAccess, resetDesktop, parseKey, staleLine, ACCESSIBILITY_LINE, SCREEN_LINE, USED_NOTE, WATCH_LINE } = await import("../src/desktop/session");
const { ACCESS_TITLES, resetCommand, resetGrant, windowCard } = await import("../src/desktop/access");
type AccessCard = import("../src/desktop/access").AccessCard;
type AccessView = import("../src/desktop/access").AccessView;
type AccessAction = import("../src/desktop/access").AccessAction;
const { handshake, helperSource, sourceHash } = await import("../src/desktop/helper");
const { neverOffered, NEVER_OFFERED, NEVER_OFFERED_NAME_PATTERNS } = await import("../src/desktop/apps");
const { DesktopGrants } = await import("../src/desktop/grants");
const { setComputerUseServiceApp } = await import("../src/backends/codex-computer-use");
const { PermissionChecker } = await import("../src/permissions/checker");
const { loadSettings, desktopEnabled } = await import("../src/config/settings");
const { paths } = await import("../src/config/paths");
type DesktopHelperLike = import("../src/desktop/helper").DesktopHelperLike;
type Reply = import("../src/desktop/helper").Reply;
type DesktopNode = import("../src/desktop/outline").DesktopNode;

const W = realpathSync(tempDir());

// ---------------------------------------------------------------------------
// A helper that answers as the Swift one does, from a Mac of its own.

const APPS = [
    { pid: 100, name: "TextEdit", bundleId: "com.apple.TextEdit", path: "/System/Applications/TextEdit.app" },
    { pid: 200, name: "Terminal", bundleId: "com.apple.Terminal", path: "/System/Applications/Utilities/Terminal.app" },
    { pid: 300, name: "cavvy-desktop", bundleId: "dev.cavvy.desktop", path: "/Applications/Cavvy.app" },
    { pid: 400, name: "Notes", bundleId: "com.apple.Notes", path: "/System/Applications/Notes.app" },
    { pid: 500, name: "Ghostly", bundleId: "com.example.ghostly", path: "/Applications/Ghostly.app" },
];

const tree = (text = "Hello", button = "Bold"): DesktopNode => ({
    role: "AXApplication",
    title: "TextEdit",
    children: [{ role: "AXWindow", title: "Untitled", frame: [0, 0, 800, 600], children: [{ role: "AXButton", title: button, frame: [10, 10, 60, 20] }, { role: "AXTextArea", value: text, frame: [0, 40, 800, 560] }] }],
});

class FakeHelper implements DesktopHelperLike {
    running = true;
    pid = 9999;
    human = 0;
    /** The person's clicks, keys and scrolls into the apps a command names (as the helper sums them per command). */
    used = 0;
    ready = Promise.resolve({ accessibility: true } as Reply);
    calls: Record<string, unknown>[] = [];
    cancelled: string[] = [];
    front = 100;
    accessibility = true;
    screen = true;
    /** macOS puts its own dialog up when asked for a grant. */
    dialog = false;
    /** The app's menus: what a path lists, as the helper answers. */
    menus: Record<string, { title: string; menu?: boolean; disabled?: boolean; checked?: boolean; shortcut?: string }[]> = { "": [{ title: "File", menu: true }, { title: "Edit", menu: true }], File: [{ title: "New", shortcut: "⌘N" }, { title: "Export", menu: true }, { title: "Revert", disabled: true }] };
    gen = 0;
    tree = tree();
    /** What the next call of an op answers, instead of what it would. */
    answers: Record<string, Reply | ((c: Record<string, unknown>) => Reply)> = {};
    /** The person's input, as the helper would count it by the time it answers the next call (all of it, and what was aimed elsewhere than Cavvy). */
    humanNext?: number;
    usedNext?: number;
    /** Each answer is this much later (ms). */
    delay = 0;
    private exits: (() => void)[] = [];

    async call(c: Record<string, unknown>): Promise<Reply> {
        this.calls.push(c);
        if (this.delay) await Bun.sleep(this.delay);
        if (this.humanNext !== undefined) {
            this.human = this.humanNext;
            this.humanNext = undefined;
        }
        if (this.usedNext !== undefined) {
            this.used = this.usedNext;
            this.usedNext = undefined;
        }
        const op = String(c.op);
        const given = this.answers[op];
        if (given) {
            delete this.answers[op];
            const r = typeof given === "function" ? given(c) : given;
            if (r.error) throw Object.assign(new (await import("../src/desktop/helper")).DesktopError(String(r.error), r.code as string | undefined));
            return { ...r, human: this.human, used: this.used };
        }
        const needAx = ["look", "open", "click", "drag", "scroll", "press", "type", "menu"].includes(op);
        const { DesktopError } = await import("../src/desktop/helper");
        if (needAx && !this.accessibility) throw new DesktopError("Accessibility isn't on.", "accessibility");
        switch (op) {
            case "status":
                return { accessibility: this.accessibility, screen: this.screen, ...(c.ask || c.dialog ? { dialog: this.dialog } : {}), human: this.human, used: this.used };
            case "apps":
                return { apps: APPS.map((a) => ({ ...a, front: a.pid === this.front })), ancestors: [300, 1234], human: this.human, used: this.used };
            case "find": {
                const want = String(c.name).toLowerCase();
                const app = APPS.find((a) => a.name.toLowerCase() === want || a.bundleId.toLowerCase() === want) ?? (want === "calculator" ? { name: "Calculator", bundleId: "com.apple.calculator", path: "/System/Applications/Calculator.app" } : want === "shellapp" ? APPS[1] : undefined);
                return app ? { found: true, app: { ...app, running: "pid" in app }, ancestors: [300, 1234], human: this.human, used: this.used } : { found: false, ancestors: [], human: this.human, used: this.used };
            }
            case "look":
                return { front: this.front, windows: [{ pid: 100, frame: [0, 0, 800, 600] }], ...(c.pid !== undefined ? { tree: this.read() } : {}), human: this.human, used: this.used };
            case "menu": {
                const path = (c.path as string[]).join(" > ");
                if (c.pick) return { picked: (c.path as string[]).at(-1), how: "menu", human: this.human, used: this.used };
                return { items: this.menus[path] ?? [], human: this.human, used: this.used };
            }
            case "click":
            case "type":
            case "press":
            case "scroll":
            case "drag":
                return { how: c.front ? "front" : op === "click" ? (c.node !== undefined ? "press" : "mouse") : op === "type" ? "value" : op === "press" ? "key" : op === "scroll" ? "wheel" : "mouse", human: this.human, used: this.used };
            case "back":
                return { back: true, human: this.human, used: this.used };
            case "screenshot":
                if (!this.screen) throw new DesktopError("Screen Recording isn't on.", "screen");
                return { png: Buffer.from("png").toString("base64"), x: 0, y: 0, width: 800, height: 600, human: this.human, used: this.used };
            default:
                return { human: this.human, used: this.used };
        }
    }
    /** The tree as a read gives it: each element numbered, and the read too. */
    read(): DesktopNode {
        let n = 0;
        const number = (x: DesktopNode): DesktopNode => ({ ...x, n: n++, ...(x.children ? { children: x.children.map(number) } : {}) });
        return { ...number(this.tree), gen: ++this.gen };
    }
    cancel(token: string) {
        this.cancelled.push(token);
    }
    stop() {
        this.running = false;
        for (const fn of this.exits) fn();
    }
    onExit(fn: () => void) {
        this.exits.push(fn);
    }
    sent(op: string) {
        return this.calls.filter((c) => c.op === op);
    }
}

let helper: FakeHelper;
let started = 0;
beforeEach(() => {
    helper = new FakeHelper();
    started = 0;
    setDesktopHelperStarter(async () => {
        started++;
        return helper;
    });
});
afterEach(() => {
    stopServer();
    resetDesktop();
    setDesktopHelperStarter(undefined);
    setDesktopAccess(undefined);
});

/** As after a screenshot of each app, with its top left at the screen's: a place in it is that place on the screen. */
const seen = <T>(s: T): T => {
    for (const a of APPS) (s as any).shots.set(a.bundleId.toLowerCase(), { x: 0, y: 0, width: 800, height: 600 });
    return s;
};
const session = () => seen(new DesktopSession({ settleMs: 0 }));
/** As after an action in the background that left TextEdit as it was: the next action there may be in front. */
const allowFront = (s: InstanceType<typeof DesktopSession>) => (s as any).stuck.add("com.apple.textedit");
const ctxWith = (s = session(), signal = new AbortController().signal) => ({ state: { cwd: W, projectRoot: W, desktop: s }, settings: { desktop: { enabled: true } }, signal }) as any;

// ---------------------------------------------------------------------------

describe("apps that are never offered", () => {
    test("terminals, password managers and Cavvy, by name and by bundle id", () => {
        for (const name of ["Terminal", "iTerm2", "iTerm", "Ghostty", "Warp", "WezTerm", "Alacritty", "kitty", "Terminal.app", "/System/Applications/Utilities/Terminal.app", "com.apple.Terminal", "Cool Retro Term"]) expect(neverOffered({ name }), name).toBe("terminal");
        for (const name of ["Passwords", "Keychain Access", "1Password", "1Password 7", "Bitwarden", "KeePassXC", "com.apple.keychainaccess"]) expect(neverOffered({ name }), name).toBe("credentials");
        for (const name of ["Cavvy", "cavvy-desktop", "Cavvy.app"]) expect(neverOffered({ name }), name).toBe("cavvy");
        expect(neverOffered({ name: "Whatever", bundleId: "com.googlecode.iterm2" })).toBe("terminal");
        expect(neverOffered({ name: "Whatever", bundleId: "com.1password.1password" })).toBe("credentials");
        expect(neverOffered({ name: "Electron", bundleId: "dev.cavvy.desktop" })).toBe("cavvy");
        // Whatever Cavvy runs in: a dev build called Electron, the terminal `cavvy` was started in.
        expect(neverOffered({ name: "Electron", bundleId: "com.github.Electron", own: true })).toBe("cavvy");
    });

    test("everyday apps are offered", () => {
        for (const name of ["TextEdit", "Calculator", "Notes", "Safari", "Preview", "Cloudflare WARP", "Hyper Backup"]) expect(neverOffered({ name }), name).toBeUndefined();
        expect(neverOffered({ name: "Notes", bundleId: "com.apple.Notes" })).toBeUndefined();
    });
});

describe("asking for an app", () => {
    test("one that's never offered is refused before the user is asked, without starting the helper", async () => {
        const ctx = ctxWith();
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "Terminal" }, ctx)).toMatch(/Terminal can't be used: it's a terminal/);
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "1Password" }, ctx)).toMatch(/password manager/);
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "Cavvy" }, ctx)).toMatch(/Cavvy itself/);
        expect(started).toBe(0);
    });

    test("one found to be never offered (another name for a terminal, found by its bundle id) is refused too", async () => {
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "Shellapp" }, ctxWith())).toMatch(/Terminal can't be used/);
    });

    test("one that isn't on the Mac is refused before asking; one that is is named as it's installed", async () => {
        const ctx = ctxWith();
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "Nopeapp" }, ctx)).toBe("There's no app called Nopeapp on this Mac.");
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "textedit" }, ctx)).toBeUndefined();
        expect(await DesktopControlTool.preview!({ action: "request_access", app: "textedit" }, ctx)).toEqual({ summary: "Use TextEdit" });
        expect(await DesktopControlTool.validate!({ action: "request_access" }, ctx)).toMatch(/needs app/);
    });

    test("an app without a bundle id, or one Cavvy runs in, is refused before asking; opening an app not given too", async () => {
        const ctx = ctxWith();
        helper.answers.find = { found: true, app: { pid: 700, name: "TkApp", running: true }, ancestors: [] };
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "TkApp" }, ctx)).toBe("TkApp can't be used.");
        helper.answers.find = { found: true, app: { pid: 1234, name: "Visual Studio Code", bundleId: "com.microsoft.VSCode", running: true }, ancestors: [300, 1234] };
        expect(await DesktopControlTool.validate!({ action: "request_access", app: "Visual Studio Code" }, ctx)).toMatch(/^Visual Studio Code can't be used: it's where Cavvy runs\./);
        expect(await DesktopControlTool.validate!({ action: "open", app: "Notes" }, ctx)).toBe("Notes isn't an app you may use: ask with DesktopControl action=request_access app=Notes.");
        expect(helper.sent("open")).toHaveLength(0);
    });

    test("the app given is the one the person was asked about, however long they took", async () => {
        const s = session();
        const ctx = ctxWith(s);
        expect(await DesktopControlTool.preview!({ action: "request_access", app: "TextEdit" }, ctx)).toEqual({ summary: "Use TextEdit" });
        // Two minutes later, the name finds another app.
        (s as any).found.get("textedit").at -= 120_000;
        helper.answers.find = { found: true, app: { pid: 400, name: "TextEdit", bundleId: "com.apple.Notes", running: true }, ancestors: [] };
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctx);
        expect(s.approved()).toEqual([{ name: "TextEdit", bundleId: "com.apple.TextEdit" }]);
    });

    test("a yes lasts the session; an app that isn't running says how to start it", async () => {
        const s = session();
        const r = await DesktopControlTool.run({ action: "request_access", app: "Calculator" }, ctxWith(s));
        expect(r.content).toBe("You can use Calculator until this session ends. It isn't running: DesktopControl action=open starts it.");
        expect(s.approved()).toEqual([{ name: "Calculator", bundleId: "com.apple.calculator" }]);
    });

    test("without Accessibility, the yes holds and the result says in one line what to turn on, after macOS's own prompt", async () => {
        helper.accessibility = false;
        const s = session();
        const r = await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        expect(r.content).toBe(`You can use TextEdit until this session ends. ${ACCESSIBILITY_LINE}`);
        // Newer macOS calls the list Device Control and Data Access.
        expect(ACCESSIBILITY_LINE).toBe("Turn on Cavvy Desktop Control in System Settings → Privacy & Security → Accessibility (on newer macOS, Device Control and Data Access), then try again.");
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(1);
        // A snapshot says the same, and doesn't show the prompt again.
        const snap = await DesktopSnapshotTool.run({}, ctxWith(s));
        expect(snap).toMatchObject({ isError: true, content: ACCESSIBILITY_LINE });
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(1);
    });
});

describe("what reaches the Mac", () => {
    const granted = async (...names: string[]) => {
        const s = session();
        for (const n of names) await s.grant(n);
        return s;
    };

    test("an action ends once the app is still, though the helper lists each element's fields in any order", async () => {
        const s = seen(new DesktopSession({ settleMs: 1500 }));
        await s.grant("TextEdit");
        // As Swift's dictionaries come out: the same tree, its keys in another order each read.
        let reads = 0;
        const reorder = (v: unknown): unknown => (Array.isArray(v) ? v.map(reorder) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reorder(x)] as const).sort(() => (reads % 2 ? 1 : -1))) : v);
        const call = helper.call.bind(helper);
        helper.call = async (c, t) => {
            const r = await call(c, t);
            if (c.op === "look" && r.tree) (reads++, (r.tree = reorder(r.tree)));
            return r;
        };
        const t0 = Date.now();
        await DesktopActTool.run({ action: "type", text: "hi" }, ctxWith(s));
        // A pause, then two reads alike: not the whole 1.5 s.
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(reads).toBeGreaterThanOrEqual(2);
    });

    test("with no app given, nothing is read or done", async () => {
        const s = session();
        const r = await DesktopSnapshotTool.run({}, ctxWith(s));
        expect(r).toMatchObject({ isError: true, content: "No app is yours to use yet: ask with DesktopControl action=request_access app=<name>." });
        const act = await DesktopActTool.run({ action: "click", x: 10, y: 10 }, ctxWith(s));
        expect(act.isError).toBe(true);
        expect(helper.sent("click")).toHaveLength(0);
        expect(helper.sent("look").filter((c) => c.pid !== undefined)).toHaveLength(0);
    });

    test("an app that calls itself something else while running is still the app that was given", async () => {
        // As Visual Studio Code does: the app is found by its name, and its running process is called "Code".
        helper.answers.find = { found: true, app: { pid: 500, name: "Ghostly Editor", bundleId: "com.example.ghostly", running: true }, ancestors: [] };
        const s = session();
        await s.grant("Ghostly Editor");
        expect(await s.list()).toContain("Apps you may use: Ghostly Editor (running).");
        expect(await s.snapshot("Ghostly Editor")).toStartWith("Apps you may use: Ghostly Editor.\nApp: Ghostly Editor");
        expect(await s.snapshot("Ghostly")).toStartWith("Apps you may use: Ghostly Editor.");
        expect(helper.sent("look").filter((c) => c.pid !== undefined).map((c) => c.pid)).toEqual([500, 500]);
    });

    test("only the given apps' pids go with a read or an action, never another app's (Notes, the terminal, Cavvy)", async () => {
        const s = await granted("TextEdit");
        const snap = await s.snapshot();
        expect(snap).toStartWith("Apps you may use: TextEdit.\nApp: TextEdit");
        await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s));
        await DesktopActTool.run({ action: "type", text: "hi" }, ctxWith(s));
        await DesktopActTool.run({ action: "press", key: "Meta+S" }, ctxWith(s));
        await DesktopActTool.run({ action: "scroll", direction: "down" }, ctxWith(s));
        await DesktopActTool.run({ action: "drag", x: 20, y: 20, toX: 60, toY: 60 }, ctxWith(s));
        for (const op of ["click", "type", "press", "scroll", "drag"]) {
            expect(helper.sent(op).length, op).toBeGreaterThan(0);
            // To the app itself, never to whatever is in front.
            for (const c of helper.sent(op)) expect(c, op).toMatchObject({ pids: [100], pid: 100 });
            for (const c of helper.sent(op)) expect(c.front, op).toBeUndefined();
        }
        for (const c of helper.sent("look")) expect(c.pid === undefined || c.pid === 100).toBe(true);
        expect(helper.sent("press")[0]).toMatchObject({ key: "s", modifiers: ["cmd"] });
    });

    test("an app not given can't be read by name or opened", async () => {
        const s = await granted("TextEdit");
        expect(await DesktopSnapshotTool.run({ app: "Notes" }, ctxWith(s))).toMatchObject({ isError: true, content: "Notes isn't an app you may use: ask with DesktopControl action=request_access app=Notes." });
        expect(await DesktopControlTool.run({ action: "open", app: "Notes" }, ctxWith(s))).toMatchObject({ isError: true, content: "Notes isn't an app you may use: ask with DesktopControl action=request_access app=Notes." });
        expect(helper.sent("open")).toHaveLength(0);
    });

    test("a click outside an approved app's window is refused by the helper, and the agent is told", async () => {
        const s = await granted("TextEdit");
        helper.answers.click = { error: "Not done: 700,500 isn't on a window of an app you may use.", code: "outside" };
        const r = await DesktopActTool.run({ action: "click", x: 700, y: 500 }, ctxWith(s));
        expect(r).toMatchObject({ isError: true, content: "Not done: 700,500 isn't on a window of an app you may use." });
    });

    test("while the user works in another app, an action goes to the given app where it is: nothing comes to the front", async () => {
        const s = await granted("TextEdit");
        helper.front = 400;
        const ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.content).toStartWith(`Clicked "Bold" [${ref}].`);
        // The element itself, by its number in the read made right before (and the point, for what has no action).
        const click = helper.sent("click")[0]!;
        expect(click).toMatchObject({ pid: 100, pids: [100], node: 2, x: 40, y: 20, button: "left", count: 1 });
        // The read the number is from is the one made for this click: the last before it.
        const reads = helper.calls.slice(0, helper.calls.indexOf(click)).filter((c) => c.op === "look" && c.pid !== undefined).length;
        expect(click.gen).toBe(reads);
        await DesktopActTool.run({ action: "type", text: "secret", clear: true, submit: true }, ctxWith(s));
        // One command: the helper puts the text in the field itself.
        expect(helper.sent("type")).toEqual([expect.objectContaining({ pid: 100, pids: [100], text: "secret", clear: true, submit: true })]);
        expect(helper.sent("press")).toHaveLength(0);
        expect(helper.sent("open")).toHaveLength(0);
        // The outline doesn't tell the agent to bring anything forward.
        expect(await s.snapshot()).not.toContain("in front");
    });

    test("an action in the background that left the app as it was says so, and how to go on; one that changed it doesn't", async () => {
        const s = seen(new DesktopSession({ settleMs: 700 }));
        await s.grant("TextEdit");
        // Nothing changed: a click at a point that went nowhere.
        const nothing = await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s));
        expect(nothing.content).toStartWith("Clicked 20,20.\nNothing in the app changed. If it should have, repeat the action with front true.\n\nApps you may use: TextEdit.");
        expect(nothing.display).toEqual({ summary: "Clicked 20,20." });
        // By ref (the ref's own look is the app before) the element was pressed, not clicked: a mouse click at its
        // place is what's next, still in the background.
        const ref = /"Bold" \[(e\d+)\]/.exec(nothing.content)![1]!;
        const pressed = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(pressed.content).toStartWith('Clicked "Bold" [' + ref + "].\nNothing in the app changed. If it should have, click it with the mouse instead: its ref from the outline below, with mouse true. That's still in the background.\n\nApps");
        // With the mouse, the element isn't named to the helper: its place is clicked. That went nowhere too: the front is what's left.
        const again = [...pressed.content.matchAll(/"Bold" \[(e\d+)\]/g)].at(-1)![1]!;
        const moused = await DesktopActTool.run({ action: "click", ref: again, mouse: true }, ctxWith(s));
        expect(moused.content).toStartWith('Clicked "Bold" [' + again + "] with the mouse.\nNothing in the app changed. If it should have, repeat the action with front true.");
        expect(helper.sent("click").at(-1)).toMatchObject({ x: 40, y: 20, pid: 100 });
        expect(helper.sent("click").at(-1)!.node).toBeUndefined();
        // It changed: nothing is added.
        helper.answers.type = () => ((helper.tree = tree("Hello there")), { how: "value" });
        const typed = await DesktopActTool.run({ action: "type", text: " there" }, ctxWith(s));
        expect(typed.content).toStartWith('Typed " there".\n\nApps you may use: TextEdit.');
        // In front the person saw it happen: nothing is said.
        allowFront(s);
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).content).toStartWith("Clicked 20,20.\n\nApps");
    });

    test("a field in a window behind the user's own isn't given the focus: that's said, with no word about nothing changing", async () => {
        const s = seen(new DesktopSession({ settleMs: 700 }));
        await s.grant("TextEdit");
        const ref = /textarea[^\n]*\[(e\d+)\]/.exec(await s.snapshot())![1]!;
        helper.answers.click = { how: "found" };
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.content).toContain("is there to type into (action=type with its ref). It wasn't given the focus: the user is in another window of this app.");
        expect(r.content).not.toContain("Nothing in the app changed");
    });

    test("only mouse events or keys that went nowhere open the front: text put in by value or a command chosen doesn't", async () => {
        const s = seen(new DesktopSession({ settleMs: 700 }));
        await s.grant("TextEdit");
        const typed = await DesktopActTool.run({ action: "type", text: "" , clear: true }, ctxWith(s));
        expect(typed.content).toContain("\nNothing in the app changed.\n\nApps");
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).isError).toBe(true);
        helper.answers.press = { how: "menu", item: "Bold" };
        expect((await DesktopActTool.run({ action: "press", key: "b", modifiers: ["Meta"] }, ctxWith(s))).content).toContain("\nNothing in the app changed.\n\nApps");
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).isError).toBe(true);
        // A key that went nowhere does.
        expect((await DesktopActTool.run({ action: "press", key: "Escape" }, ctxWith(s))).content).toContain("repeat the action with front true");
        expect((await DesktopActTool.run({ action: "press", key: "Escape", front: true }, ctxWith(s))).isError).toBeFalsy();
        // A place whose element was pressed (the user is in another window of the app) doesn't either.
        helper.answers.click = { how: "press" };
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s))).content).toContain("\nNothing in the app changed.\n\nApps");
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).isError).toBe(true);
    });

    test("which window is the agent's isn't a change in the app", async () => {
        const s = seen(new DesktopSession({ settleMs: 700 }));
        await s.grant("TextEdit");
        // The click makes the window the agent's: the read after it marks it, and nothing else differs.
        helper.answers.click = () => {
            const win = helper.tree.children!.find((n) => n.role === "AXWindow")!;
            (win as DesktopNode).mine = true;
            return { how: "mouse" };
        };
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s))).content).toContain("Nothing in the app changed.");
    });

    test("an app that didn't answer an action in time: it's said, not sent again another way", async () => {
        const s = await granted("TextEdit");
        helper.answers.click = { how: "press", unsure: true };
        const r = await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s));
        expect(r.content).toStartWith("Clicked 20,20. The app didn't confirm it: it may be showing a dialog.");
        expect(helper.sent("click")).toHaveLength(1);
        helper.answers.menu = { picked: "Print…", unsure: true };
        expect((await DesktopActTool.run({ action: "choose", path: "File > Print" }, ctxWith(s))).content).toStartWith("Chose File > Print…. The app didn't confirm it: it may be showing a dialog.");
    });

    test("the user using the very app an action in the background is in stops it, and that's said", async () => {
        const s = await granted("TextEdit");
        helper.answers.type = { error: "Stopped: the user is using the app.", code: "human:2" };
        const r = await DesktopActTool.run({ action: "type", text: "hello" }, ctxWith(s));
        expect(r.isError).toBe(true);
        expect(r.content).toStartWith("Stopped: the user is using this app, so the action is unfinished. Take a new snapshot before going on. (2 characters were typed.)");
    });

    test("front is never a first resort: refused until an action in the background went nowhere, then good for one action", async () => {
        const s = seen(new DesktopSession({ settleMs: 700 }));
        await s.grant("TextEdit");
        const refused = await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s));
        const FRONT_FIRST = "Not done: front takes the user's pointer and keyboard. It's only for a mouse click (by x and y, or a ref with mouse true), a drag, a scroll or keys that just changed nothing in the background: do that first.";
        expect(refused).toMatchObject({ isError: true, content: FRONT_FIRST });
        expect(helper.sent("click")).toHaveLength(0);
        expect(helper.sent("open")).toHaveLength(0);
        // An element pressed by its ref that changed nothing doesn't open the front: its place is clicked first.
        const ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        expect((await DesktopActTool.run({ action: "click", ref }, ctxWith(s))).content).toContain("with mouse true");
        expect(await DesktopActTool.run({ action: "click", x: 40, y: 20, front: true }, ctxWith(s))).toMatchObject({ isError: true, content: FRONT_FIRST });
        expect(helper.sent("click").filter((c) => c.front)).toHaveLength(0);
        // In the background it changes nothing: now it may go in front, once.
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s))).content).toContain("Nothing in the app changed.");
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).content).toStartWith("Clicked 20,20.");
        expect(helper.sent("click").at(-1)).toMatchObject({ front: true });
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).isError).toBe(true);
        // The person is told before they say yes that it's in front; opening an app never brings it there.
        expect(await DesktopActTool.preview!({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).toEqual({ summary: "Click at 20,20 in TextEdit, in front" });
        expect(Object.keys((DesktopControlTool.parameters as any).properties)).toEqual(["action", "app"]);
        await DesktopControlTool.run({ action: "open", app: "TextEdit", front: true } as any, ctxWith(s));
        expect(helper.sent("open").at(-1)!.front).toBeUndefined();
    });

    test("front: the app is brought forward first, and the real pointer and keyboard are used", async () => {
        const s = await granted("TextEdit");
        helper.front = 400;
        allowFront(s);
        await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s));
        expect(helper.sent("open")).toEqual([expect.objectContaining({ bundleId: "com.apple.TextEdit", front: true })]);
        const click = helper.sent("click")[0]!;
        expect(click).toMatchObject({ front: true, x: 20, y: 20, pids: [100] });
        expect(click.pid).toBeUndefined();
        // Already in front: not opened again.
        helper.front = 100;
        allowFront(s);
        await DesktopActTool.run({ action: "press", key: "Enter", front: true }, ctxWith(s));
        expect(helper.sent("open")).toHaveLength(1);
        expect(helper.sent("press")[0]).toMatchObject({ front: true, key: "enter" });
    });

    test("when the user uses the Mac during an action in front, it stops and says so, with the app as it is", async () => {
        const s = await granted("TextEdit");
        helper.answers.type = { error: "Stopped: the user used the Mac.", code: "human:3" };
        allowFront(s);
        const r = await DesktopActTool.run({ action: "type", text: "hello world", front: true }, ctxWith(s));
        expect(r.isError).toBe(true);
        expect(r.content).toStartWith("Stopped: the user used the mouse or keyboard while this action had them (front), so it's unfinished. Take a new snapshot before going on. (3 characters were typed.)");
        expect(r.content).toContain("App: TextEdit");
    });

    test("with several apps, an action goes to the one named, else the one last read or used", async () => {
        const s = await granted("TextEdit", "Notes");
        // Notes was given last: it's the one in hand.
        await DesktopActTool.run({ action: "press", key: "Enter" }, ctxWith(s));
        expect(helper.sent("press").at(-1)).toMatchObject({ pid: 400, pids: [100, 400] });
        await DesktopActTool.run({ action: "press", key: "Enter", app: "TextEdit" }, ctxWith(s));
        expect(helper.sent("press").at(-1)).toMatchObject({ pid: 100 });
        // And stays the one in hand.
        await DesktopActTool.run({ action: "press", key: "Tab" }, ctxWith(s));
        expect(helper.sent("press").at(-1)).toMatchObject({ pid: 100 });
        expect(await DesktopActTool.preview!({ action: "press", key: "Tab" }, ctxWith(s))).toEqual({ summary: "Press Tab in TextEdit" });
        expect(await DesktopActTool.preview!({ action: "press", key: "Tab", app: "notes" }, ctxWith(s))).toEqual({ summary: "Press Tab in Notes" });
        expect(await DesktopActTool.run({ action: "press", key: "Tab", app: "Calculator" }, ctxWith(s))).toMatchObject({ isError: true, content: "Calculator isn't an app you may use: ask with DesktopControl action=request_access app=Calculator." });
    });

    test("a menu is listed without opening it, which is a read; a command is chosen by its item, and the app comes back as it is after", async () => {
        const s = await granted("TextEdit");
        const all = await DesktopActTool.run({ action: "menu" }, ctxWith(s));
        expect(all.content).toBe("TextEdit's menus:\n- File >\n- Edit >");
        const file = await DesktopActTool.run({ action: "menu", path: "File" }, ctxWith(s));
        expect(file.content).toBe("File in TextEdit:\n- New  ⌘N\n- Export >\n- Revert (disabled)");
        // Listing a command chooses nothing, and says how to.
        expect((await DesktopActTool.run({ action: "menu", path: "File > New" }, ctxWith(s))).content).toBe("File > New is a command in TextEdit, not a menu: choose it with action=choose.");
        expect(helper.sent("menu").every((c) => c.pick === undefined)).toBe(true);
        // Reading asks nothing; choosing asks as an action does.
        const c = new PermissionChecker(() => ({}) as any, W);
        expect(c.check(DesktopActTool, { action: "menu", path: "File" }, "default", W).behavior).toBe("allow");
        expect(c.check(DesktopActTool, { action: "menu", path: "File" }, "plan", W).behavior).toBe("allow");
        expect(c.check(DesktopActTool, { action: "choose", path: "File > New" }, "default", W).behavior).toBe("ask");
        expect(c.check(DesktopActTool, { action: "choose", path: "File > New" }, "plan", W).behavior).toBe("deny");
        const chose = await DesktopActTool.run({ action: "choose", path: "File > New" }, ctxWith(s));
        expect(chose.content).toStartWith("Chose File > New.\n\nApps you may use: TextEdit.");
        expect(helper.sent("menu").at(-1)).toMatchObject({ pid: 100, pids: [100], path: ["File", "New"], pick: true });
        expect(await DesktopActTool.preview!({ action: "choose", path: "File > New" }, ctxWith(s))).toEqual({ summary: "Choose File > New in TextEdit" });
        expect(DesktopActTool.validate!({ action: "choose" } as any, ctxWith(s))).toBe("choose needs path, like File > Save");
        helper.answers.menu = { error: "Not done: there's no Nope in File.", code: "menu" };
        expect(await DesktopActTool.run({ action: "choose", path: "File > Nope" }, ctxWith(s))).toMatchObject({ isError: true, content: "Not done: there's no Nope in File." });
        // A menu where a command was meant: nothing is chosen, and what it holds is said.
        helper.answers.menu = { items: [{ title: "PDF" }, { title: "Word" }], title: "Export" };
        expect(await DesktopActTool.run({ action: "choose", path: "File > Export" }, ctxWith(s))).toMatchObject({ isError: true, content: "Not done: File > Export is a menu, not a command. It has:\n- PDF\n- Word" });
    });

    test("Esc stops an action under way: the helper is told to stop", async () => {
        const s = await granted("TextEdit");
        const ac = new AbortController();
        helper.answers.type = () => {
            ac.abort();
            return { error: "Stopped.", code: "cancelled" };
        };
        const r = await DesktopActTool.run({ action: "type", text: "hello" }, ctxWith(s, ac.signal));
        expect(r).toMatchObject({ isError: true, content: "Interrupted by user" });
        expect(helper.cancelled).toHaveLength(1);
        expect(helper.sent("type")[0]!.token).toBe(helper.cancelled[0]);
    });

    test("a ref is refused, with nothing sent, when the user used the Mac since the agent looked", async () => {
        const s = await granted("TextEdit");
        const snap = await s.snapshot();
        const ref = /"Bold" \[(e\d+)\]/.exec(snap)![1]!;
        helper.humanNext = 2;
        helper.usedNext = 2;
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.isError).toBe(true);
        expect(r.content).toStartWith(`Not done: ${ref} may not be what it was.`);
        expect(r.content).toContain(USED_NOTE);
        expect(helper.sent("click")).toHaveLength(0);
    });

    test("answering Cavvy's own prompt isn't using the Mac: an approved ref goes", async () => {
        const s = await granted("TextEdit");
        const ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        // The person moved the mouse to Cavvy and clicked Allow: input, but none of it aimed elsewhere.
        helper.humanNext = 5;
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.content).toStartWith(`Clicked "Bold" [${ref}].`);
        expect(helper.sent("click")).toHaveLength(1);
    });

    test("after the helper restarted (idle), a ref goes when what it stood for is still there", async () => {
        const s = await granted("TextEdit");
        const ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        helper.pid = 4242;
        helper.used = 0;
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.content).toStartWith(`Clicked "Bold" [${ref}].`);
    });

    test("Esc before anything is sent: nothing is sent, and the helper is told to stop that action", async () => {
        const s = await granted("TextEdit");
        const ac = new AbortController();
        helper.delay = 30;
        setTimeout(() => ac.abort(), 10);
        const r = await DesktopActTool.run({ action: "click", x: 20, y: 20 }, ctxWith(s, ac.signal));
        expect(r).toMatchObject({ isError: true, content: "Interrupted by user" });
        expect(helper.sent("click")).toHaveLength(0);
        expect(helper.cancelled).toHaveLength(1);
    });

    test("Esc partway through clear, type and submit: nothing after it is sent", async () => {
        const s = await granted("TextEdit");
        const ac = new AbortController();
        helper.answers.press = () => {
            ac.abort();
            return {};
        };
        allowFront(s);
        const r = await DesktopActTool.run({ action: "type", text: "hello", clear: true, submit: true, front: true }, ctxWith(s, ac.signal));
        expect(r.content).toBe("Interrupted by user");
        expect(helper.sent("press")).toHaveLength(1);
        expect(helper.sent("type")).toHaveLength(0);
    });

    test("each action's commands carry a token of its own; a stop with a count is still a stop", async () => {
        const s = await granted("TextEdit");
        allowFront(s);
        await DesktopActTool.run({ action: "type", text: "a", clear: true, front: true }, ctxWith(s));
        const tokens = new Set([...helper.sent("press"), ...helper.sent("type")].map((c) => c.token));
        expect(tokens.size).toBe(1);
        await DesktopActTool.run({ action: "press", key: "Enter" }, ctxWith(s));
        expect(helper.sent("press").at(-1)!.token).not.toBe([...tokens][0]);
        helper.answers.type = { error: "Stopped.", code: "cancelled:4" };
        expect((await DesktopActTool.run({ action: "type", text: "hello" }, ctxWith(s))).content).toBe("Interrupted by user.");
    });

    test("a refusal partway through typing says how much went; one that can't watch says what to check", async () => {
        const s = await granted("TextEdit");
        helper.answers.type = { error: "Not done: an app you may use isn't in front, so keys would go elsewhere.", code: "front:3" };
        allowFront(s);
        expect((await DesktopActTool.run({ action: "type", text: "hello", front: true }, ctxWith(s))).content).toBe("Not done: an app you may use isn't in front, so keys would go elsewhere. (3 characters were typed.)");
        helper.answers.click = { error: "Not done: Cavvy Desktop Control can't watch for the user's mouse and keyboard, so it won't act.", code: "watch" };
        expect((await DesktopActTool.run({ action: "click", x: 1, y: 1 }, ctxWith(s))).content).toBe(`Not done: Cavvy Desktop Control can't watch for the user's mouse and keyboard, so it won't act. ${WATCH_LINE}`);
    });

    test("an action the Mac doesn't answer in time is told to stop", async () => {
        const s = await granted("TextEdit");
        helper.answers.type = { error: "The Mac didn't answer in time.", code: "timeout" };
        const r = await DesktopActTool.run({ action: "type", text: "hello" }, ctxWith(s));
        expect(r).toMatchObject({ isError: true, content: "The Mac didn't answer in time." });
        expect(helper.cancelled).toEqual([helper.sent("type")[0]!.token as string]);
    });

    test("an action's prompt names what its ref stands for", async () => {
        const s = await granted("TextEdit");
        const ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        expect(await DesktopActTool.preview!({ action: "click", ref }, ctxWith(s))).toEqual({ summary: `Click button "Bold" (${ref}) in TextEdit` });
        expect(await DesktopActTool.preview!({ action: "click", ref: "e999" }, ctxWith(s))).toEqual({ summary: "Click e999 in TextEdit" });
    });

    test("a static text is named as the outline names it; clear is refused, with nothing sent, where there's no text field", async () => {
        helper.tree = { role: "AXApplication", title: "Calculator", children: [{ role: "AXWindow", title: "Calculator", frame: [0, 0, 230, 400], children: [{ role: "AXStaticText", label: "Edit field", value: "11,111", frame: [120, 10, 90, 36] }, { role: "AXTextField", title: "Memo", frame: [10, 60, 200, 20] }] }] };
        const s = await granted("TextEdit");
        const shown = await s.snapshot();
        const display = /text "Edit field"[^\n]*\[(e\d+)\]/.exec(shown)![1]!;
        expect(await DesktopActTool.preview!({ action: "type", ref: display, text: "6*7=", clear: true }, ctxWith(s))).toMatchObject({ summary: expect.stringContaining(`into text "Edit field" (${display})`) });
        const r = await DesktopActTool.run({ action: "type", ref: display, text: "6*7=", clear: true }, ctxWith(s));
        expect(r).toMatchObject({ isError: true, content: `Not done: clear empties a text field, and "Edit field" [${display}] isn't one. Type without clear, or clear it the app's own way.` });
        expect([...helper.sent("click"), ...helper.sent("press"), ...helper.sent("type")]).toHaveLength(0);
        // A text field is cleared: its own text replaced, in the background; by select-all and delete, in front.
        let memo = /textfield "Memo"[^\n]*\[(e\d+)\]/.exec(await s.snapshot())![1]!;
        await DesktopActTool.run({ action: "type", ref: memo, text: "x", clear: true }, ctxWith(s));
        expect(helper.sent("type").at(-1)).toMatchObject({ pid: 100, node: 3, text: "x", clear: true });
        expect(helper.sent("press")).toHaveLength(0);
        memo = /textfield "Memo"[^\n]*\[(e\d+)\]/.exec(await s.snapshot())![1]!;
        allowFront(s);
        await DesktopActTool.run({ action: "type", ref: memo, text: "x", clear: true, front: true }, ctxWith(s));
        expect(helper.sent("press").map((c) => c.key)).toEqual(["a", "backspace"]);
    });

    test("a ref is refused, with nothing sent, when what it stood for has gone; and is good for one action", async () => {
        const s = await granted("TextEdit");
        let ref = /"Bold" \[(e\d+)\]/.exec(await s.snapshot())![1]!;
        helper.tree = tree("Hello", "Italic");
        const r = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(r.content).toStartWith(`Not done: ${ref} isn't there any more: the app has changed.`);
        expect(helper.sent("click")).toHaveLength(0);
        // The outline that came back has new refs: one of them works, once.
        ref = /"Italic" \[(e\d+)\]/.exec(r.content)![1]!;
        const ok = await DesktopActTool.run({ action: "click", ref }, ctxWith(s));
        expect(ok.content).toStartWith(`Clicked "Italic" [${ref}].`);
        expect(helper.sent("click")[0]).toMatchObject({ x: 40, y: 20, pid: 100, node: 2, pids: [100] });
    });

    test("an action in front gives the front back when it's done, unless the person took over", async () => {
        const s = await granted("TextEdit");
        // The person is in Notes: TextEdit is brought forward for the one action, then they get Notes back.
        helper.front = 400;
        allowFront(s);
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).content).toStartWith("Clicked 20,20.");
        expect(helper.sent("open").at(-1)).toMatchObject({ front: true, borrow: true });
        expect(helper.calls.map((c) => c.op).filter((op) => op === "open" || op === "click" || op === "back")).toEqual(["open", "click", "back"]);
        // They took over while it ran: they're in the app now, and it isn't taken from under them.
        allowFront(s);
        helper.answers.click = { error: "Stopped.", code: "human" };
        expect((await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s))).isError).toBe(true);
        expect(helper.sent("back")).toHaveLength(1);
        // Already in front (the person is in the app): nothing was borrowed.
        helper.front = 100;
        allowFront(s);
        await DesktopActTool.run({ action: "click", x: 20, y: 20, front: true }, ctxWith(s));
        expect(helper.sent("back")).toHaveLength(1);
    });

    test("a place is a place in the agent's last screenshot of the app", async () => {
        const s = new DesktopSession({ settleMs: 0 });
        await s.grant("TextEdit");
        // No picture yet: a place means nothing.
        const none = await DesktopActTool.run({ action: "click", x: 300, y: 102 }, ctxWith(s));
        expect(none).toMatchObject({ isError: true, content: "Not done: x and y are a place in your last screenshot of TextEdit, and you haven't taken one. Take it with DesktopScreenshot, or use a ref from the outline." });
        expect(helper.sent("click")).toHaveLength(0);
        // The picture's top left is at 100,50 on the screen: a place read off it is used as it is.
        helper.answers.screenshot = { png: Buffer.from("png").toString("base64"), x: 100, y: 50, width: 800, height: 600, anchor: [7, 100, 50] };
        expect((await DesktopScreenshotTool.run({}, ctxWith(s))).content).toStartWith("Screenshot of TextEdit, 800×600. A place in it is x and y for DesktopAct, as it is.");
        helper.answers.click = { how: "mouse", on: 'button "Explorer"' };
        const hit = await DesktopActTool.run({ action: "click", x: 300, y: 102 }, ctxWith(s));
        expect(hit.content).toStartWith('Clicked 300,102, on button "Explorer".');
        expect(helper.sent("click").at(-1)).toMatchObject({ x: 400, y: 152 });
        // Outside the picture: not sent.
        const out = await DesktopActTool.run({ action: "click", x: 900, y: 20 }, ctxWith(s));
        expect(out).toMatchObject({ isError: true, content: "Not done: 900,20 isn't in your last screenshot of TextEdit, which is 800×600." });
        // The window has moved since the picture: the place moves with it.
        helper.answers.look = (c) => ({ front: 100, windows: [{ pid: 100, n: 7, frame: [130, 90, 800, 600] }], ...(c.pid !== undefined ? { tree: helper.read() } : {}) });
        await DesktopActTool.run({ action: "click", x: 300, y: 102 }, ctxWith(s));
        expect(helper.sent("click").at(-1)).toMatchObject({ x: 430, y: 192 });
        // A drag ends at a place in the picture too.
        await DesktopActTool.run({ action: "drag", x: 10, y: 10, toX: 50, toY: 60 }, ctxWith(s));
        expect(helper.sent("drag").at(-1)).toMatchObject({ x: 110, y: 60, toX: 150, toY: 110 });
    });

    test("a screenshot has only the given apps' windows; without Screen Recording, one line says what to turn on", async () => {
        const s = await granted("TextEdit");
        const shot = await DesktopScreenshotTool.run({}, ctxWith(s));
        expect(shot.content).toStartWith("Screenshot of TextEdit, 800×600");
        expect(helper.sent("screenshot")[0]).toMatchObject({ pids: [100] });
        helper.screen = false;
        const none = await DesktopScreenshotTool.run({}, ctxWith(s));
        expect(none).toMatchObject({ isError: true, content: SCREEN_LINE });
        expect(SCREEN_LINE).toBe("Turn on Cavvy Desktop Control in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.");
        // The helper starts again for the next call: a new grant shows only to a new process.
        expect(helper.running).toBe(false);
    });

    test("a rebuilt helper whose switches macOS no longer counts: taken out and asked for afresh; where that fails, each line says to take it out and add it again", async () => {
        const record = join(paths.home(), "desktop", "build.json");
        mkdirSync(dirname(record), { recursive: true });
        const resets: string[] = [];
        let fail: string | undefined = "tccutil failed";
        setDesktopAccess({ reset: async (g) => (resets.push(g), fail) });
        try {
            // A screenshot that works notes the build that had Screen Recording, as a snapshot does Accessibility.
            writeFileSync(record, JSON.stringify({ hash: "old" }));
            const s = await granted("TextEdit");
            await DesktopSnapshotTool.run({}, ctxWith(s));
            await DesktopScreenshotTool.run({}, ctxWith(s));
            expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ hash: "old", trusted: "old", screen: "old" });
            // Built again: both switches still show on, and neither works.
            writeFileSync(record, JSON.stringify({ hash: "new", trusted: "old", screen: "old" }));
            helper.screen = false;
            expect(await DesktopScreenshotTool.run({}, ctxWith(s))).toMatchObject({ isError: true, content: staleLine("screen") });
            expect(staleLine("screen")).toBe(`Cavvy Desktop Control was updated, and macOS no longer counts its switch: in System Settings → Privacy & Security → Screen & System Audio Recording, remove it with −, add it again with + (Cavvy Desktop Control.app, in ${join(paths.home(), "desktop")}) and turn it on, then try again.`);
            helper.accessibility = false;
            expect(await DesktopSnapshotTool.run({}, ctxWith(s))).toMatchObject({ isError: true, content: staleLine("accessibility") });
            expect(staleLine("accessibility")).toContain("in System Settings → Privacy & Security → Accessibility (on newer macOS, Device Control and Data Access), remove it with −");
            expect(resets).toEqual(["screen", "accessibility"]);
            // Taken out: it's a first time again, and the line says only what to turn on.
            fail = undefined;
            expect(await DesktopSnapshotTool.run({}, ctxWith(s))).toMatchObject({ isError: true, content: ACCESSIBILITY_LINE });
            expect(JSON.parse(readFileSync(record, "utf8")).trusted).toBeUndefined();
        } finally {
            rmSync(record, { force: true });
        }
    });
});

describe("keys", () => {
    test("names and combinations as the agent writes them", () => {
        expect(parseKey("Enter")).toEqual({ key: "enter", modifiers: [] });
        expect(parseKey("Meta+Shift+Z")).toEqual({ key: "z", modifiers: ["cmd", "shift"] });
        expect(parseKey("a", ["Control"])).toEqual({ key: "a", modifiers: ["ctrl"] });
        expect(parseKey("Esc")).toEqual({ key: "escape", modifiers: [] });
        expect(parseKey("+")).toEqual({ key: "+", modifiers: [] });
        expect(parseKey("Meta++")).toEqual({ key: "+", modifiers: ["cmd"] });
        expect(parseKey("Hyper+A")).toMatch(/Unknown modifier/);
        expect(parseKey("Banana")).toMatch(/Unknown key/);
    });
});

// ---------------------------------------------------------------------------

describe("permissions", () => {
    const checker = (settings: object = {}) => new PermissionChecker(() => settings as any, W);
    const ask = { action: "request_access", app: "TextEdit" };

    test("asking for an app goes to the user in every mode but bypass, past rules that allow it, and offers nothing wider", () => {
        for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) {
            const d = checker().check(DesktopControlTool, ask, mode, W);
            expect(d, mode).toMatchObject({ behavior: "ask", appGrant: "TextEdit", personOnly: true, everyTime: true });
            expect(d.needsClassifier, mode).toBeUndefined();
            for (const rule of ["DesktopControl", "DesktopControl(request_access)"]) expect(checker({ permissions: { allow: [rule] } }).check(DesktopControlTool, ask, mode, W).behavior, `${mode} ${rule}`).toBe("ask");
        }
        // Bypass asks about nothing: the app is given, past an ask rule too. A deny rule still refuses it there.
        const given = checker().check(DesktopControlTool, ask, "bypassPermissions", W);
        expect(given.behavior).toBe("allow");
        expect(given.appGrant).toBeUndefined();
        expect(given.personOnly).toBeUndefined();
        expect(checker({ permissions: { ask: ["DesktopControl"] } }).check(DesktopControlTool, ask, "bypassPermissions", W).behavior).toBe("allow");
        expect(checker({ permissions: { deny: ["DesktopControl(request_access)"] } }).check(DesktopControlTool, ask, "bypassPermissions", W).behavior).toBe("deny");
        const c = checker();
        const d = c.check(DesktopControlTool, ask, "default", W);
        expect(c.withGrant(DesktopControlTool, ask, d, W).grant).toBeUndefined();
        // A yes isn't remembered as one: each ask is the user's.
        c.approve(DesktopControlTool, ask, W);
        expect(c.check(DesktopControlTool, ask, "default", W).behavior).toBe("ask");
        expect(c.recentApprovals()).toEqual([]);
        // A deny rule still wins.
        expect(checker({ permissions: { deny: ["DesktopControl(request_access)"] } }).check(DesktopControlTool, ask, "default", W).behavior).toBe("deny");
    });

    test("reading never asks; acting asks like other tools that execute, and the reviewer decides in auto mode", () => {
        const c = checker();
        expect(c.check(DesktopSnapshotTool, {}, "default", W).behavior).toBe("allow");
        expect(c.check(DesktopScreenshotTool, {}, "default", W).behavior).toBe("allow");
        expect(c.check(DesktopControlTool, { action: "list" }, "default", W).behavior).toBe("allow");
        expect(c.check(DesktopActTool, { action: "wait" }, "default", W).behavior).toBe("allow");
        const click = c.check(DesktopActTool, { action: "click", ref: "e1" }, "default", W);
        expect(click).toMatchObject({ behavior: "ask", suggestions: ["DesktopAct"] });
        expect(c.withGrant(DesktopActTool, { action: "click", ref: "e1" }, click, W).grant).toEqual({ label: "actions in the apps you gave", rules: ["DesktopAct"] });
        expect(c.check(DesktopActTool, { action: "click", ref: "e1" }, "auto", W)).toMatchObject({ behavior: "ask", needsClassifier: true });
        expect(c.check(DesktopActTool, { action: "click", ref: "e1" }, "bypassPermissions", W).behavior).toBe("allow");
        // A yes to a click covers that click: the same ref on the next screen asks again.
        c.approve(DesktopActTool, { action: "click", ref: "e1" }, W);
        expect(c.check(DesktopActTool, { action: "click", ref: "e1" }, "default", W).behavior).toBe("ask");
        // Starting an app the user gave isn't asked about again: their yes to the app covers it. An ask or deny rule still holds.
        for (const mode of ["default", "acceptEdits", "auto"] as const) expect(c.check(DesktopControlTool, { action: "open", app: "TextEdit" }, mode, W).behavior, mode).toBe("allow");
        expect(checker({ permissions: { ask: ["DesktopControl(open)"] } }).check(DesktopControlTool, { action: "open", app: "TextEdit" }, "default", W).behavior).toBe("ask");
        expect(checker({ permissions: { deny: ["DesktopControl(open)"] } }).check(DesktopControlTool, { action: "open", app: "TextEdit" }, "default", W).behavior).toBe("deny");
    });

    test("a shell command that names Cavvy's helper is asked about as a dangerous one, past rules that allow it, and not in bypass; others aren't", () => {
        const { BashTool } = require("../src/tools/bash");
        const { homedir } = require("os");
        const { paths } = require("../src/config/paths");
        const { namesDesktopHelper } = require("../src/permissions/checker");
        const c = checker({ permissions: { allow: ["Bash(ls:*)", "Bash"] } });
        for (const command of ["ls ~/.cavvy/desktop", `ls "$HOME/.cavvy/desktop"`, `${homedir()}/.cavvy/desktop/Cavvy\\ Desktop\\ Control < cmds`, `"${paths.home()}/desktop/Cavvy Desktop Control"`]) {
            expect(namesDesktopHelper(command), command).toBe(true);
            for (const mode of ["default", "acceptEdits", "auto"] as const) {
                const d = c.check(BashTool, { command }, mode, W);
                expect(d, `${mode} ${command}`).toMatchObject({ behavior: "ask", dangerous: true, reason: "This command names Cavvy's helper for Mac apps, which can act in any app." });
                // As any dangerous command: not the person's alone to answer, nor asked "every time" beyond that.
                expect(d.personOnly, `${mode} ${command}`).toBeUndefined();
                expect(d.everyTime, `${mode} ${command}`).toBeUndefined();
            }
            // Nothing wider is offered, and a yes isn't remembered.
            expect(c.withGrant(BashTool, { command }, c.check(BashTool, { command }, "default", W), W).grant).toBeUndefined();
            c.approve(BashTool, { command }, W);
            expect(c.check(BashTool, { command }, "default", W).behavior).toBe("ask");
            // Bypass asks about nothing, this included.
            expect(c.check(BashTool, { command }, "bypassPermissions", W), command).toMatchObject({ behavior: "allow" });
            expect(c.bypassGuard(BashTool, { command }, W), command).toBeUndefined();
        }
        expect(namesDesktopHelper("ls ~/Desktop")).toBe(false);
        expect(c.check(BashTool, { command: "ls ~/Desktop" }, "default", W).behavior).toBe("allow");
        expect(c.check(BashTool, { command: "git status" }, "default", W).behavior).toBe("allow");
        // A deny rule still wins, in bypass too.
        expect(checker({ permissions: { deny: ["Bash(ls:*)"] } }).check(BashTool, { command: "ls ~/.cavvy/desktop" }, "bypassPermissions", W).behavior).toBe("deny");
    });

    test("auto mode's sandbox can't read, list or run the helper's folder", () => {
        const { sandboxPolicy } = require("../src/permissions/sandbox");
        const { realpathSync } = require("fs");
        const { paths } = require("../src/config/paths");
        mkdirSync(join(paths.home(), "desktop"), { recursive: true });
        const p = sandboxPolicy([W], { cavvyHome: paths.home() });
        expect(p.unreadable).toContain(join(realpathSync(paths.home()), "desktop"));
    });

    test("plan mode reads the apps but doesn't open, click or type", () => {
        const c = checker();
        expect(c.check(DesktopSnapshotTool, {}, "plan", W).behavior).toBe("allow");
        expect(c.check(DesktopControlTool, { action: "list" }, "plan", W).behavior).toBe("allow");
        for (const [tool, input] of [
            [DesktopActTool, { action: "click", x: 1, y: 1 }],
            [DesktopActTool, { action: "type", text: "x" }],
            [DesktopControlTool, { action: "open", app: "TextEdit" }],
        ] as const) {
            const d = c.check(tool, input, "plan", W);
            expect(d.behavior).toBe("deny");
            expect(d.reason).toMatch(/can be read .* but not opened, clicked or typed into/);
        }
    });
});

// ---------------------------------------------------------------------------

const makeAgent = async (settings: object, mode: "default" | "bypassPermissions", provider = "anthropic", answer = true) => {
    const { Agent } = await import("../src/agent/agent");
    const { Session } = await import("../src/agent/session");
    const { BUILTIN_TOOLS } = await import("../src/tools/index");
    const asked: any[] = [];
    const s = session();
    const agent = new Agent({
        session: Session.create(W, { persist: false }),
        model: { provider, id: "default" },
        client: {} as any,
        settings: () => settings as any,
        checker: new PermissionChecker(() => settings as any, W),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: () => undefined },
        toolState: { cwd: W, projectRoot: W, fileState: new Map(), todos: [], shells: new Map(), desktop: s },
        helpers: { resolveModel: async () => undefined } as any,
        listings: () => [],
        host: {
            emit: () => undefined,
            // Someone to sign in: Cavvy's MCP server has a tool for every CLI, so it's there for each.
            ui: { requestSignIn: async () => ({ signedIn: false }) },
            askPermission: async (req: any) => {
                asked.push(req);
                return { allow: answer };
            },
        },
    } as any);
    return { agent, asked, s };
};
const on = { desktop: { enabled: true } };

describe("the agent", () => {
    test("an app is the user's to give: not a rule that allows the tool, or a hook; in bypass it's given unasked, but never one that's never offered", async () => {
        const run = async (settings: object, mode: "default" | "bypassPermissions", tool: any, input: Record<string, unknown>, answer = true) => {
            const { agent, asked, s } = await makeAgent(settings, mode, "anthropic", answer);
            // The checks a call of the agent's own goes through (runServed: prepare, then run). Not runLent, which
            // doesn't ask: a lent call was asked about on the machine that made it.
            const r = await (agent as any).runServed(tool, input, new AbortController().signal);
            return { r, asked, s };
        };
        // Asked for with a rule allowing the tool; the prompt reads "Use TextEdit".
        const given = await run({ ...on, permissions: { allow: ["DesktopControl"] } }, "default", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(given.asked).toHaveLength(1);
        expect(given.asked[0].decision).toMatchObject({ appGrant: "TextEdit" });
        expect(given.asked[0].preview).toEqual({ summary: "Use TextEdit" });
        expect(given.s.approved().map((a) => a.name)).toEqual(["TextEdit"]);
        // Bypass asks about nothing: the app is given, nobody asked.
        const bypass = await run(on, "bypassPermissions", DesktopControlTool, { action: "request_access", app: "TextEdit" }, false);
        expect(bypass.asked).toHaveLength(0);
        expect(bypass.r.isError).toBeFalsy();
        expect(bypass.s.approved().map((a) => a.name)).toEqual(["TextEdit"]);
        // But past a deny rule.
        const denied = await run({ ...on, permissions: { deny: ["DesktopControl(request_access)"] } }, "bypassPermissions", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(denied.asked).toHaveLength(0);
        expect(denied.r.isError).toBe(true);
        expect(denied.s.approved()).toEqual([]);
        // Declined: no app.
        const declined = await run(on, "default", DesktopControlTool, { action: "request_access", app: "TextEdit" }, false);
        expect(declined.r.isError).toBe(true);
        expect(declined.s.approved()).toEqual([]);
        // A hook that allows the tool doesn't give an app away.
        const allowAll = `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'`;
        const hooked = await run({ ...on, hooks: { PreToolUse: [{ matcher: "DesktopControl", command: allowAll }] } }, "default", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(hooked.asked).toHaveLength(1);
        // Nor one that answers permission requests.
        const answers = `echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'`;
        const answered = await run({ ...on, hooks: { PermissionRequest: [{ matcher: "DesktopControl", command: answers }] } }, "default", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(answered.asked).toHaveLength(1);
        // A command naming Cavvy's helper is asked about as a dangerous one, past a rule that allows the tool.
        const { BashTool } = await import("../src/tools/bash");
        const named = await run({ ...on, permissions: { allow: ["Bash"] } }, "default", BashTool, { command: "ls ~/.cavvy/desktop" }, false);
        expect(named.asked).toHaveLength(1);
        expect(named.asked[0].decision).toMatchObject({ dangerous: true, reason: "This command names Cavvy's helper for Mac apps, which can act in any app." });
        expect(named.asked[0].decision.personOnly).toBeUndefined();
        expect(named.r.isError).toBe(true);
        // Never offered: refused before the user is asked, and in bypass too, where nothing else is asked about.
        for (const mode of ["default", "bypassPermissions"] as const) {
            for (const app of ["Terminal", "1Password", "Cavvy"]) {
                const never = await run(on, mode, DesktopControlTool, { action: "request_access", app });
                expect(never.asked, `${mode} ${app}`).toHaveLength(0);
                expect(never.r.isError, `${mode} ${app}`).toBe(true);
                expect(never.r.text, `${mode} ${app}`).toMatch(/can't be used/);
                expect(never.s.approved(), `${mode} ${app}`).toEqual([]);
            }
        }
    });
});

describe("Claude Code", () => {
    test("gets the tools as mcp__cavvy__desktop_*, mapped back to Cavvy's for the transcript and hooks", () => {
        expect(servedDesktopName("DesktopAct")).toBe("desktop_act");
        expect(servedDesktopName("Read")).toBeUndefined();
        expect(nativeDesktopCall("desktop_control", { action: "list" })).toEqual({ name: "DesktopControl", input: { action: "list" } });
        expect(servedDesktopTool("cavvy", "mcp__cavvy__desktop_snapshot")).toBe(true);
        expect(servedDesktopTool("cavvy", "mcp__cavvy__simulator_act")).toBe(false);
        expect(desktopServerTools(async () => ({ text: "" })).map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
            ["desktop_control", false],
            ["desktop_snapshot", true],
            ["desktop_act", false],
            ["desktop_screenshot", true],
        ]);
    });

    test("Cavvy's MCP server offers them to every CLI with the setting on; to Codex only in place of its own computer use, and not with it off", async () => {
        // As on a Mac, wherever the test runs (CI runs on Linux, where the tools are never offered).
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        Object.defineProperty(process, "platform", { value: "darwin" });
        afterEach(() => Object.defineProperty(process, "platform", platform));
        const served = async (provider: string, settings: object) => ((await makeAgent(settings, "default", provider)).agent as any).orchestrator()?.tools ?? [];
        const names = ["desktop_control", "desktop_snapshot", "desktop_act", "desktop_screenshot"];
        for (const cli of ["claude-code", "opencode", "grok", "antigravity"]) expect(await served(cli, on), cli).toEqual(expect.arrayContaining(names));
        // Codex where the ChatGPT app's computer use isn't installed (as in tests): Cavvy's in its place.
        expect(await served("codex", on)).toEqual(expect.arrayContaining(names));
        // Where it is: its own, never both.
        const app = join(tempDir("cu-service-"), "Codex Computer Use.app");
        mkdirSync(app);
        setComputerUseServiceApp(app);
        afterEach(() => setComputerUseServiceApp(undefined));
        for (const [provider, settings] of [
            ["claude-code", {}],
            ["opencode", {}],
            ["codex", on],
            ["codex", {}],
        ] as const) {
            const tools: string[] = await served(provider, settings);
            // The server is there (with the user's other tools), just without these.
            expect(tools.length, provider).toBeGreaterThan(0);
            expect(tools.filter((t) => t.startsWith("desktop_")), `${provider} ${JSON.stringify(settings)}`).toEqual([]);
        }
    });

    test("its calls go through Cavvy's checks: a rule naming the served tool holds, and an app is still the user's to give, but in bypass", async () => {
        const run = async (settings: object, mode: "default" | "bypassPermissions", tool: any, input: Record<string, unknown>) => {
            const { agent, asked, s } = await makeAgent(settings, mode, "claude-code");
            const r = await (agent as any).runServed(tool, input, new AbortController().signal);
            return { r, asked, s };
        };
        // An allow rule for the served name: the app is still asked about.
        const given = await run({ ...on, permissions: { allow: ["mcp__cavvy__desktop_control"] } }, "default", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(given.asked).toHaveLength(1);
        expect(given.asked[0].decision).toMatchObject({ appGrant: "TextEdit" });
        expect(given.s.approved().map((a) => a.name)).toEqual(["TextEdit"]);
        // In bypass it's given unasked; one never offered is refused all the same.
        const bypass = await run(on, "bypassPermissions", DesktopControlTool, { action: "request_access", app: "TextEdit" });
        expect(bypass.asked).toHaveLength(0);
        expect(bypass.s.approved().map((a) => a.name)).toEqual(["TextEdit"]);
        const terminal = await run(on, "bypassPermissions", DesktopControlTool, { action: "request_access", app: "Terminal" });
        expect(terminal.asked).toHaveLength(0);
        expect(terminal.r.text).toMatch(/Terminal can't be used/);
        expect(terminal.s.approved()).toEqual([]);
        // A deny rule naming the served tool refuses the call before anything runs.
        const denied = await run({ ...on, permissions: { deny: ["mcp__cavvy__desktop_act"] } }, "bypassPermissions", DesktopActTool, { action: "click", x: 1, y: 1 });
        expect(denied.r).toMatchObject({ isError: true });
        expect(denied.r.text).toMatch(/Denied by permission rule mcp__cavvy__desktop_act/);
        expect(helper.sent("click")).toHaveLength(0);
    });
});

describe("for other agents' computer use", () => {
    test("the never-offered apps are listed by bundle id, with names", () => {
        const ids = NEVER_OFFERED.map((a) => a.bundleId);
        for (const id of ["com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.apple.Passwords", "com.apple.keychainaccess", "com.1password.1password", "com.bitwarden.desktop", "dev.cavvy.desktop"]) expect(ids).toContain(id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const a of NEVER_OFFERED) expect(neverOffered({ name: "Anything", bundleId: a.bundleId }), a.bundleId).toBe(a.reason);
    });

    test("the helper is sent the list right after the secret, and is built from its own code alone", () => {
        const [hello, never, ...rest] = handshake("a".repeat(64));
        expect(rest).toEqual([]);
        expect(JSON.parse(hello!)).toEqual({ op: "hello", secret: "a".repeat(64) });
        const list = JSON.parse(never!);
        expect(list.op).toBe("never");
        expect(list.ids).toEqual(NEVER_OFFERED.map((a) => a.bundleId.toLowerCase()));
        expect(list.patterns).toEqual(NEVER_OFFERED_NAME_PATTERNS.map((r) => r.source));
        // The list isn't in what's built, nor in what decides a rebuild: a change to it needs none.
        const file = readFileSync(join(import.meta.dir, "../src/desktop/helper.swift"), "utf8");
        expect(helperSource()).toBe(file);
        expect(sourceHash()).toBe(new Bun.CryptoHasher("sha256").update(file).digest("hex").slice(0, 16));
        for (const a of NEVER_OFFERED) expect(file).not.toContain(JSON.stringify(a.bundleId.toLowerCase()));
    });

    test("the grants are kept by bundle id, and can't hold an app that's never offered", () => {
        const g = new DesktopGrants();
        g.add({ name: "TextEdit", bundleId: "com.apple.TextEdit" });
        g.add({ name: "TextEdit", bundleId: "com.apple.textedit" });
        expect(g.bundleIds()).toEqual(["com.apple.textedit"]);
        expect(g.has("COM.APPLE.TEXTEDIT")).toBe(true);
        expect(() => g.add({ name: "Terminal", bundleId: "com.apple.Terminal" })).toThrow();
        expect(g.size).toBe(1);
    });
});

// ---------------------------------------------------------------------------

test("off unless the user's own settings turn it on; any settings file turns it off", () => {
    expect(desktopEnabled({})).toBe(false);
    expect(desktopEnabled({ desktop: { enabled: true } })).toBe(true);
    expect(desktopEnabled({ desktop: "yes" } as any)).toBe(false);
    const load = (user: object, project?: object, local?: object) => {
        const cwd = realpathSync(tempDir("cavvy-desktop-settings-"));
        mkdirSync(dirname(paths.userSettings()), { recursive: true });
        writeFileSync(paths.userSettings(), JSON.stringify(user));
        for (const [file, s] of [
            [paths.projectSettings(cwd), project],
            [paths.localSettings(cwd), local],
        ] as const) {
            if (!s) continue;
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, JSON.stringify(s));
        }
        return desktopEnabled(loadSettings(cwd));
    };
    expect(load({})).toBe(false);
    expect(load({ desktop: { enabled: true } })).toBe(true);
    // A project can't hand the Mac over.
    expect(load({}, { desktop: { enabled: true } })).toBe(false);
    expect(load({}, undefined, { desktop: { enabled: true } })).toBe(false);
    expect(load({ desktop: { enabled: true } }, { desktop: { enabled: false } })).toBe(false);
    expect(load({ desktop: { enabled: true } }, undefined, { desktop: { enabled: false } })).toBe(false);
    expect(desktopAvailable({ desktop: { enabled: true } })).toBe(process.platform === "darwin");
    expect(desktopAvailable({})).toBe(false);
    expect(DESKTOP_TOOLS.every((t) => t.enabled!({ settings: {} }) === false)).toBe(true);
});

// ---------------------------------------------------------------------------

/** A card as the window shows it: what it was shown, in order, and the person's presses. */
class FakeCard implements AccessCard {
    views: AccessView[] = [];
    closed = false;
    private presses: AccessAction[] = [];
    private waiting?: (a: AccessAction) => void;
    show(v: AccessView) {
        this.views.push(v);
    }
    next(): Promise<AccessAction> {
        const a = this.presses.shift();
        return a ? Promise.resolve(a) : new Promise((r) => (this.waiting = r));
    }
    close() {
        this.closed = true;
    }
    press(a: AccessAction) {
        const w = this.waiting;
        this.waiting = undefined;
        if (w) w(a);
        else this.presses.push(a);
    }
    get last() {
        return this.views.at(-1);
    }
}

describe("asking for macOS's grants with a card", () => {
    const fast = { everyMs: { accessibility: 5, screen: 5 }, freshEvery: 1000, limitMs: 2000 };
    let opened: string[];
    let revealed: string[];
    let card: FakeCard | undefined;
    let cards: number;
    beforeEach(() => {
        opened = [];
        revealed = [];
        card = undefined;
        cards = 0;
        setDesktopAccess({ open: async (g) => (opened.push(g), true), reveal: async (p) => (revealed.push(p), true), timing: fast });
    });
    const ctxCard = (s: InstanceType<typeof DesktopSession>, signal = new AbortController().signal) => ({ ...ctxWith(s, signal), ui: { accessCard: () => (cards++, (card = new FakeCard())) } });
    const until = async (ok: () => boolean) => {
        for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
        expect(ok()).toBe(true);
    };
    const checks = () => helper.calls.filter((c) => c.op === "status" && c.ask === undefined && c.dialog === undefined).length;

    test("macOS's own dialog is up: the card says to use it, and System Settings isn't opened over it", async () => {
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        helper.accessibility = false;
        helper.dialog = true;
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        await until(() => Boolean(card?.views.length));
        // macOS is asked at once (that's what lists the helper), and its dialog opens the page itself.
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(1);
        expect(card!.last).toEqual({ grant: "accessibility", title: "Let Cavvy control apps on this Mac?", step: "dialog", name: "Cavvy Desktop Control" });
        await until(() => checks() > 2);
        expect(opened).toEqual([]);
        expect(card!.last?.step).toBe("dialog");
        // The dialog went (answered, or dismissed): the card stops pointing at it, and opens nothing by itself.
        helper.dialog = false;
        await until(() => card!.last?.step === "waiting");
        expect(opened).toEqual([]);
        // Dismissed: Open Settings is there for that.
        card!.press("open");
        await until(() => opened.length === 1);
        expect(opened).toEqual(["accessibility"]);
        expect(card!.last).toEqual({ grant: "accessibility", title: ACCESS_TITLES.accessibility, step: "waiting", name: "Cavvy Desktop Control" });
        // The helper isn't in the list: Show in Finder gives the person something to drag there.
        card!.press("reveal");
        await until(() => card!.last?.revealed === true);
        expect(revealed).toEqual([join(paths.home(), "desktop", "Cavvy Desktop Control.app")]);
        expect(card!.closed).toBe(false);
        // macOS isn't asked again by the buttons.
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(1);
        helper.accessibility = true;
        const r = await snap;
        expect(r.isError).toBeUndefined();
        expect(r.content).toContain('button "Bold"');
        expect(card!.closed).toBe(true);
        // Once it's closed, nothing more is checked.
        const after = checks();
        await Bun.sleep(30);
        expect(checks()).toBe(after);
        expect(cards).toBe(1);
    });

    test("no dialog (macOS shows it once): the page is opened, the card notices the switch by itself, and the action carries on", async () => {
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        helper.accessibility = false;
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        await until(() => Boolean(card?.views.length));
        expect(card!.last).toEqual({ grant: "accessibility", title: ACCESS_TITLES.accessibility, step: "waiting", name: "Cavvy Desktop Control" });
        expect(opened).toEqual(["accessibility"]);
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(1);
        const before = checks();
        await until(() => checks() > before + 2);
        expect(card!.closed).toBe(false);
        helper.accessibility = true;
        expect((await snap).isError).toBeUndefined();
        expect(card!.closed).toBe(true);
        expect(cards).toBe(1);
    });

    test("when the link can't open the page, the card names it", async () => {
        setDesktopAccess({ open: async () => false, timing: fast });
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        helper.accessibility = false;
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        await until(() => card?.last?.step === "waiting");
        expect(card!.last?.page).toBe("System Settings → Privacy & Security → Accessibility (on newer macOS, Device Control and Data Access)");
        helper.accessibility = true;
        expect((await snap).isError).toBeUndefined();
    });

    test("asked at request_access, while the person is there: control first, then pictures; the result says the app is ready", async () => {
        helper.accessibility = false;
        helper.screen = false;
        const fresh: FakeHelper[] = [];
        let screenOn = false;
        setDesktopHelperStarter(async () => {
            started++;
            if (started === 1) return helper;
            const h = new FakeHelper();
            h.screen = screenOn;
            h.ready = Promise.resolve({ accessibility: true, screen: screenOn });
            fresh.push(h);
            return h;
        });
        const s = session();
        const asked = DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxCard(s));
        await until(() => card?.last?.grant === "accessibility");
        helper.accessibility = true;
        await until(() => cards === 2 && card?.last?.grant === "screen");
        expect(card!.last).toMatchObject({ title: "Let Cavvy take screenshots of apps?", step: "waiting" });
        screenOn = true;
        expect((await asked).content).toBe("You can use TextEdit until this session ends.");
        expect(cards).toBe(2);
    });

    test("pictures can be left: the app is given, and the result says to read it instead", async () => {
        helper.screen = false;
        setDesktopHelperStarter(async () => {
            started++;
            if (started === 1) return helper;
            const h = new FakeHelper();
            h.screen = false;
            h.ready = Promise.resolve({ accessibility: true, screen: false });
            return h;
        });
        const s = session();
        const asked = DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxCard(s));
        await until(() => card?.last?.grant === "screen");
        card!.press("close");
        expect(await asked).toMatchObject({ content: "You can use TextEdit until this session ends. Screenshots aren't available (Screen Recording is off): read apps with DesktopSnapshot." });
        expect(s.approved().map((a) => a.name)).toEqual(["TextEdit"]);
        // Stopping the turn at that card stops the call.
        const stop = new AbortController();
        const again = DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxCard(s, stop.signal));
        await until(() => cards === 2 && card?.last?.grant === "screen");
        stop.abort();
        expect(await again).toMatchObject({ isError: true, content: "Interrupted by user" });
    });

    test("closed, or the turn stopped, the card goes and the agent is told", async () => {
        helper.accessibility = false;
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        await until(() => card?.last?.step === "waiting");
        card!.press("close");
        expect(await snap).toMatchObject({ isError: true, content: "The user closed the request without turning on Cavvy Desktop Control (System Settings → Privacy & Security → Accessibility (on newer macOS, Device Control and Data Access)). Say it's needed and stop there: try again only when they ask." });
        expect(card!.closed).toBe(true);
        const after = checks();
        await Bun.sleep(30);
        expect(checks()).toBe(after);
        // Stopped: the turn's signal closes it.
        const stop = new AbortController();
        const again = DesktopSnapshotTool.run({}, ctxCard(s, stop.signal));
        await until(() => cards === 2 && card?.last?.step === "waiting");
        stop.abort();
        card!.press("close");
        expect(await again).toMatchObject({ isError: true, content: "Interrupted by user" });
        expect(card!.closed).toBe(true);
    });

    test("left waiting, the card stops checking after its time and says what to turn on", async () => {
        setDesktopAccess({ open: async () => true, timing: { ...fast, limitMs: 60 } });
        helper.accessibility = false;
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        const r = await snap;
        expect(r).toMatchObject({ isError: true });
        expect(r.content).toEndWith(ACCESSIBILITY_LINE);
        expect(card!.closed).toBe(true);
    });

    test("Accessibility the running helper doesn't see: a helper started every few checks does, and the call runs on a new one", async () => {
        setDesktopAccess({ open: async () => true, timing: { ...fast, freshEvery: 2 } });
        const fresh: FakeHelper[] = [];
        setDesktopHelperStarter(async () => {
            started++;
            if (started === 1) return helper;
            const h = new FakeHelper();
            fresh.push(h);
            return h;
        });
        const s = session();
        await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
        helper.accessibility = false;
        const snap = DesktopSnapshotTool.run({}, ctxCard(s));
        const r = await snap;
        expect(r.isError).toBeUndefined();
        // Checked with a new helper on the second check, then the snapshot ran on the next one started.
        expect(fresh.length).toBe(2);
        expect(fresh[0]!.running).toBe(false);
        expect(fresh[1]!.sent("look").length).toBeGreaterThan(0);
        expect(helper.running).toBe(false);
    });

    test("Screen Recording, which only a new process sees: checked with a helper started for it, then the call runs on a new one", async () => {
        const fresh: FakeHelper[] = [];
        setDesktopHelperStarter(async () => {
            started++;
            if (started === 1) return helper;
            const h = new FakeHelper();
            h.ready = Promise.resolve({ accessibility: true, screen: false });
            fresh.push(h);
            return h;
        });
        const s = await (async () => {
            const x = session();
            await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(x));
            return x;
        })();
        helper.screen = false;
        const shot = DesktopScreenshotTool.run({}, ctxCard(s));
        await until(() => Boolean(card?.views.length));
        expect(card!.last).toMatchObject({ grant: "screen", title: "Let Cavvy take screenshots of apps?", step: "waiting" });
        expect(opened).toEqual(["screen"]);
        expect(helper.calls.filter((c) => c.op === "status" && c.ask === "screen")).toHaveLength(1);
        // Each check starts a helper and stops it.
        await until(() => fresh.length >= 2);
        expect(fresh.slice(0, -1).every((h) => !h.running)).toBe(true);
        // Turned on: a new process sees it, the running helper never does.
        const probes = fresh.length;
        setDesktopHelperStarter(async () => {
            started++;
            const h = new FakeHelper();
            h.ready = Promise.resolve({ accessibility: true, screen: true });
            fresh.push(h);
            return h;
        });
        const r = await shot;
        expect(r.isError).toBeUndefined();
        expect(r.content).toStartWith("Screenshot of TextEdit");
        // The screenshot was taken by a helper started after the grant; the old one is stopped.
        expect(fresh.length).toBeGreaterThan(probes);
        expect(helper.running).toBe(false);
        expect(fresh.at(-1)!.sent("screenshot")).toHaveLength(1);
    });
});

test("a window's card: presses wait to be asked for, it shows and goes once, and the turn stopping closes it", async () => {
    const shown: [string, boolean][] = [];
    let hidden = 0;
    const stop = new AbortController();
    const { card, press } = windowCard({ show: (v, first) => shown.push([v.step, first]), hide: () => hidden++ }, stop.signal);
    const view = { grant: "accessibility" as const, title: ACCESS_TITLES.accessibility, step: "dialog" as const, name: "Cavvy Desktop Control" };
    card.show(view);
    press("open");
    expect(await card.next()).toBe("open");
    card.show({ ...view, step: "waiting" });
    expect(shown).toEqual([["dialog", true], ["waiting", false]]);
    const next = card.next();
    stop.abort();
    expect(await next).toBe("close");
    card.close();
    card.close();
    expect(hidden).toBe(1);
    // Over: nothing more is shown, and it's closed to whoever asks.
    card.show(view);
    expect(shown).toHaveLength(2);
    expect(await card.next()).toBe("close");
});

describe("Reset access, for a switch macOS no longer counts", () => {
    test("tccutil is only ever told the helper's own bundle id, and the grant's service", async () => {
        expect(resetCommand("accessibility", "dev.cavvy.desktop.control")).toEqual(["/usr/bin/tccutil", "reset", "Accessibility", "dev.cavvy.desktop.control"]);
        expect(resetCommand("screen", "dev.cavvy.desktop.control")).toEqual(["/usr/bin/tccutil", "reset", "ScreenCapture", "dev.cavvy.desktop.control"]);
        // Never without an id (every app's grant), nor for another app, nor one that only starts the same.
        for (const id of ["", "com.apple.Terminal", "dev.cavvy.desktop", "dev.cavvy.desktop.control.other", "dev.cavvy.desktop.control ", " dev.cavvy.desktop.control", "All"]) {
            expect(() => resetCommand("accessibility", id)).toThrow("Not done: access is reset only for");
            await expect(resetGrant("accessibility", id)).rejects.toThrow("Not done");
        }
        // Not run in tests: refused, and counted (test/preload.ts would fail this test, so it's taken back here).
        await expect(resetGrant("accessibility", "dev.cavvy.desktop.control")).rejects.toMatchObject({ code: "test" });
        const { REAL_HELPER_REFUSED } = await import("../src/desktop/helper");
        const g = globalThis as Record<symbol, number>;
        expect(g[REAL_HELPER_REFUSED]).toBe(1);
        g[REAL_HELPER_REFUSED] = 0;
    });

    test("a switch macOS no longer counts is taken out before asking, without the person; the action carries on", async () => {
        const record = join(paths.home(), "desktop", "build.json");
        mkdirSync(dirname(record), { recursive: true });
        const resets: [string, string][] = [];
        let fail: string | undefined = "tccutil: No such bundle identifier";
        const opened: string[] = [];
        setDesktopAccess({ open: async (g) => (opened.push(g), true), reset: async (g, id) => (resets.push([g, id]), fail), timing: { everyMs: { accessibility: 5, screen: 5 }, freshEvery: 1000, limitMs: 80 } });
        let card: FakeCard | undefined;
        const ctx = (s: InstanceType<typeof DesktopSession>) => ({ ...ctxWith(s), ui: { accessCard: () => (card = new FakeCard()) } });
        const until = async (ok: () => boolean) => {
            for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5);
            expect(ok()).toBe(true);
        };
        try {
            writeFileSync(record, JSON.stringify({ hash: "new", trusted: "old" }));
            const s = session();
            await DesktopControlTool.run({ action: "request_access", app: "TextEdit" }, ctxWith(s));
            helper.accessibility = false;
            // It couldn't be taken out: the person is asked all the same, and told how to do it by hand if that doesn't work.
            const failed = await DesktopSnapshotTool.run({}, ctx(s));
            expect(resets).toEqual([["accessibility", "dev.cavvy.desktop.control"]]);
            expect(card!.views.map((v) => v.step)).toEqual(["waiting"]);
            expect(failed.content).toEndWith(staleLine("accessibility"));
            expect(JSON.parse(readFileSync(record, "utf8")).trusted).toBe("old");
            // Taken out: asked as the first time, with nothing for the person to do but the switch.
            fail = undefined;
            const snap = DesktopSnapshotTool.run({}, ctx(s));
            await until(() => resets.length === 2 && card?.last?.step === "waiting");
            expect(card!.last).toEqual({ grant: "accessibility", title: ACCESS_TITLES.accessibility, step: "waiting", name: "Cavvy Desktop Control" });
            expect(JSON.parse(readFileSync(record, "utf8")).trusted).toBeUndefined();
            expect(helper.calls.filter((c) => c.op === "status" && c.ask === "accessibility")).toHaveLength(2);
            helper.accessibility = true;
            expect((await snap).isError).toBeUndefined();
        } finally {
            rmSync(record, { force: true });
        }
    });
});
