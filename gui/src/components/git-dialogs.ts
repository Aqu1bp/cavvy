/** The chunk with the branch chip and dialogs; `open`: one of its dialogs, for the session in front or Home. */
export const gitModule = () => import("./GitBranches");
export const openGit = (open: "openBranches" | "openPullRequests") => void gitModule().then((m) => m[open]());
