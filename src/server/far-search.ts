// A search on the user's own computer, for its windows, looks on the servers it's connected to as well: each is asked
// the same search at the same time as this machine's own, and what it found is said to be its (machine).

import { validNote } from "../agent/suggestion-note";
import type { ServersTrash, SessionSearchHit, SessionSearchResult, SuggestionList, SuggestionSort, SuggestionRow, TrashedSessionSummary } from "./protocol";

/**
 * How long a search waits for a server's answer: its own search's time limit (search.ts, 2.5 s) and the way there and
 * back. A server slower than that is stuck: it's left out.
 */
export const FAR_SEARCH_MS = 3_000;
/**
 * How long this machine's own hits wait for the servers' before they're shown without them (the servers' follow
 * when they come). A server's answer took 30 ms through the tunnel to a test server; this machine's own, 1-8 ms.
 */
export const FAR_GRACE_MS = 300;

/** What a search can ask a server (servers/watch.ts MachineWatch.ask): `ms`, how long it waits. */
export interface SearchAsk {
    ask(method: "sessions.search", params: Record<string, unknown>, ms?: number): Promise<unknown>;
}

/** A hit as a window shows one: every field it reads, of its kind. */
function isHit(h: unknown): h is SessionSearchHit {
    const x = h as Record<string, unknown> | null;
    return (
        !!x &&
        typeof x === "object" &&
        ["id", "title", "cwd", "projectName", "snippet"].every((k) => typeof x[k] === "string") &&
        ["seg", "index"].every((k) => typeof x[k] === "number") &&
        // A time a date can be made of.
        typeof x.at === "number" &&
        Number.isFinite(new Date(x.at).getTime()) &&
        (x.role === "user" || x.role === "assistant") &&
        typeof x.archived === "boolean" &&
        (x.match === undefined || (Array.isArray(x.match) && x.match.length === 2 && x.match.every((n) => Number.isInteger(n) && n >= 0)))
    );
}

/**
 * What each server found, by its name. One that doesn't answer in time, or answers in another shape, found nothing;
 * the search is partial only when a server's own search ran out of time (asked again, it goes on from there).
 */
export function searchServers(servers: Map<string, SearchAsk>, params: { query: string; limit: number; archived?: boolean; alone?: boolean }, ms = FAR_SEARCH_MS): Promise<SessionSearchResult[]> {
    return Promise.all(
        [...servers].map(async ([name, w]) => {
            const r = (await w.ask("sessions.search", { query: params.query, limit: params.limit, ...(params.archived === undefined ? {} : { archived: params.archived }), ...(params.alone ? { alone: true } : {}) }, ms).catch(() => undefined)) as Partial<SessionSearchResult> | undefined;
            if (!r || typeof r !== "object" || r.stale === true || !Array.isArray(r.hits)) return { hits: [], partial: false, unavailable: true };
            return { hits: r.hits.filter(isHit).map((h) => ({ ...h, machine: name })), partial: r.partial === true, ...(r.unavailable ? { unavailable: true } : {}) };
        }),
    );
}

/** This machine's hits and the servers', newest first, at most `limit`. */
export function withServers(here: SessionSearchResult, there: SessionSearchResult[], limit: number): SessionSearchResult {
    if (!there.length) return here;
    return { ...(here.unavailable || there.some((t) => t.unavailable) ? { unavailable: true } : {}), partial: here.partial || there.some((t) => t.partial), hits: [...here.hits, ...there.flatMap((t) => t.hits)].sort((a, b) => b.at - a.at).slice(0, limit) };
}

/**
 * What a server lists as deleted there (sessions.trash), by the server's name: only rows of the shape a window shows,
 * newest first with this machine's. `silent`: the servers that didn't answer in time, or with no list: theirs aren't
 * known, which isn't none.
 */
export async function trashOnServers(servers: Map<string, { ask(method: "sessions.trash", params: Record<string, unknown>, ms?: number): Promise<unknown> }>, ms = FAR_SEARCH_MS): Promise<ServersTrash> {
    const silent: string[] = [];
    const lists = await Promise.all(
        [...servers].map(async ([machine, w]) => {
            const rows = await w.ask("sessions.trash", {}, ms).catch(() => undefined);
            if (!Array.isArray(rows)) silent.push(machine);
            return (Array.isArray(rows) ? rows.slice(0, 500) : []).flatMap((r): TrashedSessionSummary[] => {
                const x = r as Record<string, unknown> | null;
                if (!x || typeof x !== "object" || typeof x.id !== "string" || !/^[\w.-]{1,120}$/.test(x.id) || typeof x.title !== "string" || typeof x.deletedAt !== "number" || !Number.isFinite(new Date(x.deletedAt).getTime())) return [];
                return [{ id: x.id, title: x.title.slice(0, 300), deletedAt: x.deletedAt, ...(typeof x.projectName === "string" ? { projectName: x.projectName.slice(0, 200) } : {}), machine }];
            });
        }),
    );
    return { rows: lists.flat(), silent: silent.sort() };
}

/** Tasks waiting for the user on each server (suggestions.list), as trashOnServers lists what's deleted there. */
export async function suggestionsOnServers(servers: Map<string, { ask(method: "suggestions.list", params: Record<string, unknown>, ms?: number): Promise<unknown> }>, ms = FAR_SEARCH_MS): Promise<SuggestionList> {
    const silent: string[] = [];
    const sorting: SuggestionSort[] = [];
    const lists = await Promise.all(
        [...servers].map(async ([machine, w]) => {
            const said = (await w.ask("suggestions.list", {}, ms).catch(() => undefined)) as Partial<SuggestionList> | undefined;
            const rows = said?.rows;
            for (const s of Array.isArray(said?.sorting) ? said.sorting.slice(0, 50) : [])
                if (typeof s?.session === "string" && /^[\w.-]{1,120}$/.test(s.session) && typeof s.project === "string") sorting.push({ session: s.session, project: s.project.slice(0, 4096), machine });
            if (!Array.isArray(rows)) silent.push(machine);
            return (Array.isArray(rows) ? rows.slice(0, 500) : []).flatMap((r): SuggestionRow[] => {
                const x = r as unknown as Record<string, unknown> | null;
                if (!x || typeof x !== "object" || typeof x.session !== "string" || !/^[\w.-]{1,120}$/.test(x.session)) return [];
                if (typeof x.id !== "string" || !/^[\w.:-]{1,200}$/.test(x.id) || typeof x.title !== "string" || typeof x.project !== "string") return [];
                if (typeof x.at !== "number" || !Number.isFinite(new Date(x.at).getTime())) return [];
                const note = validNote(x.note);
                return [{ session: x.session, id: x.id, title: x.title.slice(0, 200), at: x.at, project: x.project.slice(0, 4096), ...(typeof x.from === "string" ? { from: x.from.slice(0, 200) } : {}), ...(note ? { note } : {}), machine }];
            });
        }),
    );
    return { rows: lists.flat(), silent: silent.sort(), ...(sorting.length ? { sorting } : {}) };
}
