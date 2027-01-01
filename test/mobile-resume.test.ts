// The bundled phone core, talking to a live Cavvy. The two sockets on one link can fail independently.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import { buildComment, withComments } from "../src/transcript/review-comments";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => { machine = await startMachine(); }, 60_000);
afterEach(() => phone?.end());
afterAll(() => machine?.stop());

const session = () => phone.views.get("s");
const list = () => phone.views.get("list");
const windowSocket = () => [...phone.sockets.values()].find((x) => !x.watch && !x.lane);
const watch = () => [...phone.sockets.values()].find((x) => x.watch);
async function start(legacy = false) {
    phone = startPhone(machine, { legacy });
    await until(() => list()?.rows?.some((r: any) => r.id === machine.session));
    return until(() => windowSocket()?.ws.readyState === WebSocket.OPEN && windowSocket()!);
}
async function show(id: string) {
    phone.tell("open", "s", "session", JSON.stringify({ id }));
    phone.tell("open", "box", "box", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => session()?.turns?.length && !session().busy);
}
const times = (all: string[], method: string) => all.filter((m) => m === method).length;

test("Swift gets a separate picture socket on the same machine and window", async () => {
    const w = await start();
    const { url, protocols } = await phone.run("stream", { id: machine.session });
    expect(url).toBe(`ws://127.0.0.1:${machine.port}/browser-stream`);
    expect(protocols.length).toBe(3);
    expect(protocols[0]).toBe("cavvy.v1");
    expect(protocols[1] === "auth." + machine.token).toBe(true);
    expect(protocols[2] === "window." + phone.storage["cavvy.window"]).toBe(true);
    const pictures = new WebSocket(url, protocols);
    try {
        await until(() => pictures.readyState === WebSocket.OPEN);
        expect(pictures.protocol).toBe("cavvy.v1");
    } finally {
        pictures.close();
    }
    await show(machine.session);
    expect(windowSocket()).toBe(w);
});

test("the window and list share one sign-in; the first tap asks for the chat before one set of models", async () => {
    const w = await start();
    expect(phone.connects).toBe(1);
    expect(w.opens).toEqual([]);
    expect([...w.asked.values()]).not.toContain("models.list");
    await show(machine.session);
    await until(() => w.answers.includes("limits.get"));
    const asked = [...w.asked.values()];
    // Nothing shown, selected but opening, then actually readable.
    expect(times(asked, "session.shown")).toBe(3);
    for (const method of ["settings.get", "models.list", "providers.list", "limits.get"]) {
        expect(times(asked, method)).toBe(1);
        expect(asked.indexOf("session.open")).toBeLessThan(asked.indexOf(method));
    }
    const before = [...phone.sockets.keys()];
    phone.tell("shown", false);
    phone.tell("shown", true);
    await until(() => w.pongs && watch()?.pongs);
    expect([...phone.sockets.keys()]).toEqual(before);
    expect(times([...w.asked.values()], "models.list")).toBe(1);
    expect(times([...w.asked.values()], "session.shown")).toBe(5);
    expect(w.opens).toEqual([machine.session]);
    expect(session().problem).toBeUndefined();
}, 15_000);

test("launching just to check for notifications opens only the list until the first foreground", async () => {
    phone = startPhone(machine, { background: true });
    await until(() => list()?.machines[0].up);
    expect(windowSocket()).toBeUndefined();
    phone.tell("shown", true);
    const w = await until(() => windowSocket()?.ws.readyState === WebSocket.OPEN && windowSocket()!);
    expect(w.opens).toEqual([]);
    expect([...w.asked.values()]).not.toContain("models.list");
}, 15_000);

test("live rows on the server replace the saved list even while the computer is still connecting", async () => {
    const slow = "a".repeat(64);
    phone = startPhone(machine, { waitingFor: slow, storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: slow, platform: "darwin" },
            { key: "Box", name: "Box", id: machine.id, platform: "linux", via: slow },
        ]),
        "phone.recent": "Box",
    } });
    // The phone uses this machine's own complete answer when the list is
    // filtered to it. Never report it as empty before handing over its rows.
    const counts: number[] = [];
    const set = phone.views.set.bind(phone.views);
    phone.views.set = (key, v) => {
        if (key === "list" && v.machines[1]?.up && !v.machines[1].partial) counts.push(v.rows.length);
        return set(key, v);
    };
    await until(() => list()?.rows.some((r: any) => r.id === machine.session && r.machine === "Box"));
    expect(counts.length).toBeGreaterThan(0);
    expect(counts).not.toContain(0);
    expect(list().machines[0].note).toBe("Connecting");
    expect(list().machines[1].up).toBe(true);
    expect(list().early).toBeUndefined();
    await show(machine.session);
    expect(session().conn).toBe("open");
}, 15_000);

test("a server with only archived chats answers even when the computer goes offline", async () => {
    const slow = "a".repeat(64);
    const id = machine.session;
    await machine.handle("session.archive", { id, archived: true });
    try {
        phone = startPhone(machine, { waitingFor: slow, storage: {
            "phone.machines": JSON.stringify([
                { key: "Mac", name: "Mac", id: slow, platform: "darwin" },
                { key: "Box", name: "Box", id: machine.id, platform: "linux", via: slow },
            ]),
        } });
        phone.tell("line", [slow], false);
        await until(() => list()?.archived === 1 && list().machines[0].cut);
        expect(list().rows).toEqual([]);
        expect(list().loaded).toBe(false);
        expect(list().machines[1].up).toBe(true);
        expect(list().machines[1].partial).toBeUndefined();
    } finally {
        await machine.handle("session.archive", { id, archived: false });
    }
}, 15_000);

for (const known of [true, false]) test(`a new chat with ${known ? "a saved" : "no saved"} folder waits only for the machine it needs`, async () => {
    phone = startPhone(machine, { storage: {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: machine.id, platform: "darwin" }]),
        ...(known && { "phone.project.Mac": machine.cwd }),
    } });
    phone.tell("open", "home", "home", "{}");
    phone.tell("open", "box", "box", "{}");
    await phone.run("start.on", { on: "Mac" });
    await until(() => phone.views.get("home")?.cwd === machine.cwd && !phone.views.get("home").asking);
    const w = windowSocket()!;
    await until(() => w.answers.includes("projects.recent") && w.answers.includes("settings.get"));
    expect(await phone.run("state", {})).toMatchObject({ on: "Mac", home: machine.cwd });
    const asked = [...w.asked.values()];
    expect(times(asked, "projects.recent")).toBe(1);
    expect(times(asked, "projects.inspect")).toBe(1);
    expect(times(asked, "models.list")).toBe(1);
    if (known) {
        // The first inspection can't stand in for a later change made in Settings.
        phone.tell("open", "defaults", "page:defaults", JSON.stringify({ key: "Mac" }));
        await until(() => phone.views.get("defaults")?.sections?.length);
        const mode = phone.views.get("defaults").sections.flatMap((s: any) => s.rows).find((r: any) => r.id === "mode");
        const change = (value: string) => phone.run(mode.do[0], { ...mode.do[1], value });
        await change("plan");
        await until(() => times(w.answers, "projects.inspect") === 2);
        await change("default");
        await until(() => times(w.answers, "projects.inspect") === 3);
    }
}, 15_000);

test("the list stays up when a drop interrupts the first open, and that open finishes on its own", async () => {
    const w = await start(), listSocket = watch();
    const send = w.ws.send.bind(w.ws);
    w.ws.send = ((raw: string) => {
        if (JSON.parse(raw).method === "session.open") return w.ws.close();
        return send(raw);
    }) as WebSocket["send"];
    await show(machine.session);
    expect(w.opens).toEqual([machine.session]);
    expect(windowSocket()).not.toBe(w);
    expect(windowSocket()?.opens).toEqual([machine.session]);
    expect(watch()).toBe(listSocket);
    expect(session().error).toBeUndefined();
}, 15_000);

test("a chat going silent immediately after opening is recovered even with a healthy list", async () => {
    const w = await start(), listSocket = watch();
    w.silent = true;
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    void phone.run("activate", { id: machine.session });
    await until(() => session()?.turns?.length && !session().busy, 10_000);
    expect(w.pings).toBe(1);
    expect(windowSocket()).not.toBe(w);
    expect(windowSocket()?.opens).toEqual([machine.session]);
    expect(watch()).toBe(listSocket);
    expect(session().error).toBeUndefined();
}, 15_000);

test("the session title arriving before the stream stalls doesn't leave the chat loading", async () => {
    const w = await start(), listSocket = watch();
    const receive = w.ws.onmessage!.bind(w.ws);
    w.ws.onmessage = (ev) => {
        const { event } = JSON.parse(String(ev.data));
        receive(ev);
        // The real server sends this before the reply to session.open.
        if (event?.type === "sessions.upsert" && event.session.id === machine.session) w.silent = true;
    };
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    void phone.run("activate", { id: machine.session });
    await until(() => w.silent);
    expect(w.answers).not.toContain("session.open");
    await until(() => session()?.turns?.length && !session().busy, 10_000);
    expect(w.pings).toBe(1);
    expect(windowSocket()?.opens).toEqual([machine.session]);
    expect(watch()).toBe(listSocket);
    expect(session().error).toBeUndefined();
}, 15_000);

test("the chat can stop answering after a successful ping while it is still opening", async () => {
    const w = await start(), listSocket = watch();
    const send = w.ws.send.bind(w.ws);
    // Model an open on which the server still has work to do. Its WebSocket
    // can answer a ping first, then go silent before that work is done.
    w.ws.send = ((raw: string) => {
        if (JSON.parse(raw).method !== "session.open") return send(raw);
    }) as WebSocket["send"];
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    void phone.run("activate", { id: machine.session });
    await until(() => w.pongs === 1);
    expect(session().loading).toBe(true);
    w.silent = true;
    await until(() => session()?.turns?.length && !session().busy, 10_000);
    expect(w.pings).toBe(2);
    expect(windowSocket()).not.toBe(w);
    expect(windowSocket()?.opens).toEqual([machine.session]);
    expect(watch()).toBe(listSocket);
    expect(session().error).toBeUndefined();
}, 15_000);

test("an error returned by a connected server stays visible without repeatedly opening the chat", async () => {
    const w = await start();
    const socket = [...phone.sockets.entries()].find(([, s]) => s === w)![0];
    const send = w.ws.send.bind(w.ws);
    w.ws.send = ((raw: string) => {
        const { method, id } = JSON.parse(raw);
        if (method === "session.open" && w.opens.length === 1) {
            const error = { code: "disconnected", message: "Connection refused" };
            return queueMicrotask(() => phone.tell("socket", socket, "message", JSON.stringify({ id, error })));
        }
        return send(raw);
    }) as WebSocket["send"];
    phone.tell("open", "s", "session", JSON.stringify({ id: machine.session }));
    await phone.run("activate", { id: machine.session });
    await until(() => session()?.error || w.opens.length > 1);
    expect(w.opens).toEqual([machine.session]);
    expect(session().error).toBe("Connection refused");
}, 15_000);

test("a stream that silently stopped while hidden is replaced, and a healthy one on the same link stays", async () => {
    const w = await start(), listSocket = watch();
    await show(machine.session);
    const n = session().turns.length;
    await phone.run("typed", { id: machine.session, text: "Keep this draft" });
    phone.tell("shown", false);
    w.silent = true;
    await machine.handle("session.send", { id: machine.session, text: "While hidden" });
    phone.tell("shown", true);
    // A second report about the same return mustn't restart a pending probe.
    phone.tell("online");
    expect(w.pings).toBe(1);
    expect(session().turns).toHaveLength(n);
    await until(() => session().turns.length === n + 1 && !session().busy, 12_000);
    const turn = session().turns.at(-1);
    phone.tell("open", "last", "turn", JSON.stringify({ session: machine.session, turn }));
    await until(() => JSON.stringify(phone.views.get("last")?.rows)?.includes("quick overview"));
    expect(windowSocket()).not.toBe(w);
    expect(watch()).toBe(listSocket);
    expect(session().conn).toBe("open");
    expect(phone.views.get("box").text).toBe("Keep this draft");
}, 20_000);

test("continuing a draft after idle recovers a silent chat before Send and keeps the draft local", async () => {
    const w = await start(), listSocket = watch(), id = machine.session;
    await show(id);
    await phone.run("typed", { id, text: "Keep" });
    await until(() => w.answers.includes("session.draft") && w.answers.includes("limits.get"));
    const n = session().turns.length, pings = w.pings, sent = w.asked.size;
    w.silent = true;
    phone.idle();
    for (const text of ["Keep my", "Keep my draft"]) await phone.run("typed", { id, text });
    expect(w.pings).toBe(pings + 1);
    expect(w.asked.size).toBe(sent);
    expect(phone.views.get("box").text).toBe("Keep my draft");
    await until(() => windowSocket() !== w && windowSocket()?.answers.includes("session.open"), 12_000);
    expect(watch()).toBe(listSocket);
    expect(session().turns).toHaveLength(n);
    expect(phone.views.get("box").text).toBe("Keep my draft");
    expect([...windowSocket()!.asked.values()]).not.toContain("session.send");
}, 20_000);

for (const idle of [false, true]) test(`while reading ${idle ? "after idle" : "just after opening"}, only a change to the chat on screen checks its stream`, async () => {
    const other = (await machine.handle("session.create", { cwd: machine.cwd })).state.id;
    const w = await start(), listSocket = watch()!;
    await show(machine.session);
    await until(() => w.answers.includes("limits.get"));
    const n = session().turns.length, before = w.pings, events = listSocket.events;
    w.silent = true;
    if (idle) phone.idle();
    await machine.handle("session.send", { id: other, text: "Other chat" });
    await until(() => listSocket.events > events && list().rows.some((r: any) => r.id === other));
    expect(w.pings).toBe(before);
    await machine.handle("session.send", { id: machine.session, text: "Hello from the other window" });
    await until(() => session().turns.length === n + 1 && !session().busy, 12_000);
    expect(w.pings).toBe(before + 1);
    expect(windowSocket()).not.toBe(w);
    expect(watch()).toBe(listSocket);
    expect(session().conn).toBe("open");
}, 20_000);

test("a row delivered to both streams in either order needs no ping", async () => {
    const w = await start(), l = watch()!;
    await show(machine.session);
    await until(() => w.answers.includes("limits.get"));
    const row = (await machine.handle("sessions.list", {})).find((s: any) => s.id === machine.session);
    const windowId = [...phone.sockets].find(([, s]) => s === w)![0];
    const listId = [...phone.sockets].find(([, s]) => s === l)![0];
    const deliver = (socket: number, seq: number) => phone.tell("socket", socket, "message", JSON.stringify({
        event: { type: "sessions.upsert", session: { ...row, title: "Update " + seq }, seq },
    }));
    // When the window wins, the list's copy must not start a check. When
    // the list wins, the window's copy cancels the pending one.
    for (const [first, second, seq] of [[windowId, listId, 101], [listId, windowId, 102]] as const) {
        const before = [w.pings, l.pings];
        deliver(first, seq);
        await Bun.sleep(50);
        deliver(second, seq);
        await until(() => list().rows.some((s: any) => s.title === "Update " + seq));
        await Bun.sleep(1300);
        expect([w.pings, l.pings]).toEqual(before);
    }
}, 12_000);

test("the first session to catch up is the one on screen, and a server ignoring the upgrade still works", async () => {
    const current = (await machine.handle("session.create", { cwd: machine.cwd })).state.id;
    await machine.handle("session.send", { id: current, text: "On screen" });
    const w = await start(true);
    await show(machine.session);
    phone.tell("close", "s");
    phone.tell("close", "box");
    await show(current);
    phone.tell("shown", false);
    phone.away = true;
    phone.drop();
    await until(() => session().conn !== "open" && !list().machines[0].up);
    await machine.handle("session.send", { id: current, text: "Catch up" });
    phone.away = false;
    phone.tell("shown", true);
    await until(() => session().turns.length === 2 && !session().busy && list().machines[0].up);
    const back = windowSocket()!;
    expect(back).not.toBe(w);
    expect(back.opens).toEqual([current, machine.session]);
    expect(back.asked.get(0)).toBe("session.open");
    expect(times([...back.asked.values()], "models.list")).toBe(1);
    expect(new Set(session().turns).size).toBe(2);
}, 20_000);

test("a live session catches up with the handshake once; a stale position waits for the usual open", async () => {
    const id = machine.session;
    const { epoch, seq } = await machine.handle("session.open", { id });
    const testPosition = async (since: { epoch: string; seq: number }, early: boolean) => {
        const replies: any[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${machine.port}/ws`, [
            "cavvy.v1", `auth.${machine.token}`, `window.${"a".repeat(32)}`, `resume.${id}.${since.epoch}.${since.seq}`,
        ]);
        ws.onmessage = (e) => {
            const message = JSON.parse(String(e.data));
            if (message.id !== undefined) replies.push(message);
        };
        try {
            await until(() => ws.readyState === WebSocket.OPEN);
            if (early) expect(await until(() => replies[0])).toMatchObject({ id: 0, result: { resumed: true, seq, ops: [] } });
            const open = JSON.stringify({ id: 0, method: "session.open", params: { id, since } });
            ws.send(open);
            await until(() => replies.length);
            // The same request asked later is a new one.
            ws.send(open);
            await until(() => replies.length >= 2);
            ws.send(JSON.stringify({ id: 1, method: "sessions.lists", params: { limit: 1 } }));
            await until(() => replies.some((r) => r.id === 1));
            expect(replies.map((r) => r.id)).toEqual([0, 0, 1]);
            if (!early) expect(replies[0].result.state.id).toBe(id);
        } finally {
            ws.close();
        }
    };
    await testPosition({ epoch, seq }, true);
    await testPosition({ epoch: "another", seq }, false);
    await testPosition({ epoch, seq: seq + 1000 }, false);
}, 20_000);

test("the list can lose its stream alone and recover without interrupting the chat", async () => {
    const w = await start(), was = watch()!;
    await show(machine.session);
    phone.tell("shown", false);
    was.silent = true;
    phone.tell("shown", true);
    await until(() => watch() && watch() !== was && list().machines[0].up, 12_000);
    expect(w.pongs).toBe(1);
    expect(windowSocket()).toBe(w);
    expect(w.opens).toEqual([machine.session]);
    expect(session().conn).toBe("open");
}, 20_000);

test("a reconnect changes only the rows that differ from the last list, including removals and moves", async () => {
    const create = async () => {
        const id = (await machine.handle("session.create", { cwd: machine.cwd })).state.id;
        await machine.handle("session.send", { id, text: "Hello" });
        return id;
    };
    const moved = await create(), gone = await create(), local = await create();
    await start();
    const row = (id: string) => list().rows.find((r: any) => r.id === id);
    const first = phone.lists[0]!;
    expect(first.version).toBeString();
    expect(first.changes).toBeUndefined();
    // An event after that list mustn't change the copy it resumes from. This one
    // will be undone while offline, so the server need not send the row again.
    await machine.handle("session.pin", { id: machine.session, pinned: true });
    await until(() => row(machine.session)?.pinned);
    phone.tell("shown", false);
    phone.away = true;
    phone.drop();
    await until(() => !list().machines[0].up && !watch());
    await phone.run("pin", { id: local, on: true });
    await until(() => row(local)?.pinned);
    await machine.handle("session.pin", { id: machine.session, pinned: false });
    await machine.handle("session.archive", { id: moved, archived: true });
    await machine.handle("session.delete", { id: gone });
    const added = await create();
    phone.away = false;
    phone.tell("open", "archived", "archived", "{}");
    phone.tell("shown", true);
    await until(() => list().machines[0].up && row(added));
    const next = phone.lists[1]!;
    expect(next.changes).toMatchObject({ from: first.version, removed: [gone] });
    expect(next.sessions.some((s) => s.id === machine.session)).toBe(false);
    expect(next.sessions.some((s) => s.id === added)).toBe(true);
    expect(next.archived.some((s) => s.id === moved)).toBe(true);
    expect(phone.views.get("archived").rows.some((r: any) => r.id === moved)).toBe(true);
    expect(row(moved)).toBeUndefined();
    expect(row(gone)).toBeUndefined();
    expect(row(machine.session).pinned).toBeUndefined();
    expect(row(local).pinned).toBe(true);
    // Another connection took the server's last list. Ask from a now-stale position.
    const other = startPhone(machine, { background: true });
    try {
        await until(() => other.lists.length);
        expect(other.lists[0]!.changes).toBeUndefined();
        watch()!.ws.close();
        await until(() => phone.lists.length === 3 && list().machines[0].up);
        expect(phone.lists[2]!.changes).toBeUndefined();
        expect(row(added)).toBeDefined();
        expect(row(gone)).toBeUndefined();
        expect(row(local).pinned).toBe(true);
    } finally { other.end(); }
}, 20_000);

test("the phone fixture cancels cleared and replaced timers and releases the rest on exit", async () => {
    // Exercise the native half of the bridge. The real core ignores a stale
    // fire, hiding a host timer that still keeps the entire VM alive.
    phone = startPhone({ ...machine, script: `
        const fired = [];
        globalThis.phone = {
            start() {
                native.timer(1, 0);
                native.clearTimer(1);
                native.timer(2, 0);
                native.timer(2, 60_000);
                native.timer(3, 5);
            },
            open() {},
            fire(id) {
                fired.push(id);
                if (id === 3 && fired.length === 1) native.timer(3, 5);
                native.emit("ticks", JSON.stringify(fired));
            },
        };
    ` });
    await until(() => phone.views.get("ticks")?.length >= 2);
    expect(phone.views.get("ticks")).toEqual([3, 3]);
    expect([...phone.timers.keys()]).toEqual([2]);
    phone.end();
    expect(phone.timers.size).toBe(0);
});

test("draft presence is sent once for typing, again on reconnect, then released with the last attachment", async () => {
    const id = machine.session;
    const sent: boolean[] = [];
    const handle = machine.engine.handle;
    machine.engine.handle = (client, method, raw) => {
        if (method === "session.draft" && (raw as { id: string }).id === id) sent.push((raw as { present: boolean }).present);
        return handle.call(machine.engine, client, method, raw);
    };
    try {
        const w = await start();
        await show(id);
        for (let i = 1; i <= 31; i++) await phone.run("typed", { id, text: "x".repeat(i) });
        await until(() => w.answers.includes("session.draft"));
        w.ws.close();
        const next = await until(() => windowSocket() !== w && windowSocket()?.answers.includes("session.draft") && windowSocket()!, 12_000);
        expect(sent).toEqual([true, true]);
        const socket = [...phone.sockets].find(([, s]) => s === next)![0];
        phone.tell("socket", socket, "message", JSON.stringify({
            event: { type: "draft", sessionId: id, text: "", files: [{ name: "note.txt", data: btoa("a file") }] },
        }));
        const box = () => phone.views.get("box");
        await until(() => box().attachments.length === 1);
        expect(box().text).toBe("x".repeat(31));
        await phone.run("typed", { id, text: "" });
        await phone.run("detach", { id, file: box().attachments[0].id });
        await until(() => times(next.answers, "session.draft") === 2);
        expect(box().attachments).toHaveLength(0);
        expect(sent).toEqual([true, true, false]);
    } finally {
        machine.engine.handle = handle;
    }
}, 20_000);

test("the phone restores a steer after a command and keeps returned comments and files out of an answer", async () => {
    const w = await start(), id = machine.session;
    await show(id);
    const socket = [...phone.sockets].find(([, s]) => s === w)![0];
    const deliver = (event: object) => phone.tell("socket", socket, "message", JSON.stringify({ event: { sessionId: id, ...event } }));
    const box = () => phone.views.get("box");
    await phone.run("typed", { id, text: "!pwd" });
    deliver({ type: "draft", text: "one more", after: true });
    expect(box().text).toBe("!pwd");
    await phone.run("typed", { id, text: "use this" });
    await until(() => box().text === "use this\n\none more");
    const ask = { kind: "question", id: "question-1", question: "Which?", options: [] };
    let seq = 10_000;
    const asks = (interactions: object[]) => deliver({ type: "session.ops", seq: ++seq, ops: [{ op: "state", patch: { interactions } }] });
    asks([ask]);
    await until(() => box().answering?.id === ask.id);
    const first = box().rev;
    const note = buildComment({ id: "old", path: "note.txt", lines: [{ t: "add", text: "new", b: 1 }], text: "explain this" })!;
    deliver({
        type: "draft", text: withComments("earlier", [note]),
        images: [{ mediaType: "image/png", data: "AA==" }], files: [{ name: "note.txt", data: btoa("example") }],
    });
    await until(() => box().rev > first);
    expect(box().text).toBe("");
    expect(box().attachments).toEqual([]);
    expect(box().comments).toEqual([]);
    asks([]);
    await until(() => !box().answering);
    expect(box().text).toBe("earlier\nuse this\n\none more");
    expect(box().attachments.map((a: any) => a.name)).toEqual(["image", "note.txt"]);
    expect(box().comments).toHaveLength(1);
    expect(box().comments[0]).toMatchObject({ path: "note.txt", start: 1, text: "explain this" });
    expect(box().comments[0].id).not.toBe(note.id);
}, 15_000);

test("a sender on a renamed server opens by its own id, even while the computer's list is late", async () => {
    const host = "a".repeat(64);
    phone = startPhone(machine, { waitingFor: host, storage: {
        "phone.machines": JSON.stringify([
            { key: "Mac", name: "Laptop", id: host, platform: "darwin" },
            { key: "node 2", name: "Lab", as: "box", id: machine.id, platform: "linux", via: host },
        ]),
        "phone.recent": "node 2",
    } });
    const id = machine.session;
    await until(() => list()?.rows.some((r: any) => r.id === id && r.machine === "node 2"));
    const sender = (session: string, from: string) => phone.run("peer.open", { session, from });
    // A sender on the computer, before its row is listed. A message there links back to the server.
    await show(id);
    const socket = [...phone.sockets].find(([, s]) => s.opens.includes(id))![0];
    const quoted = {
        id: "quoted", status: "done",
        prompt: { from: { id: "mac/other", title: "From home" }, text: "Hello" },
        blocks: [{ t: "peer", id: "note", from: { id: "same-machine", title: "Neighbor" }, text: "x".repeat(901) }],
    };
    phone.tell("socket", socket, "message", JSON.stringify({
        event: { type: "session.ops", sessionId: id, seq: 10001, ops: [{ op: "reset", turns: [quoted] }] },
    }));
    await until(() => session().turns.at(-1) === quoted.id);
    phone.tell("open", "quote", "turn", JSON.stringify({ session: id, turn: quoted.id }));
    const view = await until(() => phone.views.get("quote")?.prompt?.peer && phone.views.get("quote"));
    const prompt = view.prompt.peer, later = view.rows.find((r: any) => r.k === "peer");
    expect([prompt.on, prompt.long, later.on, later.long]).toEqual(["mac", undefined, undefined, true]);
    expect(await phone.run(prompt.do[0], prompt.do[1])).toEqual({ open: "other" });
    await expect(sender("other", "Lab/" + id)).rejects.toThrow("Couldn't locate this chat");
    await expect(sender("other", id)).rejects.toThrow("Couldn't locate this chat");
    await expect(sender("other", "box/other")).rejects.toThrow("Couldn't locate this chat");
    for (const bad of ["box/", "/chat", "box/extra/chat", "unknown/" + id]) {
        await expect(sender("other", bad)).rejects.toThrow("Couldn't locate this chat");
    }
    const target = await sender("other", "box/" + id);
    expect(target).toEqual({ open: id });
    await show(target.open);
    expect(session().machine).toBe("node 2");
    expect(await phone.run(later.do[0], later.do[1])).toEqual({ open: "same-machine" });
    await expect(sender("other", "same-machine")).rejects.toThrow("Couldn't locate this chat");
}, 15_000);
