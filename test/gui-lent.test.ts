// A session on a server that uses this computer's Simulator, in a window on that server (gui/src/lib/lent.ts,
// lent-stream.ts): the pane speaks of the session it shows, this computer's Cavvy of its own session for it, and
// none of it is in the window unless it's on a server.

import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { lentBrowserStream, lentStream } from "../gui/src/lib/lent-stream";

function setup(o: { guest?: string; open?: () => Promise<string | undefined> } = {}) {
    const sent: [string, string, unknown][] = [];
    let frame: ((f: any) => void) | undefined;
    let guest = o.guest;
    const none: [string, string | undefined][] = [];
    let opened = 0;
    const stream = lentStream(
        {
            state: "open",
            connect: async () => {},
            close: () => {},
            onState: () => () => {},
            onEvent: () => () => {},
            onSimulatorFrame: (fn: (f: any) => void) => ((frame = fn), () => {}),
            notify: (method: string, params: unknown) => void sent.push(["notify", method, params]),
            call: async (method: string, params: unknown) => (sent.push(["call", method, params]), { status: "off", devices: [] }),
        } as never,
        {
            session: () => "there",
            guest: () => guest,
            open: async () => {
                opened++;
                guest = await (o.open ?? (async () => "here"))();
                return guest;
            },
            outlook: async () => ({ status: "off", devices: [], device: { udid: "AAAA", name: "iPhone 17", runtime: "iOS 27.0", state: "booted", kind: "iphone" } }),
            none: (session, state) => void none.push([session, state.error]),
        },
    );
    return { stream, sent, none, frame: (f: object) => frame!(f), opened: () => opened };
}

test("what the pane asks of the session it shows is asked of this computer's session for it, and its pictures come back as that session's", async () => {
    const { stream, sent, frame, opened } = setup({ guest: "here" });
    await stream.call("simulator.watch", { id: "there", side: 800 });
    stream.notify("simulator.input", { id: "there", input: { kind: "button", name: "home" } });
    expect(sent).toEqual([
        ["call", "simulator.watch", { id: "here", side: 800 }],
        ["notify", "simulator.input", { id: "here", input: { kind: "button", name: "home" } }],
    ]);
    expect(opened()).toBe(0);
    const got: any[] = [];
    stream.onSimulatorFrame((f) => void got.push(f));
    frame({ sessionId: "here", frameId: "f1", width: 2, height: 2, data: new Uint8Array(1) });
    // Another session's pictures aren't this pane's.
    frame({ sessionId: "other", frameId: "f2", width: 2, height: 2, data: new Uint8Array(1) });
    expect(got.map((f) => [f.sessionId, f.frameId])).toEqual([["there", "f1"]]);
});

test("a session that's only looked at has nothing made for it on this computer: the pane shows what could be started, and there's one once the user starts or chooses a device", async () => {
    const { stream, sent, opened } = setup();
    // Input with nothing to send it to goes nowhere, a pane that goes away asks for nothing, and one that shows
    // (it watches as soon as it's on screen, in every session the user passes through) is told what could be started.
    stream.notify("simulator.ack", { id: "there", frameId: "f" });
    expect(await stream.call("simulator.unwatch", { id: "there" })).toBeNull();
    expect((await stream.call("simulator.watch", { id: "there", side: 800 })).device?.name).toBe("iPhone 17");
    expect([sent.length, opened()]).toEqual([0, 0]);
    // The user's own doing: there's one from here on, and what's asked next is asked of it.
    await stream.call("simulator.command", { id: "there", command: "select", udid: "AAAA" });
    await stream.call("simulator.watch", { id: "there", side: 800 });
    expect(opened()).toBe(1);
    expect(sent.map((x) => [x[1], (x[2] as { id: string }).id])).toEqual([["simulator.command", "here"], ["simulator.watch", "here"]]);
});

test("when this computer has none to lend, the pane is told so, not left waiting", async () => {
    const off = setup({ open: async () => undefined });
    expect(await off.stream.call("simulator.command", { id: "there", command: "boot" })).toEqual({ status: "unavailable", error: "This Mac's Simulator isn't available now.", devices: [] });
    expect(off.none).toEqual([["there", "This Mac's Simulator isn't available now."]]);
    expect(off.sent).toEqual([]);
    const full = setup({ open: async () => Promise.reject(new Error("This Mac's Simulator is already in use by 30 sessions on box.")) });
    await expect(full.stream.call("simulator.command", { id: "there", command: "boot" })).rejects.toThrow("already in use");
    expect(full.none).toEqual([["there", "This Mac's Simulator is already in use by 30 sessions on box."]]);
});

test("it's part of the servers code: the window's own code only leaves room for it, and answers go to this computer only for its own sessions", () => {
    const read = (f: string) => readFileSync(new URL(`../gui/src/${f}`, import.meta.url), "utf8");
    expect(read("components/Servers.tsx")).toContain('import "../lib/lent";');
    // In a window on this computer, it's loaded once another machine's session is shown.
    expect(read("components/RightPanel.tsx")).toContain('import("../lib/lent")');
    // Never imported outright by the window's own code (the Browser pane, loaded when shown, loads it for such a session).
    for (const f of ["state/simulator.ts", "state/browser.ts", "state/actions.ts", "components/Composer.tsx", "components/SimulatorPane.tsx", "components/BrowserPane.tsx"]) expect(read(f)).not.toMatch(/(from |import )"[./]*lib\/lent"/);
    // An answer goes to this computer's Cavvy only for a session this computer said is its own; any other goes
    // where the window's sessions are.
    expect(read("state/actions.ts")).toContain('(far.rpc?.(id) ?? rpc).call("session.respond"');
    expect(read("lib/lent.ts")).toContain("far.rpc = (id) => (sessionOf.has(id) ? h : undefined);");
    // One card at a time: each takes the number keys and Esc, so two showing would both be answered by one press.
    const composer = read("components/Composer.tsx");
    expect(composer.split("<InteractionTab ").length).toBe(3);
    expect(composer).toContain("when={far.asks?.(p.sessionId ?? \"\")}\n                    fallback={");
});

test("Esc doesn't stop the turn of a session this computer asks something for: the card is what it answers", () => {
    // The window's Esc stops a working session unless it asks something. What this computer asks for a session on a
    // server isn't among that session's own asks, so it's counted beside them.
    const app = readFileSync(new URL("../gui/src/App.tsx", import.meta.url), "utf8");
    const stop = app.split("\n").find((l) => l.includes('action === "app:interrupt"'))!;
    expect(stop).toContain("!active()?.view.state.interactions.length");
    expect(stop).toContain("!(app.activeId && far.asks?.(app.activeId))");
});

test("lentBrowserStream sends commands to this Mac's guest session when native without opening a server picture stream, and falls back to server stream when not native", async () => {
    const serverSent: [string, string, unknown][] = [];
    const macSent: [string, unknown][] = [];
    let serverConnected = 0;
    let isNative = true;
    let guest: string | undefined;
    let opened = 0;
    const stream = lentBrowserStream(
        {
            state: "open",
            connect: async () => void serverConnected++,
            close: () => {},
            onState: () => () => {},
            onEvent: () => () => {},
            onFrame: () => () => {},
            notify: (m: string, p: unknown) => void serverSent.push(["notify", m, p]),
            call: async (m: string, p: unknown) => (serverSent.push(["call", m, p]), { status: "ready", tabs: [] }),
        } as never,
        {
            state: "open",
            onState: () => () => {},
            call: async (m: string, p: unknown) => (macSent.push([m, p]), { status: "ready", tabs: [] }),
        } as never,
        {
            session: () => "there",
            native: () => isNative,
            guest: () => guest,
            open: async () => ((opened++), (guest = "mac-guest")),
            none: () => {},
        },
    );
    await stream.connect();
    expect(serverConnected).toBe(0);
    // Watching while native opens no server stream and creates no guest session.
    await stream.call("browser.watch", { id: "there", width: 800, height: 600, scale: 2 });
    expect([serverSent.length, macSent.length, opened]).toEqual([0, 0, 0]);
    // Typing an address opens the Mac guest session and sends browser.command to the Mac.
    await stream.call("browser.command", { id: "there", command: "goto", url: "http://localhost:3000" });
    expect(opened).toBe(1);
    expect(macSent).toEqual([["browser.command", { id: "mac-guest", command: "goto", url: "http://localhost:3000" }]]);
    expect(serverSent).toEqual([]);
    // When not native (tabs in server Chrome), calls go to the server stream.
    isNative = false;
    await stream.call("browser.command", { id: "there", command: "reload" });
    expect(serverConnected).toBe(1);
    expect(serverSent).toEqual([["call", "browser.command", { id: "there", command: "reload" }]]);
});

test("a command sent before it's known whether this Mac lends the browser waits for the answer, and goes to the Mac", async () => {
    const sent: string[] = [];
    let isNative = false;
    const side = (name: string) => ({ state: "open", connect: async () => {}, close: () => {}, onState: () => () => {}, onEvent: () => () => {}, onFrame: () => () => {}, notify: () => {}, call: async (m: string) => (sent.push(`${name} ${m}`), { status: "ready", tabs: [] }) }) as never;
    const stream = lentBrowserStream(side("server"), side("mac"), {
        session: () => "there",
        native: () => isNative,
        guest: () => "mac-guest",
        open: async () => "mac-guest",
        none: () => {},
        known: async () => void (isNative = true),
    });
    await stream.call("browser.command", { id: "there", command: "goto", url: "http://localhost:3000" });
    expect(sent).toEqual(["mac browser.command"]);
});
