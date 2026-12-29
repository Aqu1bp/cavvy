import type { SessionSummary } from "@shared/protocol";
import { basename } from "./format";

export const SESSION_PAGE = 25;

/** Attention first, then pins and recent activity. IDs break timestamp ties.
 * A running session is working now (its row says so), though its updatedAt is when its turn started:
 * summaries go out at a turn's edges, not with every event. Running ones keep their start order among themselves. */
export function orderSessions(list: readonly SessionSummary[]): SessionSummary[] {
    return [...list].sort(compareSessions);
}

export function compareSessions(a: SessionSummary, b: SessionSummary): number {
    return Number(b.status === "waiting") - Number(a.status === "waiting")
        || Number(b.pinned) - Number(a.pinned) || Number(b.status === "running") - Number(a.status === "running")
        || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
}

export function requiredSession(s: SessionSummary, activeId?: string): boolean {
    return s.id === activeId || s.status === "waiting";
}

export function pageSessions(list: readonly SessionSummary[], limit: number, activeId?: string): SessionSummary[] {
    return sessionGroups(list).filter((group, i) => i < limit || group.some((s) => requiredSession(s, activeId))).flat();
}

/** Runs occupy one page slot at their highest-priority member's position.
 * Within a run, model cards stay in start order rather than racing each other. */
/**
 * A run's sessions in the order its models were sent to. Not by when each was made: a session not opened yet is
 * listed with its file's time, an open one with its own, and the order changed as they were opened. An older
 * server's, which doesn't say the order: by that time, then id.
 */
export function byRunOrder(a: SessionSummary, b: SessionSummary): number {
    const [x, y] = [a.run?.order, b.run?.order];
    if (x !== undefined && y !== undefined && x !== y) return x - y;
    return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function sessionGroups(list: readonly SessionSummary[]): SessionSummary[][] {
    const groups: SessionSummary[][] = [];
    const runs = new Map<string, SessionSummary[]>();
    for (const s of list) {
        if (!s.run) groups.push([s]);
        else {
            let group = runs.get(s.run.id);
            if (!group) { group = []; runs.set(s.run.id, group); groups.push(group); }
            group.push(s);
        }
    }
    for (const group of runs.values()) group.sort(byRunOrder);
    return groups;
}

export type SidebarEntry =
    | { key: string; kind: "card" | "row"; id: string }
    | { key: string; kind: "run"; ids: string[]; row: boolean }
    /** A project heading; `collapsed`: its sessions in play (`ids`) are folded under it. */
    /** `cwd`: the project (projectOf). `machine`: the server it's on. */
    | { key: string; kind: "project"; cwd: string; name: string; machine?: string; collapsed?: boolean; ids?: string[] }
    | { key: string; kind: "settled" | "archived" | "snoozed" }
    /** Listed by date: the day its sessions below were last at work (dayOf); `collapsed`: they're folded under it (`ids`). */
    | { key: string; kind: "day"; label: DayLabel; collapsed?: boolean; ids?: string[] }
    | { key: string; kind: "more"; page: "cards" | "settled" | "archived"; remaining: number }
    /**
     * Needs you, pinned above everything: the sessions waiting on you (`ids`). The
     * layout keeps each in its own place below as well (what holds still is the
     * whole list); the rail draws it once, under Needs you (listedOnce). Its ids
     * aren't the list's order (sidebarIds).
     */
    | { key: string; kind: "needs"; ids: string[] };

export interface SidebarOptions {
    activeId?: string;
    groupBy: "date" | "project";
    archived: boolean;
    settledOpen: boolean;
    /** Snoozed's rows are shown (folded by default). */
    snoozedOpen?: boolean;
    cards: number;
    settled: number;
    archive: number;
    /** Grouped by project: the projects (by path) whose sessions are folded under their heading. */
    collapsed?: readonly string[];
    /** Listed by date: the days whose sessions are folded under their heading. */
    foldedDays?: readonly DayLabel[];
    /** Sessions waiting on you but the one in front of you (rail.ts needsYou), pinned at the top of the active list. */
    needs?: readonly string[];
    /** Listed by date: the time now, to put them under Today, Yesterday and so on. Without it, no days. */
    now?: number;
}

export type DayLabel = "Pinned" | "Today" | "Yesterday" | "Previous 7 days" | "Older";
export const DAYS: readonly DayLabel[] = ["Pinned", "Today", "Yesterday", "Previous 7 days", "Older"];

/** The heading a session is listed under by date. Working or waiting on you is today, whenever its turn started. */
export function dayOf(s: Pick<SessionSummary, "pinned" | "status" | "updatedAt">, now: number): DayLabel {
    if (s.pinned) return "Pinned";
    if (s.status === "running" || s.status === "waiting") return "Today";
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const day = (n: number) => new Date(midnight).setDate(midnight.getDate() - n);
    if (s.updatedAt >= day(0)) return "Today";
    if (s.updatedAt >= day(1)) return "Yesterday";
    return s.updatedAt >= day(7) ? "Previous 7 days" : "Older";
}

/** A session's project folder: a run's own, else the one it was started from (a worktree of its own made there), else its folder. */
export const projectCwd = (s: Pick<SessionSummary, "cwd" | "run" | "from">) => s.run?.cwd ?? s.from ?? s.cwd;
/** The project it's listed under when grouped by project. On a server, that server's: two machines can each have a folder at one path. */
export const projectOf = (s: Pick<SessionSummary, "cwd" | "run" | "machine" | "from">) => (s.machine ? `${s.machine}\n` : "") + projectCwd(s);
/**
 * Whether what's named (a session, a project heading) is on another machine than the window's: `on.machine` is the
 * server it's on, none for the user's own computer, which in a window on a server is another machine too.
 */
export const onAnother = (on: { machine?: string } | undefined, here: string | undefined) => on !== undefined && on.machine !== here;

/** A project's folder (projectOf), without the server it's on. */
export const folderOf = (project: string) => project.slice(project.indexOf("\n") + 1);

/** Fold a project's (or a day's) sessions under its heading, or unfold them. */
export function toggleProject<T extends string>(collapsed: readonly T[], cwd: T): T[] {
    return collapsed.includes(cwd) ? collapsed.filter((c) => c !== cwd) : [...collapsed, cwd];
}

/**
 * Opening a session in a folded project unfolds it, so the open row shows.
 * The same array when there's nothing to unfold (a settled or archived one is
 * listed elsewhere; listed by date, nothing folds).
 */
export function revealProject(collapsed: readonly string[], s: Pick<SessionSummary, "cwd" | "run" | "settled" | "archived" | "snoozedUntil" | "status"> | undefined, groupBy: "date" | "project"): readonly string[] {
    if (!s || groupBy !== "project" || s.settled || s.archived || isSnoozed(s) || !collapsed.includes(projectOf(s))) return collapsed;
    return collapsed.filter((c) => c !== projectOf(s));
}

/** Opening a session under a folded day unfolds it, as revealProject does a project. */
export function revealDay(folded: readonly DayLabel[], s: Pick<SessionSummary, "pinned" | "status" | "updatedAt" | "settled" | "archived"> | undefined, groupBy: "date" | "project", now: number): readonly DayLabel[] {
    if (!s || groupBy !== "date" || s.settled || s.archived) return folded;
    const day = dayOf(s, now);
    return folded.includes(day) ? folded.filter((d) => d !== day) : folded;
}

/** Out of the list until it wakes, under Snoozed. Waiting on you, it's back (the server wakes it, a moment later). */
export const isSnoozed = (s: Pick<SessionSummary, "snoozedUntil" | "status">) => s.snoozedUntil !== undefined && s.status !== "waiting";

/** A single projection drives the DOM and keyboard navigation, including paging. */
export function sidebarEntries(sessions: readonly SessionSummary[], archived: readonly SessionSummary[], o: SidebarOptions): SidebarEntry[] {
    const entries: SidebarEntry[] = [];
    const rows = (list: readonly SessionSummary[], kind: "card" | "row", shelf: string) => {
        for (const group of sessionGroups(list)) {
            const s = group[0]!;
            if (s.run) entries.push({ key: `run:${shelf}:${s.run.id}`, kind: "run", ids: group.map((s) => s.id), row: kind === "row" });
            else entries.push({ key: s.id, kind, id: s.id });
        }
    };
    const more = (page: "cards" | "settled" | "archived", remaining: number) => {
        if (remaining > 0) entries.push({ key: `more:${page}`, kind: "more", page, remaining });
    };
    // Active/asking sessions stay discoverable even across the archive filter.
    const requiredElsewhere = (list: readonly SessionSummary[]) => rows(pageSessions(orderSessions(list), 0, o.activeId), "card", "elsewhere");
    if (o.archived) {
        requiredElsewhere(sessions);
        entries.push({ key: "heading:archived", kind: "archived" });
        const all = orderSessions(archived);
        const visible = pageSessions(all, o.archive, o.activeId);
        rows(visible, "row", "archived");
        more("archived", sessionGroups(all).length - sessionGroups(visible).length);
        return entries;
    }
    if (o.needs?.length) entries.push({ key: "heading:needs", kind: "needs", ids: [...o.needs] });
    requiredElsewhere(archived);
    const all = orderSessions(sessions.filter((s) => !s.settled && !isSnoozed(s)));
    // A folded project's sessions take no page slots: only its heading shows, where its latest session would be.
    const folded = new Set(o.groupBy === "project" ? o.collapsed ?? [] : []);
    let cards = folded.size ? all.filter((s) => !folded.has(projectOf(s))) : all;
    // Listed by date, a folded day's the same: its heading and how many are under it. A run goes by its first.
    const foldedDays = new Set(o.groupBy === "date" && o.now !== undefined ? o.foldedDays ?? [] : []);
    const underDay = new Map<DayLabel, string[]>();
    if (foldedDays.size) {
        const out = new Set<string>();
        for (const group of sessionGroups(cards)) {
            const day = dayOf(group[0]!, o.now!);
            if (!foldedDays.has(day)) continue;
            const ids = underDay.get(day) ?? [];
            for (const s of group) { ids.push(s.id); out.add(s.id); }
            underDay.set(day, ids);
        }
        cards = cards.filter((s) => !out.has(s.id));
    }
    const visible = pageSessions(cards, o.cards, o.activeId);
    const remaining = () => sessionGroups(cards).length - sessionGroups(visible).length;
    if (o.groupBy === "project") {
        const shown = new Set(visible.map((s) => s.id));
        const groups = new Map<string, SessionSummary[]>();
        for (const s of all) {
            const cwd = projectOf(s);
            if (!folded.has(cwd) && !shown.has(s.id)) continue;
            const group = groups.get(cwd) ?? [];
            group.push(s);
            groups.set(cwd, group);
        }
        for (const [cwd, group] of groups) {
            const name = group[0]!.run ? basename(cwd) : group[0]!.projectName;
            const machine = group[0]!.machine;
            if (folded.has(cwd)) entries.push({ key: `project:${cwd}`, kind: "project", cwd, name, machine, collapsed: true, ids: group.map((s) => s.id) });
            else {
                entries.push({ key: `project:${cwd}`, kind: "project", cwd, name, machine });
                rows(group, "card", "cards");
            }
        }
        more("cards", remaining());
    } else if (o.now === undefined) {
        rows(visible, "card", "cards");
        more("cards", remaining());
    } else {
        // Each day's sessions in their order; a run goes by its first. (Waiting on you sorts first: here it's in its day.)
        const now = o.now;
        const days = new Map<DayLabel, SessionSummary[]>(DAYS.map((d) => [d, []]));
        for (const group of sessionGroups(visible)) days.get(dayOf(group[0]!, now))!.push(...group);
        // Show more goes under the last day with rows: the rest are its, or later ones'. A folded day after it stays below.
        const last = DAYS.filter((d) => days.get(d)!.length).at(-1);
        for (const [label, list] of days) {
            const ids = underDay.get(label);
            if (ids) entries.push({ key: `day:${label}`, kind: "day", label, collapsed: true, ids });
            if (ids || !list.length) continue;
            entries.push({ key: `day:${label}`, kind: "day", label });
            rows(list, "card", "cards");
            if (label === last) more("cards", remaining());
        }
    }
    // The next to wake first. Folded, only the open one shows under it.
    const snoozed = sessions.filter(isSnoozed).sort((a, b) => a.snoozedUntil! - b.snoozedUntil!);
    if (snoozed.length) {
        entries.push({ key: "heading:snoozed", kind: "snoozed" });
        rows(pageSessions(snoozed, o.snoozedOpen ? Infinity : 0, o.activeId), "row", "snoozed");
    }
    const settled = orderSessions(sessions.filter((s) => s.settled && !isSnoozed(s)));
    if (settled.length) {
        entries.push({ key: "heading:settled", kind: "settled" });
        const visibleSettled = pageSessions(settled, o.settledOpen ? o.settled : 0, o.activeId);
        rows(visibleSettled, "row", "settled");
        if (o.settledOpen) more("settled", sessionGroups(settled).length - sessionGroups(visibleSettled).length);
    }
    return entries;
}

/** A server's name as a row has room for it: what follows it on the line (the project) still shows. */
export const machineLabel = (name: string) => (name.length > 18 ? `${name.slice(0, 17)}…` : name);

/** Hold the entire layout, not just sorting: moving between shelves also moves targets.
 * New attention/open rows join while held without reordering any existing row: each goes at
 * the end of its own heading's rows (with the heading, if it's new), not under a shelf below.
 * Needs you (pinned above it all) is held only while `pinnedHeld` (the pointer on the
 * rail, a row's menu open): its ids aren't the list's order, so a selection alone
 * needn't keep it from following who's waiting. */
export function holdSidebar(previous: readonly SidebarEntry[], next: SidebarEntry[], held: boolean, sessions: readonly SessionSummary[], activeId?: string, pinnedHeld = held): SidebarEntry[] {
    if (!held || !previous.length) return next;
    const live = new Map(sessions.map((s) => [s.id, s]));
    const pinned = pinnedHeld ? [] : next.filter((e) => e.kind === "needs");
    const kept = previous.flatMap((e): SidebarEntry[] => {
        if (e.kind === "needs" && !pinnedHeld) return [];
        if (e.kind === "run" || e.kind === "needs") {
            const ids = e.ids.filter((id) => live.has(id));
            return ids.length ? [{ ...e, ids }] : [];
        }
        return "id" in e && !live.has(e.id) ? [] : [e];
    });
    const ids = new Set(sidebarIds(kept));
    const out = [...pinned, ...kept];
    next.forEach((e, i) => {
        let add: SidebarEntry;
        if (e.kind === "run") {
            const missing = e.ids.filter((id) => !ids.has(id));
            if (!missing.some((id) => requiredSession(live.get(id)!, activeId))) return;
            // A newly required member must not move targets below its held group.
            add = { ...e, key: `${e.key}:pending:${missing[0]}`, ids: missing };
        } else if ("id" in e && !ids.has(e.id) && requiredSession(live.get(e.id)!, activeId)) add = e;
        else return;
        // Its heading (a day, a project, a shelf), none for the rows above the first.
        const head = next.slice(0, i).findLast(sectionHead);
        const at = head ? out.findIndex((x) => x.key === head.key) : -1;
        if (!head || at >= 0) {
            // The end of that heading's rows: before the next heading, or its Show more.
            const end = out.findIndex((x, j) => j > at && (sectionHead(x) || x.kind === "more"));
            out.splice(end < 0 ? out.length : end, 0, add);
            return;
        }
        // A heading the held list hasn't got: it comes with its row, before the next heading it has.
        const later = new Set(next.slice(i + 1).filter(sectionHead).map((x) => x.key));
        const before = out.findIndex((x) => later.has(x.key));
        out.splice(before < 0 ? out.length : before, 0, head, add);
    });
    // A day or an open project whose last row went (deleted, archived) goes with it, as listedOnce has it.
    return out.filter((e, i) => !((e.kind === "day" || e.kind === "project") && !e.collapsed) || /card|row|run/.test(out[i + 1]?.kind ?? ""));
}

/** What starts a part of the list: a day's or a project's heading, or a shelf's. */
const sectionHead = (e: SidebarEntry) => e.kind === "day" || e.kind === "project" || e.kind === "snoozed" || e.kind === "settled" || e.kind === "archived";

/**
 * The layout as the rail draws it: a session pinned under Needs you isn't listed a second time in its own place
 * below. A run keeps its other sessions; a day or an open project left with nothing under it goes with its last
 * one, and comes back when that's answered. A folded project keeps its heading and its count (the session is
 * still under it, and the heading's dot says one there needs you). The same array when nothing is pinned.
 */
export function listedOnce(entries: readonly SidebarEntry[]): readonly SidebarEntry[] {
    const pinned = new Set(pinnedIds(entries));
    if (!pinned.size) return entries;
    const kept = entries.flatMap((e): SidebarEntry[] => {
        if (e.kind === "card" || e.kind === "row") return pinned.has(e.id) ? [] : [e];
        if (e.kind === "run") {
            const ids = e.ids.filter((id) => !pinned.has(id));
            return ids.length === e.ids.length ? [e] : ids.length ? [{ ...e, ids }] : [];
        }
        return [e];
    });
    // A heading's rows come straight after it: the next entry is a session's, or the heading has none.
    return kept.filter((e, i) => !((e.kind === "day" || e.kind === "project") && !e.collapsed) || /card|row|run/.test(kept[i + 1]?.kind ?? ""));
}

/** The ids pinned under Needs you, in its order. */
export function pinnedIds(entries: readonly SidebarEntry[]): string[] {
    return entries.flatMap((e) => (e.kind === "needs" ? e.ids : []));
}

export function sidebarIds(entries: readonly SidebarEntry[]): string[] {
    return entries.flatMap((e) => e.kind === "run" ? e.ids : "id" in e ? [e.id] : []);
}

export function adjacentSession(ids: readonly string[], current: string | undefined, direction: 1 | -1): string | undefined {
    if (!ids.length) return;
    const index = current ? ids.indexOf(current) : -1;
    if (index < 0) return direction === 1 ? ids[0] : ids[ids.length - 1];
    return ids[(index + direction + ids.length) % ids.length];
}
