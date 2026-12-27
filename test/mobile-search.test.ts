import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
beforeAll(async () => {
    const titles = [...Array.from({ length: 39 }, (_, i) => `Audit the homepage ${i}`), "Auth"];
    machine = await startMachine({ older: 39, archived: 1, titles, conversations: titles.map((_, i) => [`Found **saffron** on page ${i}.`]) });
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
