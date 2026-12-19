// Where the session works, as the title bar, the side panel and the diff reader name it (lib/worktree-work has the
// reader's choice of worktree).

import type { WorkingIn } from "@shared/protocol";

/**
 * Where the header, the side panel and the diff reader put the session: the worktree its latest changes are in
 * (SessionState.workedIn), else the one the agent works in; what's counted there: workView.
 */
export const whereWorks = (s: { workingIn?: WorkingIn; workedIn?: WorkingIn }) => s.workedIn ?? s.workingIn;
/**
 * The view counted there: what the session changed there, which is nothing until it changes something (a worktree the
 * agent moved into: not that branch's earlier work, nor what a pull brings in). The worktree's branch only where the
 * session made that worktree on a branch of its own and no turn recorded its work there (WorkingIn.owned).
 */
export const workView = (s: { workedIn?: WorkingIn }): "session" | "branch" => (s.workedIn?.owned ? "branch" : "session");

/** The branch of the worktree the agent works in (SessionState.workingIn), as the header names it. */
export const workingBranch = (w: WorkingIn) => w.branch || (w.head ? `Detached · ${w.head.slice(0, 7)}` : "Worktree");
