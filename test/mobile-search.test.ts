import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => {
    const titles = [...Array.from({ length: 39 }, (_, i) => `Audit the homepage ${i}`), "Auth"];
    machine = await startMachine({ older: 39, archived: 1, titles, conversations: titles.map((_, i) => [...(i ? [] : ["Older answer"]), `Found **saffron** on page ${i}.`]) });
}, 60_000);
afterEach(() => phone?.end());
afterAll(() => machine?.stop());

const find = () => phone.views.get("find");
async function search(text: string) {
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.archived === 1);
    expect([...phone.sockets.values()].flatMap((s) => [...s.asked.values()]).filter((m) => m.startsWith("sessions.search"))).toEqual([]);
    phone.tell("open", "find", "find", "{}");
    await phone.run("find", { text });
    return until(() => find()?.query === text && !find().busy && find());
}

test("Search ranks all titles including archives before taking the first screen", async () => {
    const v = await search("auth");
    expect(v.sessions).toHaveLength(12);
    expect(v.sessions[0].id).toBe(machine.archived[0]);
    for (const text of ["project", "Mac"]) {
        await phone.run("find", { text });
        await until(() => find()?.query === text);
        expect(find().sessions.length).toBeGreaterThan(0);
    }
});

test("Search shows more than 30 messages with the match on the same words after removing Markdown", async () => {
    const first = await search("saffron");
    expect(first.hits).toHaveLength(30);
    expect(first.more).toBe(true);
    await phone.run("find:more", {});
    const v = await until(() => !find().busy && !find().more && find());
    expect(v.hits).toHaveLength(40);
    for (const h of v.hits) {
        expect(h.text).toMatch(/^Found saffron on page \d+\.$/);
        expect(h.text.slice(...h.match)).toBe("saffron");
    }
});

test("a tapped match survives overlapping conversation views until the last one closes", async () => {
    await search("saffron");
    await phone.run("find:more", {});
    const v = await until(() => find().hits.length === 40 && find());
    const { id, seg, index, role, machine, cwd } = v.hits[0];
    phone.tell("close", "find");
    await phone.run("find.open", { id, seg, index, role, machine, cwd, query: v.hitQuery });
    const open = (key: string) => phone.tell("open", key, "inside", JSON.stringify({ id }));
    open("chat");
    expect(phone.views.get("chat").on).toBe(true);
    open("temporary");
    phone.tell("close", "temporary");
    expect(phone.views.get("chat").on).toBe(true);
    const match = await until(() => phone.views.get("chat").label === "1 of 1" && phone.views.get("chat"));
    expect(match.at?.row).toBeTruthy();
    open("replacement");
    phone.tell("close", "chat");
    expect(phone.views.get("replacement")).toEqual(match);
    phone.tell("close", "replacement");
    open("reopened");
    expect(phone.views.get("reopened")).toEqual({ on: false });
});

test("tapping a still-visible hit while typing opens the message with its own search", async () => {
    await search("saffron");
    await phone.run("find", { text: "violet" });
    const pending = await until(() => find()?.query === "violet" && find().busy && find());
    const { id, seg, index, role, machine, cwd } = pending.hits[0];
    const query = pending.hitQuery;
    phone.tell("close", "find");
    await phone.run("find.open", { id, seg, index, role, machine, cwd, query });
    phone.tell("open", "inside", "inside", JSON.stringify({ id }));
    const inside = () => phone.views.get("inside");
    await until(() => inside()?.on && !inside().busy);
    expect(inside().text).toBe("saffron");
    expect(inside().label).toBe("1 of 1");
});

// Intercept one search on the phone's real list socket. Let the test decide
// whether the answer fails or arrives after typing on.
function holdSearch() {
    const [id, socket] = [...phone.sockets].find(([, s]) => s.watch)!;
    const send = socket.ws.send.bind(socket.ws);
    const pending = Promise.withResolvers<{ limit: number; release: () => void; fail: () => void }>();
    socket.ws.send = ((raw: string) => {
        const call = JSON.parse(raw);
        if (call.method !== "sessions.search") return send(raw);
        socket.ws.send = send;
        pending.resolve({
            limit: call.params.limit,
            release: () => send(raw),
            fail: () => phone.tell("socket", id, "message", JSON.stringify({ id: call.id, error: { message: "Offline" } })),
        });
    }) as WebSocket["send"];
    return pending.promise;
}

test("an unavailable machine leaves the first page intact and the larger request can be retried", async () => {
    const first = await search("saffron");
    const pending = holdSearch();
    await phone.run("find:more", {});
    const request = await pending;
    expect(request.limit).toBe(50);
    request.fail();
    await until(() => !find().busy);
    expect(find().hits).toEqual(first.hits);
    expect(find().older).toBe("incomplete");
    expect(find().more).toBe(true);
    await phone.run("find:more", {});
    await until(() => find().hits.length === 40);
    expect(find().older).toBeUndefined();
});

test("typing supersedes an expansion and sends one search for the burst", async () => {
    await search("saffron");
    const pending = holdSearch();
    await phone.run("find:more", {});
    const more = await pending;
    const next = holdSearch();
    for (const text of ["vi", "vio", "violet"]) await phone.run("find", { text });
    more.release();
    const request = await next;
    expect(request.limit).toBe(30);
    expect(find().hits).toHaveLength(30);
    request.release();
    await until(() => !find().busy);
    expect(find().hits).toHaveLength(0);
    const asked = [...phone.sockets.values()].flatMap((s) => [...s.asked.values()]);
    expect(asked.filter((m) => m === "sessions.search")).toHaveLength(3);
    expect(phone.requests).toEqual(["sessions.lists"]);
});

test("clearing or closing before the pause cancels the request", async () => {
    await search("saffron");
    for (const text of ["violet", "x", "violet", "x".repeat(201)]) await phone.run("find", { text });
    expect(find().busy).toBeUndefined();
    expect(find().hits).toHaveLength(0);
    await phone.run("find", { text: "violet" });
    phone.tell("close", "find");
    await Bun.sleep(250);
    const asked = [...phone.sockets.values()].flatMap((s) => [...s.asked.values()]);
    expect(asked.filter((m) => m === "sessions.search")).toHaveLength(1);
});

test("a machine already offline makes the search incomplete even with no hits", async () => {
    phone = startPhone(machine, { away: true });
    await until(() => phone.views.get("list")?.machines?.length);
    phone.tell("open", "find", "find", "{}");
    await phone.run("find", { text: "saffron" });
    await until(() => find()?.query === "saffron" && !find().busy);
    expect(find().hits).toHaveLength(0);
    expect(find().older).toBe("incomplete");
});

test("another machine being offline does not hide extra hits from the one that answered", async () => {
    const offline = "b".repeat(64);
    phone = startPhone(machine, {
        storage: { "phone.machines": JSON.stringify([
            { key: "Mac", name: "Mac", id: machine.id, platform: "darwin" },
            { key: "Away", name: "Away", id: offline, platform: "darwin" },
        ]) },
        waitingFor: offline,
    });
    await until(() => phone.views.get("list")?.archived === 1);
    phone.tell("open", "find", "find", "{}");
    await phone.run("find", { text: "saffron" });
    await until(() => find()?.more);
    expect(find().older).toBe("incomplete");
    await phone.run("find:more", {});
    await until(() => !find().busy);
    expect(find().hits).toHaveLength(40);
    expect(find().older).toBe("incomplete");
});

test("Find shows local results while waiting, preserves selection and recounts live text without another lookup", async () => {
    const id = machine.older[0]!;
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows.length);
    for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    let seq = 10_000;
    const update = (...ops: import("../src/server/protocol").SessionOp[]) =>
        phone.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops, seq: ++seq } }));
    const turns = ["first", "last"].map((id) => ({
        id, prompt: { text: "question" }, startedAt: 1, status: "done" as const,
        blocks: [{ id: "answer", t: "text" as const, text: "green" }],
    }));
    update({ op: "reset", turns, earlier: 1 });
    await until(() => phone.views.get("session")?.turns?.[0] === "first");
    const inside = () => phone.views.get("inside");
    const requests: string[] = [];
    const pending = Promise.withResolvers<void>();
    const handle = machine.engine.handle;
    machine.engine.handle = async (c, name, raw) => {
        if (name !== "session.find") return handle.call(machine.engine, c, name, raw);
        const { query } = raw as { query: string };
        requests.push(query);
        if (query === "missing") throw Error("offline");
        await pending.promise;
        return { matches: [{ turnId: "earlier", part: "prompt", n: 0 }] } as never;
    };
    try {
        await phone.run("inside", { id, text: "green" });
        expect(inside()).toMatchObject({ n: 2, busy: true, label: "2 of 2+", at: { turn: "last" } });
        await phone.run("inside.step", { by: -1 });
        expect(inside().at.turn).toBe("first");
        const selected = inside().at;
        await until(() => requests.length);
        pending.resolve();
        await until(() => !inside().busy);
        expect(inside().label).toBe("2 of 3");
        expect(inside().at).toEqual(selected);
        update({ op: "turn", turn: { id: "live", status: "running", startedAt: 1, blocks: [{ t: "text", id: "b", text: "start" }] } });
        await until(() => phone.views.get("session")?.turns?.includes("live"));
        update({ op: "block.patch", turnId: "live", blockId: "b", patch: { text: "green" } });
        await until(() => inside().label === "2 of 4");
        update({ op: "block.patch", turnId: "live", blockId: "b", patch: { text: "white" } });
        await until(() => inside().label === "2 of 3");
        update({ op: "append", turnId: "live", blockId: "b", field: "text", text: " green green" });
        await until(() => inside().label === "2 of 5");
        expect(inside().at).toEqual(selected);
        expect(requests).toEqual(["green"]);
        await phone.run("inside", { id, text: "missing" });
        expect(inside().n).toBe(0);
        await until(() => !inside().busy);
        expect(inside().label).toBe("Search incomplete");
        await phone.run("inside", { id, text: "blue" });
        phone.tell("close", "inside");
        await Bun.sleep(250);
        expect(requests).toEqual(["green", "missing"]);
    } finally {
        machine.engine.handle = handle;
        pending.resolve();
    }
}, 20_000);

test("Previous still reaches every match while a folded or earlier turn is being brought in", async () => {
    const id = machine.older[0]!;
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows.length);
    for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    const turn = (id: string, folded = false) => ({
        id, startedAt: 1, status: "done", prompt: { text: "green" }, blocks: [], folded: folded || undefined,
    });
    let seq = 20_000;
    const reset = (turns: ReturnType<typeof turn>[], earlier = 0) => phone.tell("socket", socket, "message", JSON.stringify({
        event: { type: "session.ops", sessionId: id, seq: ++seq, ops: [{ op: "reset", turns, earlier }] },
    }));
    const inside = () => phone.views.get("inside");
    const pending = Promise.withResolvers<void>();
    const handle = machine.engine.handle;
    let refreshes = 0;
    machine.engine.handle = async (c, name, raw) => {
        const r = raw as { turnId: string; turns?: string[]; before: string };
        if (name === "session.turn") return { turn: turn(r.turnId), agents: [] } as never;
        if (name === "session.turns") return { turns: [turn("second", true)], earlier: 1 } as never;
        if (name !== "session.find") return handle.call(machine.engine, c, name, raw);
        if (r.before === "second" || r.turns?.length === 1) {
            refreshes++;
            await pending.promise;
            throw Error("offline");
        }
        return { matches: ["first", "second"].map((turnId) => ({ turnId, part: "prompt", n: 0 })) } as never;
    };
    try {
        reset([turn("first", true), turn("second", true), turn("last")]);
        await until(() => phone.views.get("session")?.turns?.length === 3);
        await phone.run("inside", { id, text: "green" });
        await until(() => inside().label === "3 of 3");
        await phone.run("inside.step", { by: -1 });
        await until(() => inside().at?.turn === "second" && refreshes);
        expect(inside().n).toBe(3);
        expect(inside().label).toBe("2 of 3+");
        await phone.run("inside.step", { by: -1 });
        await until(() => inside().at?.turn === "first");
        await phone.run("inside", {});
        const previous = refreshes;
        reset([turn("last")], 2);
        await until(() => phone.views.get("session")?.turns?.length === 1);
        await phone.run("inside", { id, text: "green" });
        await until(() => inside().label === "3 of 3");
        await phone.run("inside.step", { by: -1 });
        await until(() => inside().at?.turn === "second" && refreshes > previous);
        expect(inside().n).toBe(3);
        expect(inside().label).toBe("2 of 3+");
        pending.resolve();
        await until(() => !inside().busy);
        expect(inside().label).toBe("2 of 3+");
        // A failed refresh must not freeze counting in the turns we do have.
        const append = (text: string) => phone.tell("socket", socket, "message", JSON.stringify({
            event: { type: "session.ops", sessionId: id, seq: ++seq, ops: [
                { op: "turn.patch", turnId: "last", patch: { prompt: { text } } },
            ] },
        }));
        append("green green");
        await until(() => inside().label === "2 of 4+");
        append("green");
        await until(() => inside().label === "2 of 3+");
        expect(inside().at?.turn).toBe("second");
    } finally {
        machine.engine.handle = handle;
        pending.resolve();
    }
}, 20_000);

for (const fail of [false, true]) test(`Next can return to a discarded page while the refresh ${fail ? "has failed" : "is pending"}`, async () => {
    const id = machine.older[0]!;
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows.length);
    for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    const turn = (index: number) => ({
        id: "t" + index, pos: { seg: 0, index }, prompt: { text: "green" }, blocks: [], status: "done",
    });
    const match = (index: number) => ({ turnId: "t" + index, part: "prompt", n: 0, pos: { seg: 0, index } });
    const pages: number[] = [];
    const handle = machine.engine.handle;
    const pending = Promise.withResolvers<void>();
    let refresh = false;
    machine.engine.handle = async (c, name, raw) => {
        const r = raw as { before: string; through?: { index: number } };
        if (name === "session.turns") {
            const i = r.through?.index ?? -1;
            pages.push(i);
            return { turns: [turn(i)], earlier: i, skipped: 99 - i } as never;
        }
        if (name !== "session.find") return handle.call(machine.engine, c, name, raw);
        if (r.before === "t40") {
            refresh = true;
            await pending.promise;
            throw Error("offline");
        }
        return { matches: (r.before === "t70" ? [10, 40] : [10, 40, 70]).map(match) } as never;
    };
    try {
        phone.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id,
            seq: 30_000, ops: [{ op: "reset", turns: [turn(100)], earlier: 100 }] } }));
        await until(() => phone.views.get("session")?.turns?.[0] === "t100");
        const inside = () => phone.views.get("inside");
        await phone.run("inside", { id, text: "green" });
        await until(() => inside().label === "4 of 4");
        await phone.run("inside.step", { by: -1 });
        await until(() => inside().at?.turn === "t70" && inside().label === "3 of 4");
        await phone.run("inside.step", { by: -1 });
        await until(() => inside().at?.turn === "t40" && refresh);
        if (fail) {
            pending.resolve();
            await until(() => !inside().busy);
        }
        expect(inside().label).toBe("2 of 4+");
        await phone.run("inside.step", { by: 1 });
        await until(() => inside().at?.turn === "t70");
        expect(pages).toEqual([70, 40, 70]);
    } finally {
        pending.resolve();
        machine.engine.handle = handle;
    }
});

test("Find opens a wake folded under work and highlights just the selected turn's line", async () => {
    const id = machine.older[0]!;
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows.length);
    for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    const turns = ["a", "b"].map((turn) => ({
        id: turn, status: "done", prompt: { wake: true, text: "Review ready " + turn },
        blocks: [
            { id: "file-" + turn, t: "tool", name: "Read", title: "Read", status: "ok" },
            { id: "answer-" + turn, t: "text", text: "Done" },
        ],
    }));
    phone.tell("socket", socket, "message", JSON.stringify({
        event: { type: "session.ops", sessionId: id, seq: 35_000, ops: [{ op: "reset", turns }] },
    }));
    await until(() => phone.views.get("session")?.turns?.[1] === "b");
    const rows = (key: string) => phone.views.get(key).rows;
    for (const turn of ["a", "b"]) {
        phone.tell("open", turn, "turn", JSON.stringify({ session: id, turn }));
        expect(rows(turn)[0]).toMatchObject({ k: "worked" });
    }
    await phone.run("inside", { id, text: "review ready" });
    for (const turn of ["b", "a"]) {
        if (turn === "a") await phone.run("inside.step", { by: -1 });
        const { at } = phone.views.get("inside");
        expect(at.turn).toBe(turn);
        expect(rows(turn)[0].open).toBe(true);
        expect(rows(turn).find((r: any) => r.id === at.row)).toMatchObject({ k: "info", text: "Review ready " + turn });
        expect([...rows("a"), ...rows("b")].filter((r) => r.id === at.row)).toHaveLength(1);
    }
});

test("Find finishes an interrupted count when the same session resumes", async () => {
    const id = machine.older[0]!;
    const handle = machine.engine.handle;
    const first = Promise.withResolvers<void>();
    let asks = 0;
    machine.engine.handle = async (c, name, raw) => {
        if (name === "session.open") return handle.call(machine.engine, c, name, { ...(raw as object), last: 1 });
        if (name === "session.find" && ++asks === 1) await first.promise;
        return handle.call(machine.engine, c, name, raw);
    };
    try {
        phone = startPhone(machine);
        await until(() => phone.views.get("list")?.rows.length);
        for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
        await phone.run("activate", { id });
        await until(() => phone.views.get("session")?.turns?.length === 1);
        const inside = () => phone.views.get("inside");
        await phone.run("inside", { id, text: "section" });
        await until(() => asks === 1);
        expect(inside()).toMatchObject({ label: "1 of 1+", busy: true });
        const at = inside().at;
        phone.drop();
        await until(() => inside()?.label === "2 of 2", 6000);
        expect(inside().at).toEqual(at);
        expect(asks).toBe(2);
        first.resolve();
        const before = phone.connects;
        phone.drop();
        await until(() => phone.connects > before);
        await Bun.sleep(400);
        expect(inside()).toMatchObject({ label: "2 of 2", at });
        expect(asks).toBe(2);
    } finally {
        first.resolve();
        machine.engine.handle = handle;
    }
}, 15_000);

test("the reply on the phone and Find agree on named characters and literal code", async () => {
    const id = machine.older[0]!;
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows.length);
    for (const name of ["session", "inside"]) phone.tell("open", name, name, JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length);
    const socket = [...phone.sockets].find(([, w]) => !w.watch && !w.lane)![0];
    const turn = {
        id: "symbols", startedAt: 1, status: "done", prompt: { text: "question" },
        blocks: [{ id: "answer", t: "text", text: "&copy; **&trade;** and `&amp;`" }],
    };
    phone.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops: [{ op: "reset", turns: [turn] }], seq: 10_000 } }));
    await until(() => phone.views.get("session")?.turns?.[0] === turn.id);
    phone.tell("open", "reply", "turn", JSON.stringify({ session: id, turn: turn.id }));
    const rows = await until(() => phone.views.get("reply")?.rows);
    expect(rows.find((r: any) => r.k === "text").md[0].r.map((r: any) => r.t).join("")).toBe("© ™ and &amp;");
    for (const text of ["©", "™", "&amp;"]) {
        await phone.run("inside", { id, text });
        expect(phone.views.get("inside")).toMatchObject({ n: 1, at: { turn: turn.id } });
    }
});
