// When a session can commit its changes: a plain function of the session, so any front end says the same. What the
// commit and publish dialogs say is in commit-dialog.ts (kept apart: this is loaded at startup, the dialogs aren't).

import type { SessionState } from "@shared/protocol";
import { busyNotIdle } from "./session-status";

/** What of a session says whether it can commit: its state and its sub-agents. */
export interface CommitSession {
    state: Pick<SessionState, "busy" | "activity" | "queued" | "interactions" | "shells" | "trusted">;
    agents: readonly { replayed?: boolean; status: string }[];
}

/** Why the session can't commit now (visible work that can still edit the folder; the server also enforces idle), or undefined when it can. */
export function commitBlocked(session: CommitSession | undefined): string | undefined {
    if (!session) return "This session is no longer open.";
    const state = session.state;
    if (busyNotIdle(state) || state.queued.length || state.interactions.length || state.shells.some((s) => s.running && !s.monitor) || session.agents.some((a) => !a.replayed && (a.status === "running" || a.status === "waiting"))) return "Wait for the session's responses, questions, shells, and tasks to finish before committing.";
    if (!state.trusted) return "Trust this folder before committing: Git runs the repository's hooks.";
}
