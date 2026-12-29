import { createSignal } from "solid-js";
import type { GitBranchList, GitPrWorktree } from "@shared/protocol";
import { createBranchSearch } from "../lib/branches";
import { machine } from "../lib/platform";
import { RpcError } from "../lib/rpc";
import { app, createSession, homeAt, homeFolderOf, homeKey, homeOn, linkedMachine, machineFor, machineOf, requestTrust, rowOf, rpc, setApp, setHomeDirect, type HomeAt } from "./app";
import { newSession, openProject } from "./actions";
import { refreshGitChanges } from "./changes";
import { requestComposerFocus, setGitDialog } from "./ui";

/** Bumped after a fetch, pull, switch or new branch: every chip reads its counts again. */
const [gitRevision, setMoved] = createSignal(0);
export { gitRevision };
export const refreshBranchCounts = () => setMoved((n) => n + 1);
export const afterGit = () => {
    refreshBranchCounts();
    refreshGitChanges();
};

/**
 * The machine the dialog's folder is on, as it was when the dialog opened: the session's (another machine's, opened
 * here), else Home's. `link` takes its calls; a pull request's session is made there too.
 */
export function folderAt(sessionId: string | undefined): HomeAt & { link: typeof rpc } {
    const home = homeAt();
    const at = sessionId === undefined ? home : { ...home, there: linkedMachine(sessionId) };
    return { ...at, link: at.there?.link ?? rpc };
}

export function branchSearch(list: () => GitBranchList | undefined, id: string | undefined, at: HomeAt) {
    // On a server, the window's own Home is on that server. An explicit
    // empty machine name still means this computer.
    const on = id ? machineOf(id) : at.there?.on ?? machine;
    return createBranchSearch(list, () => app.sessions, on);
}

/** The user picked the checkout itself. Start the next chat right there. */
export async function newSessionIn(path: string, id?: string) {
    setGitDialog(undefined);
    if (id) newSession(path, machineFor(id));
    else await openProject(path, true);
    if (app.homeCwd === path && app.activeId === undefined) setHomeDirect(homeKey(path, homeOn()));
}

/** The project a dialog opened from session `id` is in, as its row is listed (projectOf); none: `cwd`, Home's. */
export const projectAt = (id: string | undefined, cwd: string) => id === undefined ? cwd : (rowOf(id)?.run?.cwd ?? homeFolderOf(id, cwd));
/** A new session in the pull request's worktree, listed under `project`. `text`: what its message box starts with (default: which pull request it is). */
export async function openPrSession(made: GitPrWorktree, at: HomeAt, project: string, text?: string): Promise<void> {
    try {
        const h = await createSession(made.path, at, undefined, project);
        setApp("activeId", h.id);
        h.addDraft({ text: text ?? `Pull request #${made.pr.number}: ${made.pr.title}\n${made.pr.url}\n\n` });
        requestComposerFocus();
    } catch (e) {
        // The worktree has project configuration of its own: trusted first, then the session.
        if (e instanceof RpcError && e.code === "needs_trust") return requestTrust(made.path, () => void openPrSession(made, at, project, text), undefined, undefined, at.there?.link ?? rpc, at.there?.on);
        throw e;
    }
}
