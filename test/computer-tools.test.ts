// The computer tools (src/tools/computer-tools.ts) with a pretend helper in place of the Mac's: what they accept, how
// the permission rules treat them, what a session does with the helper's answers, the outline, the names the agent
// CLIs call them by, and the setting.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { PermissionMode } from "../src/permissions/modes";
import type { Settings } from "../src/config/settings";

isolate();
const { COMPUTER_TOOLS, ComputerActTool, ComputerSnapshotTool, computerAvailable, computerServerTools, menuPath, nativeComputerCall, parseKey, servedComputerName, servedComputerTool, systemShortcut } = await import("../src/tools/computer-tools");
const { appOf, isPrivateApp, isTerminal, neverUsed, rememberApp } = await import("../src/computer/apps");
const { computerAccess, helperPlist, stopHelper, HELPER_ID, LOCAL_HELPER_ID } = await import("../src/computer/helper");
const { OUTLINE_MAX, outlineText } = await import("../src/computer/outline");
const { PermissionChecker } = await import("../src/permissions/checker");
const { computerUseEnabled, loadSettings } = await import("../src/config/settings");
const { keepAwake } = await import("../src/agent/keep-awake");
const { paths } = await import("../src/config/paths");

const W = realpathSync(tempDir());
const LOG = join(W, "log");
const PLAN = join(W, "plan.json");
const HELPER = join(W, "Helper.app");

// The pretend helper: answers from plan.json (read anew for each command) and logs what it was asked.
mkdirSync(join(HELPER, "Contents", "MacOS"), { recursive: true });
const program = join(HELPER, "Contents", "MacOS", "cavvy-computer-use");
writeFileSync(
    program,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from "fs";
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
say({ event: "ready" });
let rest = "";
for await (const d of process.stdin) {
    const lines = (rest + d).split("\\n");
    rest = lines.pop();
    for (const l of lines) {
        const c = JSON.parse(l);
        // Read before it's logged: a test that sees the command in the log can change the plan.
        const plan = JSON.parse(readFileSync(${JSON.stringify(PLAN)}, "utf8"));
        appendFileSync(${JSON.stringify(LOG)}, l + "\\n");
        if (c.id === undefined) continue;
        const r = c.cmd === "find" ? plan.apps[c.app.toLowerCase()] ?? { error: "NO_APP" } : plan[c.cmd] ?? {};
        if (r !== "hang") say({ id: c.id, ...r });
    }
}
`,
);
chmodSync(program, 0o755);

const NOTES = { name: "Notes", bundleId: "com.apple.Notes", pid: 41 };
const NODES = [
    { ref: "e1", role: "AXButton", label: "Save", depth: 0 },
    { ref: "e2", role: "AXTextField", label: "Title", value: "Shopping", depth: 0 },
    { ref: "e3", role: "AXTextField", sub: "AXSecureTextField", label: "Code", depth: 0 },
];
const LOOK = { window: 7, title: "Shopping", windows: [{ id: 7, title: "Shopping", minimized: false }, { id: 8, title: "Work", minimized: false }], menus: ["File", "Edit"], width: 2800, height: 1000, nodes: NODES };
const base = {
    apps: {
        notes: NOTES,
        "com.apple.notes": NOTES,
        terminal: { name: "Terminal", bundleId: "com.apple.Terminal", pid: 42 },
        "com.apple.terminal": { name: "Terminal", bundleId: "com.apple.Terminal", pid: 42 },
        passwords: { name: "Passwords", bundleId: "com.apple.Passwords", pid: 43 },
        cavvy: { name: "Cavvy", bundleId: "dev.cavvy.desktop", pid: 44 },
        chess: { name: "Chess", bundleId: "com.apple.Chess" },
        "com.apple.chess": { name: "Chess", bundleId: "com.apple.Chess" },
    },
    status: { control: true, screen: true },
    snapshot: LOOK,
    act: {},
    screenshot: { png: "AAAA", width: 1400, height: 500, scale: 0.5 },
};
// Swapped in whole: the helper may be reading it for a command sent just before (the last test's release).
const plan = (over: Record<string, unknown> = {}) => (writeFileSync(`${PLAN}.new`, JSON.stringify({ ...base, ...over })), renameSync(`${PLAN}.new`, PLAN));
const asked = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) as any[];
const acts = () => asked().filter((c) => c.cmd === "act");

let ctx: any;
const context = () => ({ state: { cwd: W, projectRoot: W }, settings: { computerUse: { enabled: true } }, signal: new AbortController().signal, ui: {} }) as any;
const kept = process.env.CAVVY_COMPUTER_HELPER;
beforeEach(() => {
    process.env.CAVVY_COMPUTER_HELPER = HELPER;
    rmSync(LOG, { force: true });
    plan();
    ctx = context();
});
afterEach(() => ctx.state.computer?.dispose());
afterAll(() => {
    stopHelper();
    if (kept === undefined) delete process.env.CAVVY_COMPUTER_HELPER;
    else process.env.CAVVY_COMPUTER_HELPER = kept;
});

/** As a turn runs it: what it's given is checked first, which also looks the app up. */
async function use(tool: typeof ComputerActTool | typeof ComputerSnapshotTool, input: any, c = ctx) {
    const wrong = await tool.validate!(input, c);
    return wrong ? { content: wrong, isError: true } : (tool as any).run(input, c);
}

describe("what the tools accept", () => {
    test("each action needs its own arguments", async () => {
        const wrong = (input: any) => ComputerActTool.validate!({ app: "Notes", ...input }, ctx);
        expect(await wrong({ action: "fly" })).toMatch(/Unknown action/);
        expect(await wrong({ action: "click" })).toMatch(/needs a ref/);
        expect(await wrong({ action: "click", x: 3 })).toMatch(/both x and y/);
        expect(await wrong({ action: "click", x: 3, y: 0 })).toBeUndefined();
        expect(await wrong({ action: "type", ref: "e2" })).toMatch(/needs text/);
        expect(await wrong({ action: "type", ref: "e2", clear: true })).toBeUndefined();
        expect(await wrong({ action: "press", key: "cmd+" })).toBeUndefined();
        expect(await wrong({ action: "press", key: "cmd" })).toMatch(/needs a key/);
        expect(await wrong({ action: "select", ref: "e2" })).toMatch(/option to choose/);
        expect(await wrong({ action: "menu", menu: " > " })).toMatch(/needs a path/);
        expect(await wrong({ action: "scroll" })).toMatch(/direction/);
        expect(await wrong({ action: "drag", ref: "e2", toX: 1 })).toMatch(/toX and toY/);
        expect(await wrong({ action: "open", file: "missing.txt" })).toMatch(/no file at missing\.txt/);
    });

    test("an app that isn't there, Cavvy itself and macOS's prompts are turned away before anyone is asked", async () => {
        expect(await ComputerSnapshotTool.validate!({ app: "Nope" }, ctx)).toBe('There\'s no app called "Nope" on this Mac.');
        expect(await ComputerSnapshotTool.validate!({ app: "Cavvy" }, ctx)).toMatch(/Cavvy's own window/);
        expect(neverUsed({ name: "x", bundleId: "com.apple.SecurityAgent" })).toMatch(/macOS's own prompts/);
        expect(neverUsed({ name: "x", bundleId: "dev.cavvy.computer-use.local" })).toBeDefined();
        expect(await ComputerSnapshotTool.validate!({}, ctx)).toBeUndefined();
    });

    test("password apps are turned away in every mode, by their id or their name; other apps aren't", async () => {
        expect(await ComputerSnapshotTool.validate!({ app: "Passwords" }, ctx)).toBe("Agents can't use password apps, Passwords included. Ask the user for what you need from it.");
        for (const [name, bundleId] of [["1Password", "com.1password.1password"], ["Schlüsselbund", "com.apple.keychainaccess"], ["Bitwarden", "org.example.fork"], ["My Passwords", "org.example.vault"]] as const) expect(neverUsed({ name, bundleId })).toMatch(/password apps/);
        for (const [name, bundleId] of [["Notes", "com.apple.Notes"], ["Enpassant Chess", "org.example.chess"], ["System Settings", "com.apple.systempreferences"], ["Terminal", "com.apple.Terminal"]] as const) expect(neverUsed({ name, bundleId })).toBeUndefined();
    });

    test("the Mac's own shortcuts are turned away, and an app's aren't", async () => {
        const mac = (key: string) => systemShortcut(parseKey(key)!);
        for (const key of ["cmd+shift+q", "Cmd+Ctrl+Q", "cmd+alt+shift+q", "cmd+option+Escape", "cmd+shift+4", "ctrl+F2", "ctrl+shift+f8", "cmd+#"]) expect(mac(key)).toBe(true);
        for (const key of ["cmd+q", "cmd+shift+s", "cmd+4", "Escape", "alt+Escape", "F2", "ctrl+q", "ctrl+f9"]) expect(mac(key)).toBe(false);
        expect(await ComputerActTool.validate!({ app: "Notes", action: "press", key: "cmd+shift+q" }, ctx)).toMatch(/the Mac's own shortcut/);
    });

    test("a name that's nearly an app's gets the ones it may mean", async () => {
        plan({ apps: { ...base.apps, "xcode device hub": { near: ["Xcode", "DeviceHub"] } } });
        expect(await ComputerActTool.validate!({ app: "xcode device hub", action: "open" }, ctx)).toBe('There\'s no app called "xcode device hub" on this Mac. There is: Xcode, DeviceHub.');
    });

    test("keys and menus", () => {
        expect(parseKey("cmd+shift+s")).toEqual({ key: "s", modifiers: ["cmd", "shift"] });
        expect(parseKey("Option + Return")).toEqual({ key: "Return", modifiers: ["alt"] });
        expect(parseKey("cmd++")).toEqual({ key: "=", modifiers: ["cmd", "shift"] });
        expect(parseKey("cmd+")).toEqual({ key: "=", modifiers: ["cmd", "shift"] });
        expect(parseKey("+")).toEqual({ key: "=", modifiers: ["shift"] });
        expect(parseKey("a+b")).toBeUndefined();
        expect(menuPath("File > Export As → PDF…")).toEqual(["File", "Export As", "PDF…"]);
    });
});

describe("permissions", () => {
    let settings: Settings = {};
    const checker = () => new PermissionChecker(() => settings, W);
    const app = (name: string, bundleId: string) => rememberApp(name, { name, bundleId });
    const act = (name: string) => ({ app: name, action: "click", ref: "e1" });
    beforeEach(() => {
        settings = {};
        app("Notes", "com.apple.Notes");
        app("Terminal", "com.apple.Terminal");
        app("System Settings", "com.apple.systempreferences");
    });
    const says = async (mode: PermissionMode, input: any, tool: any = ComputerActTool, c = checker()) => (await c.check(tool, input, mode, W)).behavior;

    test("reading and using an app asks, in auto mode and accept edits too; Bypass doesn't", async () => {
        for (const mode of ["default", "acceptEdits", "auto"] as const) {
            expect(await says(mode, act("Notes"))).toBe("ask");
            expect(await says(mode, { app: "Notes" }, ComputerSnapshotTool)).toBe("ask");
        }
        expect(await says("bypassPermissions", act("Notes"))).toBe("allow");
        expect((await checker().check(ComputerActTool, act("Notes"), "default", W) as any).suggestions).toEqual(["Computer(com.apple.Notes)"]);
    });

    test("plan mode reads what's allowed and uses nothing", async () => {
        expect(await says("plan", act("Notes"))).toBe("deny");
        expect(await says("plan", { app: "Notes" }, ComputerSnapshotTool)).toBe("ask");
        settings = { permissions: { allow: ["Computer(Notes)"] } };
        expect(await says("plan", act("Notes"))).toBe("deny");
        expect(await says("plan", { app: "Notes" }, ComputerSnapshotTool)).toBe("allow");
    });

    test("a file an app is opened with goes by the rules for reading it", async () => {
        settings = { permissions: { allow: ["Computer(Notes)"], deny: ["Read(secrets/**)"] } };
        const open = (file: string) => ({ app: "Notes", action: "open", file });
        expect(await says("default", open("secrets/a.txt"))).toBe("deny");
        expect(await says("bypassPermissions", open(join(W, "secrets", "a.txt")))).toBe("deny");
        expect(await says("default", open(paths.credentialsFile()))).toBe("deny");
        expect(await says("default", open("plans/a.txt"))).toBe("allow");
        // What Read would ask about is asked about, though the app is allowed; a rule for reading it allows it.
        expect(await says("default", open("/tmp/elsewhere/a.txt"))).toBe("ask");
        expect(await says("auto", open("/tmp/elsewhere/a.txt"))).toBe("allow");
        expect(await says("auto", open(".env"))).toBe("ask");
        expect(await says("bypassPermissions", open(".env"))).toBe("allow");
        settings = { permissions: { allow: ["Computer(Notes)", "Read(//tmp/elsewhere/**)"] } };
        expect(await says("default", open("/tmp/elsewhere/a.txt"))).toBe("allow");
    });

    test("what runs is the app the call was allowed for, whatever its name has come to mean", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const input = { app: "Notes", action: "click", ref: "e1" } as const;
        expect(await ComputerActTool.validate!(input, ctx)).toBeUndefined();
        app("Notes", "org.example.other");
        expect(appOf(input)?.bundleId).toBe("com.apple.Notes");
        await ComputerActTool.run(input, ctx);
        expect(acts()[0].pid).toBe(41);
        // Never checked (a hook's own input, say): it doesn't run.
        expect(await ComputerActTool.run({ ...input }, ctx)).toMatchObject({ isError: true });
        expect(acts().length).toBe(1);
    });

    test("the terminal or editor Cavvy runs in can't be used, whatever rule names it", async () => {
        plan({ apps: { ...base.apps, terminal: { ...base.apps.terminal, host: true } } });
        expect(await ComputerSnapshotTool.validate!({ app: "Terminal" }, ctx)).toBe("Agents can't use Terminal: Cavvy runs in it.");
    });

    test("turned off while a turn has the tools, they stop working", async () => {
        const input = { app: "Notes" };
        expect(await ComputerSnapshotTool.validate!(input, ctx)).toBeUndefined();
        ctx.settings = {};
        expect(await ComputerSnapshotTool.run(input, ctx)).toMatchObject({ isError: true, content: "The user has turned Computer use off." });
        expect(asked().some((c) => c.cmd === "snapshot")).toBe(false);
        expect(await ComputerSnapshotTool.validate!({ app: "Notes" }, ctx)).toBe("The user has turned Computer use off.");
    });

    test("the list of open apps isn't asked about, and an app nobody looked up is", async () => {
        expect(await says("default", {}, ComputerSnapshotTool)).toBe("allow");
        expect(await says("default", act("Never seen"))).toBe("ask");
        expect(await says("auto", act("Never seen"))).toBe("ask");
    });

    test("a rule is for one app, by its name or its id, reading and using", async () => {
        settings = { permissions: { allow: ["Computer(com.apple.Notes)"] } };
        expect(await says("default", act("Notes"))).toBe("allow");
        expect(await says("default", { app: "Notes" }, ComputerSnapshotTool)).toBe("allow");
        app("Mail", "com.apple.mail");
        expect(await says("default", act("Mail"))).toBe("ask");
        settings = { permissions: { deny: ["Computer(Notes)"] } };
        expect(await says("bypassPermissions", act("Notes"))).toBe("deny");
    });

    test("terminals are refused, and System Settings asks each time, unless a rule names them", async () => {
        settings = { permissions: { allow: ["Computer"] } };
        expect(await says("default", act("Notes"))).toBe("allow");
        expect(await says("default", act("Terminal"))).toBe("deny");
        const d: any = await checker().check(ComputerActTool, act("System Settings"), "default", W);
        expect(d.behavior).toBe("ask");
        expect(d.suggestions).toBeUndefined();
        settings = { permissions: { allow: ["Computer(Terminal)", "Computer(com.apple.systempreferences)"] } };
        expect(await says("default", act("Terminal"))).toBe("allow");
        expect(await says("default", act("System Settings"))).toBe("allow");
        settings = { permissions: { deny: ["Computer"] } };
        expect(await says("default", act("Terminal"))).toBe("deny");
        expect(isTerminal({ name: "iTerm", bundleId: "com.googlecode.iterm2" })).toBe(true);
        expect(isPrivateApp({ name: "System Settings", bundleId: "com.apple.systempreferences" })).toBe(true);
    });
});

describe("a session's work in an app", () => {
    test("a look gives the window as text, with its other windows and menus", async () => {
        const r = await use(ComputerSnapshotTool, { app: "Notes" });
        expect(r.content).toBe(
            ['Notes, window "Shopping"', 'Its other windows: "Work".', "Menus: File, Edit.", "", '- button "Save" [e1]', '- text field "Title" = "Shopping" [e2]', '- password field "Code" [e3]'].join("\n"),
        );
    });

    test("an action says what it did and only what changed", async () => {
        // Enough of them that what changed is shorter than the whole.
        const rows = Array.from({ length: 30 }, (_, i) => ({ ref: `e${i + 10}`, role: "AXStaticText", label: `Row ${i}`, depth: 0 }));
        plan({ snapshot: { ...LOOK, nodes: [...NODES, ...rows] } });
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, nodes: [...NODES, ...rows, { ref: "e4", role: "AXStaticText", label: "Saved", depth: 0 }] } });
        const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" });
        expect(r.content).toStartWith('Clicked button "Save" [e1]\n');
        expect(r.content).toContain('text "Saved" [e4]');
        expect(r.content).not.toContain('"Title"');
        expect(acts()[0]).toMatchObject({ action: "click", ref: "e1", pid: 41, window: 7 });
    });

    test("opening an app shows its window, and a tap that changed no outline says to look", async () => {
        plan({ open: { pid: 41 } });
        expect((await use(ComputerActTool, { app: "Notes", action: "open" })).content).toContain('- text field "Title"');
        await use(ComputerSnapshotTool, { app: "Notes", screenshot: true });
        expect((await use(ComputerActTool, { app: "Notes", action: "click", x: 10, y: 10 })).content).toContain("The outline hasn't changed. Take a screenshot");
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).content).toEndWith("The outline hasn't changed.");
    });

    test("an item is chosen in a pop-up menu in the same step it's opened", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const r = await use(ComputerActTool, { app: "Notes", action: "right_click", ref: "e1", menu: "Share > Mail" });
        expect(r.content).toStartWith('Chose Share > Mail in the menu of button "Save" [e1]\n');
        expect(acts()[0]).toMatchObject({ action: "right_click", ref: "e1", menu: ["Share", "Mail"] });
    });

    test("places are in the last screenshot's pixels, whatever the window has become since", async () => {
        await use(ComputerSnapshotTool, { app: "Notes", screenshot: true });
        expect(asked().find((c) => c.cmd === "screenshot")).toMatchObject({ window: 7, side: 1400, pixels: 1_150_000 });
        await use(ComputerActTool, { app: "Notes", action: "drag", x: 100, y: 50, toX: 10, toY: 0 });
        expect(acts()[0]).toMatchObject({ x: 200, y: 100, toX: 20, toY: 0 });
        plan({ screenshot: { png: "AAAA", width: 640, height: 1200, scale: 2 } });
        await use(ComputerSnapshotTool, { app: "Notes", screenshot: true });
        await use(ComputerSnapshotTool, { app: "Notes" });
        await use(ComputerActTool, { app: "Notes", action: "click", x: 100, y: 50 });
        expect(acts()[1]).toMatchObject({ x: 50, y: 25 });
        // Another window's screenshot says nothing about this one's.
        plan({ snapshot: { ...LOOK, window: 8, title: "Work" } });
        await use(ComputerSnapshotTool, { app: "Notes", window: "Work" });
        expect(await use(ComputerActTool, { app: "Notes", action: "click", x: 100, y: 50 })).toMatchObject({ isError: true, content: expect.stringMatching(/you have none of this window yet, so nothing was done/) });
        expect(acts()).toHaveLength(2);
    });

    test("a ref or a place from before it has looked (a resumed session's) does nothing, however often it's tried", async () => {
        for (const at of [{ ref: "e1" }, { ref: "e1" }, { x: 5, y: 5 }, { x: 5, y: 5 }]) expect(await use(ComputerActTool, { app: "Notes", action: "click", ...at })).toMatchObject({ isError: true, content: expect.stringMatching(/nothing was done\. Take a snapshot/) });
        expect(acts()).toEqual([]);
        // Nor one a refused action read for itself, in this window or another.
        for (const window of [undefined, "Work"]) {
            await use(ComputerActTool, { app: "Notes", action: "click", x: 5, y: 5, window });
            expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).isError).toBe(true);
        }
        // What it did without one shows it the window whole, not what changed in one it never saw.
        plan({ act: { error: "USER_BUSY" } });
        await use(ComputerActTool, { app: "Notes", action: "press", key: "Return" });
        plan();
        expect(await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).toMatchObject({ isError: true, content: expect.stringMatching(/nothing was done\. Take a snapshot/) });
        expect((await use(ComputerActTool, { app: "Notes", action: "press", key: "Return" })).content).toContain('- text field "Title"');
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).isError).toBeUndefined();
    });

    test("a screenshot is remembered for the window it's of, though another is read meanwhile", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const s = ctx.state.computer, app = { ...NOTES };
        const shot = s.screenshot(app, undefined, ctx.signal);
        plan({ snapshot: { ...LOOK, window: 8, title: "Work" } });
        await Promise.all([shot, use(ComputerSnapshotTool, { app: "Notes", window: "Work" })]);
        expect(await use(ComputerActTool, { app: "Notes", action: "click", x: 5, y: 5 })).toMatchObject({ isError: true, content: expect.stringMatching(/none of this window/) });
        plan();
        await use(ComputerActTool, { app: "Notes", action: "click", x: 5, y: 5, window: "Shopping" });
        expect(acts()[0]).toMatchObject({ window: 7, x: 10, y: 10 });
    });

    test("a password typed isn't said again, on the card or in the result", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const input = { app: "Notes", action: "type", ref: "e3", text: "hunter2" } as const;
        const card = await ComputerActTool.preview!(input, ctx);
        const r = await use(ComputerActTool, input);
        expect(JSON.stringify([card, r])).not.toContain("hunter2");
        expect(acts()[0].text).toBe("hunter2");
    });

    test("what the helper refuses is said so the model can go on", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        for (const [error, words] of [["STALE", /e1 isn't there any more: nothing was done/], ["USER_BUSY", /typing or clicking in Notes, so nothing was done/], ["NO_WINDOW", /no window open/]] as const) {
            plan({ act: { error } });
            const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" });
            expect(r.isError).toBe(true);
            expect(r.content).toMatch(words);
        }
    });

    test("a window the user has used since is said to be, once, and an action on it does nothing until it's read again", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        for (const [error, words] of [["USER_USED", /has used this window since you last looked, so nothing was done.*Take a new snapshot/], ["USER_STOPPED", /stopped partway/], ["CAVVY_PAGE", /Cavvy's own page/]] as const) {
            plan({ act: { error } });
            expect(await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).toMatchObject({ isError: true, content: expect.stringMatching(words) });
        }
        const told = "The user has used this window since you last looked.";
        plan({ snapshot: { ...LOOK, used: true } });
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).toContain(told);
        plan();
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).not.toContain(told);
        // While an action settled: read in between, and told with what changed.
        plan({ snapshot: { ...LOOK, used: true } });
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).content).toContain(told);
    });

    test("a window used while another is being opened is the one that's said to be", async () => {
        const told = "The user has used this window since you last looked.";
        writeFileSync(join(W, "b.txt"), "b");
        await use(ComputerSnapshotTool, { app: "Notes" });
        rmSync(LOG, { force: true });
        plan({ open: { pid: 41 }, snapshot: { ...LOOK, used: true } });
        const opening = use(ComputerActTool, { app: "Notes", action: "open", file: "b.txt" });
        while (!asked().some((c) => c.cmd === "snapshot")) await Bun.sleep(5);
        plan({ snapshot: { ...LOOK, window: 8, title: "Work", nodes: NODES.slice(1) } });
        const { content } = await opening;
        expect(content).toContain('window "Work"');
        expect(content).not.toContain(told);
        plan();
        expect((await use(ComputerSnapshotTool, { app: "Notes", window: "Shopping" })).content).toContain(told);
        // A wait looks more than once, and gives only its last look.
        rmSync(LOG, { force: true });
        plan({ snapshot: { ...LOOK, used: true } });
        const waiting = use(ComputerActTool, { app: "Notes", action: "wait", text: "Done" });
        while (!asked().some((c) => c.cmd === "snapshot")) await Bun.sleep(5);
        plan({ snapshot: { ...LOOK, nodes: [{ ref: "e9", role: "AXButton", label: "Done", depth: 0 }] } });
        expect((await waiting).content).toContain(told);
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).not.toContain(told);
    });

    test("naming the window doesn't hide that the user has used it, and another one is read first without saying it was seen", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        await use(ComputerActTool, { app: "Notes", action: "press", key: "Return", window: "Shopping" });
        const before = asked().slice(0, asked().findIndex((c) => c.cmd === "act"));
        expect(before.filter((c) => c.cmd === "snapshot").length).toBe(1);
        rmSync(LOG, { force: true });
        await use(ComputerActTool, { app: "Notes", action: "press", key: "Return", window: "Work" });
        expect(asked().find((c) => c.cmd === "snapshot")).toMatchObject({ window: 8, aim: true });
    });

    test("a window that's been closed isn't swapped for another", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { error: "That window is gone." }, act: { error: "That window is gone." } });
        for (const window of ["Shopping", "Work"]) {
            expect(await use(ComputerActTool, { app: "Notes", action: "press", key: "Return", window })).toMatchObject({ isError: true, content: expect.stringMatching(/has been closed, so nothing was done/) });
        }
    });

    test("once the helper has restarted, nothing is done before a new look", async () => {
        await use(ComputerSnapshotTool, { app: "Notes", screenshot: true });
        stopHelper();
        // Tried again it's no better: the new helper gives its refs from e1 on too.
        for (const at of [{ x: 5, y: 5 }, { ref: "e1" }, { ref: "e1" }]) expect(await use(ComputerActTool, { app: "Notes", action: "click", ...at })).toMatchObject({ isError: true, content: expect.stringMatching(/Take a new snapshot first/) });
        expect(acts()).toEqual([]);
        await use(ComputerSnapshotTool, { app: "Notes" });
        expect((await use(ComputerActTool, { app: "Notes", action: "click", x: 5, y: 5 })).isError).toBeUndefined();
    });

    test("looking for a missing permission leaves the helper agents are using alone", async () => {
        plan({ status: { control: true, screen: false } });
        await use(ComputerSnapshotTool, { app: "Notes" });
        expect(await computerAccess()).toEqual({ control: true, screen: false });
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).isError).toBeUndefined();
    });

    test("what was done is said to be, though its screenshot failed", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ screenshot: { error: "The window can't be captured." } });
        const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1", screenshot: true });
        expect(r.isError).toBeUndefined();
        expect(r.content).toStartWith("Clicked");
        expect(r.content).toEndWith("No screenshot: The window can't be captured.");
    });

    test("a wait without text ends once the window has changed and is still; with no change it's as long as it says", async () => {
        const wait = (timeoutMs: number) => use(ComputerActTool, { app: "Notes", action: "wait", timeoutMs, screenshot: true });
        const from = Date.now(), r = await wait(400);
        expect(Date.now() - from).toBeGreaterThanOrEqual(390);
        expect(r.isError).toBeUndefined();
        expect(r.content).toContain("Screenshot, 1400×500");
        expect((r as any).images).toHaveLength(1);
        setTimeout(() => plan({ snapshot: { ...LOOK, nodes: [...NODES, { ref: "e4", role: "AXStaticText", label: "Saved", depth: 0 }] } }), 200);
        const t = Date.now();
        expect((await wait(20_000)).content).toContain('text "Saved" [e4]');
        expect(Date.now() - t).toBeLessThan(5000);
    });

    test("a pause sent along with an action that has shown its change ends soon; one after an action that showed nothing doesn't", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, nodes: [...NODES, { ref: "e4", role: "AXStaticText", label: "Saved", depth: 0 }] } });
        await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" });
        const t = Date.now();
        const r = await use(ComputerActTool, { app: "Notes", action: "wait", timeoutMs: 20_000 });
        expect(Date.now() - t).toBeLessThan(6000);
        expect(r.content).toStartWith("Waited: the window was done, so not the whole time.");
        const from = Date.now();
        await use(ComputerActTool, { app: "Notes", action: "wait", timeoutMs: 1500 });
        expect(Date.now() - from).toBeGreaterThanOrEqual(1490);
    });

    test("calls sent at once run one after another", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const click = (ref: string) => use(ComputerActTool, { app: "Notes", action: "click", ref });
        await Promise.all([click("e1"), click("e2"), click("e1")]);
        const done = asked().filter((c) => c.cmd === "act" || c.cmd === "snapshot").map((c) => c.ref ?? "read");
        expect(done.filter((d) => d !== "read")).toEqual(["e1", "e2", "e1"]);
        // Each was read after before the next was done.
        expect(done.join(" ")).toMatch(/^read e1 read.* e2 read.* e1 read/);
    });

    test("a window the user used while another was read isn't acted in before the model is told", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const other = { ...LOOK, window: 8, title: "Work" };
        // Used while the action settled, and then another window is in front.
        plan({ snapshot: { ...LOOK, used: true, nodes: [...NODES, { ref: "e4", role: "AXBusyIndicator", depth: 0 }] } });
        setTimeout(() => plan({ snapshot: other }), 400);
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).content).toContain('window "Work"');
        plan();
        const n = acts().length;
        expect(await use(ComputerActTool, { app: "Notes", action: "press", key: "Return", window: "Shopping" })).toMatchObject({ isError: true, content: expect.stringMatching(/^The user has used this window/) });
        expect(acts()).toHaveLength(n);
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).toContain("The user has used this window");
        expect((await use(ComputerActTool, { app: "Notes", action: "press", key: "Return" })).isError).toBeUndefined();
    });

    test("turned off while a call waited for its turn, it isn't done", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        let on = true;
        const c = { ...ctx, settingsNow: () => ({ computerUse: { enabled: on } }) };
        setTimeout(() => (on = false), 50);
        const [, b] = await Promise.all([use(ComputerActTool, { app: "Notes", action: "wait", timeoutMs: 400 }, c), use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" }, c)]);
        expect(b).toMatchObject({ isError: true, content: "The user has turned Computer use off." });
        expect(acts()).toEqual([]);
    });

    test("a password field read as part of the window keeps its text out of cards and results, also once it's out of view", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { nodes: [{ ref: "e40", role: "AXGroup", label: "Form", depth: 0 }, { ref: "e41", role: "AXTextField", sub: "AXSecureTextField", label: "Code", depth: 1, secure: true }], cut: false } });
        await use(ComputerSnapshotTool, { app: "Notes", ref: "e1" });
        plan();
        await use(ComputerSnapshotTool, { app: "Notes" });
        const input = { app: "Notes", action: "type" as const, ref: "e41", text: "hunter2" };
        expect(JSON.stringify(await ComputerActTool.preview!(input, ctx))).not.toContain("hunter2");
        const r = await use(ComputerActTool, input);
        expect(r.content).toStartWith('Typed "•••" into password field "Code"');
        expect(r.content).not.toContain("hunter2");
        // Nor for a field that isn't known any more, as after the helper has started anew.
        expect(JSON.stringify(await ComputerActTool.preview!({ ...input, ref: "e99" }, ctx))).not.toContain("hunter2");
        plan({ snapshot: { text: "", length: 0, role: "AXTextField", label: "Code", secure: true, filled: true } });
        expect((await use(ComputerSnapshotTool, { app: "Notes", ref: "e41" })).content).toBe(`password field "Code" (filled in; what's in it isn't shown)`);
    });

    test("a wait goes by what the window says, not by what's said of it, and by the window it names", async () => {
        plan({ snapshot: { ...LOOK, nodes: [...NODES, { ref: "e6", role: "AXTextField", sub: "AXSecureTextField", label: "Pin", depth: 0, secure: true, unsure: true }] } });
        expect((await use(ComputerActTool, { app: "Notes", action: "wait", text: "saved", timeoutMs: 0 })).isError).toBe(true);
        plan();
        await use(ComputerSnapshotTool, { app: "Notes" });
        // Another window's looking different isn't a change in it.
        plan({ snapshot: { ...LOOK, window: 8, title: "Work", nodes: [{ ref: "e70", role: "AXStaticText", label: "Plans", depth: 0 }] } });
        const t = Date.now();
        await use(ComputerActTool, { app: "Notes", action: "wait", window: "Work", timeoutMs: 700 });
        expect(Date.now() - t).toBeGreaterThanOrEqual(690);
        // Gone meanwhile: said so, and not looked for in the one that's left.
        setTimeout(() => plan({ snapshot: { error: "That window is gone." } }), 150);
        expect(await use(ComputerActTool, { app: "Notes", action: "wait", window: "Work", text: "Saved", timeoutMs: 5000 })).toMatchObject({ isError: true, content: expect.stringMatching(/has been closed/) });
    });

    test("menu on a page's own menu button clicks the button, and the item in what opens", async () => {
        const more = { ref: "e5", role: "AXPopUpButton", label: "More", depth: 0, opens: true }, menu = [{ ref: "e6", role: "AXMenu", label: "Pay", depth: 0 }, { ref: "e7", role: "AXMenuItem", label: "Pay now", depth: 1 }];
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more] } });
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more, ...menu] } });
        // A heading of the same name isn't chosen.
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more, menu[0], { ref: "e9", role: "AXHeading", label: "Pay now", depth: 1 }, menu[1]] } });
        const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e5", menu: "pay now" });
        expect(r.content).toStartWith('Chose pay now in the menu of menu button "More" [e5]');
        expect(acts().map((c) => [c.ref, c.menu])).toEqual([["e5", undefined], ["e7", undefined]]);
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more] } });
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more, ...menu] } });
        // Something else of that name that came at the same time isn't chosen.
        plan({ snapshot: { ...LOOK, nodes: [...NODES, more, ...menu, { ref: "e1", role: "AXGroup", label: "Panel", depth: 0 }, { ref: "e8", role: "AXButton", label: "Delete", depth: 1 }] } });
        const no = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e5", menu: "Delete" });
        expect(acts().at(-1).ref).toBe("e5");
        expect(no.content).toStartWith('Clicked menu button "More" [e5]\nNothing called "Delete" opened, so nothing was chosen');
        expect(no.content).toContain('menu item "Pay now" [e7]');
    });

    test("in a list a page opens, a button is chosen before text of its name, and a menu in it opens", async () => {
        const more = { ref: "e5", role: "AXPopUpButton", label: "More", depth: 0, opens: true };
        const list = [{ ref: "e6", role: "AXList", label: "", depth: 0 }, { ref: "e7", role: "AXStaticText", label: "Archive", depth: 1 }, { ref: "e8", role: "AXButton", label: "Archive", depth: 1 }, { ref: "e9", role: "AXPopUpButton", label: "Export", depth: 1, opens: true }];
        for (const [menu, ref] of [["Archive", "e8"], ["Export", "e9"]] as const) {
            plan({ snapshot: { ...LOOK, nodes: [...NODES, more] } });
            await use(ComputerSnapshotTool, { app: "Notes" });
            plan({ snapshot: { ...LOOK, nodes: [...NODES, more, ...list] } });
            await use(ComputerActTool, { app: "Notes", action: "click", ref: "e5", menu });
            expect(acts().at(-1).ref).toBe(ref);
        }
    });

    test("an empty ref is none: what's typed is shown on the card", async () => {
        const preview = await ComputerActTool.preview!({ app: "Notes", action: "type", ref: "", text: "I accept", submit: true }, ctx);
        expect(preview.summary).toContain("I accept");
        expect(await ComputerActTool.validate!({ app: "Notes", action: "click", ref: "" }, ctx)).toBe("click needs a ref, or both x and y");
    });

    test("a menu that was closed only after its action was answered is told of with the read after it", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, shut: true } });
        const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" });
        expect(r.content).toContain("A menu opened and was closed again.");
        plan();
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).not.toContain("A menu opened");
    });

    test("a wait looks for the text in the window alone, and ends with the turn", async () => {
        expect((await use(ComputerActTool, { app: "Notes", action: "wait", text: "Work", timeoutMs: 0 })).isError).toBe(true);
        expect((await use(ComputerActTool, { app: "Notes", action: "wait", text: "shopping", timeoutMs: 0 })).isError).toBeUndefined();
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 150);
        const t = Date.now();
        expect(await use(ComputerActTool, { app: "Notes", action: "wait", timeoutMs: 20_000 }, { ...ctx, signal: stop.signal })).toMatchObject({ isError: true });
        expect(Date.now() - t).toBeLessThan(3000);
    });

    test("a wait gives only what changed since the last look", async () => {
        const rows = Array.from({ length: 30 }, (_, i) => ({ ref: `e${i + 10}`, role: "AXStaticText", label: `Row ${i}`, depth: 0 }));
        plan({ snapshot: { ...LOOK, nodes: [...NODES, ...rows] } });
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { ...LOOK, nodes: [...NODES, ...rows, { ref: "e4", role: "AXStaticText", label: "Saved", depth: 0 }] } });
        const r = await use(ComputerActTool, { app: "Notes", action: "wait", text: "saved", timeoutMs: 1000 });
        expect(r.content).toStartWith('Waited for "saved"\n');
        expect(r.content).toContain('text "Saved" [e4]');
        expect(r.content).not.toContain("Row 3");
        // A ref in what it left out is still good.
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e10" })).isError).toBeUndefined();
    });

    test("text that's there but scrolled out of view ends a wait, which says where it is", async () => {
        const table = { ref: "e9", role: "AXTable", label: "Bills", depth: 0 };
        plan({ snapshot: { ...LOOK, nodes: [...NODES, table], hidden: 4, off: [{ ref: "e9", sides: ["right"] }, { ref: "", sides: ["down"] }], found: { in: "e9", side: "right", text: "Unpaid" } } });
        const t = Date.now();
        const r = await use(ComputerActTool, { app: "Notes", action: "wait", text: "Unpaid", timeoutMs: 8000 });
        expect(Date.now() - t).toBeLessThan(4000);
        expect(r.isError).toBeUndefined();
        expect(r.content).toStartWith(`Waited for "Unpaid": it's there, scrolled out of view, further right in table "Bills" [e9].`);
        expect(r.content).toEndWith(`(More is scrolled out of view: the window down; table "Bills" [e9] right. A part's ref gives all of it.)`);
        expect(asked().filter((c) => c.cmd === "snapshot" && c.find === "Unpaid").length).toBeGreaterThan(0);
    });

    test("a part read by its ref is given whole, and what's in it can be acted on", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ snapshot: { nodes: [{ ref: "e9", role: "AXTable", label: "Bills", depth: 0 }, { ref: "e50", role: "AXButton", label: "Pay", depth: 1 }], cut: false } });
        expect((await use(ComputerSnapshotTool, { app: "Notes", ref: "e1" })).content).toBe('- table "Bills" [e9]\n  - button "Pay" [e50]');
        plan();
        const r = await use(ComputerActTool, { app: "Notes", action: "click", ref: "e50" });
        expect(r.content).toStartWith('Clicked button "Pay" [e50]');
        plan({ snapshot: { text: "All of it", length: 9, role: "AXTextArea", label: "Body" } });
        expect((await use(ComputerSnapshotTool, { app: "Notes", ref: "e2" })).content).toBe('text area "Body":\nAll of it');
    });

    test("a window covered whole by another of its app says its page may be missing", async () => {
        plan({ snapshot: { ...LOOK, under: true } });
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).toContain("covers it whole");
    });

    test("using an app keeps the screen on, and being turned away doesn't", async () => {
        const kept = spyOn(keepAwake, "screen");
        await use(ComputerSnapshotTool, { app: "Passwords" });
        expect(kept).not.toHaveBeenCalled();
        await use(ComputerSnapshotTool, { app: "Notes" });
        expect(kept).toHaveBeenCalled();
        kept.mockRestore();
    });

    test("a locked screen is said to be, whatever was asked", async () => {
        plan({ snapshot: { error: "LOCKED" }, open: { error: "LOCKED" } });
        for (const r of [await use(ComputerSnapshotTool, { app: "Notes" }), await use(ComputerActTool, { app: "Notes", action: "open" }), await use(ComputerActTool, { app: "Notes", action: "press", key: "Return" })]) {
            expect(r.isError).toBe(true);
            expect(r.content).toMatch(/screen is locked.*until the user unlocks it/);
        }
    });

    test("an app that isn't open is said to be, and nothing is done", async () => {
        const r = await use(ComputerActTool, { app: "Chess", action: "press", key: "Return" });
        expect(r).toMatchObject({ isError: true, content: "Chess isn't open. Open it with action open." });
        expect(acts()).toEqual([]);
    });

    test("without macOS's permission it asks the user, and says where the switch is when they won't", async () => {
        plan({ snapshot: { error: "NO_CONTROL" }, status: { control: false, screen: false } });
        const cards: string[] = [];
        ctx.ui.confirm = async (o: any) => (cards.push(o.title), "no");
        const r = await use(ComputerSnapshotTool, { app: "Notes" });
        expect(cards).toEqual(["Let Cavvy use apps on your Mac"]);
        expect(r.isError).toBe(true);
        expect(r.content).toContain("System Settings > Privacy & Security");
        // Nobody to ask (a script): the same words, and no wait.
        ctx.ui.confirm = undefined;
        expect((await use(ComputerSnapshotTool, { app: "Notes" })).content).toBe(r.content);
    });

    test("two sessions don't work in one app at once; the end of one's turn frees it, and it goes on where it was", async () => {
        const other = context();
        await use(ComputerSnapshotTool, { app: "Notes" });
        expect((await use(ComputerSnapshotTool, { app: "Notes" }, other)).content).toMatch(/Another session is using Notes/);
        ctx.state.computer.letGo();
        expect((await use(ComputerSnapshotTool, { app: "Notes" }, other)).isError).toBeUndefined();
        // The window it was in is no longer shown as used.
        plan({ open: { pid: 41 } });
        expect((await use(ComputerActTool, { app: "Notes", action: "open", window: "Work" }, context())).content).toMatch(/Another session is using Notes/);
        expect(asked().some((c) => c.cmd === "open")).toBe(false);
        expect(asked().filter((c) => c.cmd === "rest").map((c) => c.session)).toEqual([asked().find((c) => c.cmd === "snapshot").session]);
        other.state.computer.dispose();
        // Its refs are still good.
        expect((await use(ComputerActTool, { app: "Notes", action: "click", ref: "e1" })).content).toStartWith('Clicked button "Save" [e1]');
    });

    test("a sub-agent uses the session's apps without moving it from where it is, and frees what it used when it ends", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        const child = context();
        child.state.computer = ctx.state.computer.fork();
        plan({ snapshot: { ...LOOK, window: 8, title: "Work" } });
        expect((await use(ComputerSnapshotTool, { app: "Notes", window: "Work" }, child)).isError).toBeUndefined();
        plan();
        await use(ComputerActTool, { app: "Notes", action: "press", key: "Return" });
        expect(acts()[0].window).toBe(7);
        // Not every command: the last test's session may still be letting go.
        expect(new Set(asked().filter((c) => c.cmd === "snapshot" || c.cmd === "act").map((c) => c.session)).size).toBe(2);
        // The app stays the session's while either uses it: a child that ends doesn't let another session in.
        const second = context();
        second.state.computer = ctx.state.computer.fork();
        await use(ComputerSnapshotTool, { app: "Notes" }, second);
        second.state.computer.dispose();
        expect((await use(ComputerSnapshotTool, { app: "Notes" }, context())).isError).toBe(true);
        // It goes on after the turn that started it: the app is its own until it ends.
        ctx.state.computer.letGo();
        await use(ComputerSnapshotTool, { app: "Notes" }, child);
        const other = context();
        expect((await use(ComputerSnapshotTool, { app: "Notes" }, other)).isError).toBe(true);
        child.state.computer.dispose();
        expect((await use(ComputerSnapshotTool, { app: "Notes" }, other)).isError).toBeUndefined();
        other.state.computer.dispose();
    });

    test("opening an app brings back the window named, or the one it was in, but not with a file", async () => {
        plan({ open: { pid: 41 } });
        writeFileSync(join(W, "a.txt"), "a");
        await use(ComputerSnapshotTool, { app: "Notes" });
        const opened = async (more: any) => (rmSync(LOG, { force: true }), await use(ComputerActTool, { app: "Notes", action: "open", ...more }), asked().find((c) => c.cmd === "open"));
        expect(await opened({})).toMatchObject({ window: 7 });
        expect(await opened({ window: "Work" })).toMatchObject({ title: "Work" });
        const file = await opened({ file: "a.txt" });
        expect([file.file, file.window]).toEqual([join(W, "a.txt"), undefined]);
    });

    test("Esc stops an action that's under way, and the helper is told", async () => {
        await use(ComputerSnapshotTool, { app: "Notes" });
        plan({ act: "hang" });
        const stop = new AbortController();
        ctx.signal = stop.signal;
        const running = use(ComputerActTool, { app: "Notes", action: "type", ref: "e2", text: "x".repeat(4000) });
        for (const until = Date.now() + 5000; !acts().length && Date.now() < until; ) await Bun.sleep(10);
        stop.abort();
        expect(await running).toMatchObject({ isError: true, content: "Interrupted by user" });
        for (const until = Date.now() + 5000; !asked().some((c) => c.cmd === "cancel") && Date.now() < until; ) await Bun.sleep(10);
        // That one alone: other sessions share the helper.
        expect(asked().find((c) => c.cmd === "cancel")!.of).toBe(acts()[0].id);
    });
});

describe("the outline", () => {
    test("says states, leaves out nameless and window buttons, and stops at its limit", () => {
        const { text } = outlineText([
            { ref: "e1", role: "AXCheckBox", label: "Bold", value: "1", depth: 0 },
            { ref: "e2", role: "AXPopUpButton", label: "Size", value: "Large", depth: 1, disabled: true },
            { ref: "e3", role: "AXButton", depth: 0 },
            { ref: "e4", role: "AXButton", sub: "AXMinimizeButton", depth: 0 },
            { ref: "e5", role: "AXButton", sub: "AXCloseButton", depth: 0 },
        ]);
        expect(text).toBe(['- checkbox "Bold" [e1] (on)', '  - dropdown "Size" = "Large" [e2] (disabled)', '- button "Close window" [e5]'].join("\n"));
        // A password is only said to be there, and a page's menu button isn't a dropdown to select in.
        expect(outlineText([{ ref: "e6", role: "AXTextField", sub: "AXSecureTextField", label: "Code", depth: 0, secure: true, filled: true }, { ref: "e7", role: "AXPopUpButton", label: "More", depth: 0, opens: true }]).text).toBe('- password field "Code" [e6] (filled in)\n- menu button "More" [e7]');
        expect(outlineText([{ ref: "e6", role: "AXTextField", sub: "AXSecureTextField", label: "Code", depth: 0, secure: true, unsure: true }]).text).toBe('- password field "Code" [e6] (looks empty: a password the browser saved shows once it\'s clicked)');
        const many = outlineText(Array.from({ length: 5000 }, (_, i) => ({ ref: `e${i}`, role: "AXStaticText", label: "a line of text", depth: 0 })));
        expect(many.text.length).toBeLessThanOrEqual(OUTLINE_MAX);
        expect(many.left).toBeGreaterThan(0);
    });
});

describe("served to the agent CLIs", () => {
    test("the names map both ways, and the descriptions use the served ones", () => {
        const served = computerServerTools(async () => ({ content: [] }) as any);
        expect(served.map((t) => t.name)).toEqual(["computer_snapshot", "computer_act"]);
        expect(served.map((t) => t.description).join()).not.toMatch(/Computer(Act|Snapshot)/);
        for (const t of COMPUTER_TOOLS) expect(nativeComputerCall(servedComputerName(t.name)!, {})!.name).toBe(t.name);
        expect(servedComputerName("Bash")).toBeUndefined();
        expect(nativeComputerCall("constructor", {})).toBeUndefined();
        expect(servedComputerTool("cavvy", "mcp__cavvy__computer_act")).toBe(true);
        expect(servedComputerTool("cavvy", "mcp__other__computer_act")).toBe(false);
        expect(servedComputerTool(undefined, "mcp__cavvy__computer_act")).toBe(false);
    });
});

describe("the setting", () => {
    test("off unless the user turned it on; a project can only turn it off", () => {
        const project = join(W, "project");
        mkdirSync(join(project, ".cavvy"), { recursive: true });
        const user = (s: unknown) => (mkdirSync(paths.home(), { recursive: true }), writeFileSync(paths.userSettings(), JSON.stringify(s)));
        const theirs = (s: unknown) => writeFileSync(join(project, ".cavvy", "settings.json"), JSON.stringify(s));
        const on = () => computerUseEnabled(loadSettings(project, { trusted: true }));
        user({});
        theirs({ computerUse: { enabled: true } });
        expect(on()).toBe(false);
        user({ computerUse: { enabled: true } });
        expect(on()).toBe(true);
        theirs({ computerUse: { enabled: false } });
        expect(on()).toBe(false);
        user({});
        theirs({});
        expect(computerAvailable({})).toBe(false);
        if (process.platform === "darwin") expect(computerAvailable({ computerUse: { enabled: true } })).toBe(true);
        else expect(computerAvailable({ computerUse: { enabled: true } })).toBe(false);
    });
});

test("only a build signed with the certificate has the id macOS keeps the user's permission under", () => {
    expect(HELPER_ID).toBe("dev.cavvy.computer-use");
    expect(LOCAL_HELPER_ID).not.toBe(HELPER_ID);
    expect(helperPlist(HELPER_ID, "1.2.3")).toContain("<key>CFBundleIdentifier</key><string>dev.cavvy.computer-use</string>");
});
