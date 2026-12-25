// The browser engine without a real Chrome: the DevTools client against a scripted server, and starting, stopping and losing a
// browser, its tabs, who drives them, and what a page may load, against a stand-in that opens a DevTools endpoint the way
// Chrome does (test/helpers/fake-chrome-main.ts). What only a real Chrome can show is in test/browser.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { fakeChromeAt, fakeChromeProgram } from "./helpers/fake-chrome";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const program = fakeChromeProgram();
process.env.CAVVY_BROWSER = program;
setDefaultTimeout(30_000);

const { CdpClient, CdpError } = await import("../src/browser/cdp");
const { chromeArgs, chromeIdentity, forgetChromeLookup, launchChrome } = await import("../src/browser/chrome");
const { loadFailure } = await import("../src/browser/page");
const { BrowserSession } = await import("../src/browser/session");
const { BrowserNavigateTool, BrowserSnapshotTool, BrowserActTool, BrowserScreenshotTool, BrowserEvalTool, BrowserLogsTool } = await import("../src/tools/browser-tools");
const { projectStateDir } = await import("../src/config/paths");

afterAll(iso.cleanup);

/** The ref of the first line of an outline that has this role and name. */
const refOf = (outline: string, role: string, name: string): string => {
    const m = new RegExp(`- ${role} ${JSON.stringify(name)}[^\\n]*?\\[(e\\d+)\\]`).exec(outline);
    if (!m) throw new Error(`no ${role} "${name}" in:\n${outline}`);
    return m[1]!;
};
const pidOf = (s: { [k: string]: any }): number => s.pool.pid;
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
    const end = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(20);
    }
}

// ---------------------------------------------------------------------------

describe("the DevTools client", () => {
    type Msg = { id: number; method: string; params: any; sessionId?: string };
    const received: Msg[] = [];
    let replyLater: (() => void)[] = [];
    const server = Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
        websocket: {
            message(ws, raw) {
                const m = JSON.parse(String(raw)) as Msg;
                received.push(m);
                const reply = (body: object) => ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), ...body }));
                switch (m.method) {
                    case "Hold":
                        // answered when the test says, in any order
                        replyLater.push(() => reply({ result: { held: m.params.name } }));
                        return;
                    case "Fail":
                        return reply({ error: { code: -32000, message: "No such thing" } });
                    case "Silence":
                        return;
                    case "Events":
                        ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { n: 1 }, sessionId: "S1" }));
                        ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { n: 2 } }));
                        ws.send(JSON.stringify({ method: "Other.thing", params: {} }));
                        return reply({ result: {} });
                    case "Bye":
                        reply({ result: {} });
                        return ws.close();
                    default:
                        // a result with nothing in it is {}
                        return reply(m.method === "Empty" ? {} : { result: { echo: m.params } });
                }
            },
        },
    });
    const url = `ws://127.0.0.1:${server.port}/`;
    afterAll(() => void server.stop(true));
    afterEach(() => {
        received.length = 0;
        replyLater = [];
    });

    test("answers go to the command they are for, in whatever order they arrive", async () => {
        const c = await CdpClient.connect(url);
        const a = c.send("Hold", { name: "a" });
        const b = c.send("Hold", { name: "b" });
        const plain = await c.send("Echo", { x: 1 });
        expect(plain).toEqual({ echo: { x: 1 } });
        await until(() => replyLater.length === 2, "both commands to arrive");
        replyLater[1]!();
        expect(await b).toEqual({ held: "b" });
        replyLater[0]!();
        expect(await a).toEqual({ held: "a" });
        expect(await c.send("Empty")).toEqual({});
        c.close();
    });

    test("a command for a page carries its session", async () => {
        const c = await CdpClient.connect(url);
        await c.send("Echo", {}, "S9");
        await c.send("Echo", {});
        expect(received.map((m) => m.sessionId)).toEqual(["S9", undefined]);
        expect(received[0]!.id).not.toBe(received[1]!.id);
        c.close();
    });

    test("a refused command rejects with the browser's message and code", async () => {
        const c = await CdpClient.connect(url);
        const e = (await c.send("Fail").catch((x) => x)) as InstanceType<typeof CdpError>;
        expect(e).toBeInstanceOf(CdpError);
        expect(e.message).toBe("Fail: No such thing");
        expect(e.code).toBe(-32000);
        // and the connection is as good as before
        expect(await c.send("Echo", { ok: true })).toEqual({ echo: { ok: true } });
        c.close();
    });

    test("a command that is never answered gives up after its time, and a late answer harms nothing", async () => {
        const c = await CdpClient.connect(url);
        const e = (await c.send("Silence", {}, undefined, 60).catch((x) => x)) as Error;
        expect(e.message).toBe("Silence timed out after 60 ms");
        const slow = c.send("Hold", { name: "late" }, undefined, 60).catch((x) => x as Error);
        expect((await slow).message).toContain("timed out");
        await until(() => replyLater.length === 1, "the held command");
        replyLater[0]!();
        expect(await c.send("Echo", { fine: 1 })).toEqual({ echo: { fine: 1 } });
        c.close();
    });

    test("events reach whoever listens to them by name, with the page they came from, until they stop", async () => {
        const c = await CdpClient.connect(url);
        const seen: [unknown, string | undefined][] = [];
        const off = c.on("Page.loadEventFired", (p, s) => seen.push([p, s]));
        const second: unknown[] = [];
        c.on("Page.loadEventFired", (p) => second.push(p));
        await c.send("Events");
        expect(seen).toEqual([[{ n: 1 }, "S1"], [{ n: 2 }, undefined]]);
        expect(second).toHaveLength(2);
        off();
        await c.send("Events");
        expect(seen).toHaveLength(2);
        expect(second).toHaveLength(4);
        c.close();
    });

    test("a listener that throws doesn't keep the others from hearing", async () => {
        const quiet = spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const c = await CdpClient.connect(url);
            const heard: unknown[] = [];
            c.on("Page.loadEventFired", () => {
                throw new Error("bad listener");
            });
            c.on("Page.loadEventFired", (p) => heard.push(p));
            await c.send("Events");
            expect(heard).toHaveLength(2);
            expect(quiet).toHaveBeenCalled();
            c.close();
        } finally {
            quiet.mockRestore();
        }
    });

    test("closing it fails what's waiting, once, and says why to whoever asked", async () => {
        const c = await CdpClient.connect(url);
        const waiting = c.send("Silence").catch((x) => x as Error);
        const why: string[] = [];
        c.onClose((r) => why.push(r));
        c.close();
        expect((await waiting).message).toBe("The browser is closed");
        c.close();
        expect(why).toEqual(["The browser is closed"]);
        expect(c.closed).toBe(true);
        expect(((await c.send("Echo").catch((x) => x)) as Error).message).toBe("The browser is closed");
        // asking after it is gone is told at once
        const late: string[] = [];
        c.onClose((r) => late.push(r));
        expect(late).toEqual(["The browser is closed"]);
    });

    test("the other end closing it is told as the connection having closed", async () => {
        const c = await CdpClient.connect(url);
        const why = new Promise<string>((resolve) => c.onClose(resolve));
        await c.send("Bye");
        expect(await why).toBe("The connection to the browser closed");
        expect(c.closed).toBe(true);
    });

    test("opening fails with a reason when nothing is there, nothing answers, or the caller gives up", async () => {
        const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
        const deadUrl = `ws://127.0.0.1:${dead.port}/`;
        dead.stop(true);
        expect(((await CdpClient.connect(deadUrl).catch((x) => x)) as Error).message).toBe("Couldn't connect to the browser");
        // a port that accepts and says nothing
        const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
        try {
            const slow = (await CdpClient.connect(`ws://127.0.0.1:${mute.port}/`, { timeoutMs: 100 }).catch((x) => x)) as Error;
            expect(slow.message).toBe("The browser didn't accept a connection within 100 ms");
            const stop = new AbortController();
            const cancelled = CdpClient.connect(`ws://127.0.0.1:${mute.port}/`, { signal: stop.signal }).catch((x) => x as Error);
            stop.abort();
            expect((await cancelled).message).toBe("Connecting to the browser was cancelled");
            expect(((await CdpClient.connect(url, { signal: AbortSignal.abort() }).catch((x) => x)) as Error).message).toBe("Connecting to the browser was cancelled");
        } finally {
            mute.stop(true);
        }
    });
});

// ---------------------------------------------------------------------------

describe("starting the browser", () => {
    const stops: (() => Promise<void>)[] = [];
    afterEach(async () => {
        delete process.env.FAKE_CHROME;
        for (const stop of stops.splice(0)) await stop();
    });

    test("is chosen to run headless with a private profile, no first-run pages, and Chrome's sandbox only where it can't be had", () => {
        const base = { profile: "/p", headless: true };
        const mac = chromeArgs({ ...base, platform: "darwin", uid: 501 });
        expect(mac[0]).toBe("--headless=new");
        // spoken to over its pipe, which only Cavvy holds; a port, anything on the machine can reach
        expect(mac).toContain("--remote-debugging-pipe");
        expect(mac.join(" ")).not.toContain("--remote-debugging-port");
        expect(chromeArgs({ ...base, platform: "linux", uid: 1000 })).toContain("--remote-debugging-pipe");
        expect(chromeArgs({ ...base, platform: "win32" })).toContain("--remote-debugging-port=0");
        expect(chromeArgs({ ...base, platform: "darwin", pipe: false })).toContain("--remote-debugging-port=0");
        expect(mac).toContain("--user-data-dir=/p");
        expect(mac).toContain("--use-mock-keychain");
        expect(mac).not.toContain("--no-sandbox");
        expect(mac.at(-1)).toBe("about:blank");
        expect(chromeArgs({ ...base, platform: "linux", uid: 1000 })).toContain("--password-store=basic");
        // the same viewport on every OS: Linux's scrollbars would take 15px of it
        expect(chromeArgs({ ...base, platform: "linux", uid: 1000 })).toContain("--hide-scrollbars");
        // root can't have it, nor can a CI runner; and a window is for watching it work
        expect(chromeArgs({ ...base, platform: "linux", uid: 0 })).toEqual(expect.arrayContaining(["--no-sandbox", "--disable-dev-shm-usage"]));
        expect(chromeArgs({ ...base, platform: "darwin", uid: 501, ci: true })).toContain("--no-sandbox");
        expect(chromeArgs({ ...base, platform: "win32", ci: true })).not.toContain("--disable-dev-shm-usage");
        expect(chromeArgs({ ...base, headless: false, platform: "linux", uid: 1000 })).not.toContain("--headless=new");
        // navigator.webdriver true gets a robot check from Google and YouTube
        expect(mac).toContain("--disable-blink-features=AutomationControlled");
        expect(mac).not.toContain("--enable-automation");
    });

    test("tells sites it is Chrome, not HeadlessChrome, with client hints that agree", () => {
        const headless = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.7012.4 Safari/537.36";
        const id = chromeIdentity(headless, { platform: "darwin", arch: "arm64", release: "25.0.0" })!;
        expect(id.userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36");
        expect(id.userAgentMetadata.brands).toContainEqual({ brand: "Google Chrome", version: "155" });
        expect(id.userAgentMetadata.brands.map((b) => b.brand).join()).not.toContain("Headless");
        expect(id.userAgentMetadata.fullVersionList).toContainEqual({ brand: "Google Chrome", version: "155.0.7012.4" });
        expect(id.userAgentMetadata).toMatchObject({ platform: "macOS", architecture: "arm", bitness: "64", mobile: false });
        expect(chromeIdentity(headless, { platform: "linux", arch: "x64", release: "6.8.0" })!.userAgentMetadata).toMatchObject({ platform: "Linux", platformVersion: "6.8.0", architecture: "x86" });
        // a browser with a window already reads as itself
        expect(chromeIdentity(headless.replace("HeadlessChrome", "Chrome"), { platform: "darwin", arch: "arm64", release: "" })).toBeUndefined();
    });

    test("is spoken to over its pipe once it answers there, and stops with its whole process group", async () => {
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        const chrome = await launchChrome({ executable: program, profile, startupMs: 20_000 });
        stops.push(() => chrome.stop());
        expect(chrome.profile).toBe(profile);
        expect(alive(chrome.pid)).toBe(true);
        // it leads a group of its own, so its helpers end with it
        expect(() => process.kill(-chrome.pid, 0)).not.toThrow();
        expect(await chrome.cdp.send("Target.setDiscoverTargets", { discover: true })).toEqual({});
        const fake = await fakeChromeAt(profile);
        // what it was asked, it was asked on its pipe: the endpoint the stand-in also opens wasn't used
        expect((await fake.log()).map((c) => c.method)).toEqual(["Browser.getVersion", "Target.setDiscoverTargets"]);
        // an answer of megabytes comes through whole, among others
        const [large, small] = await Promise.all([chrome.cdp.send<{ data: string }>("Fake.large", { size: 4_000_000 }), chrome.cdp.send("Target.setDiscoverTargets", { discover: false })]);
        expect(large.data).toBe("ü—".repeat(2_000_000));
        expect(small).toEqual({});
        await chrome.stop();
        expect(alive(chrome.pid)).toBe(false);
        expect(chrome.cdp.closed).toBe(true);
        // stopping a stopped one is nothing
        await chrome.stop();
    });

    test("where a port is used instead (Windows), waits for its endpoint and checks it is that browser's", async () => {
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        const chrome = await launchChrome({ executable: program, profile, startupMs: 20_000, pipe: false });
        stops.push(() => chrome.stop());
        expect(await chrome.cdp.send("Target.setDiscoverTargets", { discover: true })).toEqual({});
        await chrome.stop();
        expect(alive(chrome.pid)).toBe(false);
    });

    test("a browser that has gone leaves descriptors that are now another's alone", async () => {
        // Bun closes a process's pipe when it collects the process. Closed here as well, the numbers would be another's by
        // then: the next browser's guard, say, which would read its pipe closing as Cavvy ending, and end that browser.
        const once = async () => {
            const chrome = await launchChrome({ executable: program, profile: join(tempDir("cavvy-browser-profile-"), "p"), startupMs: 20_000 });
            await chrome.stop();
        };
        for (let i = 0; i < 3; i++) await once();
        await Bun.sleep(200);
        // these take any number the browsers gave back
        const mine = Array.from({ length: 8 }, () => openSync("/dev/null", "r"));
        const next = await launchChrome({ executable: program, profile: join(tempDir("cavvy-browser-profile-"), "p"), startupMs: 20_000 });
        stops.push(() => next.stop());
        for (let i = 0; i < 5; i++) {
            Bun.gc(true);
            await Bun.sleep(50);
        }
        const closed = mine.filter((fd) => {
            try {
                fstatSync(fd);
                closeSync(fd);
                return false;
            } catch {
                return true;
            }
        });
        expect(closed).toEqual([]);
        expect(alive(next.pid)).toBe(true);
        expect(await next.cdp.send("Target.setDiscoverTargets", { discover: true })).toEqual({});
    });

    test("is told why when it exits first, with what it said", async () => {
        process.env.FAKE_CHROME = "exit";
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        const e = (await launchChrome({ executable: program, profile, startupMs: 20_000 }).catch((x) => x)) as Error;
        expect(e.message).toContain("The browser exited before opening its DevTools endpoint (21)");
        expect(e.message).toContain("The browser said:\nfake chrome: refusing to start");
    });

    test("gives up on one that never opens its endpoint, and leaves nothing running", async () => {
        process.env.FAKE_CHROME = "silent";
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        const started = Date.now();
        const e = (await launchChrome({ executable: program, profile, startupMs: 400 }).catch((x) => x)) as Error;
        expect(e.message).toContain("The browser didn't open its DevTools endpoint within 400 ms");
        expect(Date.now() - started).toBeLessThan(10_000);
        const cancelled = new AbortController();
        const pending = launchChrome({ executable: program, profile: join(tempDir("cavvy-browser-profile-"), "p"), startupMs: 20_000, signal: cancelled.signal }).catch((x) => x as Error);
        await Bun.sleep(150);
        cancelled.abort();
        expect((await pending).message).toContain("Starting the browser was cancelled");
    });

    test("a program that isn't there is an error, not a hang", async () => {
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        await expect(launchChrome({ executable: join(profile, "nope"), profile, startupMs: 2000 })).rejects.toThrow();
    });

    test("a stale endpoint file from an earlier browser isn't believed", async () => {
        const profile = join(tempDir("cavvy-browser-profile-"), "p");
        mkdirSync(profile, { recursive: true });
        // names a port nothing listens on
        writeFileSync(join(profile, "DevToolsActivePort"), "1\n/devtools/browser/old");
        process.env.FAKE_CHROME = "silent";
        const e = (await launchChrome({ executable: program, profile, startupMs: 300, pipe: false }).catch((x) => x)) as Error;
        expect(e.message).toContain("didn't open its DevTools endpoint");
    });
});

// ---------------------------------------------------------------------------

describe("a session's browser", () => {
    const root = tempDir("cavvy-browser-engine-project-");
    const profile = join(projectStateDir(root), "browser");
    const sessions: InstanceType<typeof BrowserSession>[] = [];
    const refused: string[] = [];
    const ctx = (state: any, signal = new AbortController().signal) => ({ state, settings: {}, signal }) as any;

    /** A session with its tool state, as the agent and the pane see it. */
    function open(over: { refuse?: (url: string) => string | undefined; dir?: string; pool?: { idleMs?: number; startupMs?: number }; far?: boolean } = {}) {
        const dir = over.dir ?? root;
        const session = new BrowserSession({ root: dir, settings: () => ({}), refuse: over.refuse, pool: { startupMs: 20_000, ...over.pool }, far: over.far });
        sessions.push(session);
        const state: any = { cwd: dir, projectRoot: dir, fileState: new Map(), todos: [], shells: new Map(), browser: session };
        const run = (tool: { run: (i: any, c: any) => Promise<any> }, input: Record<string, unknown>, signal?: AbortSignal) => tool.run(input, ctx(state, signal));
        return { session, state, run, nav: (input: Record<string, unknown>, signal?: AbortSignal) => run(BrowserNavigateTool, input, signal), act: (input: Record<string, unknown>, signal?: AbortSignal) => run(BrowserActTool, input, signal) };
    }

    beforeAll(() => forgetChromeLookup());
    afterEach(async () => {
        refused.length = 0;
        for (const s of sessions.splice(0)) await s.dispose();
        delete process.env.FAKE_CHROME;
    });

    test("starts with the first page: nothing runs before, and the page is read as an outline with refs", async () => {
        const { session, nav } = open();
        expect(session.state().status).toBe("idle");
        const r = await nav({ url: "http://localhost:4000/shop" });
        expect(r.isError, r.content).toBeFalsy();
        expect(r.content).toContain('Opened http://localhost:4000/shop.');
        expect(r.content).toContain('Tab [1] "Page at http://localhost:4000/shop" http://localhost:4000/shop — loaded');
        expect(r.content).toContain('- button "Click me" [e5]');
        expect(r.content).toContain('value="[hidden]"');
        expect(session.state()).toMatchObject({ status: "ready", active: 1, tabs: [{ id: 1, owner: "agent", url: "http://localhost:4000/shop", loading: false }] });
    });

    test("says when the agent last did something in it, not when it only read it", async () => {
        const { session, nav, act, run } = open();
        expect(session.state().agentAt).toBeUndefined();
        const before = Date.now();
        await nav({ url: "http://localhost:4000/shop" });
        const opened = session.state().agentAt!;
        expect(opened).toBeGreaterThanOrEqual(before);
        await Bun.sleep(5);
        await run(BrowserSnapshotTool, {});
        expect(session.state().agentAt).toBe(opened);
        await act({ action: "press", key: "Tab" });
        expect(session.state().agentAt).toBeGreaterThan(opened);
        const pressed = session.state().agentAt!;
        await Bun.sleep(5);
        await nav({ action: "switch_tab", tab: 1 });
        expect(session.state().agentAt).toBeGreaterThan(pressed);
    });

    test("refuses an address the policy doesn't allow before anything is asked of the browser", async () => {
        const { session, nav } = open();
        for (const url of ["javascript:alert(1)", "chrome://settings", "file:///etc/passwd", "data:text/html,x"]) {
            const checked = BrowserNavigateTool.validate!({ url }, ctx({ projectRoot: root }));
            expect(checked, url).toBeTruthy();
            const r = await nav({ url });
            expect(r.isError, url).toBe(true);
        }
        expect(session.state().status).toBe("idle");
    });

    test("the agent's clicks, typing, selecting and keys go to the page as real input, and what it held on the page is let go of", async () => {
        const { session, nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const click = await act({ action: "click", ref: "e5" });
        expect(click.isError, click.content).toBeFalsy();
        expect(click.content).toMatch(/^Clicked button "Click me" \[e5\]/);
        const mouse = (await fake.sent("Input.dispatchMouseEvent")).map((c) => [c.params.type, c.params.x, c.params.y, c.params.clickCount]);
        // the middle of the box, moved to, pressed and released
        expect(mouse).toEqual([["mouseMoved", 60, 25, undefined], ["mousePressed", 60, 25, 1], ["mouseReleased", 60, 25, 1]]);

        const typed = await act({ action: "type", ref: "e6", text: "shoes", clear: true, submit: true });
        expect(typed.isError, typed.content).toBeFalsy();
        expect(typed.content).toContain('Replaced the text of textbox "Search" [e6] and pressed Enter');
        expect((await fake.sent("Input.insertText")).map((c) => c.params.text)).toEqual(["shoes"]);
        expect((await fake.sent("Input.dispatchKeyEvent")).map((c) => [c.params.type, c.params.key])).toEqual([["keyDown", "Enter"], ["keyUp", "Enter"]]);
        const selected = await act({ action: "select", ref: "e9", value: "Small" });
        expect(selected.isError, selected.content).toBeFalsy();
        const pressed = await act({ action: "press", key: "Control+a" });
        expect(pressed.content).toContain("Pressed Control+a");
        // the handles to the field, the select and the focused element go back in the browser's hands
        const released = (await fake.sent("Runtime.releaseObjectGroup")).map((c) => c.params.objectGroup);
        expect(released.filter((g) => g === "cavvy-act")).toHaveLength(2);
        const made = (await fake.log()).filter((c) => (c.method === "DOM.resolveNode" || c.method === "Runtime.evaluate") && (c.params.objectGroup === "cavvy-act"));
        expect(made.length).toBeGreaterThanOrEqual(2);
        // everything made in the action's group (nothing is left in the page's default one)
        expect((await fake.sent("DOM.resolveNode")).every((c) => c.params.objectGroup === "cavvy-act")).toBe(true);
        expect(session.tabCount).toBe(1);
    });

    test("typing into the focused element works without a ref, and releases that handle too", async () => {
        const { nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const r = await act({ action: "type", text: "hello" });
        expect(r.isError, r.content).toBeFalsy();
        expect(r.content).toContain("Typed into the focused element");
        const active = (await fake.sent("Runtime.evaluate")).filter((c) => c.params.expression === "document.activeElement");
        expect(active.every((c) => c.params.objectGroup === "cavvy-act")).toBe(true);
        expect((await fake.sent("Runtime.releaseObjectGroup")).some((c) => c.params.objectGroup === "cavvy-act")).toBe(true);
    });

    test("a stale or unknown ref says to take a new snapshot, and nothing was sent to the page", async () => {
        const { nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const unknown = await act({ action: "click", ref: "e999" });
        expect(unknown.isError).toBe(true);
        expect(unknown.content).toContain("Unknown ref e999");
        await nav({ url: "http://localhost:4000/other" });
        const stale = await act({ action: "click", ref: "e5" });
        expect(stale.isError).toBe(true);
        expect(stale.content).toContain("stale");
        expect(stale.content).toContain("BrowserSnapshot");
        expect(await fake.sent("Input.dispatchMouseEvent")).toEqual([]);
    });

    test("the user using a tab doesn't keep the agent out: its refs still work, and its next read says the user was there, once", async () => {
        const { session, nav, act, run } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        await session.input({ kind: "mouse", type: "down", x: 5, y: 5, button: "left", buttons: 1, clickCount: 1 });
        expect(session.state().tabs[0]!.owner).toBe("human");
        // the person's click reached the page
        expect((await fake.sent("Input.dispatchMouseEvent")).map((c) => c.params.type)).toEqual(["mousePressed"]);
        // the agent's ref from before their click still names the same element
        const clicked = await act({ action: "click", ref: "e5" });
        expect(clicked.isError).toBeFalsy();
        expect(clicked.content).toContain("The user has used this tab since you last read it");
        expect(session.state().tabs[0]!.owner).toBe("agent");
        // said once: the next read has nothing new to tell
        expect((await run(BrowserSnapshotTool, {})).content).not.toContain("The user has used this tab");
        // their release reaches the page even though the agent drove the tab since
        await session.input({ kind: "mouse", type: "up", x: 5, y: 5, button: "left", buttons: 0, clickCount: 1 });
        expect((await fake.sent("Input.dispatchMouseEvent")).map((c) => c.params.type).at(-1)).toBe("mouseReleased");
        // moving the pointer over the pane isn't using it
        await session.input({ kind: "mouse", type: "move", x: 6, y: 6, buttons: 0 });
        expect((await run(BrowserSnapshotTool, {})).content).not.toContain("The user has used this tab");
    });

    test("a click queued behind another call lands though the user used the tab meanwhile, but not once the call was cancelled", async () => {
        const { session, nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const page = await session.page();
        // the tab is busy with something else; the click waits its turn
        let release!: () => void;
        const busy = page.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        const queued = act({ action: "click", ref: "e5" });
        const cancel = new AbortController();
        const cancelled = act({ action: "click", ref: "e5" }, cancel.signal);
        await Bun.sleep(50);
        cancel.abort();
        await session.input({ kind: "key", type: "down", key: "a", code: "KeyA" });
        release();
        await busy;
        const landed = await queued;
        expect(landed.isError).toBeFalsy();
        expect(landed.content).toContain("The user has used this tab");
        expect((await cancelled).content).toContain("Interrupted by user");
        // the one click, and no second
        expect((await fake.sent("Input.dispatchMouseEvent")).map((c) => c.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    });

    test("the user's input part-way through a click doesn't stop the rest of it", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const page = await session.page();
        const { click } = await import("../src/browser/interact");
        // after the pointer has moved to the element, the person presses a key
        const original = page.agentInput.bind(page);
        let sent = 0;
        page.agentInput = (method: string, params: Record<string, unknown>, signal?: AbortSignal) => {
            const result = original(method, params, signal);
            if (++sent === 1) void session.input({ kind: "key", type: "down", key: "a", code: "KeyA" });
            return result;
        };
        await click(page, { ref: "e5" });
        expect((await fake.sent("Input.dispatchMouseEvent")).map((c) => c.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
        // the rest of the click is the agent's: where it leads is under the agent's rules, not the person's
        expect(session.state().tabs[0]!.owner).toBe("agent");
    });

    test("an evaluation's value is read as the agent's step, though the user used the tab while it ran", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        const page = await session.page();
        const original = page.send.bind(page);
        let readAs: string | undefined;
        page.send = async (method: string, params: any = {}, ...rest: any[]) => {
            if (method === "Runtime.callFunctionOn") readAs = page.control.owner;
            const result = await (original as any)(method, params, ...rest);
            if (method === "Runtime.evaluate" && String(params.objectGroup ?? "").startsWith("cavvy-eval")) page.control.humanInput();
            return result;
        };
        // the stand-in answers the read with a boolean, which isn't text: only who read it matters here
        await page.evaluate("document.activeElement", new AbortController().signal).catch(() => undefined);
        expect(readAs).toBe("agent");
    });

    test("cancellation between element steps prevents focus and repeated scrolling", async () => {
        for (const action of ["type", "click"] as const) {
            const { session, nav } = open();
            await nav({ url: "http://localhost:4000/" });
            const page = await session.page();
            const { type, click } = await import("../src/browser/interact");
            const abort = new AbortController();
            const original = page.send.bind(page);
            const effects: string[] = [];
            page.send = async (method: string, params = {}) => {
                if (method === "DOM.focus" || method === "DOM.scrollIntoViewIfNeeded") effects.push(method);
                const result = await original(method, params);
                if (method === "DOM.scrollIntoViewIfNeeded") abort.abort();
                return result;
            };
            const work = action === "type" ? type(page, { ref: "e6", text: "x" }, abort.signal) : click(page, { ref: "e5" }, {}, abort.signal);
            await expect(work).rejects.toThrow("Interrupted");
            expect(effects).toEqual(["DOM.scrollIntoViewIfNeeded"]);
        }
    });

    test("an already cancelled navigation cannot close or open a tab", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        const cancelled = new AbortController(); cancelled.abort();
        for (const input of [{ action: "close_tab", tab: session.active }, { action: "new_tab" }]) {
            const result = await BrowserNavigateTool.run(input as any, { state: { browser: session, projectRoot: session.root }, settings: {}, signal: cancelled.signal } as any);
            expect(result.isError).toBe(true);
            expect(result.content).toContain("Interrupted");
            expect(session.tabCount).toBe(1);
        }
    });

    test("history navigation rechecks cancellation after reading history", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        const page = await session.page();
        const effects: string[] = [];
        const original = page.send.bind(page);
        const abort = new AbortController();
        page.send = async (method: string, params = {}) => {
            if (method === "Page.getNavigationHistory") {
                abort.abort();
                return { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }] } as any;
            }
            effects.push(method);
            return original(method, params);
        };
        await expect(page.go(-1, abort.signal)).rejects.toThrow("Interrupted");
        expect(effects).not.toContain("Page.navigateToHistoryEntry");
    });

    test("cancelled evaluations release late objects in their own group and console handles are released", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        const page = await session.page();
        const fake = await fakeChromeAt(profile);
        const original = page.send.bind(page);
        let finish!: (v: any) => void;
        let group = "";
        const released: string[] = [];
        page.send = (method: string, params: any = {}) => {
            if (method === "Runtime.evaluate" && params.expression === "late-object") {
                group = params.objectGroup;
                return new Promise(r => { finish = r; });
            }
            if (method === "Runtime.releaseObjectGroup") released.push(params.objectGroup);
            return original(method, params);
        };
        const abort = new AbortController();
        const result = page.evaluate("late-object", abort.signal);
        abort.abort();
        await expect(result).rejects.toThrow("Interrupted");
        expect(released.filter(g => g === group)).toHaveLength(1);
        finish({ result: { type: "object", objectId: "late" } });
        await until(() => released.filter(g => g === group).length === 2, "late object release");
        await page.evaluate("42");
        expect(released.at(-1)).not.toBe(group);
        await fake.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "object", description: "Object", objectId: "console-handle" }] }, page.sessionId);
        await until(async () => (await fake.sent("Runtime.releaseObject")).some(c => c.params.objectId === "console-handle"), "console handle release");
    });

    test("an address bar opens a tab as the user's own, and its address is checked like any other", async () => {
        const { session } = open();
        await session.command({ command: "new_tab", url: "localhost:4000/app" });
        expect(session.state().tabs).toMatchObject([{ id: 1, owner: "human", url: "http://localhost:4000/app" }]);
        await expect(session.command({ command: "goto", url: "javascript:alert(1)" })).rejects.toThrow("javascript:");
        await expect(session.command({ command: "goto", url: "two words" })).rejects.toThrow("isn't an address");
        await expect(session.command({ command: "explode" })).rejects.toThrow("Unknown browser command");
    });

    test("and so are the rules: an address a deny rule names isn't opened from the bar either, and the user is told", async () => {
        const { session } = open({ refuse: (url) => (new URL(url).hostname === "blocked.example" ? "Denied by permission rule WebFetch(domain:blocked.example)" : undefined) });
        await session.command({ command: "new_tab" });
        await expect(session.command({ command: "goto", url: "blocked.example/x" })).rejects.toThrow("https://blocked.example/x can't be opened: Denied by permission rule WebFetch(domain:blocked.example)");
        await session.command({ command: "goto", url: "allowed.example/x" });
        expect(session.state().tabs[0]!.url).toBe("https://allowed.example/x");
    });

    test("at most MAX_TABS tabs, counting the ones being opened and the ones pages open themselves", async () => {
        const { session, nav } = open();
        const { MAX_TABS } = await import("../src/browser/session");
        // all at once: each takes a slot before the browser is asked
        const results = await Promise.all(Array.from({ length: MAX_TABS + 4 }, () => nav({ action: "new_tab" })));
        expect(results.filter((r) => !r.isError)).toHaveLength(MAX_TABS);
        const over = results.find((r) => r.isError)!;
        expect(over.content).toContain(`already has ${MAX_TABS} tabs`);
        expect(session.tabCount).toBe(MAX_TABS);
        // a popup past the limit is closed, and the page that opened it hears so
        const fake = await fakeChromeAt(profile);
        const opener = "T1";
        const popup = await fake.popup(opener);
        await until(async () => (await fake.sent("Target.closeTarget")).some((c) => c.params.targetId === popup), "the popup to be closed");
        expect(session.tabCount).toBe(MAX_TABS);
        // under the limit, one is a tab of the session
        await nav({ action: "close_tab", tab: 2 });
        const adopted = await fake.popup(opener);
        await until(() => session.tabCount === MAX_TABS, "the popup to join");
        expect((await fake.sent("Target.closeTarget")).some((c) => c.params.targetId === adopted)).toBe(false);
    });

    test("tabs belong to their session: two sessions of a project share one browser and see only their own", async () => {
        const first = open();
        const second = open();
        await first.nav({ url: "http://localhost:4000/a" });
        await second.nav({ url: "http://localhost:4000/b" });
        expect(first.session.state().tabs.map((t) => t.url)).toEqual(["http://localhost:4000/a"]);
        expect(second.session.state().tabs.map((t) => t.url)).toEqual(["http://localhost:4000/b"]);
        expect(pidOf(first.session)).toBeDefined();
        expect(pidOf(first.session)).toBe(pidOf(second.session));
        const missing = await first.nav({ action: "switch_tab", tab: 99 });
        expect(missing.isError).toBe(true);
        expect(missing.content).toContain("There is no tab 99");
        const pid = pidOf(first.session)!;
        // it stays while one session has it, and goes with the last
        await first.session.dispose();
        expect(alive(pid)).toBe(true);
        expect(second.session.state().tabs).toHaveLength(1);
        await second.session.dispose();
        await until(() => !alive(pid), "the browser to end with its last session");
    });

    test("a page opened by a tab whose session ends while it's being set up is closed, not left running", async () => {
        const first = open();
        const second = open();
        await first.nav({ url: "http://localhost:4000/a" });
        await second.nav({ url: "http://localhost:4000/b" });
        const fake = await fakeChromeAt(profile);
        // The popup's setup waits on the browser; meanwhile its session ends (the other keeps the browser).
        await fake.hold("Page.enable");
        const popup = await fake.popup("T1");
        await until(async () => (await fake.sent("Page.enable")).length === 3, "the popup's setup to start");
        await first.session.dispose();
        await fake.release("Page.enable");
        await until(async () => (await fake.sent("Target.closeTarget")).some((c) => c.params.targetId === popup), "the popup to be closed");
        expect((await fake.sent("Runtime.runIfWaitingForDebugger")).some((c) => c.sessionId === `S${popup.slice(1)}`)).toBe(false);
        expect(second.session.state().tabs).toHaveLength(1);
    });

    test("ends after sitting idle, says so, and starts again with the next page", async () => {
        const { session, nav } = open({ pool: { idleMs: 300 } });
        await nav({ url: "http://localhost:4000/" });
        const pid = pidOf(session);
        await until(() => !alive(pid), "the idle browser to end", 15_000);
        expect(session.state().tabs).toEqual([]);
        const stale = await nav({ action: "list_tabs" });
        expect(stale.content).toBe("No tabs are open.");
        const lostTab = await nav({ action: "switch_tab", tab: 1 });
        expect(lostTab.content).toContain("The browser was closed after sitting idle, so its tabs are gone.");
        const again = await nav({ url: "http://localhost:4000/" });
        expect(again.isError, again.content).toBeFalsy();
        expect(pidOf(session)).not.toBe(pid);
    });

    test("a call in progress keeps it from idling, however long it takes", async () => {
        const { session, nav } = open({ pool: { idleMs: 200 } });
        await nav({ url: "http://localhost:4000/" });
        const pid = pidOf(session);
        // a call that takes far longer than the idle time
        await session.run(() => Bun.sleep(900));
        expect(alive(pid)).toBe(true);
        await until(() => !alive(pid), "it to end once the call was done", 15_000);
    });

    test("a window watching keeps it from idling", async () => {
        const { session, nav } = open({ pool: { idleMs: 300 } });
        await nav({ url: "http://localhost:4000/" });
        const pid = pidOf(session);
        const key = {};
        session.watch(key, () => undefined, { width: 600, height: 400, scale: 1 });
        // several idle periods
        await Bun.sleep(1200);
        expect(alive(pid)).toBe(true);
        session.unwatch(key);
        await until(() => !alive(pid), "it to end once nobody watched", 15_000);
    });

    test("a pane watched over a network: the page is drawn at 1x, and the still when it stops at the pane's scale", async () => {
        for (const far of [true, false]) {
            const { session, nav } = open({ far });
            await nav({ url: "http://localhost:4000/" });
            const fake = await fakeChromeAt(profile);
            const key = {};
            session.watch(key, () => undefined, { width: 300, height: 500, scale: 2 });
            const sized = async () => (await fake.sent("Emulation.setDeviceMetricsOverride")).map((c) => [c.params.width, c.params.deviceScaleFactor]).at(-1);
            await until(async () => (await sized())?.[0] === 300, "the page to take the pane's size");
            expect(await sized()).toEqual([300, far ? 1 : 2]);
            if (far) {
                // Scrolled: the still is of where the page is now.
                await session.input({ kind: "wheel", x: 10, y: 10, deltaX: 0, deltaY: 400 }, 1);
                await until(async () => (await fake.sent("Page.captureScreenshot")).some((c) => c.params.clip?.y === 400), "the still of where it's scrolled to", 5000);
                expect((await fake.sent("Page.captureScreenshot")).map((c) => c.params.clip).filter(Boolean).at(-1)).toEqual({ x: 0, y: 400, width: 300, height: 500, scale: 2 });
            } else expect((await fake.sent("Page.captureScreenshot")).some((c) => c.params.clip)).toBe(false);
            session.unwatch(key);
            await session.dispose();
        }
    });

    test("a pane at a scale below the browser's has its still drawn at the browser's (#126)", async () => {
        for (const far of [true, false]) {
            const { session, nav } = open({ far });
            await nav({ url: "http://localhost:4000/" });
            const fake = await fakeChromeAt(profile);
            const clips = async () => (await fake.sent("Page.captureScreenshot")).map((c) => c.params.clip);
            const before = (await clips()).length;
            const key = {};
            session.watch(key, () => undefined, { width: 300, height: 500, scale: 1 });
            await until(async () => (await clips()).length > before, "the still", 5000);
            expect((await clips()).at(-1)).toEqual({ x: 0, y: 0, width: 300, height: 500, scale: 2 });
            session.unwatch(key);
            await session.dispose();
        }
    });

    test("a browser that dies is a tool error, and the next call starts another", async () => {
        const { session, nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const pid = pidOf(session);
        process.kill(-pid, "SIGKILL");
        await until(() => session.state().status === "crashed", "the crash to be noticed");
        expect(session.state().error).toContain("stopped unexpectedly");
        expect(session.state().tabs).toEqual([]);
        const r = await act({ action: "click", ref: "e5" });
        expect(r.isError).toBe(true);
        expect(r.content).toContain("stopped unexpectedly");
        const again = await nav({ url: "http://localhost:4000/" });
        expect(again.isError, again.content).toBeFalsy();
        expect(session.state().status).toBe("ready");
        expect(pidOf(session)).not.toBe(pid);
    });

    test("one that won't start is told as an error with what it said, and doesn't wedge the session", async () => {
        process.env.FAKE_CHROME = "exit";
        const { session, nav } = open();
        const r = await nav({ url: "http://localhost:4000/" });
        expect(r.isError).toBe(true);
        expect(r.content).toContain("The browser didn't start");
        expect(r.content).toContain("fake chrome: refusing to start");
        expect(session.state().tabs).toEqual([]);
        delete process.env.FAKE_CHROME;
        expect((await nav({ url: "http://localhost:4000/" })).isError).toBeFalsy();
    });

    test("without a browser the tools say how to get one, and the pane is told", async () => {
        const saved = process.env.CAVVY_BROWSER;
        process.env.CAVVY_BROWSER = join(root, "none");
        forgetChromeLookup();
        try {
            const { session, nav } = open();
            expect(session.state()).toMatchObject({ status: "unavailable", tabs: [] });
            const r = await nav({ url: "http://localhost:4000/" });
            expect(r.isError).toBe(true);
            expect(r.content).toContain("isn't an installed browser");
        } finally {
            process.env.CAVVY_BROWSER = saved;
            forgetChromeLookup();
        }
    });

    test("closing the session closes its tabs and ends the browser; nothing is left running", async () => {
        const { session, nav } = open();
        await nav({ url: "http://localhost:4000/" });
        await nav({ action: "new_tab" });
        const pid = pidOf(session);
        await session.dispose();
        await until(() => !alive(pid), "the browser to end");
        const r = await nav({ url: "http://localhost:4000/" });
        expect(r.isError).toBe(true);
        expect(r.content).toContain("browser was closed");
    });

    test("a page that is held by a dialog says so to everything but the answer", async () => {
        const { session, nav, act } = open();
        await nav({ url: "http://localhost:4000/" });
        const fake = await fakeChromeAt(profile);
        const page = await session.page();
        await fake.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Really?" }, page.sessionId);
        await until(() => page.dialog !== undefined, "the dialog");
        expect(session.state().tabs[0]!.dialog).toMatchObject({ type: "confirm", message: "Really?" });
        const blocked = await act({ action: "click", ref: "e5" });
        expect(blocked.isError).toBe(true);
        expect(blocked.content).toContain("dialog is open");
        const answered = await act({ action: "dialog", accept: true });
        expect(answered.isError, answered.content).toBeFalsy();
        expect((await fake.sent("Page.handleJavaScriptDialog")).map((c) => c.params.accept)).toEqual([true]);
        // an alert is accepted by the browser itself and noted
        await fake.emit("Page.javascriptDialogOpening", { type: "alert", message: "heads up" }, page.sessionId);
        await until(async () => (await fake.sent("Page.handleJavaScriptDialog")).length === 2, "the alert to be accepted");
        expect(page.dialog).toBeUndefined();
        expect(page.console.entries.some((e) => e.level === "dialog" && e.text === "alert: heads up")).toBe(true);
    });
});

// ---------------------------------------------------------------------------

describe("what a page may load", () => {
    const root = tempDir("cavvy-browser-load-project-");
    const outside = tempDir("cavvy-browser-load-outside-");
    mkdirSync(join(root, "private"));
    writeFileSync(join(root, "page.html"), "<img src=a.png>");
    const sessions: InstanceType<typeof BrowserSession>[] = [];
    afterEach(async () => {
        for (const s of sessions.splice(0)) await s.dispose();
    });

    async function paused(refuse?: (url: string, approved?: { file?: string; host?: string }) => string | undefined) {
        const session = new BrowserSession({ root, settings: () => ({}), refuse, pool: { startupMs: 20_000 } });
        sessions.push(session);
        const page = await session.page();
        const fake = await fakeChromeAt(join(projectStateDir(root), "browser"));
        let n = 0;
        return {
            page,
            fake,
            session,
            /** The browser pausing a request: what it was told to do with it. */
            async request(url: string, type = "Document") {
                const requestId = `R${++n}`;
                await fake.emit("Fetch.requestPaused", { requestId, resourceType: type, request: { url } }, page.sessionId);
                await until(async () => (await fake.log()).some((c) => c.params?.requestId === requestId && c.method.startsWith("Fetch.")), "the answer");
                const answer = (await fake.log()).find((c) => c.params?.requestId === requestId && c.method.startsWith("Fetch."))!;
                return answer.method === "Fetch.continueRequest" ? "continued" : (answer.params.errorReason as string);
            },
        };
    }

    test("it asks to be told of documents, and of everything a page reads from a file", async () => {
        const { fake } = await paused();
        const [enable] = await fake.sent("Fetch.enable");
        expect(enable!.params.patterns).toEqual(expect.arrayContaining([expect.objectContaining({ resourceType: "Document" }), expect.objectContaining({ urlPattern: "file:*" })]));
    });

    test("the policy holds for documents a page loads itself, however it got there", async () => {
        const { request, page } = await paused();
        expect(await request("https://example.com/next")).toBe("continued");
        expect(await request("http://localhost:3000/")).toBe("continued");
        for (const url of ["javascript:alert(1)", "data:text/html,x", "chrome://settings", `file://${join(outside, "secret.html")}`, "file:///etc/passwd"]) expect(await request(url), url).toBe("BlockedByClient");
        expect(await request(`file://${join(root, "page.html")}`)).toBe("continued");
        // the agent is told, in the page's console
        const errors = page.console.entries.filter((e) => e.level === "error").map((e) => e.text);
        expect(errors.some((e) => e.startsWith("Blocked a load of file:///etc/passwd:"))).toBe(true);
    });

    test("an image or script a page reads from a file outside the project doesn't load, one inside does", async () => {
        const { request } = await paused();
        expect(await request(`file://${join(outside, "secret.png")}`, "Image")).toBe("BlockedByClient");
        expect(await request("file:///etc/hosts", "Script")).toBe("BlockedByClient");
        expect(await request(`file://${join(root, "a.png")}`, "Image")).toBe("continued");
    });

    test("frames from other sites, and theirs, are held until their loads are checked like the page's", async () => {
        const { page, fake } = await paused((url) => (new URL(url).hostname === "blocked.example" ? "Denied by permission rule WebFetch(domain:blocked.example)" : undefined));
        const [attach] = (await fake.sent("Target.setAutoAttach")).filter((c) => c.sessionId === page.sessionId);
        expect(attach!.params).toMatchObject({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }] });
        const of = async (method: string, sessionId: string) => (await fake.sent(method)).filter((c) => c.sessionId === sessionId);
        // A frame starts: it isn't let go before its loads are checked.
        await fake.hold("Fetch.enable");
        await fake.emit("Target.attachedToTarget", { sessionId: "F1", targetInfo: { targetId: "I1", type: "iframe", url: "" }, waitingForDebugger: true }, page.sessionId);
        await until(async () => (await of("Fetch.enable", "F1")).length === 1, "the frame's loads to be checked");
        expect(await of("Runtime.runIfWaitingForDebugger", "F1")).toEqual([]);
        await fake.release("Fetch.enable");
        await until(async () => (await of("Runtime.runIfWaitingForDebugger", "F1")).length === 1, "the frame to be let go");
        expect((await of("Fetch.enable", "F1"))[0]!.params.patterns).toEqual((await of("Fetch.enable", page.sessionId))[0]!.params.patterns);
        // What a service worker keeps would come from it, with no request to check: neither the page nor its frames use it.
        for (const sessionId of [page.sessionId, "F1"]) expect((await of("Network.setBypassServiceWorker", sessionId)).map((c) => c.params)).toEqual([{ bypass: true }]);
        // Where it goes by itself is refused as the page's would be, and so are its own frames'.
        await fake.emit("Target.attachedToTarget", { sessionId: "F2", targetInfo: { targetId: "I2", type: "iframe", url: "" }, waitingForDebugger: true }, "F1");
        await until(async () => (await of("Runtime.runIfWaitingForDebugger", "F2")).length === 1, "the frame's frame to be let go");
        for (const [sessionId, requestId] of [["F1", "R1"], ["F2", "R2"]] as const) {
            await fake.emit("Fetch.requestPaused", { requestId, resourceType: "Document", request: { url: "https://blocked.example/x" } }, sessionId);
            await until(async () => (await of("Fetch.failRequest", sessionId)).some((c) => c.params.requestId === requestId), "the frame's load to be refused");
        }
        await fake.emit("Fetch.requestPaused", { requestId: "R3", resourceType: "Document", request: { url: "https://allowed.example/x" } }, "F1");
        await until(async () => (await of("Fetch.continueRequest", "F1")).some((c) => c.params.requestId === "R3"), "an allowed load to go on");
        expect(page.console.entries.filter((e) => e.text.startsWith("Blocked a load of https://blocked.example/x"))).toHaveLength(2);
        // Another page's frames are that page's.
        await fake.emit("Target.attachedToTarget", { sessionId: "F9", targetInfo: { targetId: "I9", type: "iframe", url: "" }, waitingForDebugger: true }, "S99");
        await Bun.sleep(100);
        expect(await of("Fetch.enable", "F9")).toEqual([]);
    });

    test("workers held as they start are let go, the page's with their requests in its log", async () => {
        const { page, fake } = await paused();
        const of = async (method: string, sessionId: string) => (await fake.sent(method)).filter((c) => c.sessionId === sessionId);
        const start = (sessionId: string, type: string, parent: string) => fake.emit("Target.attachedToTarget", { sessionId, targetInfo: { targetId: `T-${sessionId}`, type, url: "" }, waitingForDebugger: true }, parent);
        const letGo = (sessionId: string) => until(async () => (await of("Runtime.runIfWaitingForDebugger", sessionId)).length === 1, `${sessionId} to be let go`);
        const entry = (id: string) => page.network.entries.find((e) => e.id === id);
        // Its script is asked for by the page, and answered on the worker's own session: listened to before it's let go.
        await fake.emit("Network.requestWillBeSent", { requestId: "Q1", type: "Script", request: { method: "GET", url: "http://localhost:4000/w.js" } }, page.sessionId);
        await fake.hold("Network.enable");
        await start("W1", "worker", page.sessionId);
        await until(async () => (await of("Network.enable", "W1")).length === 1, "the worker's requests to be listened to");
        expect(await of("Runtime.runIfWaitingForDebugger", "W1")).toEqual([]);
        await fake.release("Network.enable");
        await letGo("W1");
        await fake.emit("Network.responseReceived", { requestId: "Q1", type: "Script", response: { status: 200 } }, "W1");
        await fake.emit("Network.loadingFinished", { requestId: "Q1" }, "W1");
        await until(() => entry("Q1")?.done === true, "the script to have loaded");
        expect(entry("Q1")).toMatchObject({ status: 200 });
        // A worker's worker, and one of a frame's, whose requests aren't in the page's log (nor are the frame's).
        await start("W2", "worker", "W1");
        await letGo("W2");
        await start("F1", "iframe", page.sessionId);
        await letGo("F1");
        await start("W3", "worker", "F1");
        await letGo("W3");
        expect(await of("Network.enable", "W3")).toEqual([]);
        // Once a worker's worker has its script, nothing is kept of it, however many come and go.
        await fake.emit("Network.requestWillBeSent", { requestId: "Q3", type: "Script", request: { method: "GET", url: "http://localhost:4000/inner.js" } }, "W1");
        await fake.emit("Network.responseReceived", { requestId: "Q3", type: "Script", response: { status: 200 } }, "W2");
        await fake.emit("Network.loadingFinished", { requestId: "Q3" }, "W2");
        await until(() => entry("Q3")?.done === true, "the inner script to have loaded");
        expect((page as any).workerRequests.size).toBe(0);
        // One that ends while it loads something leaves nothing to wait for; nor do those it started, told of or not.
        await fake.emit("Network.requestWillBeSent", { requestId: "Q2", type: "Fetch", request: { method: "GET", url: "http://localhost:4000/slow" } }, "W2");
        await until(() => page.inflight === 1, "the worker's request");
        await fake.emit("Target.detachedFromTarget", { sessionId: "W1" }, page.sessionId);
        await until(() => page.inflight === 0, "the request to end with the worker");
    });

    test("a page with a saved service worker is sent round once, when the worker has started; one refused never starts it", async () => {
        const { page, fake } = await paused((url) => (new URL(url).hostname === "blocked.example" ? "Denied by permission rule WebFetch(domain:blocked.example)" : undefined));
        await fake.emit("ServiceWorker.workerRegistrationUpdated", { registrations: ["https://app.example/", "https://app.example/deep/", "https://blocked.example/", "https://gone.example/", "https://next.example/", "https://app.example/"].map((scopeURL, i) => ({ registrationId: `${i}`, scopeURL, isDeleted: false })) }, page.sessionId);
        await fake.emit("ServiceWorker.workerRegistrationUpdated", { registrations: [{ registrationId: "3", scopeURL: "https://gone.example/", isDeleted: true }] }, page.sessionId);
        // The command's answer isn't the worker being loaded: nothing is sent round until Chrome says it's starting.
        const starts = (registrationId: string) => fake.emit("ServiceWorker.workerVersionUpdated", { versions: [{ registrationId, runningStatus: "starting" }] }, page.sessionId);
        await fake.emit("Fetch.requestPaused", { requestId: "H0", networkId: "L0", frameId: page.targetId, resourceType: "Document", request: { url: "https://app.example/" } }, page.sessionId);
        await until(async () => (await fake.sent("ServiceWorker.startWorker")).length === 1, "the worker to be started");
        await Bun.sleep(100);
        expect(await fake.sent("Fetch.fulfillRequest")).toEqual([]);
        // Any with the scope will do: one was saved by a frame on another site, and Chrome starts the site's own.
        await starts("5");
        await until(async () => (await fake.sent("Fetch.fulfillRequest")).length === 1, "the page to be sent round");
        await starts("1");
        await starts("4");
        let n = 0;
        /** The page's document held on its way to `url`: what was done with it. */
        const held = async (url: string, networkId: string, frameId = page.targetId) => {
            const requestId = `H${++n}`;
            await fake.emit("Fetch.requestPaused", { requestId, networkId, frameId, resourceType: "Document", request: { url } }, page.sessionId);
            await until(async () => (await fake.log()).some((c) => c.params?.requestId === requestId && c.method.startsWith("Fetch.")), "the answer");
            const { method, params } = (await fake.log()).find((c) => c.params?.requestId === requestId && c.method.startsWith("Fetch."))!;
            return method === "Fetch.fulfillRequest" ? `${params.responseCode} ${params.responseHeaders[0].value}` : method;
        };
        const started = async () => (await fake.sent("ServiceWorker.startWorker")).map((c) => c.params.scopeURL);
        expect(await held("https://app.example/deep/x", "L1")).toBe("307 https://app.example/deep/x");
        expect(await started()).toEqual(["https://app.example/", "https://app.example/deep/"]);
        // Come round, it goes on: never twice.
        expect(await held("https://app.example/deep/x", "L1")).toBe("Fetch.continueRequest");
        // Nor for the site's own redirect within its scope, or a chain of them would hit Chrome's limit.
        expect(await held("https://app.example/deep/y", "L1")).toBe("Fetch.continueRequest");
        // The site sending it on to another with a worker of its own is another matter.
        expect(await held("https://next.example/", "L1")).toBe("307 https://next.example/");
        expect(await held("https://next.example/", "L1")).toBe("Fetch.continueRequest");
        expect(await held("https://blocked.example/", "L2")).toBe("Fetch.failRequest");
        for (const url of ["https://gone.example/", "https://other.example/"]) expect(await held(url, url), url).toBe("Fetch.continueRequest");
        // Another site's frame has its workers apart.
        expect(await held("https://app.example/", "L3", "FRAME")).toBe("Fetch.continueRequest");
        expect(await started()).toHaveLength(3);
        // The site's own redirects are still in the log, the page's round isn't.
        const asked = (url: string, redirect?: number) => fake.emit("Network.requestWillBeSent", { requestId: "L1", loaderId: "L1", frameId: page.targetId, type: "Document", request: { method: "GET", url }, ...(redirect ? { redirectResponse: { status: redirect } } : {}) }, page.sessionId);
        (page as any).sentRound.set("L1", { scopes: new Set(), hopDue: true });
        await asked("https://app.example/deep/x");
        await asked("https://app.example/deep/x", 307);
        await asked("https://app.example/deep/y", 302);
        await until(() => page.network.entries.length === 2, "the requests");
        expect(page.network.entries.map((e) => [e.url, e.status])).toEqual([["https://app.example/deep/x", 302], ["https://app.example/deep/y", undefined]]);
    });

    test("a deny rule for a host holds against a page that goes there by itself, with the reason in the console", async () => {
        const { request, page } = await paused((url) => (new URL(url).hostname === "blocked.example" ? "Denied by permission rule WebFetch(domain:blocked.example)" : undefined));
        expect(await request("https://blocked.example/x")).toBe("BlockedByClient");
        expect(await request("https://allowed.example/x")).toBe("continued");
        expect(page.console.entries.some((e) => e.level === "error" && e.text.includes("blocked.example/x") && e.text.includes("Denied by permission rule WebFetch(domain:blocked.example)"))).toBe(true);
        expect(page.console.unseenErrors).toBe(1);
    });

    test("a yes for somewhere that never becomes a page (a 204) leaves the tab with the yes it had", async () => {
        const asks = (url: string, approved?: { host?: string }) => {
            const host = new URL(url).hostname;
            return host.endsWith("asked.example") && host !== approved?.host ? "Requires approval by permission rule WebFetch(domain:*.asked.example)" : undefined;
        };
        const { page, fake } = await paused(asks);
        const signal = new AbortController().signal;
        await page.gotoApproved("https://a.asked.example/start", signal);
        // the page changing its own address meanwhile (history.replaceState) is still a's page
        await fake.hold("Page.navigate");
        const pending = page.gotoApproved("https://b.asked.example/no-content", signal).catch(() => undefined);
        await until(async () => (await fake.sent("Page.navigate")).some((c) => c.params.url.endsWith("/no-content")), "the navigation to start");
        await fake.emit("Page.navigatedWithinDocument", { frameId: page.targetId, url: "https://a.asked.example/start#step" }, page.sessionId);
        await until(async () => page.url.endsWith("#step"), "the address to change");
        await fake.release("Page.navigate");
        await pending;
        expect(page.url).toBe("https://a.asked.example/start#step");
        // the page going on about its host is still let be
        await fake.emit("Page.frameNavigated", { frame: { id: page.targetId, url: "https://a.asked.example/next", loaderId: "Ln" } }, page.sessionId);
        await Bun.sleep(100);
        expect((await fake.sent("Page.navigate")).filter((c) => c.params.url === "about:blank")).toEqual([]);
        // and having gone to b, it is b's alone: a going back to a is a visit of its own
        await page.gotoApproved("https://b.asked.example/landing", signal);
        await fake.emit("Page.frameNavigated", { frame: { id: page.targetId, url: "https://a.asked.example/again", loaderId: "Lm" } }, page.sessionId);
        await until(async () => (await fake.sent("Page.navigate")).some((c) => c.params.url === "about:blank"), "the page to be sent back");
    });

    test("the error page of a load refused just before, landing late, doesn't end a yes just given; a blank page does", async () => {
        const asks = (url: string, approved?: { host?: string }) => (new URL(url).hostname === "asked.example" && approved?.host !== "asked.example" ? "Requires approval by permission rule WebFetch(domain:asked.example)" : undefined);
        const { page, fake, request } = await paused(asks);
        await fake.hold("Page.navigate");
        const going = page.gotoApproved("https://asked.example/start", new AbortController().signal);
        await until(async () => (await fake.sent("Page.navigate")).some((c) => c.params.url === "https://asked.example/start"), "the navigation to start");
        await fake.emit("Page.frameNavigated", { frame: { id: page.targetId, url: "chrome-error://chromewebdata/", loaderId: "Le" } }, page.sessionId);
        expect(await request("https://asked.example/start")).toBe("continued");
        await fake.release("Page.navigate");
        await going;
        expect(page.url).toBe("https://asked.example/start");
        // A blank page another page sent the tab to is that page's to script: the yes ends there.
        await fake.emit("Page.frameNavigated", { frame: { id: page.targetId, url: "about:blank", loaderId: "Lb" } }, page.sessionId);
        expect(await request("https://asked.example/framed")).toBe("BlockedByClient");
    });

    test("where the page goes after the user used it is theirs to go, until the agent acts again", async () => {
        // a host that asks first, unless the tab's driver is let go there
        const { page, session, request } = await paused((url, approved) => (approved?.host === new URL(url).hostname ? undefined : "This host asks first"));
        expect(await request("https://linked.example/a")).toBe("BlockedByClient");
        // the user clicks a link in the agent's tab
        await session.input({ kind: "mouse", type: "down", x: 5, y: 5, button: "left", buttons: 1, clickCount: 1 });
        expect(await request("https://linked.example/a")).toBe("continued");
        expect(await request("https://sign-in.example/redirect")).toBe("continued");
        // the agent acts again, a step of its input enough: its own rules hold
        await page.agentInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        expect(await request("https://linked.example/b")).toBe("BlockedByClient");
    });

    test("a page that has navigated somewhere refused is sent back to a blank page", async () => {
        const { page, fake } = await paused((url) => (url.includes("blocked.example") ? "Denied by permission rule WebFetch(domain:blocked.example)" : undefined));
        await fake.emit("Page.frameNavigated", { frame: { id: "T1", url: "https://blocked.example/landed", loaderId: "Lx" } }, page.sessionId);
        await until(async () => (await fake.sent("Page.navigate")).some((c) => c.params.url === "about:blank"), "the page to be sent back");
        expect(page.console.entries.some((e) => e.text.includes("Navigation to https://blocked.example/landed was blocked: Denied by permission rule"))).toBe(true);
        // the browser's own error page is not refused
        await fake.emit("Page.frameNavigated", { frame: { id: "T1", url: "chrome-error://chromewebdata/", loaderId: "Ly" } }, page.sessionId);
        await Bun.sleep(100);
        expect((await fake.sent("Page.navigate")).filter((c) => c.params.url === "about:blank")).toHaveLength(1);
    });

    test("downloads are refused by the browser and told to the tab", async () => {
        const { fake, page } = await paused();
        expect((await fake.sent("Browser.setDownloadBehavior")).map((c) => c.params.behavior)).toEqual(["deny"]);
        await fake.emit("Browser.downloadWillBegin", { frameId: "T1", url: "http://x.test/f.bin", suggestedFilename: "f.bin" });
        await until(() => page.console.entries.some((e) => e.level === "download"), "the note");
        expect(page.console.entries.at(-1)!.text).toContain("f.bin");
        // the agent's is its own to read of; the person is told of theirs
        expect(page.download).toBeUndefined();
        page.control.humanInput();
        await fake.emit("Browser.downloadWillBegin", { frameId: "T1", url: "http://x.test/g.bin", suggestedFilename: "g.bin" });
        await until(() => page.download !== undefined, "the person to be told");
        expect(page.download).toEqual({ id: 1, name: "g.bin" });
    });

    test("a hung page ended for another is told of as no crash", async () => {
        const { session, fake, page } = await paused();
        const tab = () => session.state().tabs[0]!;
        const crash = () => fake.emit("Inspector.targetCrashed", {}, page.sessionId);
        await fake.hold("Runtime.evaluate");
        await fake.hold("Page.navigate");
        const going = session.command({ command: "goto", url: "http://localhost:3000/slow" });
        await until(async () => (await fake.sent("Page.crash")).length === 1, "the hung page to be ended", 5000);
        // told of twice, as the desktop app does
        await crash();
        await crash();
        await until(async () => (await fake.sent("Page.navigate")).some((c) => c.params.url.endsWith("/slow")), "the navigation");
        await fake.emit("Page.frameStartedLoading", { frameId: "T1" }, page.sessionId);
        await until(() => tab().loading, "it to load");
        expect(tab().crashed).toBe(false);
        await fake.release("Page.navigate");
        await fake.release("Runtime.evaluate");
        await going;
        expect(tab()).toMatchObject({ url: "http://localhost:3000/slow", crashed: false });
    }, 20_000);

    test("why a page didn't load, in the person's words", () => {
        const said = (error?: string, url = "https://shop.example:8443/a?b") => loadFailure(url, error);
        expect(said("net::ERR_CONNECTION_REFUSED")).toBe("Nothing is running at shop.example:8443");
        expect(said("net::ERR_CONNECTION_TIMED_OUT")).toBe("shop.example:8443 didn't answer");
        expect(said("net::ERR_CERT_AUTHORITY_INVALID")).toBe("shop.example:8443's certificate isn't trusted (ERR_CERT_AUTHORITY_INVALID)");
        expect(said("net::ERR_BLOCKED_BY_CLIENT")).toBe("shop.example:8443 can't be opened here");
        expect(said("net::ERR_EMPTY_RESPONSE")).toBe("shop.example:8443 didn't load (ERR_EMPTY_RESPONSE)");
        expect(said()).toBe("shop.example:8443 didn't load");
        expect(said("net::ERR_FILE_NOT_FOUND", "file:///p/a.html")).toBe("file:///p/a.html didn't load (ERR_FILE_NOT_FOUND)");
    });

    test("a page that didn't load is told with its own address and why, until there's a page", async () => {
        const { session, fake, page } = await paused();
        const tab = () => session.state().tabs[0]!;
        const failed = (unreachableUrl: string, loaderId: string) => fake.emit("Page.frameNavigated", { frame: { id: "T1", url: "chrome-error://chromewebdata/", unreachableUrl, loaderId } }, page.sessionId);
        // a link the person clicked: no command to say why
        await fake.emit("Network.loadingFailed", { requestId: "L1", type: "Document", errorText: "net::ERR_CONNECTION_REFUSED" }, page.sessionId);
        await failed("http://localhost:4997/x?a=1", "L1");
        await until(() => tab().failed !== undefined, "the failure");
        expect(tab()).toMatchObject({ url: "http://localhost:4997/x?a=1", failed: "Nothing is running at localhost:4997" });
        expect(session.tabsText()).toContain("http://localhost:4997/x?a=1 (didn't load)");
        await failed("http://me:hunter2@localhost:4997/", "L1");
        await until(() => tab().url.includes("@"), "the address with a password");
        expect(session.tabsText()).not.toContain("hunter2");
        // the page itself is still the browser's own: what was let be done at the address isn't let be done there
        expect(page.url).toBe("chrome-error://chromewebdata/");
        // a frame's document that failed before says nothing of this one, whose own reason comes after
        await fake.emit("Network.loadingFailed", { requestId: "F9", type: "Document", errorText: "net::ERR_FAILED" }, page.sessionId);
        await failed("https://gone.example/", "L2");
        await until(() => tab().url === "https://gone.example/", "the next");
        expect(tab().failed).toBe("gone.example didn't load");
        await fake.emit("Network.loadingFailed", { requestId: "L2", type: "Document", errorText: "net::ERR_NAME_NOT_RESOLVED" }, page.sessionId);
        await until(() => tab().failed === "There's no site at gone.example", "the reason");
        await fake.emit("Page.frameNavigated", { frame: { id: "T1", url: "http://localhost:3000/", loaderId: "L3" } }, page.sessionId);
        await until(() => tab().url === "http://localhost:3000/", "a page");
        expect(tab().failed).toBeUndefined();
        // nor is there anything to show of one that crashed
        await fake.emit("Inspector.targetCrashed", {}, page.sessionId);
        await until(() => tab().failed === "This page crashed", "the crash");
    });
});
