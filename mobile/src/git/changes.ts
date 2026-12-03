// What changed in a session's folder, as the desktop's diff reader shows it
// (gui/src/components/ReviewPane.tsx, gui/src/state/changes.ts): git's views
// (uncommitted, the branch, a turn), or Cavvy's own record of its edits, which
// is all there is outside a Git repository. One listing per session and view,
// shared by the Changes sheet, the diff reader, the commit sheet and the menu's
// count, and kept a while so going back and forth shows it at once. It's asked
// again as edits land, when a turn starts or ends, after a commit or a push,
// and on Refresh.

import type { AgentRun, ChangesInfo, FileDiff, GitChangesInfo, GitFileDiff, GitPrInfo, GitScope, SessionState } from "@shared/protocol";
import { coalesce, type Slot } from "@shared/coalesce";
import { plural } from "../../../gui/src/lib/format";
import type { OpenSession } from "../state/app";
import { Store } from "../state/store";
import { refusesScope, sessionShownBy } from "../../../gui/src/lib/review-stack";

/** The views: git's, or only what Cavvy's edit tools did. */
export type Scope = GitScope | "cavvy";

/** Which changes: a view, its base (Branch), its turn (a turn's snapshot id), and another worktree of the repository. */
export interface Place {
    scope: Scope;
    base?: string;
    turnId?: number;
    /** Another worktree being read (the one the agent works in); the session's own folder when unset. */
    worktree?: string;
    /** Only the counts and a few files (the menu's count): kept apart from the full list. */
    summary?: boolean;
}

export type Row = FileDiff & Partial<Pick<GitFileDiff, "change" | "from" | "kind" | "deferred" | "filter" | "pathToken" | "since" | "pieces" | "between">>;

/** A file here: by its handle when its name was shown redacted (two can show the same name), else by name. */
export const fileKey = (f: Row) => f.pathToken ?? f.path;
export const changeOf = (f: Row): GitFileDiff["change"] => f.change ?? f.status;

/** Git's answer, or Cavvy's record (scope "cavvy", without git's fields). */
export type Answer = Omit<ChangesInfo, "files"> & Partial<Omit<GitChangesInfo, keyof ChangesInfo>> & { files: Row[] };

export interface Listing {
    answer?: Answer;
    /** Why there's no answer (a base that's gone, a folder too big, the machine away). */
    error?: string;
    loading: boolean;
    /** When it was last answered. */
    at: number;
}


/** A view's words for nothing changed, as the desktop's reader says it. */
export function emptyLine(scope: Scope, a: Answer | undefined): string {
    if (scope === "cavvy") return a?.tracked === false ? "Not saved yet" : "No changes yet";
    if (scope === "branch") return `No changes vs ${a?.base?.ref ?? "its base"}`;
    if (scope === "turn" || scope === "last-turn") return a?.incomplete ? "Snapshot incomplete" : "No changes in this turn";
    if (scope === "session") return a?.incomplete ? "Snapshot incomplete" : "No changes in this session";
    return "No changes";
}

const placeKey = (sessionKey: string, p: Place) => `${sessionKey}\n${JSON.stringify([p.scope, p.base ?? null, p.turnId ?? null, p.worktree ?? null, p.summary ? 1 : 0])}`;

/** The desktop's default (Settings → Review → Ignore whitespace), which the phone has no setting for. */
export const IGNORE_WHITESPACE = true;

/**
 * Whether each session's This session view has something to show, as its machine last said (GitChangesInfo.sessionShown),
 * by session key. One that never says (an older machine, which can't show it) leaves it unset: the phone keeps to
 * Uncommitted there and doesn't offer the view.
 */
export const sessionShown = new Store<Record<string, boolean | undefined>>({});
const setShown = (key: string, shown: boolean | undefined) => sessionShown.get()[key] !== shown && sessionShown.set((all) => ({ ...all, [key]: shown }));

/** Listings kept: those on screen and a few more. Each holds its files' hunks. */
const KEPT = 8;
const listings = new Map<string, Store<Listing>>();
const asked = new Map<string, Slot<void>>();

/** The listing of `place` (empty until loaded). */
export function listing(sessionKey: string, place: Place): Store<Listing> {
    const k = placeKey(sessionKey, place);
    let st = listings.get(k);
    if (st) {
        // The most recently used is the last to go.
        listings.delete(k);
        listings.set(k, st);
        return st;
    }
    st = new Store<Listing>({ loading: false, at: 0 });
    listings.set(k, st);
    // Other sessions' go first: this one's other views may be on screen still (the sheet under the diff reader).
    for (const old of listings.keys()) {
        if (listings.size <= KEPT) break;
        if (!old.startsWith(`${sessionKey}\n`)) listings.delete(old);
    }
    for (const old of listings.keys()) {
        if (listings.size <= KEPT * 2) break;
        if (old !== k) listings.delete(old);
    }
    return st;
}

/** A branch shown redacted is picked by its handle. Git never allows ":" in a branch's name, so the two can't be mistaken. */
const baseParam = (base: string) => (base.startsWith("git:") ? { baseToken: base } : { base });

/** Asks the machine now (one request per view at a time; one asked meanwhile runs once more after it). */
export function load(s: OpenSession, place: Place): Promise<void> {
    const st = listing(s.key, place);
    return coalesce(asked, placeKey(s.key, place), async () => {
        st.set((l) => ({ ...l, loading: true }));
        try {
            const answer: Answer =
                place.scope === "cavvy"
                    ? await s.machine.call("session.changes", { id: s.id })
                    : await s.machine.call("session.gitChanges", {
                          id: s.id,
                          scope: place.scope,
                          ...(place.base ? baseParam(place.base) : {}),
                          ...(place.turnId !== undefined ? { turnId: place.turnId } : {}),
                          ...(place.worktree !== undefined ? { worktree: place.worktree } : {}),
                          ignoreWhitespace: IGNORE_WHITESPACE,
                          ...(place.summary ? { summary: true } : {}),
                      });
            st.set({ answer, loading: false, at: Date.now() });
            const shown = place.scope === "cavvy" ? undefined : sessionShownBy({ ...answer, ...(place.worktree !== undefined ? { worktree: place.worktree } : {}) });
            if (shown !== undefined) setShown(s.key, shown);
        } catch (e) {
            // An older machine than the one that said This session has something to show: back to Uncommitted, as before.
            if (place.scope === "session" && refusesScope(e)) setShown(s.key, undefined);
            // What was there stays on screen; why it couldn't be asked again goes over it.
            st.set((l) => ({ ...l, error: (e as Error).message || "Couldn't read the changes", loading: false, at: Date.now() }));
        }
    });
}

/** One file whose hunks didn't fit in the list's reply (deferred), or one asked for by itself. */
export async function loadFile(s: OpenSession, place: Place, f: Pick<Row, "path" | "pathToken">): Promise<Row | undefined> {
    if (place.scope === "cavvy") return undefined;
    const r = await s.machine.call("session.gitChanges", {
        id: s.id,
        scope: place.scope,
        ...(place.base ? baseParam(place.base) : {}),
        ...(f.pathToken ? { pathToken: f.pathToken } : { path: f.path }),
        ...(place.turnId !== undefined ? { turnId: place.turnId } : {}),
        ...(place.worktree !== undefined ? { worktree: place.worktree } : {}),
        ignoreWhitespace: IGNORE_WHITESPACE,
    });
    return r.files[0];
}

/** Bumped when the folder changed behind the session's back (a commit, a push from here): every view of it asks again. */
const outside = new Map<string, Store<number>>();
export function changedOutside(sessionKey: string): Store<number> {
    let st = outside.get(sessionKey);
    if (!st) outside.set(sessionKey, (st = new Store(0)));
    return st;
}
export const refreshAll = (sessionKey: string) => changedOutside(sessionKey).set((n) => n + 1);

/** The pull request of the session's branch, as last asked (gitPrState), by session. */
export const prs = new Store<Record<string, { pr?: GitPrInfo; error?: string } | undefined>>({});

/** A pull request's state and checks, in a line: "Open · 3 checks". */
export const prLine = (pr: GitPrInfo) => [pr.state[0]!.toUpperCase() + pr.state.slice(1), plural(pr.checks, "check")].join(" · ");

export function loadPr(s: OpenSession) {
    s.machine
        .call("session.gitPrState", { id: s.id })
        .then((r) => prs.set((all) => ({ ...all, [s.key]: { pr: r.pr } })))
        .catch((e: Error) => prs.set((all) => ({ ...all, [s.key]: { error: e.message } })));
}

/** Work that can still edit the folder, or a folder not trusted: why committing (or pushing) waits. The server checks again. */
export function commitUnavailable(state: SessionState | undefined, agents: readonly AgentRun[] = []): string | undefined {
    if (!state) return "This session is no longer open.";
    if (
        (state.busy && !state.activity?.idle) ||
        state.queued.length ||
        state.interactions.length ||
        state.shells.some((x) => x.running && !x.monitor) ||
        agents.some((a) => !a.replayed && (a.status === "running" || a.status === "waiting"))
    )
        return "Wait for the session's responses, questions, shells, and tasks to finish before committing.";
    if (!state.trusted) return "Trust this folder before committing: Git runs the repository's hooks.";
    return undefined;
}

/** "+12 −3" with only the sides that changed, as the desktop's Counts. */
export function countsText(added?: number, removed?: number): string {
    return [added ? `+${added.toLocaleString()}` : "", removed ? `−${removed.toLocaleString()}` : ""].filter(Boolean).join(" ");
}
