// Where the GitHub page is. An entry point only says what was asked for (state/ui.ts githubPage: "pull requests",
// "issue 45 of this folder"); here that's settled into a place: which folder and whose machine, which list, which
// one. Then moving between the lists, a pull request and its tabs, an issue, and out of the page.

import { createSignal } from "solid-js";
import { GITHUB_KEY, githubPage, setGithubPage, type GithubPlace } from "../../state/ui";
import { app, handleFor, reportError, toast } from "../../state/app";
import { gh, resolveNumber, type Kind } from "../../state/github";

export type PrTab = NonNullable<GithubPlace["tab"]>;
/** A place the page can show: its folder and its list are known. */
export type Place = GithubPlace & { cwd: string; kind: Kind };

const [at, setAt] = createSignal<Place>();
/** Where the page is, settled. Undefined until the first request is (and once the page has closed). */
export const place = at;
/** The list the page was last on, in this window: where a request that names none opens it. */
let lastKind: Kind = "pr";
/**
 * Where Open pull request… was asked for: the place the page was on, or "out" when it wasn't open. Esc goes back
 * there. Undefined when that isn't known (a reload brought the box back): Esc goes to the list.
 */
let askedFrom: Place | "out" | undefined;
const [kept, setKept] = createSignal<Place>();
/**
 * The pull request, issue or New issue that Open pull request… was asked for over, in the same folder: it stays as it
 * is under the box (its tab, where it's scrolled to, what's being written in it), for Esc to come back to.
 */
export const beneath = () => (at()?.ask ? kept() : undefined);

/**
 * What was asked for, as a place. The folder: the one named; else the one the page is on already; else the
 * session's in front, or Home's. With no list named, the one it was last on. Undefined with no folder to show.
 */
export function settle(ask: GithubPlace): Place | undefined {
    const open = at();
    const h = handleFor(app.activeId);
    const cwd = ask.cwd ?? open?.cwd ?? h?.view.state.cwd ?? app.homeCwd;
    if (!cwd) return undefined;
    // The folder's machine: the session's it was asked from (GhWhere.sessionId), as the branch dialog's.
    const named = ask.cwd !== undefined;
    const sessionId = named ? ask.sessionId : open ? open.sessionId : h?.id;
    const home = named ? ask.home : open ? open.home : !h;
    const same = open?.cwd === cwd && open.sessionId === sessionId;
    const kind = ask.kind ?? (same && open ? open.kind : lastKind);
    const repo = ask.repo ?? (same ? open?.repo : undefined);
    const next: Place = { cwd, kind };
    if (sessionId) next.sessionId = sessionId;
    else if (home) next.home = true;
    if (ask.number !== undefined) next.number = ask.number;
    if (ask.tab && ask.tab !== "conversation" && kind === "pr" && ask.number !== undefined) next.tab = ask.tab;
    if (ask.create) next.create = true;
    if (ask.ask) next.ask = true;
    if (repo) next.repo = repo;
    return next;
}

/** A request arrived (the page opening, an entry point used while it's open): the page moves there, or closes with why. */
export function arrive(ask: GithubPlace | undefined) {
    if (!ask) return;
    const next = settle(ask);
    if (!next) {
        toast("Choose a project folder first", "warn");
        return void setGithubPage(undefined);
    }
    const was = at();
    let stored = false;
    try {
        stored = sessionStorage.getItem(GITHUB_KEY) !== null;
        sessionStorage.setItem(GITHUB_KEY, JSON.stringify(next));
    } catch { /* private mode: not kept over a reload */ }
    // (With no place and one kept, the page is coming back after a reload: where it was asked from is gone.)
    if (next.ask && !was?.ask) {
        askedFrom = was ?? (stored ? undefined : "out");
        setKept(was && (was.number !== undefined || was.create) && was.cwd === next.cwd && was.sessionId === next.sessionId && was.repo === next.repo ? was : undefined);
    }
    lastKind = next.kind;
    setAt(next);
}

/** The page closed: the next request starts from what's in front then. */
export function left() {
    setAt(undefined);
    try {
        sessionStorage.removeItem(GITHUB_KEY);
    } catch { /* private mode */ }
}

/** The page moves on, in the same folder: to a list, to one of its rows, to a tab. */
export function go(to: Partial<Pick<GithubPlace, "kind" | "number" | "tab" | "create" | "repo" | "ask">>) {
    const was = at();
    if (!was) return;
    const kind = to.kind ?? was.kind;
    const number = "number" in to ? to.number : to.kind && to.kind !== was.kind ? undefined : to.create || to.ask ? undefined : was.number;
    setGithubPage({
        cwd: was.cwd,
        sessionId: was.sessionId,
        home: was.home,
        kind,
        number,
        tab: to.tab ?? (number === was.number ? was.tab : undefined),
        create: to.create,
        ask: to.ask,
        repo: "repo" in to ? to.repo : was.repo,
    });
}

/**
 * Esc: from a pull request or an issue (or New issue) to its list; from the list, out of the page; from Open pull
 * request…, back to where it was asked for.
 */
export function back() {
    const p = at();
    if (!p) return;
    if (p.ask && askedFrom) setGithubPage(askedFrom === "out" ? undefined : askedFrom);
    else if (p.number !== undefined || p.create || p.ask) go({ number: undefined });
    else setGithubPage(undefined);
}

export const close = () => setGithubPage(undefined);

/** `#n` in a comment or a description: opened here, as whichever it is. */
export function openNumber(n: number, as?: Kind) {
    if (as) return go({ kind: as, number: n });
    const repo = gh.repo;
    void resolveNumber(n).then((kind) => {
        if (kind && gh.repo === repo && githubPage()) go({ kind, number: n });
    }, reportError);
}
