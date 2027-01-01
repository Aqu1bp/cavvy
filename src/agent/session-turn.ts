// How a turn starts in either an open terminal or a session running on the server.
import type { BackendWake } from "../backends/types";
import { removedAccountNote } from "../providers/accounts";
import { getProvider } from "../providers/registry";
import type { GoalController } from "./goal";
import type { IdleCompactTimer } from "./idle-compact";
import type { SessionSchedules } from "./schedule-host";
import type { Wake, WakeQueue } from "./wakes";

export interface SessionTurn {
    display?: string;
    kind?: "prompt" | "command" | "wake";
    mentionsIn?: string;
    wakes?: Wake[];
    /** A new /goal is a user's command. Later turns belong to the goal. */
    goal?: "set" | "continue";
    /** A turn the agent CLI already started. Take its events without sending a prompt. */
    adopt?: BackendWake;
}

interface Host {
    goal?: GoalController;
    idleCompact: IdleCompactTimer;
    schedules: SessionSchedules;
    toolState: { wakes?: WakeQueue };
}

type Account = { provider: string; id: string };
type Source = "user" | "set" | "goal" | "wake" | "schedule" | "resume";

function source(opts: SessionTurn, scheduled: boolean | "resume"): Source {
    if (opts.kind === "wake" || opts.adopt || opts.wakes) return "wake";
    if (opts.goal === "continue") return "goal";
    if (scheduled) return scheduled === "resume" ? "resume" : "schedule";
    return opts.goal === "set" ? "set" : "user";
}

/** A removed account holds the original draft, including a command's attachments.
 * Watch events go back in their queue. Internal prompts never become drafts. */
export function prepareTurn(host: Host, opts: SessionTurn, scheduled: boolean | "resume", account: {
    missing(): Account | undefined;
    hold(gone: Account): void;
    warn(message: string): void;
}): Source | undefined {
    const who = source(opts, scheduled);
    const gone = opts.adopt ? undefined : account.missing();
    if (!gone) return who;
    if (opts.wakes) host.toolState.wakes?.requeue(opts.wakes);
    else if (who === "user" || who === "set") account.hold(gone);
    else account.warn(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id, false));
}

/** Only after admission. A scheduled retry can pick up a paused goal.
 * Only a person can cancel a pending retry or release reports held by Stop. */
export function turnStarted(host: Host, who: Source) {
    host.idleCompact.disarm();
    if (who === "user" || who === "resume") host.goal?.userTurn();
    else if (who === "wake") host.goal?.reportTurn();
    if (who === "user" || who === "set") {
        host.schedules.userSent();
        host.toolState.wakes?.resume();
    }
}
