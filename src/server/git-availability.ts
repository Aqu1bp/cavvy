// Both apps decide whether to offer Git actions from the last session update.
// The server checks its live queues and processes again before acting.
import type { BackgroundTaskInfo, SessionState } from "./protocol";
import { agentLive, type SessionView } from "./timeline";

export type GitAction = "committing" | "publishing";

export const gitTrust = (action: GitAction) => action === "committing"
    ? "Trust this folder before committing. Git commits run the repository's hooks."
    : "Trust this folder before publishing. Git transports can run configured programs.";

export const gitBusy = (action: GitAction) => `This session is still working. Wait for its responses, questions, shells, and tasks to finish before ${action}.`;

/** Closing a session would stop monitors. Git can leave them running. */
export function hasRunningShell(shells: Iterable<Pick<SessionState["shells"][number], "exitCode" | "monitor">>, monitors: boolean): boolean {
    for (const s of shells) if (s.exitCode === null && (monitors || !s.monitor)) return true;
    return false;
}

export function hasRunningTask(tasks: readonly BackgroundTaskInfo[] | undefined, monitors: boolean): boolean {
    return !!tasks?.some((t) => t.status === "running" && (monitors || t.kind !== "monitor"));
}

export function gitUnavailable(view: SessionView | undefined, action: GitAction = "committing"): string | undefined {
    if (!view) return "This session is no longer open.";
    const { state: s, agents } = view;
    if (!s.trusted) return gitTrust(action);
    // Only a message the server will run on its own counts. Older servers
    // had no held messages and didn't send modes.
    if ((s.busy && !s.activity?.idle) || s.interactions.length || s.queued.some((_, i) => s.queuedModes?.[i] !== "held")
        || hasRunningShell(s.shells, false) || hasRunningTask(s.backgroundTasks, false) || agents.some(agentLive)) return gitBusy(action);
}
