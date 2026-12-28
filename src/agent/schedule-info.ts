/** A schedule as a list shows it (src/agent/schedule.ts keeps the jobs). */
export interface ScheduleInfo {
    id: string;
    kind: "loop" | "cron" | "resume";
    prompt: string;
    /** "every 10m", "weekdays at 9:00 AM", "once, Tue 21 Oct, 2:30 PM". */
    when: string;
    recurring: boolean;
    durable: boolean;
    paused: boolean;
    nextAt?: number;
    expiresAt?: number;
    lastRunAt?: number;
    runs: number;
    /** Came due while the session was busy: runs as soon as it isn't. */
    due: boolean;
}

export type ScheduleAction = "pause" | "resume" | "run" | "delete";

type Timing = Partial<Pick<ScheduleInfo, "paused" | "due" | "nextAt">>;

/** Run now can queue a single turn even while the usual schedule is paused. */
export function schedulePhase(s: Timing) {
    return s.due ? "due" : s.paused ? "paused" : s.nextAt !== undefined ? "next" : "none";
}

/** A continuation after a usage limit is cancellable. Running it early would
 * hit the same limit again. A manual run already queued keeps its place. */
export function scheduleControls(s: Timing & Pick<ScheduleInfo, "kind">) {
    const automatic = s.kind === "resume";
    return {
        toggle: automatic ? undefined : s.paused ? "resume" : "pause",
        canRun: !automatic && !s.due,
        remove: automatic ? "Don't continue" : "Delete",
    } as const;
}
