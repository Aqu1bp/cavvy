// What the Pull requests and Issues screens read and do. Each list, pull request, its files and so on is an entry kept
// while the app runs: shown at once when come back to, read again behind it. What the person does shows at once too, and
// is put right by what GitHub says next.
import { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import type { DiffLine, FileDiff, GhAction, GhActed, GhChoices, GhFile, GhFiles, GhGuide, GhIssue, GhIssueRow, GhLabel, GhList, GhPull, GhPullRow, GhView } from "@shared/protocol";
import { isPhone } from "../lib/platform";
import { RpcError } from "../lib/rpc";
import { app, createSession, dismissToast, handleFor, homeAt, homeOn, homeProjects, linkedMachine, machineProjectsAgain, projectLabel, refreshProjects, requestTrust, rowOf as sessionRow, rpc, rpcFor, setApp, toast, toasts, type HomeAt } from "./app";
import { chooseProject } from "./actions";
import { github, openGithub, requestComposerFocus, setSettingsTab } from "./ui";
import { plural } from "../lib/format";
import { draftOf, isPull, issuePrompt, jobPrompt, landed, OPEN, readIn, reviewParts, reviewsByPath, reviewWords, sameFileReview, type Job } from "../lib/github";
import { itemChanges, titleProblem } from "../../../src/server/github/edits";
import { buildComment, type ReviewComment } from "../../../src/transcript/review-comments";

// ---- Whose repository ----

/** A project's folder, on the machine it's on. */
export interface Place {
    key: string;
    cwd: string;
    name: string;
    at: HomeAt;
}
export const placeOf = (cwd: string, at: HomeAt): Place => ({ key: `${at.there?.on ?? ""}\n${cwd}`, cwd, name: projectLabel(cwd), at });
const linkOf = (p: Place) => p.at.there?.link ?? rpc;

/** The project in view: the session's (not the worktree it works in), else Home's. */
export function inView(sessionId = app.activeId): Place | undefined {
    const s = sessionId ? sessionRow(sessionId) : undefined;
    // One not sent yet is in no list.
    const now = s ?? handleFor(sessionId)?.view.state;
    const cwd = sessionId ? (s?.run?.cwd ?? now?.from ?? now?.cwd) : app.homeCwd;
    if (!cwd) return undefined;
    return placeOf(cwd, sessionId === undefined ? homeAt() : { ...homeAt(), there: linkedMachine(sessionId) });
}
const [picked, setPicked] = createSignal<Place>();
export const place = createRoot(() => createMemo<Place | undefined>(() => {
    const to = github();
    return to.cwd ? placeOf(to.cwd, to.sessionId ? { ...homeAt(), there: linkedMachine(to.sessionId) } : homeAt()) : (picked() ?? inView());
}, undefined, { equals: (a, b) => a?.key === b?.key }));
export const choosePlace = (p: Place) => batch(() => (setPicked(p), openGithub({ page: github().page })));
/** Opened for a folder of its own: it stays that one's while the screen is gone through. */
export const holdPlace = () => { if (github().cwd) setPicked(place()); };
/** Leaving the screen: next time it opens on what's in view then. */
export const forgetPlace = () => setPicked(undefined);
/** The projects to pick from: Home's machine's, and the one shown. */
export function places(): Place[] {
    const at = homeAt();
    const all = homeProjects().filter((p) => p.git && p.exists).map((p) => placeOf(p.path, homeOn() === undefined ? { mode: at.mode } : at));
    const now = place();
    return now && !all.some((p) => p.key === now.key) ? [now, ...all] : all;
}
/** Another folder chosen: a project from now on, and the one this screen shows. */
export async function addPlace(): Promise<void> {
    const at = homeAt();
    const on = homeOn();
    const path = await chooseProject(true);
    if (!path) return;
    try {
        const info = await (on === undefined ? rpc : rpcFor(undefined)).call("projects.remember", { path });
        if (!info.exists) return toast(`${path} isn't a folder`, "error");
        void (on === undefined ? refreshProjects() : machineProjectsAgain(on, rpcFor(undefined)));
        choosePlace(placeOf(info.path, at));
    } catch (e) {
        toast(failureOf(e).text, "error");
    }
}

// ---- Entries ----

export interface Failure { text: string; code?: string; folder?: string }
export const failureOf = (e: unknown): Failure => ({ text: e instanceof Error ? e.message : String(e), ...(e instanceof RpcError ? { code: e.code, folder: e.folder } : {}) });
export interface Entry<T> {
    data: T | undefined;
    error: Failure | undefined;
    loading: boolean;
    /** When it was last read. */
    at: number;
    /** Read again; one already being read is waited on, unless something was changed since it was asked for. */
    load(): Promise<void>;
    /** A change shown before GitHub says it: what's being read meanwhile is out of date, and so is all that's read for `hold` ms. */
    set(change: (data: T) => void, hold?: number): void;
    /** Put in whole (the next page of a list). */
    put(data: T): void;
}
const entries = new Map<string, Entry<any>>();
/** A long sitting reads many: the ones not shown for longest go. A pull request's files can be megabytes: only a few. */
const MAX_ENTRIES = 80;
const MAX_FILES = 6;

/**
 * `id`: what tells the rows of its lists apart, so only what changed is drawn again; none: replaced whole (a diff's
 * lines, too many to compare). `kept`: how it was last time, to show while the first read is under way.
 */
function entry<T extends object>(key: string, id: string | undefined, read: () => Promise<T>, kept?: () => Promise<T | undefined>): Entry<T> {
    const known = entries.get(key);
    if (known) {
        entries.delete(key);
        entries.set(key, known);
        return known;
    }
    const [s, set] = createStore<{ data?: T; error?: Failure; loading: boolean; at: number }>({ loading: false, at: 0 });
    let running: Promise<void> | undefined;
    let version = 0;
    let held = 0;
    const load = async (): Promise<void> => {
        if (running) return running;
        // It only fills a gap: GitHub's answer, or a failure to get one, is said over it.
        if (kept && !s.data) void kept().then((d) => { if (d && !s.data) set("data", (id ? reconcile(d, { key: id }) : d) as any); }, () => undefined);
        running = (async () => {
            set("loading", true);
            for (;;) {
                for (let left; (left = held - Date.now()) > 0; ) await new Promise((r) => setTimeout(r, left));
                const asked = version;
                try {
                    const data = await read();
                    if (asked !== version) continue;
                    batch(() => {
                        set("data", (id ? reconcile(data, { key: id }) : data) as any);
                        set({ error: undefined, at: Date.now() });
                    });
                } catch (e) {
                    if (asked !== version) continue;
                    set("error", failureOf(e));
                }
                break;
            }
            set("loading", false);
            running = undefined;
        })();
        return running;
    };
    const made: Entry<T> = {
        get data() { return s.data; },
        get error() { return s.error; },
        get loading() { return s.loading; },
        get at() { return s.at; },
        load,
        set(change, hold = 0) {
            version++;
            if (hold) held = Math.max(held, Date.now() + hold);
            if (s.data) set("data", produce(change as (d: any) => void) as any);
        },
        put(data) {
            version++;
            set("data", (id ? reconcile(data, { key: id }) : data) as any);
        },
    };
    entries.set(key, made);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    const files = [...entries.keys()].filter((k) => k.includes("\nfiles:"));
    for (const k of files.slice(0, -MAX_FILES)) entries.delete(k);
    return made;
}

const at = (p: Place, what: string) => `${p.key}\n${what}`;
/** `pages`: how many of the server's are joined in it, when more than one. */
type Paged = GhList & { pages?: number };
/** A page's rows after the ones there are. */
function withNext(d: Paged, next: GhList): Paged {
    const join = <R extends { number: number }>(a: readonly R[] | undefined, b: readonly R[] | undefined) => a && [...a, ...(b ?? []).filter((r) => !a.some((x) => x.number === r.number))];
    return { ...d, pulls: join(d.pulls, next.pulls), issues: join(d.issues, next.issues), next: next.next, pages: (d.pages ?? 1) + 1 } as Paged;
}
/** Read again, a list keeps the pages shown so far: the one just looked at can be on the second. */
async function readList(p: Place, kind: "pr" | "issue", query: string): Promise<Paged> {
    const pages = (entries.get(at(p, `list:${kind}:${query}`))?.data as Paged | undefined)?.pages ?? 1;
    const page = (after?: string): Promise<Paged> => linkOf(p).call("github.list", { cwd: p.cwd, kind, query, ...(after ? { after } : {}) });
    let d = await page();
    for (let i = 1; i < pages && d.next; i++) {
        const next = await page(d.next);
        // The folder is another repository's by now: that one's, from its start.
        if (next.repo !== d.repo) return page();
        d = withNext(d, next);
    }
    return d;
}
export const listEntry = (p: Place, kind: "pr" | "issue", query: string) => entry<Paged>(at(p, `list:${kind}:${query}`), "number", () => readList(p, kind, query), query.trim() === OPEN ? () => linkOf(p).call("github.kept", { cwd: p.cwd, kind }).then((r) => r.list) : undefined);
export const pullEntry = (p: Place, number: number) => entry<GhPull>(at(p, `pull:${number}`), "id", () => linkOf(p).call("github.pull", { cwd: p.cwd, number }));
export const issueEntry = (p: Place, number: number) => entry<GhIssue>(at(p, `issue:${number}`), "id", () => linkOf(p).call("github.issue", { cwd: p.cwd, number }));
const readFiles = (p: Place, number: number) => linkOf(p).call("github.files", { cwd: p.cwd, number, count: (pullEntry(p, number).data ?? rowOf(p, "pr", number))?.files });
export const filesEntry = (p: Place, number: number) => entry<GhFiles>(at(p, `files:${number}`), undefined, () => readFiles(p, number));

/** Refresh the item when it comes back into view. The phone sends visibility and focus together. */
function onReturn(back: () => void, marksOnly = false) {
    onMount(() => {
        if (!isPhone) window.addEventListener("focus", back);
        if (isPhone || !marksOnly) document.addEventListener("visibilitychange", back);
        onCleanup(() => {
            if (!isPhone) window.removeEventListener("focus", back);
            if (isPhone || !marksOnly) document.removeEventListener("visibilitychange", back);
        });
    });
}

/** Keep a visible issue or pull request current. The retry allowance belongs to that entry,
 * even when switching to the same number in another repository. */
export function watchItem(entry: () => Entry<GhPull> | Entry<GhIssue> | undefined) {
    createEffect(on(entry, (e) => {
        if (!e) return;
        // Hovering over a row may already have brought it up to date.
        if (Date.now() - e.at > 5000) void e.load();
        let tries = 0, due = false;
        createEffect(() => {
            void e.at;
            due = false;
            const d = e.data;
            if (e.loading || !isPull(d)) return;
            let wait: number | undefined;
            if (d.merge.status === "checking") {
                if (tries === 6) return;
                wait = 1500 * 2 ** tries++;
            } else {
                tries = 0;
                wait = readIn(d, Date.now());
            }
            if (wait === undefined) return;
            const timer = setTimeout(() => {
                if (document.hidden) due = true;
                else void e.load();
            }, wait);
            onCleanup(() => clearTimeout(timer));
        });
        onReturn(() => { if (!document.hidden && (due || Date.now() - e.at > 15_000)) void e.load(); });
    }));
}

/** A pull request's files are slow to arrive. Ask once, as soon as its row or details are visible. */
export function warmFiles(place: () => Place | undefined, number: () => number) {
    const files = createMemo(() => { const p = place(); return p && filesEntry(p, number()); });
    createEffect(on(files, (f) => { if (f && !f.data && !f.error) void f.load(); }));
}

/** Read the diff when entering Files or Guide. A push while reading shows a notice instead of
 * replacing the diff under the reader. Coming back only refreshes the viewed marks. */
export function useFiles(place: () => Place, pull: () => GhPull): () => Entry<GhFiles>;
export function useFiles(place: () => Place | undefined, pull: () => GhPull | undefined, number: number): () => Entry<GhFiles> | undefined;
export function useFiles(place: () => Place | undefined, pull: () => GhPull | undefined, number?: number) {
    const files = createMemo(() => {
        const p = place(), n = number ?? pull()?.number;
        return p && n !== undefined ? filesEntry(p, n) : undefined;
    });
    const marks = () => {
        const p = place(), n = number ?? pull()?.number;
        if (p && n !== undefined) void freshMarks(p, n);
    };
    createEffect(on(files, (f) => {
        if (!f) return;
        const v = pull();
        if (!f.data || (v && moved(f.data, v))) void f.load();
        else marks();
    }));
    onReturn(() => { if (!document.hidden) marks(); }, true);
    return files;
}

/** Marks being sent, and sent: what was read across one can be from before it. */
let marks = 0;
let marking = 0;
const marksRead = new WeakMap<Entry<GhFiles>, number>();
/** What's marked as viewed, when it was read a while ago: github.com has the same marks. The changes stay as they are, whatever was pushed: that's said, and shown when asked for. */
export async function freshMarks(p: Place, number: number): Promise<void> {
    const e = filesEntry(p, number);
    if (!e.data || e.loading || marking || Date.now() - Math.max(e.at, marksRead.get(e) ?? 0) < 15_000) return;
    marksRead.set(e, Date.now());
    const [was, sent] = [e.data.headOid, marks];
    const now = await readFiles(p, number).catch(() => undefined);
    if (!now || sent !== marks || now.headOid !== was || e.data?.headOid !== was) return;
    const by = new Map(now.files.map((f) => [f.path, f]));
    const differs = (f: GhFile) => { const n = by.get(f.path); return Boolean(n) && (Boolean(n!.viewed) !== Boolean(f.viewed) || Boolean(n!.changed) !== Boolean(f.changed)); };
    if (e.data.files.some(differs)) e.set((d) => { for (const f of d.files) if (differs(f)) {
        const n = by.get(f.path)!;
        n.viewed ? (f.viewed = true) : delete f.viewed;
        n.changed ? (f.changed = true) : delete f.changed;
    } });
}
export const choicesEntry = (p: Place) => entry<GhChoices>(at(p, "choices"), "name", () => linkOf(p).call("github.choices", { cwd: p.cwd }));
/** The choices of the repository something is in: the folder's can be another one since they were read. */
export const choicesOf = (p: Place, repo: string) => { const d = choicesEntry(p).data; return d?.repo === repo ? d : undefined; };
export const needChoices = (p: Place, repo: string) => untrack(() => { if (!choicesOf(p, repo)) void choicesEntry(p).load(); });
export const viewsEntry = (p: Place) => entry<{ all: GhView[] }>(at(p, "views"), "id", async () => ({ all: await linkOf(p).call("github.views", { cwd: p.cwd }) }));


/** One as a list has it: enough to show at once what was clicked, while the rest is read. */
export function rowOf<K extends "pr" | "issue">(p: Place, kind: K, number: number): (K extends "pr" ? GhPullRow : GhIssueRow) | undefined {
    for (const [key, e] of entries) {
        if (!key.startsWith(at(p, `list:${kind}:`))) continue;
        const rows: { number: number }[] | undefined = kind === "pr" ? e.data?.pulls : e.data?.issues;
        const row = rows?.find((r) => r.number === number);
        if (row) return row as any;
    }
    return undefined;
}
/** About to be opened (the pointer rests on it): read now, so it's there on the click. */
export function ahead(p: Place, kind: "pr" | "issue", number: number) {
    const e = kind === "pr" ? pullEntry(p, number) : issueEntry(p, number);
    if (!e.data && !e.error) void e.load();
}

/** The list's next page, after the rows it has. */
export async function moreOf(p: Place, kind: "pr" | "issue", query: string): Promise<void> {
    const e = listEntry(p, kind, query);
    // Its value now: the list itself changes in place.
    const after = e.data?.next;
    if (!after) return;
    const next = await linkOf(p).call("github.list", { cwd: p.cwd, kind, query, after });
    if (e.data?.next !== after) return;
    e.put(withNext(unwrap(e.data) as Paged, next));
}
/** Kept, or without a name forgotten. */
export async function saveView(p: Place, view: Partial<GhView> & { id: string }): Promise<void> {
    viewsEntry(p).put({ all: await linkOf(p).call("github.views", { cwd: p.cwd, save: view }) });
}
export const checkLog = (p: Place, job: string) => linkOf(p).call("github.checkLog", { cwd: p.cwd, job }).then((r) => r.text);
export const newIssue = (p: Place, issue: { repo: string; title: string; body: string; labels: string[]; assignees: string[] }) => linkOf(p).call("github.createIssue", { cwd: p.cwd, ...issue });

type Guide = { guide?: GhGuide; writing?: boolean; failed?: string };
const writingHere = new WeakSet<Entry<Guide>>();

/** A guide is kept by repository and number. A refresh or a reconnect is always a read, even
 * when the person left while the model was writing. Only the button asks for a new one. */
export function useGuide(place: () => Place | undefined, pull: () => Of | undefined) {
    const current = createMemo(() => {
        const p = place(), v = pull();
        if (!p || !v) return;
        const { number, about: { repo } } = v;
        const params = { cwd: p.cwd, repo, number };
        const e: Entry<Guide> = entry<Guide>(at(p, `guide:${repo}#${number}`), "title", () =>
            linkOf(p).call("github.guide", e.data?.writing ? { ...params, wait: true } : params));
        return { e, p, params };
    });
    const item = createMemo(() => current()?.e);
    createEffect(on(item, (e) => {
        if (!e) return;
        if (!e.at) void e.load();
        let waited = false;
        createEffect(() => {
            if (e.loading || !e.data?.writing || writingHere.has(e)) return;
            if (e.error) {
                const message = e.error.text;
                e.set((d) => { d.writing = false; d.failed = message; });
                return;
            }
            // Older servers ignore wait and return the status again. Space out those reads.
            let due = false;
            const check = () => {
                due = document.hidden;
                if (!due) { waited = true; void e.load(); }
            };
            const timer = setTimeout(check, waited ? 2000 : 0);
            onReturn(() => { if (due) check(); });
            onCleanup(() => clearTimeout(timer));
        });
    }));
    const write = async () => {
        const t = current();
        if (!t || !t.e.data || t.e.data.writing || writingHere.has(t.e)) return;
        const { e, p, params } = t;
        writingHere.add(e);
        e.set((d) => { d.writing = true; delete d.failed; });
        try {
            e.put(await linkOf(p).call("github.guide", { ...params, write: true }));
        } catch (err) {
            e.set((d) => { d.writing = false; d.failed = failureOf(err).text; });
        } finally {
            writingHere.delete(e);
        }
    };
    return { item, write, failed: () => item()?.data?.failed };
}

// ---- Doing things ----

/** Merged or closed here: out of the lists of open ones at once, not when they're next read. */
function ended(p: Place, number: number, kind: "pr" | "issue") {
    for (const [key, e] of entries) if (key.startsWith(at(p, `list:${kind}:`)) && /is:open/i.test(key)) e.set((d: GhList) => {
        if (d.pulls) d.pulls = d.pulls.filter((x) => x.number !== number);
        if (d.issues) d.issues = d.issues.filter((x) => x.number !== number);
    });
}

/**
 * One thing done on GitHub. `show`: how it looks at once. Read again after it, whichever way it went; a failure is said
 * and thrown, for what asked to keep what was typed.
 */
export async function act(p: Place, number: number, action: GhAction, o: { issue?: boolean; show?: (d: any) => void; quiet?: boolean; /** The repository it was shown from, for what took a while to write: the folder's can be another one since. */ repo?: string; /** Nothing on the page depends on it but what `show` changed. */ still?: boolean; /** GitHub goes on saying the old for this long (ms) after it's done: `show` waits for a yes, and it's read again after that. */ settles?: number } = {}): Promise<GhActed> {
    const e: Entry<any> = o.issue ? issueEntry(p, number) : pullEntry(p, number);
    if (o.show && !o.settles) e.set(o.show);
    if (action.do === "viewed") (marks++, marking++);
    const repo = o.repo ?? e.data?.about.repo;
    try {
        const done = await linkOf(p).call("github.act", { cwd: p.cwd, repo, number, action });
        if (done.note) toast(done.note, "warn");
        if (done.merged || (action.do === "state" && !action.open)) ended(p, number, o.issue ? "issue" : "pr");
        if (o.still) return done;
        // Read before this landed, or while it did: GitHub's answer from after it counts.
        e.set((d) => {
            if (o.settles) o.show?.(d);
            // The folder moved to another repository meanwhile: this number is another's there.
            if (d.about.repo === repo) landed(d, action, Date.now());
        }, o.settles);
        if (o.settles) setTimeout(() => void e.load(), o.settles);
        else void e.load();
        return done;
    } catch (error) {
        e.set(() => undefined);
        void e.load();
        if (!o.quiet) toast(failureOf(error).text, "error");
        throw error;
    } finally {
        if (action.do === "viewed") marking--;
    }
}
/** An issue's title or a pull request's title and base. A refreshed item can
 * change in place while the editor is open. Keep the original values. */
export function itemEditForm(place: () => Place | undefined, item: () => GhPull | GhIssue | undefined) {
    const snapshot = () => {
        const p = place(), v = item();
        if (p && v) return { key: p.key, repo: v.about.repo, number: v.number, id: v.id, title: v.title, base: isPull(v) ? v.base : undefined };
    };
    const original = createMemo<ReturnType<typeof snapshot>>((was) => was ?? snapshot());
    const [typedTitle, setTitle] = createSignal<string>();
    const [typedBase, setBase] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    let closed = false;
    onCleanup(() => { closed = true; });
    const title = () => typedTitle() ?? original()?.title ?? "";
    const base = () => typedBase() ?? original()?.base;
    const change = createMemo(() => {
        const was = original();
        return was && itemChanges(was, title(), base());
    });
    const current = () => {
        const was = original(), v = item();
        return was && v && place()?.key === was.key && v.about.repo === was.repo && v.number === was.number && v.id === was.id;
    };
    const problem = () => {
        if (!original()) return;
        if (!current()) return "Repository changed. Reopen the editor.";
        if (!item()?.canEdit) return "You can no longer edit this.";
        return titleProblem(change()?.title ?? "");
    };
    const ready = () => !busy() && !problem() && !!change();
    const save = async () => {
        const p = place(), was = original(), next = change();
        if (closed || !p || !was || !next || !ready()) return false;
        setBusy(true);
        try {
            await act(p, was.number, next, { issue: was.base === undefined, repo: was.repo });
            return !closed && !!current();
        } catch {
            return false; // act already showed the error.
        } finally {
            setBusy(false);
        }
    };
    return {
        title, base, busy, ready, problem, save,
        editTitle: (value: string) => { if (!busy()) setTitle(value); },
        editBase: (value: string) => { if (!busy() && original()?.base !== undefined) setBase(value); },
    };
}

/** For a click with nothing to keep: a failure has been said already. */
export const doing = (work: Promise<unknown>) => void work.catch(() => undefined);

/** A merge, or something on the way to one: what came of it is said; `done`: when GitHub says nothing more of it. */
export async function mergeWith(p: Place, v: GhPull, action: GhAction, done?: string): Promise<void> {
    try {
        const r = await act(p, v.number, action);
        if (r.queued) toast("Added to the merge queue", "success");
        else if (r.merged) toast(r.moved?.length ? `Merged. ${r.moved.map((n) => `#${n}`).join(", ")} moved to ${v.base}` : `Merged #${v.number}`, "success");
        else if (done) toast(done, "success");
    } catch {
        // Said already.
    }
}
export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export function askReview(p: Place, number: number, login: string, on: boolean, team?: boolean) {
    const id = team ? `team/${login}` : login;
    doing(act(p, number, { do: "reviewers", ...(on ? { add: [id] } : { remove: [id] }) }, { show: (d: GhPull) => {
        const r = d.reviewers.find((x) => same(x.login, login));
        if (on) r ? (r.asked = true) : d.reviewers.push({ login, asked: true });
        else if (r?.state) delete r.asked;
        else d.reviewers = d.reviewers.filter((x) => x !== r);
    } }));
}
export const setLabel = (p: Place, number: number, l: GhLabel, add: boolean, issue?: boolean) => doing(act(p, number, { do: "labels", ...(add ? { add: [l.name] } : { remove: [l.name] }) }, { issue, show: (d: GhPull) => { d.labels = add ? [...d.labels, { ...l }] : d.labels.filter((x) => !same(x.name, l.name)); } }));
export const setAssignee = (p: Place, number: number, login: string, add: boolean, issue?: boolean) => doing(act(p, number, { do: "assignees", ...(add ? { add: [login] } : { remove: [login] }) }, { issue, show: (d: GhPull) => { d.assignees = add ? [...d.assignees, { login }] : d.assignees.filter((x) => !same(x.login, login)); } }));
export const settle = (p: Place, number: number, thread: string, resolved: boolean) => doing(act(p, number, { do: "resolve", thread, resolved }, { show: (d: GhPull) => { const x = d.threads.find((y) => y.id === thread); if (x) x.resolved = resolved; } }));

/** The runs with a failed job that can go again. */
export const failedRuns = (v: GhPull) => [...new Set(v.checkRuns.flatMap((c) => (c.status === "failed" && c.run ? [c.run] : [])))];
/** Runs what failed again. For some seconds after, GitHub lists no checks at all (3 to 4 when measured): till then they're shown as waiting. */
export const rerun = (p: Place, v: GhPull) => Promise.all(failedRuns(v).map((run) => act(p, v.number, { do: "rerun", run }, { settles: 6000, show: (d: GhPull) => {
    const again = d.checkRuns.filter((c) => c.run === run && c.status === "failed");
    for (const c of again) {
        c.status = "pending";
        for (const k of ["note", "startedAt", "endedAt", "job"] as const) delete c[k];
    }
    if (d.checks) d.checks = { ...d.checks, failed: d.checks.failed - again.length, pending: d.checks.pending + again.length };
} })));

/** A session on the pull request, in a worktree of its own, with `job` ready to send. */
export async function workOn(p: Place, pull: GhPull, job: Job, busy?: (on: boolean) => void): Promise<void> {
    const go = async (): Promise<void> => {
        busy?.(true);
        try {
            const made = await linkOf(p).call("git.prWorktree", { cwd: p.cwd, pr: pull.url });
            await (await import("./git-branches")).openPrSession(made, p.at, p.cwd, jobPrompt(job, pull));
        } catch (e) {
            const f = failureOf(e);
            if (f.code === "needs_trust") return requestTrust(f.folder ?? p.cwd, () => void go(), undefined, undefined, linkOf(p), p.at.there?.on);
            toast(f.text, "error");
        } finally {
            busy?.(false);
        }
    };
    await go();
}
/** A session on an issue, in a worktree of its own where the project can have one. */
export async function startIssue(p: Place, issue: GhIssue, busy?: (on: boolean) => void): Promise<void> {
    busy?.(true);
    try {
        const h = await createSession(p.cwd, p.at, { about: `#${issue.number} ${issue.title}` });
        setApp({ activeId: h.id, homeCwd: p.cwd });
        h.addDraft({ text: issuePrompt(issue) });
        requestComposerFocus();
    } catch (e) {
        const f = failureOf(e);
        if (f.code === "needs_trust") return requestTrust(f.folder ?? p.cwd, () => void startIssue(p, issue, busy), undefined, undefined, linkOf(p), p.at.there?.on);
        toast(f.text, "error");
    } finally {
        busy?.(false);
    }
}
export const trustPlace = (p: Place, folder: string | undefined, then: () => void) => requestTrust(folder ?? p.cwd, then, undefined, undefined, linkOf(p), p.at.there?.on);
/** Signing in to GitHub is a card in the session in view: it's shown there, and the screen comes back once it's done. */
export const canSignIn = (p: Place) => app.activeId !== undefined && (linkedMachine(app.activeId)?.on ?? "") === (p.at.there?.on ?? "");
export async function signIn(p: Place, then: () => void): Promise<void> {
    const back = github();
    setSettingsTab(undefined);
    try {
        if ((await linkOf(p).call("session.askSignIn", { id: app.activeId!, target: "gh" })) !== "signed-in") return;
        // On the project it was left on, which leaving it forgot.
        batch(() => (setPicked(p), openGithub(back)));
        then();
    } catch (e) {
        toast(failureOf(e).text, "error");
    }
}

// ---- What's being written ----

const KEPT = "cavvy.github.drafts";
interface Drafts {
    /** Comments waiting for the review, by pull request. */
    review: Record<string, { comments: ReviewComment[]; body?: string }>;
    /** Text typed and not sent, by where. */
    text: Record<string, string>;
    /** Steps of a guide the person has been through, by pull request and guide. */
    read: Record<string, number[]>;
}
function kept(): Drafts {
    try {
        const v = JSON.parse(localStorage.getItem(KEPT) ?? "{}");
        return { review: v.review ?? {}, text: v.text ?? {}, read: v.read ?? {} };
    } catch {
        return { review: {}, text: {}, read: {} };
    }
}
const [drafts, setDrafts] = createStore<Drafts>(kept());
let saving: ReturnType<typeof setTimeout> | undefined;
/** What this window changed since it last saved: only that is written, over what other windows have saved. */
const changed = new Set<readonly [keyof Drafts, string]>();
function save() {
    clearTimeout(saving);
    if (!changed.size) return;
    try {
        const all: Record<keyof Drafts, Record<string, any>> = kept();
        const now: Record<keyof Drafts, Record<string, any>> = unwrap(drafts);
        for (const [what, key] of changed) {
            const v = now[what][key];
            delete all[what][key];
            if (v !== undefined) all[what][key] = v;
        }
        // The newest few hundred: a draft for something long gone isn't kept for good.
        const last = <V>(r: Record<string, V>, n: number) => Object.fromEntries(Object.entries(r).slice(-n));
        localStorage.setItem(KEPT, JSON.stringify({ review: last(all.review, 50), text: last(all.text, 100), read: last(all.read, 100) }));
        changed.clear();
    } catch {
        // Full or refused: it's kept while the app runs.
    }
}
const keep = (what: keyof Drafts, key: string) => {
    changed.add([what, key]);
    clearTimeout(saving);
    saving = setTimeout(save, 300);
};
window.addEventListener("pagehide", save);

/** With its repository: the folder's can become another, whose pull request of that number isn't the one commented on. */
export interface Of { number: number; about: { repo: string } }
/** As it is now: what's read of a pull request on screen can change while something is sent. */
export const asOf = (n: Of): Of => ({ number: n.number, about: { repo: n.about.repo } });
const prKey = (p: Place, n: Of) => at(p, `${n.about.repo}#${n.number}`);
export const reviewDrafts = (p: Place, n: Of): readonly ReviewComment[] => drafts.review[prKey(p, n)]?.comments ?? [];

// File cards, guide steps and Swift's individual diff views can open and close in any order.
// A pull belongs to one place's entry. Share its index until the last reader goes.
function watchReview(place: Place, pull: GhPull) {
    return createRoot((dispose) => {
        const index = createMemo(() => reviewsByPath(pull.threads, reviewDrafts(place, pull)));
        return { index, dispose, users: 0 };
    }, null);
}
const reviews = new WeakMap<GhPull, ReturnType<typeof watchReview>>();

export function fileReviews(place: () => Place | undefined, pull: () => GhPull | undefined) {
    const watching = createMemo(() => {
        const p = place(), v = pull();
        if (!p || !v) return;
        const entry = reviews.get(v) ?? watchReview(p, v);
        if (!entry.users) reviews.set(v, entry);
        entry.users++;
        onCleanup(() => {
            if (--entry.users) return;
            reviews.delete(v);
            entry.dispose();
        });
        return entry.index;
    });
    return (path: string) => watching()?.().get(path);
}

/** A draft added or removed in one file must leave the other files' editors mounted. */
export function useFileReview(place: () => Place | undefined, pull: () => GhPull | undefined, path: () => string) {
    const byPath = fileReviews(place, pull);
    return createMemo(() => byPath(path()), undefined, { equals: sameFileReview });
}

export const reviewBody = (p: Place, n: Of) => drafts.review[prKey(p, n)]?.body ?? "";
export function setReviewDrafts(p: Place, n: Of, change: (list: readonly ReviewComment[]) => ReviewComment[]) {
    setDrafts("review", prKey(p, n), { comments: change(reviewDrafts(p, n)) });
    keep("review", prKey(p, n));
}
export function setReviewBody(p: Place, n: Of, body: string) {
    const k = prKey(p, n);
    if (drafts.review[k]) setDrafts("review", k, "body", body);
    else setDrafts("review", k, { body, comments: [] });
    keep("review", k);
}
/** What a review sent goes; what was written since stays. */
export function clearReview(p: Place, n: Of, sent: readonly ReviewComment[], body: string) {
    const left = reviewDrafts(p, n).filter((c) => !sent.some((s) => s.id === c.id && s.text === c.text));
    const words = reviewBody(p, n) === body ? "" : reviewBody(p, n);
    setDrafts("review", prKey(p, n), left.length || words ? { comments: left, body: words } : undefined!);
    keep("review", prKey(p, n));
}
/** Comments on their way by themselves ("Comment now"), by id: they're in no review meanwhile. */
const [going, setGoing] = createSignal<ReadonlySet<string>>(new Set());
export const isGoing = (id: string) => going().has(id);
export async function sendAlone(id: string, work: () => Promise<unknown>) {
    setGoing((s) => new Set(s).add(id));
    try {
        return await work();
    } finally {
        setGoing((s) => new Set([...s].filter((x) => x !== id)));
    }
}

// ---- Reviewing ----

/** The files read are of another commit, or against another branch, than the pull request is now. */
export const moved = (f: GhFiles, pull: GhPull) => f.headOid !== pull.headOid || f.base !== pull.base;
/** Refused because of newer commits: they're read, to be looked at. */
const again = (e: unknown, p: Place, number: number) => { if (failureOf(e).code === "stale") void filesEntry(p, number).load(); };
/** What waits for the review: not one on its way by itself. */
export const waitingFor = (p: Place, of: Of) => reviewDrafts(p, of).filter((c) => !isGoing(c.id));

/** A comment on lines of `diff`, as it was at commit `head`: into the review, or (`now`) sent by itself. */
export function comment(p: Place, pull: GhPull, diff: FileDiff, head: string, on: { lines: readonly DiffLine[]; before?: readonly DiffLine[]; after?: readonly DiffLine[]; text: string }, now?: boolean) {
    const c = buildComment({ id: crypto.randomUUID(), path: diff.path, ...on });
    if (!c) return;
    setReviewDrafts(p, pull, (all) => [...all, c]);
    const d = now ? draftOf(c, diff) : undefined;
    if (!d) return;
    // It waits with the review until GitHub has it: a failure leaves it there rather than lose it.
    const of = asOf(pull);
    void sendAlone(c.id, () => act(p, of.number, { do: "review", verdict: "comment", body: "", head, comments: [d] })).then(() => setReviewDrafts(p, of, (all) => all.filter((x) => x.id !== c.id)), (e) => again(e, p, of.number));
}

/** Marks a file as viewed or not: shown at once, and put back when it's refused (false). */
export async function setViewed(p: Place, number: number, path: string, on: boolean): Promise<boolean> {
    const files = filesEntry(p, number);
    const show = (v: boolean) => files.set((d) => { const f = d.files.find((x) => x.path === path); if (f) (v ? (f.viewed = true) : delete f.viewed), delete f.changed; });
    show(on);
    try {
        await act(p, number, { do: "viewed", path, viewed: on, head: files.data!.headOid }, { still: true });
        return true;
    } catch (e) {
        show(!on);
        again(e, p, number);
        return false;
    }
}

/** As the machine says it too (src/server/github/act.ts). */
const MOVED = "New commits were pushed since you looked. Check them, then try again.";
export const VERDICTS = [
    { id: "comment", label: "Comment", send: "Send review" },
    { id: "approve", label: "Approve", send: "Approve" },
    { id: "changes", label: "Ask for changes", send: "Ask for changes" },
] as const;
export type Verdict = typeof VERDICTS[number]["id"];
const [sending, setSending] = createSignal<ReadonlySet<string>>(new Set());

/** The review the person is about to send. Only place comments while the form is open,
 * when its files or drafts change. Typing the summary doesn't move a comment. */
export function reviewForm(place: () => Place | undefined, pull: () => GhPull | undefined) {
    const [verdict, setVerdict] = createSignal<Verdict>("comment");
    const [opened, setOpened] = createSignal<string>();
    const key = () => { const p = place(), v = pull(); return p && v && prKey(p, v); };
    const current = () => !!opened() && opened() === key();
    const problem = () => opened() && !current() ? "Repository changed. Reopen the review." : undefined;
    const busy = () => sending().has(key() ?? "");
    const drafts = createMemo(() => {
        const p = place(), v = pull();
        return p && v ? waitingFor(p, v) : [];
    });
    const body = () => { const p = place(), v = pull(); return p && v ? reviewBody(p, v) : ""; };
    const edit = (text: string) => {
        const p = place(), v = pull();
        if (p && v && current()) setReviewBody(p, v, text);
    };
    const parts = createMemo(() => {
        if (!current() || !drafts().length) return;
        const p = place(), v = pull();
        const data = p && v && filesEntry(p, v.number).data;
        return data && reviewParts(drafts(), data.files, "");
    });
    const choose = (id: Verdict) => {
        if (current() && !busy() && !pull()?.mine && VERDICTS.some((x) => x.id === id)) setVerdict(id);
    };
    const choice = () => VERDICTS.find((x) => x.id === (pull()?.mine ? "comment" : verdict()))!;
    const ready = () => current() && !busy() && (choice().id === "approve" || Boolean(body().trim() || drafts().length));
    const remove = (id: string) => {
        const p = place(), v = pull();
        if (!p || !v || busy() || !parts()?.unplaced.some((x) => x.id === id)) return;
        const of = asOf(v);
        const list = reviewDrafts(p, of);
        const at = list.findIndex((c) => c.id === id);
        if (at < 0) return;
        const removed = list[at]!;
        setReviewDrafts(p, of, (all) => all.filter((c) => c.id !== id));
        toast("Comment removed", "info", { label: "Undo", run: () => {
            if (!reviewDrafts(p, of).some((c) => c.id === id)) setReviewDrafts(p, of, (all) => [...all.slice(0, at), removed, ...all.slice(at)]);
        } });
    };
    let seen = "", opening = 0, last: string | undefined;
    // A fork can have the very same commit. Keep both the repository and the head that were shown.
    const open = () => {
        const k = untrack(key);
        if (!k) return;
        if (last !== k) setVerdict("comment");
        last = k;
        seen = untrack(() => pull()!.headOid);
        setOpened(k);
        onCleanup(() => { opening++; setOpened(undefined); });
    };
    const send = async () => {
        const p = place(), v = pull(), k = key(), mine = opening;
        if (!p || !v || !k || !ready()) return false;
        setSending((s) => new Set(s).add(k));
        try {
            const sent = await sendReview(p, v, choice().id, seen);
            if (opening !== mine || k !== key()) return false;
            if (sent === "moved") seen = v.headOid;
            if (sent === true) setVerdict("comment");
            return sent === true;
        } finally {
            setSending((s) => { const next = new Set(s); next.delete(k); return next; });
        }
    };
    return {
        open, drafts, body, edit, choice, choose, ready, busy, remove, send, problem,
        placeholder: () => drafts().length ? "Say something about it all (optional)" : "What do you think?",
        note: () => { const p = parts(); return p && reviewWords(p); },
        unplaced: () => parts()?.unplaced ?? [],
    };
}

/** Sends the review: its verdict, what's written for it, and the comments waiting. `seen`: the commit it was begun on. Whether it went; if not, why is said ("moved": there are new commits, and it's of those from now on). */
export async function sendReview(p: Place, pull: GhPull, said: Verdict, seen = pull.headOid): Promise<boolean | "moved"> {
    const files = filesEntry(p, pull.number);
    const drafts = waitingFor(p, pull);
    const words = reviewBody(p, pull);
    // Which lines the comments are on is known from the files: without them they'd all go in the text. Not waited for
    // here: what's sent is what was on screen as this was pressed.
    if (drafts.length && !files.data) {
        toast(files.error?.text ?? "Still reading the files", files.error ? "error" : "info");
        void files.load();
        return false;
    }
    const [of, head] = [asOf(pull), pull.headOid];
    try {
        // The files and the page can be of two commits (either is read by itself): one of them hasn't been looked at.
        if (seen !== head || (files.data && files.data.headOid !== head)) {
            void files.load();
            void pullEntry(p, pull.number).load();
            toast(MOVED, "error");
            return "moved";
        }
        const { comments, body } = reviewParts(drafts, files.data?.files ?? [], words);
        // Answered: no longer waited for. GitHub says they still are for up to a second.
        const show = (d: GhPull) => {
            // The folder moved to another repository meanwhile: this number is another's there.
            if (d.about.repo !== of.about.repo) return;
            const me = d.about.me;
            const r = d.reviewers.find((x) => same(x.login, me));
            const state = said === "approve" ? "approved" : said === "changes" ? "changes" : (r?.state ?? "commented");
            if (r) (delete r.asked, (r.state = state));
            else if (!d.mine) d.reviewers.push({ login: me, state });
        };
        await act(p, of.number, { do: "review", verdict: said, body, head, comments }, { quiet: true, show, settles: 1500 });
        clearReview(p, of, drafts, words);
        for (const t of toasts.filter((x) => x.message === MOVED)) dismissToast(t.id);
        toast(said === "approve" ? "Approved" : "Review sent", "success");
        return true;
    } catch (e) {
        again(e, p, of.number);
        toast(failureOf(e).text, "error");
        if (failureOf(e).code !== "stale") return false;
        await pullEntry(p, of.number).load();
        return "moved";
    }
}

// ---- Text ----

export const typed = (p: Place, where: string) => drafts.text[at(p, where)] ?? "";
export const setTyped = (p: Place, where: string, text: string) => (setDrafts("text", at(p, where), text || undefined!), keep("text", at(p, where)));
/** It was sent: gone from its box, unless more was typed since. */
export const sentText = (p: Place, where: string, text: string) => { if (typed(p, where) === text) setTyped(p, where, ""); };
export const stepsRead = (p: Place, n: number, guide: number): readonly number[] => drafts.read[at(p, `${n}:${guide}`)] ?? [];
export const markStep = (p: Place, n: number, guide: number, step: number, on: boolean) => {
    const was = stepsRead(p, n, guide);
    setDrafts("read", at(p, `${n}:${guide}`), on ? [...was.filter((x) => x !== step), step] : was.filter((x) => x !== step));
    keep("read", at(p, `${n}:${guide}`));
};

/** What a merge does unless told otherwise, as last chosen. */
const [deletesBranch, setDeletes] = createSignal(localStorage.getItem("cavvy.github.deleteBranch") !== "no");
export { deletesBranch };
export const setDeletesBranch = (on: boolean) => (setDeletes(on), localStorage.setItem("cavvy.github.deleteBranch", on ? "yes" : "no"));
export const filesWord = (n: number) => plural(n, "file");
