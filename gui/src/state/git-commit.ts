// What the commit dialog does, loaded with it: none of it is needed when the window starts.
import type { GitCommitHead } from "@shared/protocol";
import { rpc } from "./app";
import { toast } from "./toasts";
import { refreshGitChanges } from "./changes";

/** Only the commit dialog's explicit Commit click calls this. Errors stay in the dialog. */
/** `pathTokens`: files whose names were shown redacted (GitFileDiff.pathToken), beside `paths`. */
/** `newBranch`: commit on a new branch made where HEAD is, and switch to it. */
export async function gitCommit(id: string, paths: string[], message: string, expectedHead?: GitCommitHead, pathTokens: string[] = [], newBranch?: string) {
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

export function gitCommitMessage(id: string, paths: string[], pathTokens: string[] = []) {
    return rpc.call("session.gitCommitMessage", { id, paths, ...(pathTokens.length ? { pathTokens } : {}) });
}
