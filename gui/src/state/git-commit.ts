// The changes reader and commit form, both loaded on demand.
import { gitUnavailable } from "@shared/git-availability";
import type { GitCommitHead } from "@shared/protocol";
import { canCommit, commitKey, type CommitRequest } from "../lib/commit-form";
import { app, handleFor, reportError, rpc, toast } from "./app";
import { refreshGitChanges } from "./changes";
import { setCommitRequest } from "./ui";

/** Only the commit dialog's explicit Commit click calls this. Errors stay in the dialog. */
/** `pathTokens`: files whose names were shown redacted (GitFileDiff.pathToken), beside `paths`. */
/** `newBranch`: commit on a new branch made where HEAD is, and switch to it. */
async function gitCommit(id: string, paths: string[], message: string, expectedHead?: GitCommitHead, pathTokens: string[] = [], newBranch?: string) {
    try {
        const result = await rpc.call("session.gitCommit", { id, paths, message, expectedHead, newBranch, ...(pathTokens.length ? { pathTokens } : {}) });
        toast(`Committed ${result.hash.slice(0, 7)}${newBranch ? ` to ${result.branch}` : ""}`, "success");
        return result;
    } finally {
        // Failed hooks can still edit working files; a post-publication error
        // also needs a fresh view even though the dialog stays open.
        refreshGitChanges();
    }
}

function gitCommitMessage(id: string, paths: string[], pathTokens: string[] = []) {
    return rpc.call("session.gitCommitMessage", { id, paths, ...(pathTokens.length ? { pathTokens } : {}) });
}

export const commitActions = {
    // The form only shows file names and counts. Leave the diff with the server.
    read: (id: string) => rpc.call("session.gitChanges", { id, scope: "uncommitted", summary: true }),
    blocked: (id: string) => gitUnavailable(handleFor(id)?.view),
    topic(id: string) {
        const h = handleFor(id);
        return h?.view.state.title || h?.view.turns.find((t) => t.prompt)?.prompt?.text || "";
    },
    generate: gitCommitMessage,
    suggest: (id: string, text: string) => rpc.call("session.gitBranchName", { id, text }),
    commit: gitCommit,
    reportError,
};

/** From Uncommitted, limit the form to the files shown. This session includes
 * already committed work, so ask for what's left once, on the click. */
let pending: CommitRequest | undefined;
export async function askToCommit(id: string, shown?: Parameters<typeof commitKey>[0][]) {
    if (id !== app.activeId || commitActions.blocked(id)) return;
    if (shown) {
        pending = undefined;
        setCommitRequest({ id, paths: shown.filter(canCommit).map(commitKey) });
        return;
    }
    if (pending?.id === id) return;
    const req: CommitRequest = { id };
    pending = req;
    try {
        req.snapshot = await commitActions.read(id);
    } catch (e) {
        req.error = e instanceof Error ? e.message : String(e);
    }
    if (pending !== req) return;
    pending = undefined;
    if (id !== app.activeId || commitActions.blocked(id)) return;
    if (req.snapshot?.repo && !req.snapshot.files.some(canCommit)) return void toast("Nothing to commit");
    setCommitRequest(req);
}
