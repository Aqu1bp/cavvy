import { batch, createEffect, createMemo, createResource, createRoot, createSignal, on, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import type { ChangesInfo, GitChangesInfo, GitScope, Turn } from "@shared/protocol";
import { coalesce, type Slot } from "@shared/coalesce";
import type { SessionHandle } from "./app";
import { connFor, overLink, rpc } from "./app";
import { whereWorks, workView } from "../lib/working-in";
import { prefs } from "./prefs";
import { defaultScope, refusesScope, sessionShownBy } from "../lib/review-stack";

/** The review pane's views: what git says changed, or only what Cavvy's edit tools did. */
export type ReviewScope = GitScope | "cavvy";

/** A socket opens before its sessions reopen; keep resources paused until adoption. */
export function sessionReadReady(handle: SessionHandle): boolean {
    // Over the connection it's shown over: another machine's, for one of its sessions opened here.
    return connFor(handle.id) === "open" && handle.ready();
}

/** Visible work that can still edit the folder; the server also enforces idle. */
export function commitUnavailable(handle: SessionHandle | undefined): string | undefined {
    if (!handle) return "This session is no longer open.";
    const state = handle.view.state;
    if ((state.busy && !state.activity?.idle) || state.queued.length || state.interactions.length || state.shells.some((s) => s.running && !s.monitor) || handle.view.agents.some((a) => !a.replayed && (a.status === "running" || a.status === "waiting"))) return "Wait for the session's responses, questions, shells, and tasks to finish before committing.";
    if (!state.trusted) return "Trust this folder before committing: Git runs the repository's hooks.";
}

/** Cavvy's own edits, including their lines. The count and the reader can open or close in either order. */
type RecordView = ChangesInfo & { error?: string };
function watchChanges(handle: SessionHandle) {
    return createRoot((dispose) => {
        const pending = new Map<string, Slot<RecordView | undefined>>();
        let closed = false;
        onCleanup(() => { closed = true; });
        const [record, { refetch }] = createResource(
            () => {
                if (!sessionReadReady(handle)) return false;
                const s = handle.view.state;
                return { n: s.filesChanged, edits: s.edits, busy: s.busy, side: s.sideChat?.status, outside: changedOutside() };
            },
            () => coalesce<RecordView | undefined>(pending, handle.id, async () => {
                // The last reader may have left while this refresh was queued behind an earlier read.
                if (closed || !sessionReadReady(handle)) return;
                try {
                    return await rpc.call("session.changes", { id: handle.id });
                } catch (e) {
                    return { files: [], added: 0, removed: 0, tracked: true, error: e instanceof Error ? e.message : String(e) };
                }
            }),
        );
        return { record, refetch, dispose, users: 0 };
    }, null);
}

const records = new WeakMap<SessionHandle, ReturnType<typeof watchChanges>>();

export function useChanges(handle: () => SessionHandle, visible: () => boolean = () => true) {
    // A fresh git reply for the same non-repository mustn't recreate the record.
    const owner = createMemo(() => visible() ? handle() : undefined);
    const reader = createMemo(() => {
        const h = owner();
        if (!h) return;
        const entry = records.get(h) ?? watchChanges(h);
        if (!entry.users) records.set(h, entry);
        entry.users++;
        onCleanup(() => {
            if (--entry.users) return;
            records.delete(h);
            entry.dispose();
        });
        return entry;
    });
    return [() => reader()?.record(), {
        refetch: () => reader()?.refetch(),
        loading: () => reader()?.record.loading ?? false,
    }] as const;
}

/** The header and side panel count the view the reader opens on. Git only needs to send a summary. */
export function useFolderChanges(handle: () => SessionHandle, report?: (error: string) => void) {
    const workingIn = () => whereWorks(handle().view.state)?.path;
    const of = createMemo(() => {
        const h = handle();
        const scope = () => workingIn() ? workView(h.view.state) : h.view.state.ownBranch ? "branch" : defaultView(h.id);
        return useGitChanges(() => h, scope, undefined, undefined, workingIn, undefined, { summary: true })[0];
    });
    const git = () => of()();
    const [edits] = useChanges(handle, () => !workingIn() && git()?.repo === false && !git()?.worktree);
    if (report) createEffect(on(edits, (e) => {
        if (e?.error) report(e.error);
    }));
    const changes = createMemo(() => {
        const g = git();
        if (!g || g.worktree !== workingIn()) return;
        if (g.repo || g.worktree !== undefined) return { repo: g.repo, count: g.files.length + g.more, atLeast: Boolean(g.moreAtLeast), added: g.added, removed: g.removed, error: g.error };
        const e = edits();
        if (e) return { repo: false, count: e.files.length, atLeast: false, added: e.added, removed: e.removed, error: e.error };
    });
    return { changes, workingIn };
}


/** Git's answer, or why there isn't one (a base that's gone, a folder too big); `worktree`: the other worktree it's of, if it is. */
export type GitView = GitChangesInfo & { error?: string; worktree?: string };

const asked = new Map<string, Slot<GitView>>();

/** A branch shown redacted is picked by its handle (GitChangesInfo.baseTokens). Git never allows ":" in a branch's name, so the two can't be mistaken. */
const baseParam = (base: string) => (base.startsWith("git:") ? { baseToken: base } : { base });

/**
 * One request per session, scope and base at a time: the panel and the pane asking together
 * share it, and a refresh asked for mid-request (a turn ending during the scan its start
 * began) gets one more, after it.
 */
/** `commit`: the Commit view's (HEAD when unset); `full`: one file with every line (its hidden lines). Whitespace is ignored as the review pane's toggle says, in every view alike. */
/**
 * Diff lines in the reader's first answer over a network: about a second's worth on a slow phone link. The files past
 * them are fetched one by one as they come into view (GitFileDiff.deferred).
 */
const FIRST_LINES = 2000;

/**
 * `why`: what the folder was in when this was asked for (useGitChanges); views asking for the same while it runs share
 * it. `summary`: the files and their counts only, no lines (a count, a list).
 */
export function fetchGitChanges(id: string, scope: GitScope, base?: string, path?: string, turnId?: number, worktree?: string, pathToken?: string, more: { commit?: string; full?: boolean; why?: string; summary?: boolean; first?: boolean } = {}): Promise<GitView> {
    const ws = prefs.reviewIgnoreWhitespace;
    const key = (summary: boolean) => JSON.stringify([id, scope, base, path, turnId, worktree, pathToken, more.commit, more.full, ws, ...(summary ? ["summary"] : [])]);
    // Over a network, the reader's list (`first`) comes with its first lines only; on this computer, with all it can carry.
    const lines = more.first && path === undefined && !more.summary && overLink(id) ? FIRST_LINES : undefined;
    return coalesce(asked, key(!!more.summary) + (lines ? " first" : ""), () =>
        rpc
            // Undefined ones aren't sent; the server takes a commit only for the Commit view.
            .call("session.gitChanges", { id, scope, ...(base ? baseParam(base) : {}), ...(pathToken !== undefined ? { pathToken } : { path }), turnId, worktree, commit: more.commit, full: more.full, ignoreWhitespace: ws, lines, summary: more.summary || undefined })
            .catch((e): GitView => {
                // An older server than the one that said This session has something to show: back to Uncommitted, as before.
                if (scope === "session" && refusesScope(e)) setSessionShown(id, undefined);
                return { repo: true, scope, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, error: e instanceof Error ? e.message : String(e) };
            })
            // Which folder the answer is of travels with it: a view switching folders shows the last answer until the next one comes.
            .then((v): GitView => (worktree !== undefined ? { ...v, worktree } : v))
            .then((v) => {
                const shown = sessionShownBy(v);
                if (shown !== undefined) setSessionShown(id, shown);
                return v;
            }),
        more.why,
    );
}

/**
 * Whether each session's This session view has something to show, as its server last said (GitChangesInfo.sessionShown),
 * by session id. A server that never says (an older one, which can't show it) leaves it unset: the reader keeps to
 * Uncommitted there, as it did, and doesn't offer the view.
 */
const [sessionShownOf, setSessionShown] = createStore<Record<string, boolean | undefined>>({});
export const sessionShown = (id: string): boolean | undefined => sessionShownOf[id];

/** The view the diff reader, the title bar's chip and the side panel's count show when none is picked: This session once it has something to show, else Uncommitted. */
export const defaultView = (id: string): GitScope => defaultScope(sessionShown(id));

/** The last turn that's no longer running: This session changes only when it does (a turn ends, a rewind takes turns away). */
export function lastEnded(turns: readonly Turn[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i]!.status !== "running") return turns[i]!.id;
    return undefined;
}

const [outside, setOutside] = createSignal(0);
/** Refresh asked for (or a commit made): This session is read again on it, not on the rest of changedOutside(). */
export const [gitRefreshGen, setRefreshed] = createSignal(0);
/** The diff reader opened: what counts the same changes beside it (the title bar's chip, the side panel) reads again with it, so the two say the same. */
export const readerOpened = () => setOutside((n) => n + 1);
/** Refresh every mounted git view after a user commits. */
export const refreshGitChanges = () => batch(() => (setOutside((n) => n + 1), setRefreshed((n) => n + 1)));
let watching = false;

/**
 * Bumped when a folder may have changed behind the sessions' backs: on coming
 * back to the window, and once a terminal panel's shell goes quiet.
 */
export function changedOutside(): number {
    if (!watching) {
        watching = true;
        const bump = () => document.visibilityState === "visible" && setOutside((n) => n + 1);
        window.addEventListener("focus", bump);
        document.addEventListener("visibilitychange", bump);
        let quiet: ReturnType<typeof setTimeout> | undefined;
        rpc.onEvent((e) => {
            if (e.type !== "terminal.data" && e.type !== "terminal.exit") return;
            clearTimeout(quiet);
            quiet = setTimeout(bump, 1500);
        });
    }
    return outside();
}

/**
 * Git's view of a session's folder, or of another `worktree` of its repository; fetched again as edits land (each
 * one, to a file already changed too),
 * when a turn starts or ends (its side chat's too), and on changedOutside(). This session's, only as a turn
 * ends (or a rewind takes some away) and on Refresh: nothing a turn streams changes it.
 */
/** `summary`: for what shows only which files changed and how much (GitChangesInfo without lines). `first`: the reader's, its first lines only over a network (fetchGitChanges). */
export function useGitChanges(handle: () => SessionHandle, scope: () => GitScope = () => "uncommitted", base: () => string | undefined = () => undefined, turnId: () => number | undefined = () => undefined, worktree: () => string | undefined = () => undefined, commit: () => string | undefined = () => undefined, o: { summary?: boolean; first?: boolean } = {}) {
    const ended = createMemo(() => (scope() === "session" ? lastEnded(handle().view.turns) : undefined));
    return createResource(
        // `side`: its side chat's turns change the same folder (and it needn't be on screen): read again as one starts and ends.
        () => sessionReadReady(handle()) && (scope() === "session" ? { id: handle().id, scope: scope(), worktree: worktree(), ws: prefs.reviewIgnoreWhitespace, ended: ended(), refreshed: gitRefreshGen() } : { id: handle().id, scope: scope(), base: base(), turnId: turnId(), worktree: worktree(), commit: commit(), ws: prefs.reviewIgnoreWhitespace, n: handle().view.state.filesChanged, edits: handle().view.state.edits, busy: handle().view.state.busy, side: handle().view.state.sideChat?.status, outside: changedOutside() }),
        (asked) => fetchGitChanges(asked.id, asked.scope, "base" in asked ? asked.base : undefined, undefined, "turnId" in asked ? asked.turnId : undefined, asked.worktree, undefined, { commit: "commit" in asked ? asked.commit : undefined, why: JSON.stringify(asked), summary: o.summary, first: o.first }),
    );
}

/**
 * The view last used per session, so the pane reopens the way it was left; for as long as the app runs.
 * `worktree`: another worktree being looked at (the session's own folder when unset), and the view it had.
 */
export const lastView = new Map<string, { scope?: ReviewScope; base?: string; turnId?: number; commit?: string; worktree?: string; own?: { scope: ReviewScope; base?: string } }>();
