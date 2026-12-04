// What the commit and publish dialogs say: why a session can't publish, what committing warns of, and what a new
// branch is named from. Plain functions of the session and Git's answer, so any front end says the same.

import type { GitChangesInfo, SessionState, Turn } from "@shared/protocol";

/** The same reason, said of publishing: a push runs what Git's transports are set to run, not the repository's hooks. */
export const publishBlocked = (commitReason: string | undefined) => commitReason?.replace(/committing/g, "publishing").replace("Git runs the repository's hooks", "Git transports can run configured programs");

/** The repository's default branch: the remote's, else main or master when that's the branch checked out. */
export const defaultBranch = (info: Pick<GitChangesInfo, "defaultBase" | "head"> | undefined) =>
    info?.defaultBase?.replace(/^origin\//, "") ?? (["main", "master"].includes(info?.head?.branch ?? "") ? info?.head?.branch : undefined);

/** What the commit dialog warns of, offering to commit to a new branch instead: no branch checked out, or the default one. */
export const commitWarning = (info: Pick<GitChangesInfo, "defaultBase" | "head"> | undefined) =>
    !info?.head?.branch
        ? "This commit won't be on a branch."
        : info!.head!.branch === defaultBranch(info)
          ? "This is the default branch."
          : undefined;

/** What a new branch is named from: the message's subject, else what the session is about (its title, else its first prompt). */
export const branchNameSource = (message: string, session: { state: Pick<SessionState, "title">; turns: readonly Pick<Turn, "prompt">[] } | undefined) =>
    message.split("\n")[0]!.trim() || session?.state.title || session?.turns.find((t) => t.prompt)?.prompt?.text || "";
