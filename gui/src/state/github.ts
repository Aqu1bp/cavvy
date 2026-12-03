// The GitHub page's state (components/github, docs/pull-requests.md): the folder's repositories, the saved views,
// the lists, and each pull request and issue read, kept so what was read last shows at once while it's read again.
// Loaded with the page (its chunk), not with the window. Nothing here runs on a timer: the server polls a pull
// request a window watches (github.prWatch) and sends `github.pr` when it changed.

import { batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type {
    GhCheckLog,
    GhContext,
    GhDiffRange,
    GhGuideState,
    GhIssueAction,
    GhIssueDetail,
    GhIssueForms,
    GhIssueSummary,
    GhNewIssue,
    GhPrAction,
    GhPrCommit,
    GhPrDetail,
    GhPrDiff,
    GhPrSummary,
    GhRate,
    GhSavedView,
    GhSignIn,
    GhViewedState,
    Method,
    ParamsOf,
    ResultOf,
    ServerEvent,
} from "@shared/protocol";
import { BUILTIN_VIEWS } from "../../../src/github/types";
import { RpcError, type Rpc } from "../lib/rpc";
import { homeOn, linkedMachine, machineOf, requestTrust, rpc, rpcFor } from "./app";
import { machine } from "../lib/platform";
import { repoQuery } from "../lib/github-format";

/** Why something of GitHub's failed: the code picks what the page offers (GhErrorCode), the message is the user's to read. */
export interface Failure {
    code?: string;
    message: string;
    /** sso: the page that authorizes the sign-in. */
    url?: string;
    /** rate_limited: when to try again, in ms. */
    retryAt?: number;
    folder?: string;
}

export function failureOf(e: unknown): Failure {
    if (e instanceof RpcError) return { code: e.code, message: e.message, folder: e.folder, url: e.more?.url, retryAt: e.more?.retryAt };
    const f = e as Partial<Failure> | undefined;
    if (f && typeof f.message === "string" && !(e instanceof Error)) return f as Failure;
    return { message: e instanceof Error ? e.message : String(e) };
}

/** The failures the whole page answers to, whichever read met them: nothing can be listed until they're dealt with. */
const BLOCKING = new Set(["gh_missing", "sign_in", "sso", "not_git", "not_github"]);

export type Kind = "pr" | "issue";
/** The folder the page is on, and whose machine it's on: the session's it was opened from, or Home's. */
export interface Where {
    cwd: string;
    sessionId?: string;
    home?: boolean;
}

export interface ListState {
    query: string;
    items: (GhPrSummary | GhIssueSummary)[];
    total?: number;
    after?: string;
    fetchedAt?: number;
    loading: boolean;
    /** The next page is being read. */
    paging?: boolean;
    /** The search itself was refused: GitHub's reason, under the box; the rows stay as they were. */
    error?: Failure;
    /** The last read failed for another reason (offline, the limit): with nothing read yet, said in the rows' place. */
    failed?: Failure;
}

export interface PrState {
    detail?: GhPrDetail;
    loading: boolean;
    error?: Failure;
    /** The head and commit count when the window last showed its diff: new commits are counted from here. */
    seen?: { head: string; commits: number };
    /** The merge base of a head's whole diff into a base branch, once Files has read it: which base a guide must be for. */
    mergeBase?: { head: string; baseRef: string; base: string };
    guide?: GhGuideState;
    /** Keeping it up to date is failing (github.prError), for a reason that's this pull request's to say; gone with the next read. */
    behind?: Failure;
}

export interface IssueState {
    detail?: GhIssueDetail;
    loading: boolean;
    error?: Failure;
}

interface Store {
    where?: Where;
    ctx?: GhContext;
    ctxLoading: boolean;
    /** What stops the whole page (gh missing, signed out, not a repository…). */
    block?: Failure;
    /** Why the folder's repositories couldn't be read, when it's none of those (offline, the limit, not found): said in the page's place. */
    ctxError?: Failure;
    /** The repository shown: one of ctx.repos. */
    repo?: string;
    views: GhSavedView[];
    /** How many each view matches, once known: by view id. */
    counts: Record<string, number>;
    lists: Record<string, ListState>;
    prs: Record<string, PrState>;
    issues: Record<string, IssueState>;
    rate?: GhRate;
    /** GitHub couldn't be reached on the last read: when it last answered (0: it hasn't yet). What's on screen stays. */
    offline?: number;
    signIn?: GhSignIn & { pending?: boolean; error?: string };
}

const fresh = (): Store => ({ ctxLoading: false, views: [...BUILTIN_VIEWS], counts: {}, lists: {}, prs: {}, issues: {} });
export const [gh, setGh] = createStore<Store>(fresh());

// ---------------------------------------------------------------------------
// The connection: the folder's machine, or the demo's data.

/**
 * `?github=demo` in the window's address (bun run gui:demo prints the link): the page is answered with sample data
 * made in the window (lib/github-demo.ts), so every screen can be looked at without a GitHub account. Kept for the
 * tab, so it survives the page loading again; `?github=off` ends it.
 */
function demoMode(): string | undefined {
    try {
        const asked = new URLSearchParams(location.search).get("github");
        if (asked === "off") sessionStorage.removeItem("cavvy.github.demo");
        else if (asked?.startsWith("demo")) sessionStorage.setItem("cavvy.github.demo", asked);
        return sessionStorage.getItem("cavvy.github.demo") ?? undefined;
    } catch {
        return undefined;
    }
}
export const demo = typeof location === "undefined" ? undefined : demoMode();
type DemoBackend = { call(method: string, params: unknown): Promise<unknown>; onEvent(fn: (e: ServerEvent) => void): () => void };
let demoBackend: Promise<DemoBackend> | undefined;
const demoLink = () => (demoBackend ??= import("../lib/github-demo").then((m) => m.demoGithub(demo!)));

type GhMethod = Extract<Method, `github.${string}`>;
const link = (w: Where): Rpc => (w.sessionId ? rpcFor(w.sessionId) : w.home ? rpcFor(undefined) : rpc);
/** The connection to the folder's machine, for what isn't GitHub's (its worktrees). */
export const folderLink = (): Rpc => (gh.where ? link(gh.where) : rpc);

/** Something else is on the page now: an answer for what was there is dropped. */
class Gone extends Error {}
let epoch = 0;
/** When GitHub last answered for this folder. */
let answered = 0;

async function raw<M extends GhMethod>(w: Where, method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    if (demo) return (await demoLink()).call(method, params) as Promise<ResultOf<M>>;
    // The saved views are the connected Cavvy's own: never another machine's.
    const to = method === "github.views" || method === "github.saveView" || method === "github.deleteView" ? rpc : link(w);
    return to.call(method, params);
}

/**
 * A call for the folder the page is on. What every answer says of the hour's limit and of the network is noted
 * here; a failure that stops the whole page (signed out, say) is put up as that.
 */
async function call<M extends GhMethod>(method: M, params: Omit<ParamsOf<M>, "cwd" | "sessionId">): Promise<ResultOf<M>> {
    const w = gh.where;
    if (!w) throw new Gone();
    const at = epoch;
    try {
        const r = await raw(w, method, { cwd: w.cwd, ...(w.sessionId ? { sessionId: w.sessionId } : {}), ...params } as unknown as ParamsOf<M>);
        if (at !== epoch) throw new Gone();
        const rate = (r as { rate?: GhRate } | null)?.rate;
        // An answer of this computer's own (a view, a guide already written) says nothing of GitHub.
        const reached = !LOCAL.has(method);
        if (reached) answered = Date.now();
        batch(() => {
            if (rate) setGh("rate", rate);
            if (reached && gh.offline !== undefined) setGh("offline", undefined);
        });
        return r;
    } catch (e) {
        if (e instanceof Gone) throw e;
        if (at !== epoch) throw new Gone();
        const f = failureOf(e);
        noted(f);
        throw f;
    }
}
/** Calls answered without asking GitHub. */
const LOCAL: ReadonlySet<GhMethod> = new Set<GhMethod>(["github.views", "github.saveView", "github.deleteView", "github.guide", "github.writeGuide", "github.cancelGuide", "github.prWatch", "github.signIn"]);
/** A failure the page itself says, whichever read met it: on its own screen (signed out…) or in its banners (offline, the limit). False for any other. */
function noted(f: Failure): boolean {
    if (f.code && BLOCKING.has(f.code)) setGh("block", f);
    else if (f.code === "network" || f.code === "disconnected") setGh("offline", answered);
    else if (f.code === "rate_limited") setGh("rate", { remaining: 0, resetAt: f.retryAt ?? gh.rate?.resetAt });
    else return false;
    return true;
}
/** For a read nobody waits on: the page shows what it has, and its own places say what failed. */
const quiet = (p: Promise<unknown>) => void p.catch(() => undefined);
const repoParam = () => ({ repo: gh.repo! });

/** Fewer than 100 points left of the hour: automatic reads stop until it refills (R still reads). */
export const rateLow = () => gh.rate !== undefined && gh.rate.remaining < 100 && (gh.rate.resetAt === undefined || gh.rate.resetAt > Date.now());

// ---------------------------------------------------------------------------
// Opening the page

let offEvents: (() => void) | undefined;
/** The repository last asked for by name (a Review link's), kept until the folder's repositories are known. */
let wanted: string | undefined;

/** The page is on this folder: its repositories and the views are read (again, when it's another folder). */
export function enter(w: Where, repo?: string) {
    const same = gh.where?.cwd === w.cwd && gh.where.sessionId === w.sessionId && gh.where.home === w.home;
    if (same && (gh.ctx || gh.ctxLoading)) {
        // Known already: moved to now. Still being read: its answer picks the one asked for last (loadContext).
        const named = gh.ctx && among(gh.ctx, repo);
        if (named && named !== gh.repo) pickRepo(named);
        else if (repo && !gh.ctx) wanted = repo;
        return;
    }
    wanted = repo;
    epoch++;
    answered = 0;
    // What was being read was the last folder's: its answers are dropped, and nothing here waits on them.
    reading.clear();
    offEvents?.();
    setGh(reconcile({ ...fresh(), where: { ...w } }));
    const hear = (e: ServerEvent) => heard(e);
    if (demo) void demoLink().then((d) => { if (gh.where?.cwd === w.cwd) offEvents = d.onEvent(hear); });
    else {
        const to = link(w);
        const offHeard = to.onEvent(hear);
        // The server lets go of what a window watches when its connection drops: back, it's asked for again.
        const offState = to.onState((state) => state === "open" && rewatch());
        offEvents = () => (offHeard(), offState());
    }
    quiet(loadContext(repo));
    quiet(loadViews());
}

/** The page closed: nothing is watched any more. What was read stays for when it opens again. */
export function leave() {
    for (const key of [...watching]) {
        const [repo, n] = split(key);
        void watch(repo, n, false);
    }
}

/** One of the folder's repositories, as GitHub spells it, by a name spelled any way (a link's). */
const among = (ctx: GhContext, repo: string | undefined) => (repo ? ctx.repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase())?.repo : undefined);

export async function loadContext(repo?: string) {
    setGh({ ctxLoading: true, block: undefined, ctxError: undefined });
    try {
        const ctx = await call("github.context", {});
        batch(() => {
            setGh("ctx", reconcile(ctx));
            setGh("repo", among(ctx, wanted ?? repo) ?? among(ctx, gh.repo) ?? ctx.repo);
        });
        wanted = undefined;
    } catch (e) {
        // The page's own failures have their screens (gh.block); any other is said where the lists would be.
        if (!(e instanceof Gone) && !gh.block) setGh("ctxError", failureOf(e));
        throw e;
    } finally {
        setGh("ctxLoading", false);
    }
}

export function pickRepo(repo: string) {
    if (repo === gh.repo) return;
    batch(() => {
        setGh("repo", repo);
        setGh("counts", reconcile({}));
    });
}

export const repoRef = () => gh.ctx?.repos.find((r) => r.repo === gh.repo);
/** Archived: everything shows, nothing offers to change it. */
export const readOnly = () => Boolean(repoRef()?.archived);

function heard(e: ServerEvent) {
    if (e.type === "github.pr") {
        if (e.cwd !== gh.where?.cwd) return;
        // GitHub answers (again, after a github.prError).
        answered = Date.now();
        if (gh.offline !== undefined) setGh("offline", undefined);
        putPr(e.detail);
    } else if (e.type === "github.prError") {
        // Keeping the pull request on screen up to date failed: said as a read's failure is.
        const key = keyOf(e.repo, e.number);
        if (e.cwd !== gh.where?.cwd || !gh.prs[key]) return;
        const f: Failure = e.error;
        if (f.code === "not_found") setGh("prs", key, (s) => ({ ...s, detail: undefined, loading: false, error: f }));
        else if (!noted(f)) setGh("prs", key, "behind", f);
    } else if (e.type === "github.guide") {
        // By its repository and number, whichever folder asked for it: another worktree's window shows the same guide.
        const key = keyOf(e.repo, e.number);
        if (!gh.prs[key]) return;
        // One for a head the window isn't on (asked for before new commits were shown), or written against another
        // base, says nothing of this one: the merge bases decide when both are known, else the base branches.
        const detail = gh.prs[key]?.detail;
        if (detail && e.head !== detail.head.sha) return;
        const mine = guideBase(gh.prs[key]);
        if (e.mergeBase && mine.mergeBase ? e.mergeBase !== mine.mergeBase : e.baseRef && mine.baseRef ? e.baseRef !== mine.baseRef : false) return;
        putGuide(key, e.state);
    } else if (e.type === "github.auth") {
        if (e.cwd !== gh.where?.cwd) return;
        if (e.signedIn) {
            setGh({ signIn: undefined, block: undefined });
            quiet(loadContext());
        } else setGh("signIn", { signedIn: false, error: "The sign-in didn't finish." });
    }
}

/** Sign in to GitHub from the page: the code to enter shows there, and the page loads once `github.auth` says so. */
export async function signIn() {
    setGh("signIn", { signedIn: false, pending: true });
    try {
        const r = await call("github.signIn", {});
        if (r.signedIn) {
            setGh({ signIn: undefined, block: undefined });
            quiet(loadContext());
        } else setGh("signIn", { ...r, pending: true });
    } catch (e) {
        if (e instanceof Gone) return;
        setGh("signIn", { signedIn: false, error: failureOf(e).message });
    }
}

// ---------------------------------------------------------------------------
// Saved views

export async function loadViews() {
    if (!gh.where) return;
    const at = epoch;
    try {
        const views = await raw(gh.where, "github.views", {});
        if (at === epoch) setGh("views", reconcile(views));
    } catch {
        // The built-in ones stay: a list can still be read.
    }
}

/** The views offered for a list: its kind's, not hidden, and those kept for this repository only when it's this one. */
export const viewsFor = (kind: Kind) => gh.views.filter((v) => v.kind === kind && !v.hidden && (!v.repo || v.repo === gh.repo));
export const hiddenViews = (kind: Kind) => gh.views.filter((v) => v.kind === kind && v.hidden);

export async function saveView(view: GhSavedView) {
    if (!gh.where) return;
    setGh("views", reconcile(await raw(gh.where, "github.saveView", { view })));
}

export async function deleteView(id: string) {
    if (!gh.where) return;
    setGh("views", reconcile(await raw(gh.where, "github.deleteView", { id })));
}

export const newViewId = () => `view:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ---------------------------------------------------------------------------
// Lists

export const listKey = (kind: Kind, query: string) => `${gh.repo ?? ""}\n${kind}\n${repoQuery(query)}`;
export const listOf = (kind: Kind, query: string): ListState | undefined => gh.lists[listKey(kind, query)];

/** A list, read (again): 50 rows; `more`, the next 50 after those. What it held stays on screen meanwhile. */
export async function loadList(kind: Kind, query: string, o: { more?: boolean; viewId?: string } = {}) {
    if (!gh.repo) return;
    const q = repoQuery(query);
    const key = listKey(kind, q);
    const was = gh.lists[key];
    if (was?.loading || was?.paging) return;
    if (o.more && !was?.after) return;
    setGh("lists", key, (s) => ({ ...(s ?? { query: q, items: [] }), loading: !o.more, paging: Boolean(o.more) }));
    try {
        const page = await call(kind === "pr" ? "github.prs" : "github.issues", { ...repoParam(), query: q, ...(o.more ? { after: was!.after } : {}) });
        batch(() => {
            setGh("lists", key, (s) => ({
                query: q,
                items: o.more ? [...(s?.items ?? []), ...page.items.filter((x) => !s?.items.some((y) => y.number === x.number))] : page.items,
                total: page.total,
                after: page.after,
                fetchedAt: page.fetchedAt,
                loading: false,
                paging: false,
                error: undefined,
                failed: undefined,
            }));
            if (o.viewId) setGh("counts", o.viewId, page.total);
        });
    } catch (e) {
        if (e instanceof Gone) return;
        const f = failureOf(e);
        // A search GitHub can't read is the box's to say; anything else is the page's (offline, the limit), and the
        // rows' own while there are none to show.
        const search = f.code === "invalid" || f.code === "gh";
        setGh("lists", key, (s) => ({ ...(s ?? { query: q, items: [] }), loading: false, paging: false, error: search ? f : s?.error, failed: search ? undefined : f }));
    }
}

/** How many a view matches, without its rows (the same cost: a point). */
export async function loadCount(view: GhSavedView) {
    if (!gh.repo) return;
    try {
        const page = await call(view.kind === "pr" ? "github.prs" : "github.issues", { ...repoParam(), query: repoQuery(view.query), limit: 0 });
        setGh("counts", view.id, page.total);
    } catch {
        // No count: the view still opens.
    }
}

/** Every list read so far is out of date (something was done on the page): the one on screen is read again by its component. */
const [stale, setStale] = createStore({ n: 0 });
export const listsStale = () => stale.n;
export const touchLists = () => setStale("n", (n) => n + 1);

// ---------------------------------------------------------------------------
// One pull request

export const keyOf = (repo: string, n: number) => `${repo}#${n}`;
const split = (key: string): [string, number] => {
    const i = key.lastIndexOf("#");
    return [key.slice(0, i), Number(key.slice(i + 1))];
};
export const prOf = (n: number | undefined): PrState | undefined => (n === undefined || !gh.repo ? undefined : gh.prs[keyOf(gh.repo, n)]);
export const issueOf = (n: number | undefined): IssueState | undefined => (n === undefined || !gh.repo ? undefined : gh.issues[keyOf(gh.repo, n)]);

/** The last 20 read are kept (as the server keeps them). */
const KEEP = 20;
function trim(which: "prs" | "issues", keep: string) {
    const keys = Object.keys(gh[which]);
    if (keys.length <= KEEP) return;
    for (const k of keys.slice(0, keys.length - KEEP)) if (k !== keep && !watching.has(k)) setGh(which, k, undefined!);
}

function putPr(detail: GhPrDetail) {
    const key = keyOf(detail.repo, detail.number);
    batch(() => {
        if (!gh.prs[key]) setGh("prs", key, { loading: false });
        setGh("prs", key, "detail", reconcile(detail));
        setGh("prs", key, { loading: false, error: undefined, behind: undefined });
        if (!gh.prs[key]!.seen) setGh("prs", key, "seen", { head: detail.head.sha, commits: detail.commits });
        if (detail.rate) setGh("rate", detail.rate);
    });
    trim("prs", key);
}

/** The reads under way, by pull request: a second asker waits for the first's answer rather than going on without it. */
const reading = new Map<string, Promise<void>>();
export function loadPr(n: number): Promise<void> {
    if (!gh.repo) return Promise.resolve();
    const key = keyOf(gh.repo, n);
    const under = reading.get(key);
    if (under) return under;
    setGh("prs", key, (s) => ({ ...(s ?? {}), loading: true }));
    let read: Promise<void> | undefined;
    read = (async () => {
        try {
            putPr(await call("github.pr", { ...repoParam(), number: n }));
        } catch (e) {
            if (e instanceof Gone) return;
            const error = failureOf(e);
            // Gone from GitHub, or no longer yours to see: what was read before isn't shown as if it were there.
            setGh("prs", key, (s) => ({ ...s, ...(error.code === "not_found" ? { detail: undefined } : {}), loading: false, error }));
        } finally {
            // (Not another folder's read of the same number, begun since.)
            if (reading.get(key) === read) reading.delete(key);
        }
    })();
    reading.set(key, read);
    return read;
}

/** The diff on screen is the newest head's from here on (Show changes): new commits are counted from it. */
export function seeHead(n: number) {
    const s = prOf(n);
    if (s?.detail) setGh("prs", keyOf(gh.repo!, n), "seen", { head: s.detail.head.sha, commits: s.detail.commits });
}

const watching = new Set<string>();
/** While a window shows the pull request, the server keeps it up to date (`github.pr` events). */
export async function watch(repo: string, n: number, on: boolean) {
    const key = keyOf(repo, n);
    if (watching.has(key) === on || !gh.where) return;
    if (on) watching.add(key);
    else watching.delete(key);
    const w = gh.where;
    try {
        await raw(w, "github.prWatch", { cwd: w.cwd, ...(w.sessionId ? { sessionId: w.sessionId } : {}), repo, number: n, on });
    } catch {
        // Not watched now (the connection is down, say): it stays wanted, and is asked for again once it's back
        // (rewatch). Meanwhile it's still read on focus, after an action and on R.
    }
}

/** Every pull request watched is asked for again, and the one on screen read: the connection was down meanwhile. */
function rewatch() {
    const w = gh.where;
    if (!w) return;
    for (const key of watching) {
        const [repo, n] = split(key);
        quiet(raw(w, "github.prWatch", { cwd: w.cwd, ...(w.sessionId ? { sessionId: w.sessionId } : {}), repo, number: n, on: true }));
        if (repo === gh.repo) quiet(loadPr(n));
    }
}

/**
 * Does it, and shows the pull request as GitHub has it after. Fails with a Failure, for the place that asked to say.
 * `repo`: the repository it's in, for what's done later than it was offered (an Undo): the page may be on another by then.
 */
export async function prAction(n: number, action: GhPrAction, repo = gh.repo!): Promise<GhPrDetail> {
    let detail: GhPrDetail;
    try {
        detail = await call("github.prAction", { repo, number: n, action });
    } catch (e) {
        // Refused for what the window didn't know (a review begun elsewhere, new commits): read again, so what's
        // offered next is what GitHub takes.
        const code = (e as Failure).code;
        if ((code === "conflict" || code === "stale") && repo === gh.repo) quiet(loadPr(n));
        throw e;
    }
    const told = settledPr(detail, action);
    putPr(told);
    // GitHub hadn't caught up with the change when it was read: read again once it has.
    if (told !== detail && repo === gh.repo) again(() => quiet(loadPr(n)));
    if (LISTED.has(action.kind)) touchLists();
    return told;
}
/**
 * GitHub can answer a read made right after a change with what was there before it (a discarded review's drafts
 * still pending, a reopened issue still closed). What the change itself settles is put right in the answer, so the
 * page shows it at once; the same object back when the answer already had it.
 */
function settledPr(d: GhPrDetail, a: GhPrAction): GhPrDetail {
    if (a.kind === "discardReview" && (d.pendingReview || d.threads.some((t) => t.comments.some((c) => c.pending)))) {
        const threads = d.threads.map((t) => ({ ...t, comments: t.comments.filter((c) => !c.pending) })).filter((t) => t.comments.length);
        return { ...d, pendingReview: undefined, threads };
    }
    if (a.kind === "state" && d.state !== "merged" && (d.state === "closed") === a.open) return { ...d, state: a.open ? "open" : "closed" };
    return d;
}
function settledIssue(d: GhIssueDetail, a: GhIssueAction): GhIssueDetail {
    if (a.kind === "state" && (d.state === "open") !== a.open) return { ...d, state: a.open ? "open" : "closed", reason: a.open ? undefined : a.reason };
    return d;
}
/** A moment for GitHub to catch up, then `read`: once, and only after an answer that lagged. */
const again = (read: () => void) => void setTimeout(read, 3000);
/** What changes a list's row. */
const LISTED = new Set<string>(["merge", "state", "draftState", "edit", "labels", "submitReview", "reviewers", "autoMerge", "queue", "comment", "assignees", "milestone"]);

export async function prCommits(n: number): Promise<GhPrCommit[]> {
    return call("github.prCommits", { ...repoParam(), number: n });
}

export interface DiffAsk {
    head: string;
    range?: GhDiffRange;
    path?: string;
    full?: boolean;
    lines?: number;
    ignoreWhitespace?: boolean;
}
export async function prDiff(n: number, o: DiffAsk): Promise<GhPrDiff> {
    return call("github.prDiff", { ...repoParam(), number: n, ...o });
}

export async function setViewed(n: number, path: string, viewed: boolean): Promise<GhViewedState> {
    return (await call("github.prViewed", { ...repoParam(), number: n, path, viewed })).viewed;
}

export async function checkLog(check: string): Promise<GhCheckLog> {
    return call("github.checkLog", { ...repoParam(), check });
}

// ---------------------------------------------------------------------------
// The review guide

/** Which base a guide for the pull request on screen must be for: its base branch, and its merge base once the diff was read. */
/**
 * A pull request's guide as it now is, whole: nothing stays of the state before it. (A store set to an object keeps
 * the fields the new one doesn't have: "no model" would outlive the model being chosen, a failure the next try.)
 */
const putGuide = (key: string, state: GhGuideState) => setGh("prs", key, "guide", reconcile(state));

function guideBase(s: PrState | undefined): { baseRef?: string; mergeBase?: string } {
    const d = s?.detail;
    if (!d) return {};
    // A retarget keeps the head and changes what it merges into: the merge base read before it says nothing now.
    return { baseRef: d.base.ref, ...(s.mergeBase?.head === d.head.sha && s.mergeBase.baseRef === d.base.ref ? { mergeBase: s.mergeBase.base } : {}) };
}

/** Files read the whole diff of `head`: its merge base. */
export function noteMergeBase(n: number, head: string, baseRef: string, base: string) {
    if (prOf(n)?.detail) setGh("prs", keyOf(gh.repo!, n), "mergeBase", { head, baseRef, base });
}

export async function loadGuide(n: number) {
    const s = prOf(n);
    if (!s?.detail) return;
    const key = keyOf(gh.repo!, n);
    try {
        const state = await call("github.guide", { ...repoParam(), number: n, head: s.detail.head.sha, ...guideBase(s) });
        putGuide(key, state);
    } catch (e) {
        if (e instanceof Gone) return;
        const f = failureOf(e);
        putGuide(key, { status: "failed", error: { code: f.code === "no_model" ? "no_model" : "failed", message: f.message } });
    }
}

export async function writeGuide(n: number) {
    const s = prOf(n);
    if (!s?.detail) return;
    const key = keyOf(gh.repo!, n);
    const was = s.guide;
    putGuide(key, { status: "writing", guide: was?.guide, stale: was?.stale, partial: [], startedAt: Date.now(), model: was?.model, modelName: was?.modelName });
    try {
        const state = await call("github.writeGuide", { ...repoParam(), number: n, head: s.detail.head.sha, ...guideBase(s) });
        // Its events may have moved it on already: only an answer that says more than "writing" replaces them.
        if (state.status !== "writing" || gh.prs[key]?.guide?.status !== "writing") putGuide(key, state);
        else setGh("prs", key, "guide", (g) => ({ ...g!, startedAt: state.startedAt ?? g!.startedAt, model: state.model ?? g!.model, modelName: state.modelName ?? g!.modelName }));
    } catch (e) {
        if (e instanceof Gone) return;
        const f = failureOf(e);
        putGuide(key, { status: "failed", guide: was?.guide, stale: was?.stale, model: was?.model, modelName: was?.modelName, error: { code: f.code === "no_model" ? "no_model" : "failed", message: f.message } });
    }
}

export async function cancelGuide(n: number) {
    try {
        await call("github.cancelGuide", { ...repoParam(), number: n });
    } catch {
        // Its event says how it ended.
    }
}

// ---------------------------------------------------------------------------
// Issues

function putIssue(detail: GhIssueDetail) {
    const key = keyOf(detail.repo, detail.number);
    batch(() => {
        if (!gh.issues[key]) setGh("issues", key, { loading: false });
        setGh("issues", key, "detail", reconcile(detail));
        setGh("issues", key, { loading: false, error: undefined });
        if (detail.rate) setGh("rate", detail.rate);
    });
    trim("issues", key);
}

export async function loadIssue(n: number) {
    if (!gh.repo) return;
    const key = keyOf(gh.repo, n);
    if (gh.issues[key]?.loading) return;
    setGh("issues", key, (s) => ({ ...(s ?? {}), loading: true }));
    try {
        putIssue(await call("github.issue", { ...repoParam(), number: n }));
    } catch (e) {
        if (e instanceof Gone) return;
        const error = failureOf(e);
        setGh("issues", key, (s) => ({ ...s, ...(error.code === "not_found" ? { detail: undefined } : {}), loading: false, error }));
    }
}

export async function issueAction(n: number, action: GhIssueAction, repo = gh.repo!): Promise<GhIssueDetail> {
    const detail = await call("github.issueAction", { repo, number: n, action });
    const told = settledIssue(detail, action);
    putIssue(told);
    if (told !== detail && repo === gh.repo) again(() => quiet(loadIssue(n)));
    if (action.kind !== "react" && action.kind !== "editComment" && action.kind !== "deleteComment") touchLists();
    return told;
}

export async function createIssue(input: GhNewIssue): Promise<GhIssueDetail> {
    const detail = await call("github.createIssue", { ...repoParam(), ...input });
    putIssue(detail);
    touchLists();
    return detail;
}

export const issueTemplates = (): Promise<GhIssueForms> => call("github.issueTemplates", repoParam());
export const issueWorktree = (n: number) => call("github.issueWorktree", { ...repoParam(), number: n });

/** What `#n` is, here: a pull request or an issue (one read of each at most; a pull request first). */
export async function resolveNumber(n: number): Promise<Kind | undefined> {
    if (!gh.repo) return undefined;
    const key = keyOf(gh.repo, n);
    if (gh.prs[key]?.detail) return "pr";
    if (gh.issues[key]?.detail) return "issue";
    try {
        putPr(await call("github.pr", { ...repoParam(), number: n }));
        return "pr";
    } catch (e) {
        if (e instanceof Gone || failureOf(e).code !== "not_found") return e instanceof Gone ? undefined : "pr";
    }
    try {
        putIssue(await call("github.issue", { ...repoParam(), number: n }));
        return "issue";
    } catch {
        return "pr";
    }
}

// ---------------------------------------------------------------------------
// The folder's machine

/** Asks to trust a folder on the page's machine (its own connection, not the window's), then goes on. */
export function askTrust(path: string, then: () => void) {
    const w = gh.where;
    const there = w?.sessionId ? linkedMachine(w.sessionId) : undefined;
    requestTrust(path, then, undefined, undefined, there?.link ?? (w ? link(w) : rpc), there?.on ?? (w?.home ? homeOn() : undefined));
}

/** A session on the page's machine: the same path on another machine is another folder. */
export function onFolderMachine(s: { machine?: string }): boolean {
    const w = gh.where;
    // A session's own (machineOf); Home's, where it's on another ("" is this computer, in a window on a server); else the window's.
    const mine = w?.sessionId ? machineOf(w.sessionId) : w?.home ? (homeOn() ?? machine) : machine;
    return (s.machine || "") === (mine || "");
}

// ---------------------------------------------------------------------------
// Pickers

export const candidates = (kind: "reviewers" | "assignees", query: string, number?: number) => call("github.candidates", { ...repoParam(), kind, query, ...(number !== undefined ? { number } : {}) });
export const labels = (query?: string) => call("github.labels", { ...repoParam(), ...(query ? { query } : {}) });
export const milestones = () => call("github.milestones", repoParam());

// ---------------------------------------------------------------------------
// What's being typed, kept while the page is open (a tab switched, a list picked and come back from): by its place.

const typed = new Map<string, string>();
export const draftText = {
    get: (key: string) => typed.get(key) ?? "",
    set: (key: string, text: string) => void (text ? typed.set(key, text) : typed.delete(key)),
};
