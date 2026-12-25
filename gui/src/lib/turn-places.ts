// A finished turn's changes card, wherever the turn worked: the session's own folder (its snapshot) and the
// other worktrees it worked in (the server's TurnPlace). One place shows its files; several are one row each,
// the session's folder first, then the busiest, with who worked there.

import type { AgentRun, Block, TurnOther, TurnPlace } from "@shared/protocol";
import { agentWorktree, normalPath } from "../../../src/git/worktree-agents";

/** The places shown before "N more places". */
export const PLACES_SHOWN = 4;
/** Who worked in a place, named; the rest are counted. */
export const WHO_NAMED = 2;

/** A place as its row names it: the repository's main checkout, or a worktree by its folder's name. */
export function placeName(place: Pick<TurnPlace, "path" | "main">): string {
    return place.main ? "Main checkout" : place.path.split("/").filter(Boolean).pop() ?? place.path;
}

/** A place's second line: its branch, unless its folder is named after it (said once), and its commits. */
export function placeSub(place: Pick<TurnPlace, "path" | "main" | "branch" | "commits">): string {
    return [place.branch === placeName(place) ? "" : place.branch, place.commits ? `${place.commits} commit${place.commits === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
}

/** Where a place is, in a sentence: "the main checkout", or a worktree by its branch (its folder's name without one). */
export function placeWhere(place: Pick<TurnPlace, "path" | "main" | "branch">): string {
    return place.main ? "the main checkout" : place.branch ?? placeName(place);
}

/** The session's own folder as a row: what its snapshot counted. */
export interface OwnPlace {
    files: number;
    added: number;
    removed: number;
}

export type PlaceRow = { own: true; place: OwnPlace } | { own: false; place: TurnPlace };

/** How the card shows: its own folder's files, one worktree's files, or a row per place. */
export function cardShape(own: OwnPlace | undefined, places: readonly TurnPlace[]): "files" | "worktree" | "places" {
    if (!places.length) return "files";
    return places.length === 1 && !own ? "worktree" : "places";
}

/** The rows: the session's own folder first (when it changed), then the other worktrees, most files first. */
export function placeRows(own: OwnPlace | undefined, places: readonly TurnPlace[]): PlaceRow[] {
    const rest = [...places].sort((a, b) => (b.files ?? 0) - (a.files ?? 0) || (b.added ?? 0) + (b.removed ?? 0) - ((a.added ?? 0) + (a.removed ?? 0)));
    return [...(own ? [{ own: true as const, place: own }] : []), ...rest.map((place) => ({ own: false as const, place }))];
}

/** The whole card's count, for its head. */
export function placesTotal(rows: readonly PlaceRow[]): OwnPlace {
    return rows.reduce((t, r) => ({ files: t.files + (r.place.files ?? 0), added: t.added + (r.place.added ?? 0), removed: t.removed + (r.place.removed ?? 0) }), { files: 0, added: 0, removed: 0 });
}

/** One that worked in a place: a sub-agent of the turn, or the session itself ("You"). */
export interface Worker {
    id: string;
    label: string;
    /** Its provider, for its mark; the session's own when not known. */
    provider?: string;
    you?: boolean;
}

/**
 * Who worked in each place this turn: its sub-agents, by the paths their calls name (src/git/worktree-agents.ts), and
 * the session itself when its own calls went there. Keyed by the place's path as the server gave it.
 */
export function workers(places: readonly TurnPlace[], o: { turnId: string; agents?: readonly AgentRun[]; blocks?: readonly Block[]; home?: string; provider?: (a: AgentRun) => string | undefined; own?: string }): Map<string, Worker[]> {
    const byNormal = new Map<string, string>();
    for (const p of places) {
        const n = normalPath(p.path, o.home);
        if (n && !byNormal.has(n)) byNormal.set(n, p.path);
    }
    const normals = [...byNormal.keys()];
    const out = new Map<string, Worker[]>();
    const add = (where: string | undefined, w: Worker) => {
        const key = where && byNormal.get(where);
        if (key) out.set(key, [...(out.get(key) ?? []), w]);
    };
    const tools = (o.blocks ?? []).filter((b) => b.t === "tool");
    if (tools.length) add(agentWorktree({ blocks: tools }, normals, o.home), { id: "you", label: "You", provider: o.own, you: true });
    for (const a of o.agents ?? []) {
        if (a.turnId !== o.turnId) continue;
        add(agentWorktree(a, normals, o.home), { id: a.id, label: a.description || "Sub-agent", provider: o.provider?.(a) ?? o.own });
    }
    return out;
}

/** Of a turn or the session: nothing listed, and not all of it was recorded. */
export const unrecorded = (v: { incomplete?: boolean; files: readonly unknown[] } | undefined, scope: string) => !!v?.incomplete && !v.files.length && ["turn", "last-turn", "session"].includes(scope);

/** An incomplete snapshot (or warning note) in one line: how many paths it left out, else that it may be incomplete (or the warning); the reasons go in its tooltip. */
export function incompleteLine(notes: readonly string[] = [], incomplete = true): { text: string; detail: string } {
    const listed = notes.filter((n) => n.startsWith("Not captured: ")).length;
    const others = notes.map((n) => /^(\d+) other paths were not captured\.$/.exec(n)?.[1]).find(Boolean);
    const left = listed + (others ? Number(others) : 0);
    return { text: left ? `${left === 1 ? "1 path" : `${left} paths`} not captured` : incomplete ? "May be incomplete" : notes[0]!, detail: notes.join("\n") };
}

/**
 * The card's line for where others in this app worked while the turn ran (the session's own folder, `here`; another
 * worktree where it ran a command, TurnPlace.others): who, by the name their session has now (`titleOf`, else as named
 * then), and where. Undefined when there's no one.
 */
export function sharedLine(places: readonly TurnPlace[], titleOf: (sessionId: string) => string | undefined, here?: readonly TurnOther[]): string | undefined {
    const name = (o: TurnOther) => (o.agentId ? o.label : titleOf(o.sessionId) || o.label);
    const shared = [
        ...(here?.length ? [{ who: here, where: "this folder" }] : []),
        ...places.filter((p) => p.others?.length).map((p) => ({ who: p.others!, where: placeWhere(p) })),
    ];
    return shared.length ? `May include changes by ${shared.map((s) => `${[...new Set(s.who.map(name))].join(" and ")}, also working in ${s.where}`).join("; ")}.` : undefined;
}
