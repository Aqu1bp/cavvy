// The first screen of a large list is usable while the rest is coming. It can't
// tell us that anything was deleted, even when the connection dies right there.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
const replies = Array.from({ length: 40 }, (_, i) => `Reply number ${i} ${"read this ".repeat(250)}end of reply ${i}`);
beforeAll(async () => {
    machine = await startMachine({ older: 88, archived: 8, conversations: [replies, ["old ".repeat(35_000), "Newest reply"]] });
    await machine.handle("session.pin", { id: machine.older[0], pinned: true });
}, 60_000);
afterEach(() => phone?.end());
afterAll(() => machine?.stop());
const list = () => phone.views.get("list");

test("a desktop and phone resume their own lists independently, with a full list on a stale version or different sign-in", async () => {
    const list = (who: { phone: string } | { signedInAs: string }, since = "", refresh?: string[]) =>
        machine.engine.handle({ ...who, send() {}, subs: new Set() }, "sessions.lists", { since, refresh });
    const desktop = { signedInAs: "desktop" }, mobile = { phone: "phone" };
    await until(async () => (await machine.handle("sessions.list", {})).find((s: { id: string; status: string }) => s.id === machine.session && s.status === "idle"));
    const a = await list(desktop);
    const b = await list(mobile);
    expect(a.sessions.length).toBeGreaterThan(80);
    expect(a.version).toBeDefined();
    const id = machine.older[0]!;
    const again = await list(desktop, a.version, [id]);
    expect(again.changes?.from).toBe(a.version);
    expect(again.sessions.map((s) => s.id)).toEqual([id]);
    expect(again.archived).toEqual([]);
    expect((await list(mobile, b.version)).changes?.from).toBe(b.version);
    const other = await list({ signedInAs: "another" }, again.version);
    expect(other.changes).toBeUndefined();
    expect(other.sessions).toEqual(a.sessions);
    expect((await list(desktop, a.version)).changes).toBeUndefined();
});

test("connecting the phone never tries to mount a desktop sidebar", async () => {
    // The desktop retries this lookup every 250 ms when its window isn't drawn yet.
    const probe = `
        const query = document.querySelector;
        document.querySelector = (selector) => {
            if (selector === ".win-rail") native.store("sidebar", "looked");
            return query.call(document, selector);
        };
    `;
    phone = startPhone({ ...machine, script: machine.script + "\n;" + probe });
    await until(() => list()?.rows.length);
    expect(phone.storage.sidebar).toBeUndefined();
});

// Allow frames, but never fire the timer for the rest of the list.
function holdRemainder() {
    phone.allowTimer = (ms) => ms < 100;
}
function chatErrors() {
    const errors: string[] = [];
    const set = phone.views.set.bind(phone.views);
    phone.views.set = (key, v) => {
        if (key === "chat" && v.error) errors.push(v.error);
        return set(key, v);
    };
    return errors;
}

test("a long chat opens at its latest reply and can read back in order after losing the connection", async () => {
    phone = startPhone(machine);
    const id = machine.older[0]!;
    await until(() => list()?.rows?.some((r: any) => r.id === id));
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    const chat = () => phone.views.get("chat");
    const tail: string[] = await until(() => chat()?.turns?.length && chat().turns);
    expect(tail.length).toBeGreaterThan(1);
    expect(tail.length).toBeLessThan(9);
    expect(chat().earlier + tail.length).toBe(40);
    const read = async (index: number) => {
        const turn = chat().turns[index];
        phone.tell("open", turn, "turn", JSON.stringify({ session: id, turn }));
        return until(() => JSON.stringify(phone.views.get(turn)?.rows));
    };
    expect(await read(tail.length - 1)).toContain("end of reply 39");
    const w = [...phone.sockets.values()].find((s) => !s.watch)!;
    w.ws.close();
    const back = await until(() => [...phone.sockets.values()].find((s) => s !== w && s.answers.includes("session.open")));
    expect([...back.asked.values()]).not.toContain("session.turnsAhead");
    for (const on of [true, false, true]) await phone.run("readingUp", { id, on });
    await until(() => back.answers.includes("session.turnsAhead"));
    expect(chat().turns).toEqual(tail);
    expect(await phone.run("earlier", { id })).toBe(true);
    expect(back.answers.filter((a) => a === "session.turnsAhead")).toHaveLength(1);
    expect(back.answers).not.toContain("session.turns");
    await until(() => chat().turns.length === 40);
    expect(new Set(chat().turns).size).toBe(40);
    expect(chat().turns.slice(-tail.length)).toEqual(tail);
    for (let i = 0; i < 40; i++) expect(await read(i)).toContain(`end of reply ${i}`);
}, 20_000);

test("a very large previous reply can't delay the latest one", async () => {
    phone = startPhone(machine);
    const id = machine.older[1]!;
    await until(() => list()?.rows?.length === 89);
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    const chat = await until(() => phone.views.get("chat")?.turns?.length && phone.views.get("chat"));
    expect(chat.turns).toHaveLength(1);
    expect(chat.earlier).toBe(1);
    const w = [...phone.sockets.values()].find((s) => !s.watch)!;
    await phone.run("readingUp", { id, on: true });
    await until(() => w.answers.includes("session.turnsAhead"));
    expect(await phone.run("earlier", { id })).toBe(true);
    expect(w.answers).toContain("session.turns");
    await until(() => phone.views.get("chat").turns.length === 2);
}, 15_000);

test("a list handed to the phone as complete contains all the rows, even between updates", async () => {
    phone = startPhone(machine);
    const frames: number[] = [];
    const set = phone.views.set.bind(phone.views);
    phone.views.set = (id, v) => {
        if (id === "list" && v.loaded && !v.machines[0]?.partial) frames.push(v.rows.length);
        return set(id, v);
    };
    await until(() => list()?.rows?.length === 89 && list().archived === 8);
    expect(frames).toContain(89);
    expect(frames.filter((n) => n !== 89)).toEqual([]);
}, 15_000);

test("recent and pinned sessions arrive first; pruning saved chats waits for both complete lists", async () => {
    const kept = new Map([...machine.older, ...machine.archived, "gone"].map((id) => [`Mac/${id}`, "kept"]));
    phone = startPhone(machine, { kept });
    holdRemainder();
    const first = await until(() => phone.lists[0]);
    expect(first.partial).toBe(true);
    expect(first.sessions.length).toBeLessThan(30);
    const ids = first.sessions.map((s) => s.id);
    expect(ids).toContain(machine.session);
    expect(ids).toContain(machine.older[0]!);
    expect(first.archived).toEqual([]);
    // A change between the first screen and the complete list must survive.
    await machine.handle("session.pin", { id: machine.older[0], pinned: false });
    phone.tell("open", "past", "archived", "{}");
    expect(phone.views.get("past").loading).toBe("Loading…");
    await until(() => list()?.rows?.length === 89 && list().archived === 8 && !kept.has("Mac/gone"));
    expect(phone.lists[1]!.changes?.from).toBe(first.version);
    expect(phone.views.get("past").loading).toBeUndefined();
    expect(new Set(list().rows.map((r: any) => r.id)).size).toBe(89);
    await until(() => list().rows.every((r: any) => !r.pinned));
    expect(kept.size).toBe(96);
}, 15_000);

test("opening Archived before the first screen requests its rows as soon as possible", async () => {
    phone = startPhone(machine);
    holdRemainder();
    phone.tell("open", "past", "archived", "{}");
    expect(phone.views.get("past").loading).toBe("Loading…");
    await until(() => phone.views.get("past").rows.length === 8);
    expect(phone.views.get("past").loading).toBeUndefined();
    expect(phone.requests).toEqual(["sessions.lists", "sessions.lists"]);
}, 15_000);

for (const destination of ["chat", "archive"]) test(`opening the ${destination} from the first screen releases the remaining rows without the timer`, async () => {
    phone = startPhone(machine);
    holdRemainder();
    await until(() => list()?.machines[0]?.up && list().rows.length);
    expect(phone.lists[0]?.partial).toBe(true);
    expect(phone.requests).toEqual(["sessions.lists"]);
    if (destination === "chat") {
        const id = machine.session;
        phone.tell("open", "chat", "session", JSON.stringify({ id }));
        await phone.run("activate", { id });
    } else phone.tell("open", "past", "archived", "{}");
    await until(() => list().rows.length === 89 && list().archived === 8);
    expect(phone.requests).toEqual(destination === "chat"
        ? ["sessions.lists", "session.open", "sessions.lists"] : ["sessions.lists", "sessions.lists"]);
    expect(phone.lists).toHaveLength(2);
}, 15_000);

test("the first screen survives a drop and the rest comes on the next socket", async () => {
    phone = startPhone(machine);
    await until(() => list()?.machines[0]?.up && list().rows.length);
    expect(phone.lists[0]?.partial).toBe(true);
    const watch = [...phone.sockets.values()].find((s) => s.watch)!;
    watch.ws.close();
    await until(() => [...phone.sockets.values()].some((s) => s.watch && s !== watch)
        && list().machines[0].up && list().rows.length === 89 && list().archived === 8);
    expect(phone.lists.at(-1)?.partial).toBeUndefined();
}, 15_000);

test("a live change followed by silence can't leave Archived waiting for the rest of the list", async () => {
    phone = startPhone(machine);
    const allow = phone.allowTimer;
    // Hold only the request for remaining rows. The connection check must run.
    phone.allowTimer = (ms) => ms < 100 || ms > 750;
    await until(() => list()?.machines[0]?.up && list().rows.length);
    phone.allowTimer = allow;
    const watch = [...phone.sockets.values()].find((s) => s.watch)!;
    const receive = watch.ws.onmessage!.bind(watch.ws);
    watch.ws.onmessage = (ev) => {
        receive(ev);
        if (JSON.parse(String(ev.data)).event?.type === "sessions.upsert") watch.silent = true;
    };
    const send = watch.ws.send.bind(watch.ws);
    watch.ws.send = ((raw: string) => {
        if (JSON.parse(raw).method !== "sessions.lists") return send(raw);
        // Only the intervening update gets through.
        void machine.handle("session.rename", { id: machine.session, title: "New gate" });
    }) as WebSocket["send"];
    phone.tell("open", "past", "archived", "{}");
    await until(() => watch.silent);
    expect(phone.views.get("past").loading).toBe("Loading…");
    await until(() => phone.views.get("past").rows.length === 8, 10_000);
    expect(phone.views.get("past").loading).toBeUndefined();
    expect(watch.pings).toBe(1);
    expect(list().rows.find((r: any) => r.id === machine.session).title).toBe("New gate");
}, 15_000);

test("a notification can open a chat outside the first screen without a spurious error", async () => {
    phone = startPhone(machine);
    holdRemainder();
    const id = machine.older[4]!;
    const errors = chatErrors();
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.lists.length > 0);
    expect(phone.lists[0]!.partial).toBe(true);
    expect(phone.lists[0]!.sessions.some((s) => s.id === id)).toBe(false);
    expect(errors).toEqual([]);
    await until(() => phone.views.get("chat")?.turns?.length);
    expect(errors).toEqual([]);
    expect(phone.requests).toEqual(["sessions.lists", "sessions.lists", "session.open"]);
}, 15_000);

test("a saved row opens offline even before the core has any list", async () => {
    const id = machine.older[5]!;
    const snap = await machine.handle("session.open", { id });
    const kept = new Map([[`Mac/${id}`, JSON.stringify(snap)]]);
    phone = startPhone(machine, { kept, away: true });
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id, on: "Mac" });
    expect(list().rows.length).toBe(0);
    expect(phone.views.get("chat").turns).toHaveLength(1);
    expect(phone.views.get("chat").error).toBeUndefined();
    phone.away = false;
    phone.tell("online");
    await until(() => phone.views.get("chat").conn === "open" && list().rows.length === 89);
    expect(phone.views.get("chat").turns).toHaveLength(1);
}, 15_000);

test("a saved chat and its terminal know their machine while the list is still on its way", async () => {
    const id = machine.older[5]!;
    const snap = await machine.handle("session.open", { id });
    const kept = new Map([[`Mac/${id}`, JSON.stringify(snap)]]);
    const gate = Promise.withResolvers<void>();
    const handle = machine.engine.handle;
    machine.engine.handle = async function (client, method, params) {
        if (method === "sessions.lists") await gate.promise;
        return handle.call(this, client, method, params);
    };
    try {
        phone = startPhone(machine, { kept, away: true });
        phone.tell("open", "chat", "session", JSON.stringify({ id }));
        await phone.run("activate", { id, on: "Mac" });
        phone.tell("open", "panel", "terminals", JSON.stringify({ id }));
        const panel = () => phone.views.get("panel");
        expect(phone.views.get("chat")).toMatchObject({ machine: "Mac", on: "Mac" });
        expect(panel()).toMatchObject({ cwd: snap.state.cwd, on: "Mac", ready: false });
        phone.away = false;
        phone.tell("online");
        await until(() => panel().ready);
        expect(list().rows).toEqual([]);
        expect(panel()).toMatchObject({ cwd: snap.state.cwd, on: "Mac", name: "Mac" });
        await phone.run("gh.enter", { session: id });
        expect(JSON.parse(phone.storage["phone.github"]!)).toEqual({ on: "Mac", cwd: snap.state.cwd });
        gate.resolve();
        await until(() => list().rows.some((r: any) => r.id === id));
        expect(panel().on).toBe("Mac");
    } finally {
        gate.resolve();
        machine.engine.handle = handle;
    }
}, 15_000);

test("a notification that beats the saved rows still opens the offline copy", async () => {
    const id = machine.older[7]!;
    const snap = await machine.handle("session.open", { id });
    const kept = new Map([[`Mac/${id}`, JSON.stringify(snap)]]);
    const storage = {
        "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: machine.id, platform: "darwin" }]),
        "phone.kept.Mac": JSON.stringify(await machine.handle("sessions.list", {})),
    };
    phone = startPhone(machine, { storage, kept, away: true });
    const errors = chatErrors();
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => list()?.machines[0]?.note === "Offline" && phone.views.get("chat")?.turns?.length);
    expect(phone.views.get("chat").turns).toHaveLength(1);
    expect(phone.views.get("chat").error).toBeUndefined();
    expect(errors).toEqual([]);
    phone.away = false;
    phone.tell("online");
    await until(() => phone.views.get("chat").conn === "open" && phone.requests.includes("session.open"));
    expect(phone.requests.filter((r) => r === "session.open")).toHaveLength(1);
}, 15_000);

test("a notification whose session isn't listed gets an error after the complete list", async () => {
    phone = startPhone(machine);
    const id = "not-listed";
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id, on: "unknown" });
    await until(() => list()?.rows.length === 89);
    expect(phone.views.get("chat").loading).toBe(false);
    expect(phone.views.get("chat").error).toBe("Couldn't find this session.");
    expect(phone.requests).not.toContain("session.open");
}, 15_000);

test("an unreachable machine without saved rows isn't an empty history, and can be refreshed immediately", async () => {
    phone = startPhone(machine, { away: true });
    const allow = phone.allowTimer;
    holdRemainder();
    await until(() => list()?.machines[0]?.note === "Offline");
    expect(list().rows).toHaveLength(0);
    expect(list().loaded).toBe(false);
    phone.allowTimer = allow;
    phone.away = false;
    await phone.run("refresh", {});
    await until(() => list()?.rows.length && list().loaded);
    expect(list().machines[0].up).toBe(true);
    expect(list().rows.some((r: any) => r.id === machine.session)).toBe(true);
}, 15_000);

for (const retry of ["on its own", "on Try again"]) {
    test(`a rejected list connection stops showing Loading and opens the notification ${retry}`, async () => {
        // The phone reached its local port, but the machine never accepted the WebSocket.
        const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
        try {
            const via = { ...machine, port: closed.port! };
            const id = machine.session;
            phone = startPhone(via);
            if (retry === "on Try again") holdRemainder();
            phone.tell("open", "chat", "session", JSON.stringify({ id }));
            phone.tell("open", "past", "archived", "{}");
            await phone.run("activate", { id });
            const chat = () => phone.views.get("chat");
            await until(() => list()?.machines[0]?.note === "Offline" && chat()?.error);
            expect(chat().loading).toBe(false);
            expect(chat().error).toBe("Can't reach that machine.");
            expect(phone.views.get("past").loading).toBe("Waiting for connection");
            expect(phone.requests).not.toContain("session.open");
            via.port = machine.port;
            if (retry === "on Try again") await phone.run("activate", { id });
            await until(() => chat()?.turns?.length && list()?.archived === 8);
            expect(chat().id).toBe(id);
            const row = list().rows.find((r: any) => r.id === id);
            expect(chat().title).toBe(row.title);
            expect(chat().title.length).toBeGreaterThan(0);
            expect(chat().project).toBe("project");
            expect(chat().error).toBeUndefined();
            expect(phone.requests.filter((r) => r === "session.open")).toHaveLength(1);
        } finally { closed.stop(true); }
    }, 15_000);
}

test("a row arriving after leaving a notification doesn't reopen the chat", async () => {
    phone = startPhone(machine, { away: true });
    const id = machine.older[6]!;
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => list()?.machines[0]?.note === "Offline");
    await phone.run("leave", {});
    phone.away = false;
    phone.tell("online");
    await until(() => list().rows.length === 89);
    expect(phone.requests).not.toContain("session.open");
}, 15_000);

test("switching chats while a notification waits opens just the one still on screen", async () => {
    phone = startPhone(machine);
    holdRemainder();
    const id = machine.older[8]!;
    const picked = machine.session;
    await until(() => list()?.machines[0]?.partial);
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    phone.tell("open", "next", "session", JSON.stringify({ id: picked }));
    await phone.run("activate", { id: picked });
    await until(() => list().rows.length === 89 && phone.views.get("next")?.turns?.length);
    expect([...phone.sockets.values()].flatMap((s) => s.opens)).toEqual([picked]);
}, 15_000);

test("a background refresh asks for every row in one go", async () => {
    phone = startPhone(machine, { background: true });
    await until(() => list()?.machines[0]?.up && list().rows.length === 89 && list().archived === 8);
    expect(phone.lists).toHaveLength(1);
    expect(phone.lists[0]?.partial).toBeUndefined();
}, 15_000);

for (const stalled of [false, true]) test(stalled
    ? "a stalled chat can't keep an older server's list from coming back"
    : "returning to a chat on an older server asks for it before downloading both full lists", async () => {
    phone = startPhone(machine, { background: true, legacy: true });
    await until(() => list()?.rows?.length === 89 && list().archived === 8);
    expect(phone.lists[0]?.version).toBeUndefined();
    phone.tell("shown", true);
    const id = machine.session;
    phone.tell("open", "chat", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    const chat = () => phone.views.get("chat");
    await until(() => chat()?.turns?.length);
    phone.tell("shown", false);
    phone.away = true;
    phone.drop();
    await until(() => chat().conn !== "open" && !list().machines[0].up);
    phone.requests.length = 0;
    phone.away = false;
    phone.windowOpen = (ready) => { if (!stalled) setTimeout(ready, 900); };
    phone.tell("shown", true);
    await until(() => list().machines[0].up);
    expect(phone.requests).toEqual(stalled ? ["sessions.lists"] : ["session.open", "sessions.lists"]);
    expect(chat().conn === "open").toBe(!stalled);
    expect(list().rows).toHaveLength(89);
    expect(list().archived).toBe(8);
}, 15_000);

test("leaving immediately saves the complete list, including the last change", async () => {
    phone = startPhone(machine);
    await until(() => list()?.rows?.length === 89);
    const id = machine.older[2]!;
    await machine.handle("session.pin", { id, pinned: true });
    await until(() => list().rows.find((r: any) => r.id === id)?.pinned);
    phone.tell("shown", false);
    const { storage } = phone;
    phone.end();
    phone = startPhone(machine, { storage, away: true });
    await until(() => list()?.machines[0]?.note === "Offline");
    expect(list().rows.length).toBe(89);
    expect(list().rows.find((r: any) => r.id === id)?.pinned).toBe(true);
    expect(list().archived).toBe(8);
}, 15_000);

test("relaunch reuses saved rows but rechecks edits, including one undone while the app was gone", async () => {
    const id = machine.older[1]!;
    phone = startPhone(machine);
    await until(() => list()?.rows?.length === 89);
    const version = phone.lists.at(-1)!.version;
    const pinned = () => list().rows.find((r: any) => r.id === id)?.pinned;
    await machine.handle("session.pin", { id, pinned: true });
    await until(pinned);
    const { storage } = phone;
    await until(() => storage["phone.kept.Mac"]?.includes(id));
    phone.end();
    await machine.handle("session.pin", { id, pinned: false });

    phone = startPhone(machine, { storage, away: true });
    await until(() => list()?.rows?.length === 89 && pinned());
    phone.away = false;
    phone.tell("online");
    await until(() => list()?.machines[0].up);
    expect(phone.lists[0]?.changes?.from).toBe(version);
    expect(phone.lists[0]?.sessions.length).toBeLessThan(5);
    expect(list().rows.length).toBe(89);
    expect(list().archived).toBe(8);
    expect(pinned()).toBeFalsy();
}, 15_000);
