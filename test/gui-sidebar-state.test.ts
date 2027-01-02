import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { app, homeFolderOf, isNoProject, isUnread, refreshSessions, rpc, setApp, start, upsertsFirst } from "../gui/src/state/app";
import { RpcError } from "../gui/src/lib/rpc";
import { folderOf, sidebarEntries } from "../gui/src/lib/session-order";
import type { ServerEvent, SessionSummary } from "../src/server/protocol";

const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "document", { configurable: true, value: { addEventListener() {} } });
Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener() {} } });
let event!: (e: ServerEvent) => void;
const onEvent = spyOn(rpc, "onEvent").mockImplementation((fn) => { event = fn; return () => {}; });
const onState = spyOn(rpc, "onState").mockImplementation(() => () => {});
const onSlow = spyOn(rpc, "onSlow").mockImplementation(() => () => {});
const connect = spyOn(rpc, "connect").mockResolvedValue(undefined);
start();
for (const spy of [onEvent, onState, onSlow, connect]) spy.mockRestore();
if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
else Reflect.deleteProperty(globalThis, "document");
if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
else Reflect.deleteProperty(globalThis, "window");

const original = { conn: app.conn, sessionsError: app.sessionsError, sessionsLoaded: app.sessionsLoaded, sessions: [...app.sessions], archived: [...app.archived], activeId: app.activeId, seen: { ...app.seen } };
afterEach(() => setApp({ conn: original.conn, sessionsError: false, sessionsLoaded: false, sessions: [], archived: [], activeId: undefined, seen: {} }));
afterAll(() => setApp(original));
const s = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({ id, cwd: "/project", projectName: "project", title: id,
    createdAt: 1, updatedAt: 1, messages: 2, status: "idle", pinned: false, settled: false, archived: false, live: true, ...patch });

test("real upserts sort activity/status, clear omitted optional fields, and move between lists", () => {
    // Those that come together go in together, at the next frame (here: when asked to).
    event({ type: "sessions.upsert", session: s("new", { updatedAt: 10 }) });
    event({ type: "sessions.upsert", session: s("old") });
    expect(app.sessions.map((s) => s.id)).toEqual([]);
    upsertsFirst();
    expect(app.sessions.map((s) => s.id)).toEqual(["new", "old"]);
    event({ type: "sessions.upsert", session: s("old", { status: "waiting", waitingKind: "plan", turnStartedAt: 50 }) });
    upsertsFirst();
    expect(app.sessions.map((s) => s.id)).toEqual(["old", "new"]);
    // The later of two for the same one is what goes in.
    event({ type: "sessions.upsert", session: s("old", { status: "running" }) });
    event({ type: "sessions.upsert", session: s("old") });
    upsertsFirst();
    expect(app.sessions.map((s) => s.id)).toEqual(["new", "old"]);
    expect(app.sessions[1]!.waitingKind).toBeUndefined();
    expect(app.sessions[1]!.turnStartedAt).toBeUndefined();
    event({ type: "sessions.upsert", session: s("old", { archived: true }) });
    upsertsFirst();
    expect(app.sessions.map((s) => s.id)).toEqual(["new"]);
    expect(app.archived.map((s) => s.id)).toEqual(["old"]);
});

/** A server's answer to the lists (sessions.lists), or, `old`, a Cavvy from before it: each list asked for. */
const lists = (rows: (archived: boolean) => SessionSummary[] | Promise<SessionSummary[]>, old = false, seq = 0) => async (method: string, params: any) => {
    if (method === "sessions.lists") {
        if (old) throw new RpcError("Unknown method sessions.lists", "unknown_method");
        const [sessions, archived] = await Promise.all([rows(false), rows(true)]);
        return { sessions, archived, seq };
    }
    return rows(!!params.archived);
};

test("refresh retains an open summary outside the server window but respects deletion", async () => {
    setApp({ sessions: [s("open")], activeId: "open", seen: { open: 1 } });
    const call = spyOn(rpc, "call").mockImplementation(lists((archived) => archived ? [] : [s("new", { updatedAt: 10 })]) as any);
    try {
        await refreshSessions();
        expect(app.sessions.map((s) => s.id)).toEqual(["new", "open"]);
        event({ type: "sessions.remove", id: "open" });
        await refreshSessions();
        expect(app.sessions.map((s) => s.id)).toEqual(["new"]);
    } finally { call.mockRestore(); }
});

for (const old of [false, true]) {
    test(`sessions become loaded only after the lists apply and stay loaded while refreshing${old ? " (a Cavvy from before sessions.lists)" : ""}`, async () => {
        setApp("sessionsLoaded", false);
        const pending: Array<(rows: SessionSummary[]) => void> = [];
        const ask = () => new Promise<SessionSummary[]>((resolve) => pending.push(resolve));
        const call = spyOn(rpc, "call").mockImplementation(lists(ask, old) as any);
        /** Answers the active list, then the archived one: loaded or not (`loaded`) until both are in. */
        const settle = async (active: SessionSummary[], loaded: boolean) => {
            // An old Cavvy is asked for each list once sessions.lists is refused: a few turns later.
            for (let i = 0; i < 20 && pending.length < 2; i++) await Promise.resolve();
            expect(pending.length).toBe(2);
            pending.shift()!(active);
            await Promise.resolve();
            expect(app.sessionsLoaded).toBe(loaded);
            pending.shift()!([]);
        };
        try {
            const first = refreshSessions();
            expect(app.sessionsLoaded).toBe(false);
            await settle([s("existing")], false);
            await first;
            expect(app.sessionsLoaded).toBe(true);
            expect(app.sessions.map((s) => s.id)).toEqual(["existing"]);
            const reconnect = refreshSessions();
            expect(app.sessionsLoaded).toBe(true);
            expect(app.sessions.map((s) => s.id)).toEqual(["existing"]);
            await settle([], true);
            await reconnect;
            expect(app.sessionsLoaded).toBe(true);
            expect(app.sessions).toEqual([]);
        } finally { call.mockRestore(); }
    });
}

for (const [old, archived] of [[true, false], [true, true], [false, false]] as const) {
    test(`failure of the ${old ? (archived ? "archived list" : "active list") : "lists"} is recorded and a successful retry clears it`, async () => {
        setApp("conn", "open");
        let fail = true;
        const error = new Error("List failed");
        const call = spyOn(rpc, "call").mockImplementation(lists((a) => {
            if (fail && a === archived) throw error;
            return [s(a ? "archived" : "active", { archived: a })];
        }, old) as any);
        try {
            await expect(refreshSessions()).rejects.toBe(error);
            expect(app.conn).toBe("open");
            expect(app.sessionsLoaded).toBe(false);
            expect(app.sessionsError).toBe(true);
            expect(app.sessions).toEqual([]);
            expect(app.archived).toEqual([]);
            fail = false;
            await refreshSessions();
            expect(app.sessionsLoaded).toBe(true);
            expect(app.sessionsError).toBe(false);
            expect(app.sessions.map((s) => s.id)).toEqual(["active"]);
            expect(app.archived.map((s) => s.id)).toEqual(["archived"]);
            fail = true;
            await expect(refreshSessions()).rejects.toBe(error);
            expect(app.sessionsLoaded).toBe(true);
            expect(app.sessionsError).toBe(true);
            expect(app.sessions.map((s) => s.id)).toEqual(["active"]);
            expect(app.archived.map((s) => s.id)).toEqual(["archived"]);
        } finally { call.mockRestore(); }
    });
}

/**
 * Refreshes the lists with `heard` coming in while they're on their way; the lists hold `rows`, made at `seq`. With
 * no `seq`, a Cavvy from before sessions.lists: `heard` comes between the answers to its two lists.
 */
async function refreshHearing(rows: SessionSummary[], heard: ServerEvent[], seq?: number) {
    let answer: (() => void) | undefined;
    const call = spyOn(rpc, "call").mockImplementation(async (method: any, params: any) => {
        if (method === "sessions.lists" && seq === undefined) throw new RpcError("Unknown method sessions.lists", "unknown_method");
        if (method === "sessions.list" && !params.archived) return rows;
        await new Promise<void>((r) => (answer = r));
        return method === "sessions.lists" ? { sessions: rows, archived: [], seq } : [];
    });
    try {
        const refresh = refreshSessions();
        for (let i = 0; i < 20 && !answer; i++) await Promise.resolve();
        expect(answer).toBeDefined();
        for (const e of heard) event(e);
        answer!();
        await refresh;
        upsertsFirst();
    } finally { call.mockRestore(); }
}
const status = (id: string) => app.sessions.find((x) => x.id === id)?.status;

test("a turn that ends or starts while the lists are on their way shows as it is now", async () => {
    setApp({ sessions: [s("a", { status: "running" }), s("b")], seen: { a: 1, b: 1 } });
    await refreshHearing([s("a", { status: "running", updatedAt: 5 }), s("b", { updatedAt: 5 })], [
        { type: "sessions.upsert", session: s("a", { updatedAt: 6 }), seq: 8 },
        { type: "sessions.upsert", session: s("b", { status: "running", updatedAt: 6, turnStartedAt: 6 }), seq: 9 },
    ], 7);
    expect(status("a")).toBe("idle");
    expect(status("b")).toBe("running");
});

test("a change the lists already have doesn't undo them", async () => {
    setApp({ sessions: [s("a")], seen: { a: 1 } });
    // Heard while the lists were on their way, but sent before they were made: they're newer.
    await refreshHearing([s("a", { updatedAt: 6 })], [{ type: "sessions.upsert", session: s("a", { status: "running", updatedAt: 5 }), seq: 3 }], 7);
    expect(status("a")).toBe("idle");
});

test("a session made, or made and removed, while the lists are on their way", async () => {
    setApp({ sessions: [s("a")], seen: { a: 1 } });
    await refreshHearing([s("a")], [
        { type: "sessions.upsert", session: s("made", { updatedAt: 6 }), seq: 8 },
        { type: "sessions.upsert", session: s("gone", { updatedAt: 6 }), seq: 9 },
        { type: "sessions.remove", id: "gone", seq: 10 },
    ], 7);
    expect(app.sessions.map((x) => x.id).sort()).toEqual(["a", "made"]);
});

test("from a Cavvy that doesn't number its changes, every change heard meanwhile goes on top", async () => {
    setApp({ sessions: [s("a", { status: "running" })], seen: { a: 1 } });
    await refreshHearing([s("a", { status: "running", updatedAt: 5 })], [{ type: "sessions.upsert", session: s("a", { updatedAt: 6 }) }]);
    expect(status("a")).toBe("idle");
});

test("read or unread as the session's machine says, else as this window last saw it", () => {
    setApp({ seen: { a: 100_000, b: 1_000 } });
    // Seen on another window or device since this one looked: read here too.
    expect(isUnread(s("b", { updatedAt: 50_000, seenAt: 60_000 }))).toBe(false);
    // Looked at here, but the machine says there's something since: unread.
    expect(isUnread(s("a", { updatedAt: 50_000, seenAt: 10_000 }))).toBe(true);
    // A machine that doesn't say (a Cavvy before seenAt): this window's own.
    expect(isUnread(s("a", { updatedAt: 50_000 }))).toBe(false);
    expect(isUnread(s("b", { updatedAt: 50_000 }))).toBe(true);
    // Working is never unread.
    expect(isUnread(s("a", { status: "running", updatedAt: 50_000, seenAt: 10_000 }))).toBe(false);
});

test("grouped by project, sessions without one are together under No project, and a new one from there is without one too", () => {
    const chats = "/home/me/cavvy-chats";
    setApp("sessions", [s("photos", { cwd: `${chats}/sort-photos`, from: chats, projectName: "No project", updatedAt: 3 }), s("web", { updatedAt: 2 }), s("poem", { cwd: `${chats}/a-poem`, from: chats, projectName: "No project" })]);
    const headings = sidebarEntries(app.sessions, [], { groupBy: "project", archived: false, cards: 50, settled: 0, archive: 0 } as never).flatMap((e) => (e.kind === "project" ? [[e.name, folderOf(e.cwd)]] : e.kind === "card" ? [e.id] : []));
    expect(headings).toEqual([["No project", chats], "photos", "poem", ["project", "/project"], "web"]);
    expect(homeFolderOf("photos", `${chats}/sort-photos`)).toBe(chats);
    // Known for what it is by those sessions, before Home has asked about it.
    expect([isNoProject(chats), isNoProject("/project"), isNoProject(`${chats}/sort-photos`)]).toEqual([true, false, false]);
});
