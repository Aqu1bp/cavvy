import { expect, test } from "bun:test";
import type { SessionSummary } from "../src/server/protocol";
import { adjacentSession, holdSidebar, listedOnce, orderSessions, pageSessions, revealDay, sidebarEntries, sidebarIds, type SidebarOptions } from "../gui/src/lib/session-order";
import { projectColor, projectMonograms } from "../gui/src/lib/format";
import { sessionStatus } from "../gui/src/lib/session-status";

const session = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
    id, cwd: "/project", projectName: "project", title: id, createdAt: 1, updatedAt: 1,
    status: "idle", messages: 2, pinned: false, archived: false, settled: false, live: false, ...patch,
});
const options = (patch: Partial<SidebarOptions> = {}): SidebarOptions => ({
    groupBy: "date", archived: false, settledOpen: true, cards: 25, settled: 25, archive: 25, ...patch,
});
const many = () => Array.from({ length: 80 }, (_, i) => session(String(i), { updatedAt: 100 - i, cwd: `/project/${i % 8}`, projectName: `project-${i % 8}` }));

test("attention, pins, then activity; re-sorting does not mutate input", () => {
    const list = [session("old"), session("new", { updatedAt: 9 }), session("pin", { pinned: true }), session("ask", { status: "waiting" })];
    expect(orderSessions(list).map((s) => s.id)).toEqual(["ask", "pin", "new", "old"]);
    expect(list[0]!.id).toBe("old");
    list[0]!.updatedAt = 20;
    expect(orderSessions(list).map((s) => s.id)).toEqual(["ask", "pin", "old", "new"]);
    list[3]!.status = "idle";
    expect(orderSessions(list).map((s) => s.id)).toEqual(["pin", "old", "new", "ask"]);
});

test("a running session is above one that finished after its turn started", () => {
    // Its updatedAt is the turn's start; the other's is its end, a moment later.
    const list = [session("done", { updatedAt: 20 }), session("working", { status: "running", updatedAt: 10 }), session("also", { status: "running", updatedAt: 5 }), session("pin", { pinned: true })];
    expect(orderSessions(list).map((s) => s.id)).toEqual(["pin", "working", "also", "done"]);
});

test("listed by date: pinned, then each day's sessions under its heading; working or waiting is today", () => {
    const now = new Date(2026, 9, 27, 8, 30).getTime();
    const at = (d: number, h: number) => new Date(2026, 9, 27 - d, h).getTime();
    const list = [
        session("today", { updatedAt: at(0, 7) }),
        session("late", { updatedAt: at(1, 23) }),
        session("week", { updatedAt: at(5, 12) }),
        session("old", { updatedAt: at(30, 12) }),
        session("pin", { pinned: true, updatedAt: at(30, 9) }),
        session("ask", { status: "waiting", updatedAt: at(3, 9) }),
        session("busy", { status: "running", updatedAt: at(1, 22) }),
    ];
    const entries = sidebarEntries(list, [], options({ now }));
    expect(entries.map((e) => (e.kind === "day" ? `# ${e.label}` : "id" in e ? e.id : e.kind))).toEqual([
        "# Pinned", "pin", "# Today", "ask", "busy", "today", "# Yesterday", "late", "# Previous 7 days", "week", "# Older", "old",
    ]);
    // Keys move through it in the order shown; without the time, no days.
    expect(sidebarIds(entries)).toEqual(["pin", "ask", "busy", "today", "late", "week", "old"]);
    expect(sidebarEntries(list, [], options()).some((e) => e.kind === "day")).toBe(false);
    expect(sidebarEntries(list, [], options({ now, groupBy: "project" })).some((e) => e.kind === "day")).toBe(false);
});

test("listed by date: a folded day keeps its heading and count, takes no page slots, and Show more stays above it", () => {
    const now = new Date(2026, 9, 27, 8, 30).getTime();
    const at = (d: number, h: number) => new Date(2026, 9, 27 - d, h).getTime();
    const list = [
        session("pin", { pinned: true, updatedAt: at(30, 9) }),
        ...Array.from({ length: 4 }, (_, i) => session(`t${i}`, { updatedAt: at(0, 7) - i })),
        ...Array.from({ length: 3 }, (_, i) => session(`y${i}`, { updatedAt: at(1, 12) - i })),
        session("old", { updatedAt: at(30, 12) }),
    ];
    const show = (o: Partial<SidebarOptions>) => listedOnce(sidebarEntries(list, [], options({ now, ...o }))).map((e) =>
        e.kind === "day" ? `# ${e.label}${e.collapsed ? ` (${e.ids?.length})` : ""}` : e.kind === "more" ? `more ${e.remaining}` : "id" in e ? e.id : e.kind);
    expect(show({ foldedDays: ["Pinned", "Yesterday"] })).toEqual(["# Pinned (1)", "# Today", "t0", "t1", "t2", "t3", "# Yesterday (3)", "# Older", "old"]);
    // Folded days' sessions don't use the page: Today and Older fill it; the rest of Today waits under Show more,
    // and the folded day below it stays below.
    expect(show({ foldedDays: ["Older"], cards: 2 })).toEqual(["# Pinned", "pin", "# Today", "t0", "more 6", "# Older (1)"]);
    // Keys skip what's folded; opening a session under a folded day unfolds it. Listed by project, nothing folds by day.
    expect(sidebarIds(sidebarEntries(list, [], options({ now, foldedDays: ["Today"] })))).not.toContain("t0");
    expect(revealDay(["Today", "Older"], list[1], "date", now)).toEqual(["Older"]);
    const kept: ("Today" | "Older")[] = ["Older"];
    expect(revealDay(kept, list[1], "date", now)).toBe(kept);
    expect(sidebarEntries(list, [], options({ now, groupBy: "project", foldedDays: ["Today"] })).some((e) => e.kind === "day")).toBe(false);
});

for (const groupBy of ["date", "project"] as const) {
    test(`${groupBy}: page budget plus every waiting and open session, with keyboard in rendered order`, () => {
        const list = many();
        list[60]!.status = "waiting";
        list[70]!.status = "waiting";
        expect(pageSessions(list, 25, "79")).toHaveLength(28);
        const entries = sidebarEntries(list, [], options({ groupBy, activeId: "79" }));
        const ids = sidebarIds(entries);
        expect(ids).toHaveLength(26); // Waiting rows rank inside the normal budget; active is extra.
        for (const id of ["60", "70", "79"]) expect(ids).toContain(id);
        for (let i = 0; i < ids.length; i++) {
            expect(adjacentSession(ids, ids[i], 1)).toBe(ids[(i + 1) % ids.length]);
            expect(adjacentSession(ids, ids[i], -1)).toBe(ids[(i + ids.length - 1) % ids.length]);
        }
        expect(sidebarIds(sidebarEntries(list, [], options({ groupBy, cards: 50 })))).toHaveLength(50);
    });
}

test("same-named directories form separate project groups", () => {
    const entries = sidebarEntries([session("a", { cwd: "/one/app" }), session("b", { cwd: "/two/app" })], [], options({ groupBy: "project" }));
    expect(entries.filter((e) => e.kind === "project")).toHaveLength(2);
});

test("settled and archive paging preserve required rows even across collapsed/filter views", () => {
    const list = many().map((s) => ({ ...s, settled: true }));
    list[70]!.status = "waiting";
    expect(sidebarIds(sidebarEntries(list, [], options({ activeId: "79" })))).toHaveLength(26);
    expect(sidebarIds(sidebarEntries(list, [], options({ activeId: "79", settledOpen: false })))).toEqual(["70", "79"]);
    const archived = list.map((s) => ({ ...s, archived: true }));
    expect(sidebarIds(sidebarEntries([], archived, options({ archived: true, activeId: "79" })))).toHaveLength(26);
    expect(sidebarIds(sidebarEntries([], archived, options({ activeId: "79" })))).toEqual(["70", "79"]);
    expect(sidebarIds(sidebarEntries(list, [], options({ archived: true, activeId: "79" })))).toEqual(["70", "79"]);
});

for (const reason of ["hover", "menu", "rename"]) {
    test(`${reason} holds row positions and shelves, adds new attention after the rows; release applies pending order`, () => {
        const list = many();
        const before = sidebarEntries(list, [], options());
        list[1]!.settled = true;
        list[60]!.status = "waiting";
        const next = sidebarEntries(list, [], options({ activeId: "79" }));
        const held = holdSidebar(before, next, true, list, "79");
        // The rows where they were, the new ones after them, and Show more still last.
        expect(before.at(-1)!.kind).toBe("more");
        expect(held.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
        expect(held.at(-1)).toEqual(before.at(-1)!);
        expect(sidebarIds(held).slice(-2)).toEqual(["60", "79"]);
        expect(holdSidebar(held, next, false, list, "79")).toEqual(next);
        expect(sidebarIds(next)[0]).toBe("60");
    });
}

test("held, a day whose only session went (deleted) loses its heading too", () => {
    const now = new Date(2026, 9, 27, 8, 30).getTime();
    const list = [session("pin", { pinned: true }), session("a", { updatedAt: now - 60_000 })];
    const before = sidebarEntries(list, [], options({ now }));
    const left = list.filter((s) => s.id !== "pin");
    expect(holdSidebar(before, sidebarEntries(left, [], options({ now })), true, left).map((e) => e.key)).toEqual(["day:Today", "a"]);
});

test("held, a new session joins its day's rows, not the shelf at the bottom; a new day heading comes with it", () => {
    const now = new Date(2026, 9, 27, 8, 30).getTime();
    const at = (d: number, h: number) => new Date(2026, 9, 27 - d, h).getTime();
    const date = (patch: Partial<SidebarOptions> = {}) => options({ now, ...patch });
    let list = [session("pin", { pinned: true }), session("a", { updatedAt: at(0, 7) }), session("b", { updatedAt: at(0, 6) }), session("zz", { updatedAt: at(0, 5), snoozedUntil: now + 3600_000 }), session("s", { updatedAt: at(0, 4), settled: true })];
    const before = sidebarEntries(list, [], date({ snoozedOpen: true }));
    list = [...list, session("new", { updatedAt: now })];
    const next = sidebarEntries(list, [], date({ snoozedOpen: true, activeId: "new" }));
    const held = holdSidebar(before, next, true, list, "new");
    expect(held.map((e) => e.key)).toEqual(["day:Pinned", "pin", "day:Today", "a", "b", "new", "heading:snoozed", "zz", "heading:settled", "s"]);
    expect(holdSidebar(held, next, false, list, "new").map((e) => e.key)).toEqual(["day:Pinned", "pin", "day:Today", "new", "a", "b", "heading:snoozed", "zz", "heading:settled", "s"]);
    // Nothing under Today yet: Today comes with it, above the older days and the shelves.
    let old = [session("y", { updatedAt: at(1, 12) }), session("zz", { updatedAt: at(1, 5), snoozedUntil: now + 3600_000 })];
    const quiet = sidebarEntries(old, [], date());
    old = [...old, session("new", { updatedAt: now })];
    expect(holdSidebar(quiet, sidebarEntries(old, [], date({ activeId: "new" })), true, old, "new").map((e) => e.key)).toEqual(["day:Today", "new", "day:Yesterday", "y", "heading:snoozed"]);
    // Grouped by project: under its project's heading, before the next project's.
    let byProject = [session("p1", { cwd: "/one", projectName: "one", updatedAt: 3 }), session("p2", { cwd: "/two", projectName: "two", updatedAt: 2 }), session("zz", { snoozedUntil: now })];
    const grouped = sidebarEntries(byProject, [], options({ groupBy: "project" }));
    byProject = [...byProject, session("new", { cwd: "/one", projectName: "one", updatedAt: 1 })];
    expect(holdSidebar(grouped, sidebarEntries(byProject, [], options({ groupBy: "project", activeId: "new" })), true, byProject, "new").map((e) => e.key)).toEqual(["project:/one", "p1", "new", "project:/two", "p2", "heading:snoozed"]);
});

test("navigation handles empty lists, home, wraparound and absent current IDs", () => {
    expect(adjacentSession([], "x", 1)).toBeUndefined();
    expect(adjacentSession(["a", "b"], undefined, 1)).toBe("a");
    expect(adjacentSession(["a", "b"], "missing", -1)).toBe("b");
    expect(adjacentSession(["a", "b"], "a", -1)).toBe("b");
    expect(adjacentSession(["a", "b"], "b", 1)).toBe("a");
});

test("status distinguishes permission/question/secret/plan/done; working uses turn start", () => {
    for (const [waitingKind, label] of [["permission", "Needs approval"], ["question", "Has a question"], ["secret", "Has a question"], ["plan", "Plan to review"]] as const) {
        expect(sessionStatus(session("s", { status: "waiting", waitingKind }), 0)?.text).toBe(label);
    }
    expect(sessionStatus(session("s", { status: "waiting" }), 0)?.text).toBe("Needs you");
    expect(sessionStatus(session("s", { status: "running", turnStartedAt: 1000 }), 181000)?.text).toBe("Working 3m");
    expect(sessionStatus(session("s", { status: "running" }), 181000)?.text).toBe("Working");
    // Under a minute: no seconds (it would change each one).
    expect(sessionStatus(session("s", { status: "running", turnStartedAt: 1000 }), 41000)?.text).toBe("Working");
    expect(sessionStatus(session("s"), 0)?.text).toBe("Done");
    expect(sessionStatus(session("s", { messages: 0 }), 0)).toBeUndefined();
    expect(sessionStatus(session("s", { status: "error" }), 0)?.text).toBe("Stopped");
});

test("monograms distinguish colliding names and paths; colors are stable and readable", () => {
    const names = ["feat-git-changes", "feat-worktree-create", "app", "app", "!!!", "..."];
    const projects = names.map((projectName, i) => ({ cwd: `/project/${i}`, projectName }));
    const labels = projectMonograms(projects);
    expect(new Set(labels.values()).size).toBe(projects.length);
    expect(labels.get("/project/0")).toBe("FGC");
    expect(labels.get("/project/1")).toBe("FWC");
    expect(projectMonograms([...projects].reverse())).toEqual(labels);
    expect(projectColor("/project/0")).not.toBe(projectColor("/project/1"));
    for (const p of projects) {
        expect(projectColor(p.cwd)).toBe(projectColor(p.cwd));
        const rgb = projectColor(p.cwd).slice(1).match(/../g)!.map((hex) => parseInt(hex, 16) / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
        const lum = .2126 * rgb[0]! + .7152 * rgb[1]! + .0722 * rgb[2]!;
        expect(1.05 / (lum + .05)).toBeGreaterThanOrEqual(4.5);
    }
});

const runSession = (id: string, patch: Partial<SessionSummary> = {}) => session(id, {
    cwd: `/worktrees/${id}`, run: { id: "run", cwd: "/original/project", label: "Compare models", model: `mock:${id}`, modelName: id }, ...patch,
});

for (const groupBy of ["date", "project"] as const) {
    test(`${groupBy}: runs rank by attention/pins/activity, page as units and navigate in model start order`, () => {
        const list = [session("new", { updatedAt: 100 }), runSession("a", { createdAt: 10 }), runSession("b", { createdAt: 20, pinned: true })];
        const layout = (patch: Partial<SidebarOptions> = {}) => sidebarEntries(list, [], options({ groupBy, cards: 1, ...patch }));
        expect(sidebarIds(layout())).toEqual(["a", "b"]);
        expect(layout().find((e) => e.kind === "more")).toMatchObject({ remaining: 1 });
        list[0]!.status = "waiting";
        expect(sidebarIds(layout())).toEqual(["new"]);
        expect(sidebarIds(layout({ activeId: "b" }))).toEqual(["new", "a", "b"]);
        list[2]!.status = "waiting";
        expect(sidebarIds(layout())).toEqual(["a", "b", "new"]);
        const ids = sidebarIds(layout());
        expect(adjacentSession(ids, "a", 1)).toBe("b");
        expect(adjacentSession(ids, "b", -1)).toBe("a");
        expect(adjacentSession(ids, "new", 1)).toBe("a");
        if (groupBy === "project") expect(layout().filter((e) => e.kind === "project")).toEqual([
            { key: "project:/original/project", kind: "project", cwd: "/original/project", name: "project" },
            { key: "project:/project", kind: "project", cwd: "/project", name: "project" },
        ]);
    });
}

test("held runs keep model order and append new required groups without duplicates, then regroup on release", () => {
    let list = [runSession("a"), runSession("b", { createdAt: 2 }), session("tail")];
    const before = sidebarEntries(list, [], options());
    list = [...list, runSession("c", { createdAt: 3, status: "waiting" })];
    const next = sidebarEntries(list, [], options());
    const held = holdSidebar(before, next, true, list);
    expect(sidebarIds(held)).toEqual(["a", "b", "tail", "c"]);
    expect(sidebarIds(holdSidebar(held, next, true, list))).toEqual(["a", "b", "tail", "c"]);
    expect(sidebarIds(holdSidebar(held, next, false, list))).toEqual(["a", "b", "c", "tail"]);
    list = list.filter((s) => s.id !== "b");
    expect(sidebarIds(holdSidebar(held, sidebarEntries(list, [], options()), true, list))).toEqual(["a", "tail", "c"]);
});

test("settled and archived runs page together and retain active/waiting groups across filters", () => {
    const list = [runSession("a", { settled: true }), runSession("b", { settled: true }), session("tail", { settled: true })];
    expect(sidebarIds(sidebarEntries(list, [], options({ settled: 1 })))).toEqual(["a", "b"]);
    expect(sidebarIds(sidebarEntries(list, [], options({ settledOpen: false, activeId: "b" })))).toEqual(["a", "b"]);
    const archived = list.map((s) => ({ ...s, archived: true }));
    expect(sidebarIds(sidebarEntries([], archived, options({ archived: true, archive: 1 })))).toEqual(["a", "b"]);
    expect(sidebarIds(sidebarEntries([], archived, options({ activeId: "b" })))).toEqual(["a", "b"]);
});

test("a run's sessions keep the order its models were sent to, whatever time each is listed with", () => {
    const { byRunOrder } = require("../gui/src/lib/session-order") as typeof import("../gui/src/lib/session-order");
    const of = (id: string, order: number | undefined, createdAt: number) => session(id, { createdAt, run: { id: "run", cwd: "/p", label: "x", model: `mock:${id}`, modelName: id, order } });
    // An opened session is listed with its own time, one not opened with its file's: the times disagree with the order.
    expect([of("c", 2, 5), of("a", 0, 9), of("b", 1, 1)].sort(byRunOrder).map((s) => s.id)).toEqual(["a", "b", "c"]);
    // An older server doesn't say: by time, then id.
    expect([of("z", undefined, 5), of("y", undefined, 5), of("x", undefined, 1)].sort(byRunOrder).map((s) => s.id)).toEqual(["x", "y", "z"]);
});

test("grouped by project, a session in a worktree of its own is listed under the folder it was started from", () => {
    const own = session("own", { cwd: "/repo/.claude/worktrees/fix-login", projectName: "repo", from: "/repo", updatedAt: 3 });
    const plain = session("plain", { cwd: "/repo", projectName: "repo", updatedAt: 2 });
    const other = session("other", { cwd: "/elsewhere", projectName: "elsewhere", updatedAt: 1 });
    const heads = sidebarEntries([own, plain, other], [], options({ groupBy: "project", needs: [] })).filter((e) => e.kind === "project") as { cwd: string; name: string }[];
    expect(heads.map((h) => [h.cwd, h.name])).toEqual([["/repo", "repo"], ["/elsewhere", "elsewhere"]]);
});
