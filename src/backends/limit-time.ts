// The compact meter and the terminal sentence use local dates and the same countdown.
export function clock(ms: number | Date): string {
    return (typeof ms === "number" ? new Date(ms) : ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function sameDay(a: number, b: number): boolean {
    return new Date(a).toDateString() === new Date(b).toDateString();
}

/** "2h 5m", "3d 4h", "12m". */
export function untilText(ms: number, now = Date.now()): string {
    const mins = Math.max(1, Math.round((ms - now) / 60_000));
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    if (h < 24) return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
    const d = Math.floor(h / 24);
    return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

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

/** "4:40 PM" today, else "Mon 20 Oct, 9:00 AM" (local time). */
export function clockTime(ms: number, now = Date.now()): string {
    const d = new Date(ms);
    const time = clock(d);
    if (d.toDateString() === new Date(now).toDateString()) return time;
    return `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

/** A reset as a row has room for it: "Wed 5:32 PM", without how long until then ("Wed 5:32 PM, in 1d 17h"). */
export function resetsBrief(resets: string): string {
    return resets.replace(/, in .*$/, "");
}
