// Where a session stands in the phone's list, and what its row says (mobile/core/src/standing.ts).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildCore } from "../mobile/core/build";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { SessionSummary } from "../src/server/protocol";
import { isLive, shortName, standingOrder, wordOf } from "../mobile/core/src/standing";

const s = (more: Partial<SessionSummary>) => ({ id: "a", status: "idle", messages: 2, updatedAt: 1, ...more }) as SessionSummary;

test("a row says how it's doing only when that's news, in the window's words", () => {
    expect(wordOf(s({ status: "waiting", waitingKind: "permission" }), "needs", false)).toBe("Needs approval");
    expect(wordOf(s({ status: "waiting", waitingKind: "question" }), "needs", false)).toBe("Has a question");
    expect(wordOf(s({}), "done", true)).toBe("Done");
    expect(wordOf(s({ stopped: true }), "stopped", true)).toBe("Stopped");
    expect(wordOf(s({ status: "error" }), "failed", false)).toBe("Stopped");
    expect(wordOf(s({ woke: true }), "done", false)).toBe("Woke");
    expect(wordOf(s({}), "done", false)).toBeUndefined();
    expect(wordOf(s({ status: "running" }), "working", false)).toBeUndefined();
});

test("what needs you is first, then news, then what's working, then the rest by day", () => {
    const at = (id: string, more: Partial<SessionSummary>, status: Parameters<typeof isLive>[1], day: "Pinned" | "Today" | "Yesterday", unread = false) => { const x = s({ id, ...more }); return { s: x, row: { id, day, status, live: isLive(x, status, unread) } }; };
    const stood = new Map<string, number>();
    const order = (l: typeof rows) => standingOrder(l, stood).map((r) => r.id);
    const rows = [
        at("yesterday", {}, "done", "Yesterday"), at("today", {}, "done", "Today"), at("pinned", {}, "done", "Pinned"),
        at("working", { status: "running" }, "working", "Today"), at("news", {}, "done", "Yesterday", true), at("asks", { status: "waiting" }, "needs", "Today"),
    ];
    expect(order(rows)).toEqual(["asks", "news", "working", "pinned", "today", "yesterday"]);
    // Their machine dropped off for a moment, and no longer says what they were doing: nothing moves.
    const gone = rows.map((r) => (["working", "asks"].includes(r.s.id) ? at(r.s.id, { away: "reconnecting" }, "away", "Today") : r));
    expect(order(gone)).toEqual(["asks", "news", "working", "pinned", "today", "yesterday"]);
});

test("two at work keep their order when the first one's machine drops off", () => {
    const stood = new Map<string, number>();
    const row = (id: string, updatedAt: number, status = "working") => ({ s: s({ id, updatedAt, ...(status === "away" ? { away: "reconnecting" as const } : { status: "running" as const }) }), row: { id, status, live: true, day: "Today" as const } });
    expect(standingOrder([row("newer", 2), row("older", 1)], stood).map((r) => r.id)).toEqual(["newer", "older"]);
    // The window's order puts the one still heard from first.
    expect(standingOrder([row("older", 1), row("newer", 2, "away")], stood).map((r) => r.id)).toEqual(["newer", "older"]);
});

test("a machine is said by what it is, unless two would read the same", () => {
    expect(shortName("Ana’s MacBook Pro", ["Ana’s MacBook Pro", "box"])).toBe("MacBook Pro");
    expect(shortName("Ana's MacBook Pro", ["Ana's MacBook Pro", "Work's MacBook Pro"])).toBe("Ana's MacBook Pro");
    expect(shortName("Ana's MacBook Pro", ["Ana's MacBook Pro", "MacBook Pro"])).toBe("Ana's MacBook Pro");
    expect(shortName("boxone", ["boxone"])).toBe("boxone");
    expect(["Ana’s Sam’s Mac", "Sam’s Mac", "Mac"].map((n, _, all) => shortName(n, all))).toEqual(["Ana’s Sam’s Mac", "Sam’s Mac", "Mac"]);
});

test("the list and Lock Screen share row updates and stop watching after the last view closes", async () => {
    const m = await startMachine();
    let phone: ReturnType<typeof startPhone> | undefined;
    try {
        const build = await buildCore({ entry: join(import.meta.dir, "fixtures/phone-list.ts"), outdir: m.dir, name: "list.js" });
        m.script = await Bun.file(build.path).text() + `
            const Clock = Date;
            let offset = 0;
            globalThis.Date = class extends Clock {
                static now() { return Clock.now() + offset; }
                constructor(...a) { super(...(a.length ? a : [Clock.now() + offset])); }
            };
            phone.advance = () => { offset += 86400000; phone.dayTurned(); };`;
        const p = phone = startPhone(m);
        const list = () => p.views.get("list");
        const row = (i: number) => list().rows.find((x: any) => x.id === "sample-" + i);
        await until(() => list()?.rows.length);
        p.tell("open", "outside", "outside", "{}");
        // Changing a different row each time used to pin a whole list per
        // updated session until both screens closed. Keep both screens open.
        p.tell("seed", 64);
        const prior: WeakRef<object>[] = [];
        for (let i = 0; i < 32; i++) {
            prior.push(p.tell("currentList"));
            expect(p.tell("replace", i, "New " + i)).toBe(1);
        }
        // A conservative collector can still see individual stack slots.
        await Bun.sleep(0);
        Bun.gc(true);
        Bun.gc(true);
        expect(prior.filter((ref) => ref.deref()).length).toBeLessThan(4);
        expect(row(31).title).toBe("New 31");
        for (const n of [30, 300, 1000]) {
            expect(p.tell("seed", n)).toBe(n);
            expect(p.tell("replace", 3, "Changed")).toBe(1);
            expect(row(3).title).toBe("Changed");
            expect(list().rows.length).toBe(n);
        }
        await p.run("follow", { id: "sample-3" });
        const outside = () => p.views.get("outside");
        expect(outside().title).toBe("Changed");
        p.tell("rename", "Example’s Laptop");
        expect(row(3)).toMatchObject({ on: "Example’s Laptop", short: "Laptop" });
        expect(outside().on).toBe("Example’s Laptop");
        p.tell("update", 3, { seenAt: 1 });
        expect(row(3)).toMatchObject({ fresh: true, word: "Done", day: "Today" });
        p.tell("select", 3);
        expect(row(3).fresh).toBeUndefined();
        p.tell("select", 4);
        expect(row(3).fresh).toBe(true);
        // Reconnecting patches existing store objects, with ordinary data
        // properties in place of the read counters.
        p.tell("plain");
        p.tell("update", 3, { status: "running" });
        expect(outside().status).toBe("working");
        expect(p.tell("reconnect", 3, { away: "reconnecting" })).toBe(true);
        expect(list().rows[0]).toMatchObject({ id: "sample-3", status: "away", off: "Reconnecting" });
        expect(outside()).toMatchObject({ id: "sample-3", status: "away", off: "Reconnecting" });
        const now = Date.now();
        expect(p.tell("reconnect", 3, { title: "Back", updatedAt: now })).toBe(true);
        expect(row(3)).toMatchObject({ title: "Back", status: "working", at: now });
        expect(outside()).toMatchObject({ title: "Back", status: "working", since: now });
        expect(row(3).off).toBeUndefined();
        expect(outside().off).toBeUndefined();
        p.tell("update", 3, { status: "idle" });
        p.tell("advance");
        expect(row(3).day).toBe("Yesterday");
        p.tell("update", 3, { snoozedUntil: Date.now() + 172800000 });
        expect(row(3)).toBeUndefined();
        expect(list().snoozed[0].snoozed).toBeTruthy();
        p.tell("update", 3, { status: "waiting", waitingKind: "question" });
        expect(list().rows[0]).toMatchObject({ id: "sample-3", status: "needs", word: "Has a question" });
        expect(outside().status).toBe("needs");
        p.tell("update", 4, { settled: true });
        expect(list().settled.map((r: any) => r.id)).toEqual(["sample-4"]);
        p.tell("close", "list");
        expect(p.tell("replace", 3, "Still following")).toBe(1);
        expect(outside().title).toBe("Still following");
        p.tell("close", "outside");
        expect(p.tell("replace", 3, "Reopen")).toBe(0);
        p.tell("open", "list", "sessions", "{}");
        expect(row(3).title).toBe("Reopen");
    } finally {
        phone?.end();
        await m.stop();
    }
}, 30_000);

async function withSnoozeList(
    older: number,
    run: (p: ReturnType<typeof startPhone>, m: Awaited<ReturnType<typeof startMachine>>, hold: PromiseWithResolvers<void>) => Promise<void>,
) {
    const m = await startMachine({ older, archived: 0 });
    let phone: ReturnType<typeof startPhone> | undefined;
    const hold = Promise.withResolvers<void>();
    try {
        const build = await buildCore({ entry: join(import.meta.dir, "fixtures/phone-list.ts"), outdir: m.dir, name: "bulk.js" });
        m.script = await Bun.file(build.path).text();
        const p = phone = startPhone(m);
        p.tell("open", "toasts", "toasts", "{}");
        await until(() => p.views.get("list")?.rows.length === older + 1);
        await run(p, m, hold);
    } finally { hold.resolve(); phone?.end(); await m.stop(); }
}

test("bulk snooze limits concurrent calls and retries only the outstanding Undo", () =>
    withSnoozeList(10, async (p, m, hold) => {
        const snoozed = () => p.views.get("list")?.snoozed.map((r: any) => r.id).sort();
        const handle = m.engine.handle;
        let concurrent = 0, peak = 0, retry = false;
        const waking: string[] = [];
        m.engine.handle = async (client, name, params) => {
            if (name !== "session.snooze") return handle.call(m.engine, client, name, params);
            const { id, until } = params as { id: string; until: number | null };
            peak = Math.max(++concurrent, peak);
            await hold.promise;
            concurrent--;
            if (until === null) waking.push(id);
            if (until ? m.older.slice(0, 2).includes(id) : id === m.older[2] && !retry) throw new Error("Session busy");
            return {} as never;
        };
        const pending = p.tell("snoozeSessions", m.older, Date.now() + 3_600_000);
        await until(() => concurrent >= 4);
        expect(snoozed()).toHaveLength(10);
        hold.resolve();
        await pending;
        expect(peak).toBe(4);
        expect(snoozed()).toEqual(m.older.slice(2).sort());
        const action = p.views.get("toasts").find((t: any) => t.actions.includes("Undo"));
        await p.run("toast.do", { id: action.id });
        expect(snoozed()).toEqual([m.older[2]]);
        expect(waking.sort()).toEqual(m.older.slice(2).sort());
        waking.length = 0;
        retry = true;
        await p.run("toast.do", { id: action.id });
        expect(waking).toEqual([m.older[2]!]);
        expect(snoozed()).toEqual([]);
    }), 30_000);

test("a newer choice wins over a queued snooze and stays out of the earlier Undo", () =>
    withSnoozeList(6, async (p, m, hold) => {
        const at = Date.now() + 3_600_000, later = at + 60_000;
        const awake = m.older[4]!, moved = m.older[5]!;
        const handle = m.engine.handle;
        const sent: string[] = [];
        m.engine.handle = async (client, name, params) => {
            if (name === "session.snooze") {
                const change = params as { id: string; until: number | null };
                if (change.until === at) {
                    sent.push(change.id);
                    await hold.promise;
                }
            }
            return handle.call(m.engine, client, name, params);
        };
        const pending = p.tell("snoozeSessions", m.older, at);
        await until(() => sent.length === 4);
        expect(p.views.get("list").snoozed).toHaveLength(6);
        await p.run("wake", { id: awake });
        await p.tell("snoozeSessions", [moved], later);
        hold.resolve();
        await pending;
        expect(sent).toEqual(m.older.slice(0, 4));
        const bulk = p.views.get("toasts").find((t: any) => t.text === "4 sessions snoozed");
        await p.run("toast.do", { id: bulk.id });
        const rows: SessionSummary[] = await m.handle("sessions.list", {});
        expect(rows.find((r) => r.id === awake)?.snoozedUntil).toBeUndefined();
        expect(rows.find((r) => r.id === moved)?.snoozedUntil).toBe(later);
        expect(p.views.get("list").snoozed.map((r: any) => r.id)).toEqual([moved]);
        const next = p.views.get("toasts").find((t: any) => t.text.startsWith("Snoozed until"));
        await p.run("toast.do", { id: next.id });
        expect(p.views.get("list").snoozed).toEqual([]);
    }), 30_000);

test("Undo leaves a session that was woken and snoozed again until the same morning", () =>
    withSnoozeList(2, async (p, m) => {
        const morning = new Date();
        morning.setDate(morning.getDate() + 1);
        morning.setHours(9, 0, 0, 0);
        const at = morning.getTime();
        await p.tell("snoozeSessions", m.older, at);
        const bulk = p.views.get("toasts").find((t: any) => t.text === "2 sessions snoozed");
        const id = m.older[0]!;
        await p.run("wake", { id });
        await p.tell("snoozeSessions", [id], at);

        await p.run("toast.do", { id: bulk.id });
        const rows: SessionSummary[] = await m.handle("sessions.list", {});
        expect(rows.find((r) => r.id === id)?.snoozedUntil).toBe(at);
        expect(rows.find((r) => r.id === m.older[1])?.snoozedUntil).toBeUndefined();
        expect(p.views.get("list").snoozed.map((r: any) => r.id)).toEqual([id]);
    }), 30_000);

test("undoing the newer choice restores the older Undo", () =>
    withSnoozeList(1, async (p, m) => {
        const id = m.older[0]!, at = Date.now() + 3_600_000;
        await p.tell("snoozeSessions", [id], at);
        const first = p.views.get("toasts")[0].id;
        await p.tell("snoozeSessions", [id], at + 60_000);
        const second = p.views.get("toasts").find((t: any) => t.id !== first).id;
        const read = async () => ((await m.handle("sessions.list", {})) as SessionSummary[]).find((r) => r.id === id)?.snoozedUntil;
        await p.run("toast.do", { id: second });
        expect(await read()).toBe(at);
        await p.run("toast.do", { id: first });
        expect(await read()).toBeUndefined();
    }), 30_000);

test("a second snooze can undo to the first write only if the server accepted it", () =>
    withSnoozeList(2, async (p, m, hold) => {
        const first = Date.now() + 3_600_000;
        const handle = m.engine.handle;
        let held = 0;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.snooze") {
                const change = params as { id: string; until: number | null };
                if (change.until === first) {
                    held++;
                    await hold.promise;
                    if (change.id === m.older[1]) throw new Error("First choice refused");
                }
            }
            return handle.call(m.engine, client, name, params);
        };
        const initial = p.tell("snoozeSessions", m.older, first);
        await until(() => held === 2);
        const newer = p.tell("snoozeSessions", m.older, first + 60_000);
        hold.resolve();
        await Promise.all([initial, newer]);
        const notices = p.views.get("toasts");
        expect(notices.map((t: any) => t.text)).toEqual(["2 sessions snoozed"]);
        await p.run("toast.do", { id: notices[0].id });
        const rows: SessionSummary[] = await m.handle("sessions.list", {});
        expect(rows.find((r) => r.id === m.older[0])?.snoozedUntil).toBe(first);
        expect(rows.find((r) => r.id === m.older[1])?.snoozedUntil).toBeUndefined();
        expect(p.views.get("list").snoozed.map((r: any) => r.id)).toEqual([m.older[0]]);
    }), 30_000);

test("a bulk failure reports the remaining refusal after another row was rescheduled", () =>
    withSnoozeList(2, async (p, m, hold) => {
        const first = Date.now() + 3_600_000;
        const handle = m.engine.handle;
        let refused = false;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.snooze") {
                const change = params as { id: string; until: number | null };
                if (change.until === first) {
                    if (change.id === m.older[0]) {
                        refused = true;
                        throw new Error("First row busy");
                    }
                    await hold.promise;
                    throw new Error("Second row busy");
                }
            }
            return handle.call(m.engine, client, name, params);
        };
        const initial = p.tell("snoozeSessions", m.older, first);
        await until(() => refused);
        await p.tell("snoozeSessions", [m.older[0]], first + 60_000);
        hold.resolve();
        await initial;
        const messages = p.views.get("toasts").map((t: any) => t.text);
        expect(messages).toContain("Second row busy");
        expect(messages).not.toContain("First row busy");
        expect(p.views.get("list").snoozed.map((r: any) => r.id)).toEqual([m.older[0]]);
    }), 30_000);
