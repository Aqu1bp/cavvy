// Where a session stands in the phone's list, and what its row says (mobile/core/src/standing.ts).
import { expect, test } from "bun:test";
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
    const at = (id: string, more: Partial<SessionSummary>, status: Parameters<typeof isLive>[1], day: "Pinned" | "Today" | "Yesterday", unread = false) => { const x = s({ id, ...more }); return { s: x, row: { id, day, live: isLive(x, status, unread) } }; };
    const rows = [
        at("yesterday", {}, "done", "Yesterday"), at("today", {}, "done", "Today"), at("pinned", {}, "done", "Pinned"),
        at("working", { status: "running" }, "working", "Today"), at("news", {}, "done", "Yesterday", true), at("asks", { status: "waiting" }, "needs", "Today"),
    ];
    expect(standingOrder(rows).map((r) => r.id)).toEqual(["asks", "news", "working", "pinned", "today", "yesterday"]);
    // Its machine dropped off for a moment: nothing moves.
    const gone = rows.map((r) => (["working", "asks"].includes(r.s.id) ? { ...r, row: { ...r.row, live: isLive(r.s, "away", false) } } : r));
    expect(standingOrder(gone).map((r) => r.id)).toEqual(["asks", "news", "working", "pinned", "today", "yesterday"]);
});

test("a machine is said by what it is, unless two would read the same", () => {
    expect(shortName("Ana’s MacBook Pro", ["Ana’s MacBook Pro", "box"])).toBe("MacBook Pro");
    expect(shortName("Ana's MacBook Pro", ["Ana's MacBook Pro", "Work's MacBook Pro"])).toBe("Ana's MacBook Pro");
    expect(shortName("Ana's MacBook Pro", ["Ana's MacBook Pro", "MacBook Pro"])).toBe("Ana's MacBook Pro");
    expect(shortName("boxone", ["boxone"])).toBe("boxone");
});
