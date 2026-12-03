// Where the GitHub page is: moving between its lists, a pull request and its tabs, an issue, and out of it.

import { githubPage, setGithubPage, type GithubPlace } from "../../state/ui";
import { reportError } from "../../state/app";
import { gh, resolveNumber, type Kind } from "../../state/github";

export type PrTab = NonNullable<GithubPlace["tab"]>;

/** The page moves on, in the same folder: to a list, to one of its rows, to a tab. */
export function go(to: Partial<Pick<GithubPlace, "kind" | "number" | "tab" | "create" | "repo" | "ask">>) {
    setGithubPage((was) => {
        if (!was) return was;
        const kind = to.kind ?? was.kind;
        const next: GithubPlace = { cwd: was.cwd, kind };
        if (was.sessionId) next.sessionId = was.sessionId;
        if (was.home) next.home = true;
        const repo = "repo" in to ? to.repo : was.repo;
        if (repo) next.repo = repo;
        const number = "number" in to ? to.number : to.kind && to.kind !== was.kind ? undefined : to.create || to.ask ? undefined : was.number;
        if (number !== undefined) next.number = number;
        if (kind === "pr" && number !== undefined) {
            const tab = to.tab ?? (number === was.number ? was.tab : undefined);
            if (tab && tab !== "conversation") next.tab = tab;
        }
        if (to.create) next.create = true;
        if (to.ask) next.ask = true;
        return next;
    });
}

/** Esc: from a pull request or an issue (or New issue) to its list; from the list, out of the page. */
export function back() {
    const at = githubPage();
    if (!at) return;
    if (at.number !== undefined || at.create || at.ask) go({ number: undefined });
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
