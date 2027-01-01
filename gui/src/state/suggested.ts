// The Suggested page's list: every task agents have suggested that waits for the user, from every session on this
// machine and the servers it's connected to. Loaded with the page and with its count in the sidebar, not with the window.
import { createEffect, createMemo, createRoot, createSignal } from "solid-js";
import type { ServerEvent, SuggestionCard, SuggestionRow, SuggestionSort, SuggestionState } from "@shared/protocol";
import { tagText } from "../../../src/agent/suggestion-tags";
import { newSession } from "./actions";
import { app, knownMachineOf, linkFor, machinesInside, reportError, requestTrust, rowOf, rpc, toast } from "./app";
import { RpcError } from "../lib/rpc";
import { setComposerAdd } from "./ui";
import { machine } from "../lib/platform";
import { linkOn, START_LIMITS, type StartCalls } from "./suggestions";
import { prefs, setPrefs } from "./prefs";
import { plural } from "../lib/format";

export const keyOf = (r: Pick<SuggestionRow, "session" | "id">) => `${r.session}#${r.id}`;

const [list, setList] = createSignal<SuggestionRow[]>();
const [silent, setSilent] = createSignal<string[]>([]);
const [failed, setFailed] = createSignal<string>();
/** Dismissed or started here, until the machine's own list says so. */
const [gone, setGone] = createSignal<ReadonlySet<string>>(new Set());
/** Sessions sorting them now. */
const [sorting, setSorting] = createSignal<SuggestionSort[]>([]);
export { failed, silent, sorting };

/** What waits, newest first; undefined until it's known. */
export const waiting = createRoot(() => createMemo(() => list()?.filter((r) => !gone().has(keyOf(r))).sort((a, b) => b.at - a.at)));

let asking = 0;
export async function loadSuggested(): Promise<void> {
    const n = ++asking;
    const asked = new Set(gone());
    try {
        // The list is this computer's to make: a window on a server lists that server's own.
        const r = await rpc.call("suggestions.list", { servers: true });
        if (n !== asking) return;
        setList(r.rows.map((x) => ({ ...x, machine: x.machine ?? machine })));
        setSilent(r.silent);
        setSorting((r.sorting ?? []).map((x) => ({ ...x, machine: x.machine ?? machine })));
        setFailed(undefined);
        // Hidden when this was asked, and not listed any more: nothing left to hide. One put back since is listed again.
        const listed = new Set(r.rows.map(keyOf));
        setGone((g) => new Set([...g].filter((k) => !asked.has(k) || listed.has(k))));
    } catch (e) {
        if (n === asking) setFailed((e as Error).message);
    }
}

/** Changes when a session's waiting tasks do: when to ask for the list again. */
export const waitingSignature = () => [...app.sessions, ...app.archived].flatMap((s) => (s.suggested ? [`${s.id}:${s.suggested}`] : [])).sort().join(" ");

/** Suggested since the page was last looked at. */
export const isNew = (r: SuggestionRow, seen = prefs.suggestedSeen ?? 0) => r.at > seen;
export const sawSuggested = () => setPrefs("suggestedSeen", Date.now());

/** The session's title: its row's, or as the list has it. */
export function sessionTitle(r: SuggestionRow, sessions?: ReadonlyMap<string, { title?: string }>) {
    const title = sessions ? sessions.get(r.session)?.title : rowOf(r.session)?.title;
    return title ?? r.from ?? "";
}
/** It has a question or an approval open. */
export const asks = (session: string) => app.sessions.find((s) => s.id === session)?.status === "waiting";
export const projectName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;
/** The same project on another machine is another one: its folders are there. */
export const projectKey = (r: Pick<SuggestionRow, "machine" | "project">) => `${r.machine ?? ""}\n${r.project}`;

const DAY = 86_400_000;
export type Age = "Today" | "Yesterday" | "Past week" | "Older";
export function ageOf(at: number, now = Date.now()): Age {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    return at >= midnight ? "Today" : at >= midnight - DAY ? "Yesterday" : at >= midnight - 6 * DAY ? "Past week" : "Older";
}

export type Section = "New" | "Fix first" | "Next" | "Later" | "Only affects tests" | "Nothing left to do";
/** Closed until they're asked for: what can wait. */
export const FOLDED: ReadonlySet<Section> = new Set(["Later", "Only affects tests", "Nothing left to do"]);
const SECTIONS: readonly Section[] = ["New", "Fix first", "Next", "Later", "Only affects tests", "Nothing left to do"];
/** Where a task goes in the list: by what the agent that sorted it says. One suggested since is new. */
export function sectionOf(r: SuggestionRow): Section {
    const n = r.note;
    if (!n) return "New";
    if (n.level === "later") return n.kind === "tests" ? "Only affects tests" : "Later";
    return ({ now: "Fix first", next: "Next", done: "Nothing left to do" } as const)[n.level];
}
/** The list in sections, most important first; before anything was sorted, by day as suggested. */
export function sectioned(rows: readonly SuggestionRow[]): { name: Section | Age; items: SuggestionRow[] }[] {
    const by = new Map<Section | Age, SuggestionRow[]>();
    const sorted = rows.some((r) => r.note);
    for (const r of rows) {
        const name = sorted ? sectionOf(r) : ageOf(r.at);
        const bucket = by.get(name);
        if (bucket) bucket.push(r);
        else by.set(name, [r]);
    }
    if (!sorted) return [...by].map(([name, items]) => ({ name, items }));
    return SECTIONS.flatMap((name) => (by.has(name) ? [{ name, items: by.get(name)!.sort((a, b) => (a.note?.rank ?? 0) - (b.note?.rank ?? 0) || b.at - a.at) }] : []));
}
export const plainTitle = (r: SuggestionRow) => r.note?.title ?? r.title;

/** Its session's machine is asked from here on: a server's session needn't have been opened in this window. */
async function reach(r: SuggestionRow): Promise<void> {
    if (r.machine === machine || machinesInside.away.has(r.session)) return;
    machinesInside.linked(r.session, r.machine, await linkFor(r.machine));
}

export async function cardOf(r: SuggestionRow): Promise<SuggestionCard> {
    if (knownMachineOf(r.session) === null && r.machine === machine) return (await linkOn(machine)).call("session.suggestionCard", { id: r.session, suggestionId: r.id });
    await reach(r);
    return rpc.call("session.suggestionCard", { id: r.session, suggestionId: r.id });
}

const hide = (rows: readonly SuggestionRow[], on: boolean) =>
    setGone((g) => {
        const next = new Set(g);
        for (const r of rows) on ? next.add(keyOf(r)) : next.delete(keyOf(r));
        return next;
    });

/** Each through `act`, a session's own one after the other: those that failed. */
async function each(rows: readonly SuggestionRow[], act: (r: SuggestionRow) => Promise<unknown>) {
    const bySession = new Map<string, SuggestionRow[]>();
    for (const r of rows) bySession.set(r.session, [...(bySession.get(r.session) ?? []), r]);
    const failed: SuggestionRow[] = [];
    let error: unknown;
    const queue = [...bySession.values()];
    const worker = async () => {
        for (let of = queue.shift(); of; of = queue.shift())
            for (const r of of)
                await act(r).catch((e) => {
                    failed.push(r);
                    error ??= e;
                });
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return { failed, error };
}

const say = (action: "dismissed" | "pending") => async (r: SuggestionRow) => {
    await reach(r);
    await rpc.call("session.suggestion", { id: r.session, suggestionId: r.id, action });
};

/** The list again as what it says changes, here or on a server that's sorting some: until the page closes. */
export function follow(): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const heard = (e: ServerEvent) => {
        if (e.type !== "suggestions.changed") return;
        clearTimeout(timer);
        timer = setTimeout(() => void loadSuggested(), 200);
    };
    const off = [rpc.onEvent(heard)];
    const at = new Set([machine]);
    let over = false;
    createRoot((dispose) => {
        off.push(dispose);
        createEffect(() => {
            for (const m of new Set((list() ?? []).map((r) => r.machine))) {
                if (at.has(m)) continue;
                at.add(m);
                void linkFor(m).then((l) => (over ? undefined : off.push(l.onEvent(heard))), () => at.delete(m));
            }
        });
    });
    return () => {
        over = true;
        clearTimeout(timer);
        for (const f of off) f();
    };
}

/** A session a project, each on its own machine, to go over the tasks waiting there. Folders not trusted yet are asked about one at a time: there's one trust dialog. */
export async function sortTasks(rows: readonly SuggestionRow[], model: string, effort?: string): Promise<void> {
    const untrusted: (() => void)[] = [];
    const askNext = () => untrusted.shift()?.();
    const sort = async (r: SuggestionRow): Promise<void> => {
        const link = await linkOn(r.machine);
        await link.call("suggestions.sort", { project: r.project, model, ...(effort ? { effort } : {}) }).catch((e) => {
            if (!(e instanceof RpcError) || e.code !== "needs_trust") throw e;
            untrusted.push(() => requestTrust(e.folder ?? r.project, () => void sort(r).catch(reportError).then(askNext), undefined, undefined, link, r.machine));
        });
    };
    const done = await Promise.allSettled([...new Map(rows.map((r) => [projectKey(r), r])).values()].map(sort));
    void loadSuggested();
    askNext();
    const bad = done.find((d) => d.status === "rejected");
    if (bad) throw bad.reason;
}

/** Resolve the whole selection in display order. A refresh can remove a
 * task between drawing the list and handling Ask or Start as one. */
export function pickedTasks(keys: readonly string[], project?: string): SuggestionRow[] {
    const by = new Map(waiting()?.map((r) => [keyOf(r), r]));
    const rows = keys.map((k) => {
        const r = by.get(k);
        if (!r || (project !== undefined && projectKey(r) !== project)) throw new Error("Tasks changed. Pick the tasks again.");
        by.delete(k);
        return r;
    });
    if (!rows.length) throw new Error("Pick a task.");
    const why = apart(rows);
    if (why) throw new Error(why);
    return rows;
}

/** Task lists can change while a machine connects or its cards load. */
const stillWaiting = (rows: readonly SuggestionRow[]) => pickedTasks(rows.map(keyOf), projectKey(rows[0]!));

export const taskTags = (rows: readonly SuggestionRow[]) => stillWaiting(rows).map((r) => tagText(plainTitle(r))).join(" ");

/** A new chat in their project with them tagged: what to ask is the user's to write. They stay on the list. */
export async function askAbout(rows: readonly SuggestionRow[]): Promise<void> {
    const first = rows[0];
    if (!first) return;
    await reach(first);
    const tags = taskTags(rows);
    newSession(first.project, { machine: first.machine });
    setComposerAdd({ fresh: true, text: `${tags} ` });
}

/** At once, with one Undo for all of them. */
export async function dismiss(rows: readonly SuggestionRow[]): Promise<void> {
    hide(rows, true);
    const { failed, error } = await each(rows, say("dismissed"));
    if (failed.length) {
        hide(failed, false);
        reportError(error);
    }
    const done = rows.filter((r) => !failed.includes(r));
    if (!done.length) return;
    toast(`${plural(done.length, "task")} dismissed`, "info", {
        label: "Undo",
        run: async () => {
            const back = await each(done, say("pending"));
            hide(done.filter((r) => !back.failed.includes(r)), false);
            void loadSuggested();
            if (back.error) throw back.error;
        },
    });
}

/** Started: off the list at once. */
export const startedFrom = (rows: readonly SuggestionRow[]) => hide(rows, true);

// ---------------------------------------------------------------------------
// Several as one session

/** Why these can't be one session, if they can't. */
export const apart = (rows: readonly SuggestionRow[]) => (new Set(rows.map(projectKey)).size > 1 ? "Pick tasks from one project" : undefined);

/** Don't open a partial draft if a task went away while its cards were loading. */
export async function combinedTask(rows: readonly SuggestionRow[]): Promise<SuggestionCard> {
    if (rows.length < 2) throw new Error("Pick at least two tasks.");
    const why = apart(rows);
    if (why) throw new Error(why);
    const cards = await Promise.all(rows.map(cardOf));
    stillWaiting(rows);
    return together(cards);
}

/** One card for all of them: the first's, with every prompt under its own title. */
export function together(cards: readonly SuggestionCard[]): SuggestionCard {
    const [first] = cards as [SuggestionCard];
    const rest = ` and ${cards.length - 1} more`;
    const room = START_LIMITS.title - rest.length;
    const name = first.suggestion.title;
    // Cut between words.
    const title = (name.length <= room ? name : `${name.slice(0, room - 1).replace(/\s+\S*$/, "")}…`) + rest;
    const prompt = [
        `Work through these ${cards.length} tasks one by one. They're separate problems: keep each one's changes apart.`,
        ...cards.map((c, i) => `## ${i + 1}. ${c.suggestion.title}\n\n${c.suggestion.prompt ?? c.suggestion.why}`),
    ].join("\n\n");
    return { from: first.from, suggestion: { ...first.suggestion, title, prompt, why: "", hint: undefined, failed: undefined } };
}

/** What's said of the first is said of them all: claimed together or not at all, and started as the one session. */
export function togetherCalls(rows: readonly SuggestionRow[], ask: (params: Record<string, unknown>) => Promise<unknown> = (p) => rpc.call("session.suggestion", p as never)): Pick<StartCalls, "suggestion"> {
    const claims = new Map<string, number | undefined>();
    const one = (r: SuggestionRow, params: Record<string, unknown>) => {
        const claimedAt = claims.get(keyOf(r));
        return ask({ ...params, id: r.session, suggestionId: r.id, ...(claimedAt !== undefined ? { claimedAt } : {}) });
    };
    return {
        suggestion: async (params) => {
            if (params.action !== "claim") return (await Promise.all(rows.map((r) => one(r, params))))[0];
            claims.clear();
            const taken: SuggestionRow[] = [];
            let first: unknown;
            for (const r of rows) {
                try {
                    const s = (await one(r, { action: "claim" })) as SuggestionState | undefined;
                    claims.set(keyOf(r), s?.claimedAt);
                    taken.push(r);
                    first ??= s;
                } catch (e) {
                    await Promise.all(taken.map((t) => one(t, { action: "failed", message: "" }).catch(() => undefined)));
                    throw e;
                }
            }
            return first;
        },
    };
}
