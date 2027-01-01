// The compact meter and the terminal sentence use local dates and the same countdown.
import { clock, sameDay, untilText } from "../util/time";
export { clock, clockTime, sameDay, untilText } from "../util/time";

/**
 * A time beside its verb ("resets", "reset", "as of"): today's as a time, another day less than a week either side
 * by weekday, else by date; `exact` adds the time, and how long until it when it's ahead. A weekday names
 * one day only within that span, so a past time never reads as the next one. One under half a day ahead is a
 * time too, past midnight or not: "1:33 AM" says when a 5-hour window resets, "Tue" doesn't.
 */
export function resetLabel(ms: number, now: number, exact = false): string {
    const d = new Date(ms);
    const day = sameDay(ms, now) ? "" : Math.abs(ms - now) < 6.5 * 86_400_000 ? d.toLocaleDateString(undefined, { weekday: "short" }) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    if (!exact) return day && !(ms > now && ms - now < SOON_MS) ? day : clock(d);
    return `${day ? `${day} ` : ""}${clock(d)}${ms > now ? `, in ${untilText(ms, now)}` : ""}`;
}

/** A clock time this near ahead can only be its next one. */
const SOON_MS = 12 * 3_600_000;

/** A reset as a row has room for it: "Wed 5:32 PM", without how long until then ("Wed 5:32 PM, in 1d 17h"). */
export function resetsBrief(resets: string): string {
    return resets.replace(/, in .*$/, "");
}
