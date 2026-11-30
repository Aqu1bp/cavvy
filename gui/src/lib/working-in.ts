// Where the session works, as the title bar, the side panel and the diff reader name it (lib/worktree-work has the
// reader's choice of worktree).

import type { WorkingIn } from "@shared/protocol";

/**
 * Where the header, the side panel and the diff reader put the session: the worktree its latest changes are in
 * (SessionState.workedIn), else the one the agent works in; what's counted there: workView.
 */
export const whereWorks = (s: { workingIn?: WorkingIn; workedIn?: WorkingIn }) => s.workedIn ?? s.workingIn;
/**
 * The view counted there: the worktree's branch, where the session made that worktree (its branch is its work) or
 * nothing of it is recorded there; else what the session changed there (workedIn).
 */
export const workView = (s: { workedIn?: WorkingIn }): "session" | "branch" => (s.workedIn && !s.workedIn.owned ? "session" : "branch");

/** The branch of the worktree the agent works in (SessionState.workingIn), as the header names it. */
export const workingBranch = (w: WorkingIn) => w.branch || (w.head ? `Detached · ${w.head.slice(0, 7)}` : "Worktree");
