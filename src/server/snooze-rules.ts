// The date is picked on the user's clock. The machine keeping the timer
// can be in another time zone and its clock may be a little ahead.
import type { SessionStatus } from "./protocol";

const DAY = 86_400_000;
const PICKER_LIMIT = 365 * DAY;
export const MAX_SNOOZE_MS = PICKER_LIMIT + DAY;

export function snoozeBlocked(status: SessionStatus | undefined, archived?: boolean): string | undefined {
    if (archived) return "Restore this archived session before snoozing it.";
    if (status === "waiting") return "This session is waiting for you. Answer it first.";
    return undefined;
}

export function isSnoozeTime(at: unknown): at is number {
    return typeof at === "number" && Number.isFinite(at);
}

/** Only null means Wake now. The destination checks the time against its own clock. */
export function snoozeRequestProblem(until: unknown): string | undefined {
    return until === null || isSnoozeTime(until) ? undefined : "Choose a date and time.";
}

export function snoozeTimeProblem(at: unknown, now: number, clock: "picker" | "server" = "picker"): string | undefined {
    if (!isSnoozeTime(at)) return "Choose a date and time.";
    if (clock === "picker" ? at <= now : at < now - 60_000) return "Choose a time in the future.";
    if (at > now + (clock === "picker" ? PICKER_LIMIT : MAX_SNOOZE_MS)) return "Choose a time within a year.";
    return undefined;
}

/** The receiving machine checks a proposed snooze. Only an explicit null can wake a session. */
export function checkSnoozeUntil(until: unknown, now: number): number | undefined {
    return typeof until === "number" && !snoozeTimeProblem(until, now, "server") ? Math.max(until, now) : undefined;
}
