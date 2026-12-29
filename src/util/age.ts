// Age of an event. A clock measuring work in progress uses duration.ts instead.
const day = 86_400;
const seconds = (at: number, now: number) => Math.max(0, Math.round((now - at) / 1000));

function nearest(s: number): string {
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < day) return `${Math.round(s / 3600)}h`;
    return `${Math.round(s / day)}d`;
}

/** Past a week the list shows a calendar date in the viewer's locale. */
export function recentAge(at: number, now: number): string | undefined {
    const s = seconds(at, now);
    return s < 45 ? "now" : s < 7 * day ? nearest(s) : undefined;
}

/** Narrow places such as the sidebar always use intervals, even for old sessions. */
export function since(at: number, now = Date.now()): string {
    const s = seconds(at, now);
    if (s < day) return s < 45 ? "now" : nearest(s);
    const d = Math.floor(s / day);
    if (d < 7) return `${d}d`;
    if (d < 35) return `${Math.floor(d / 7)}w`;
    if (d < 365) return `${Math.floor(d / 30)}mo`;
    return `${Math.floor(d / 365)}y`;
}

export function ageWords(label: string, just = "just now"): string {
    return label === "now" ? just : `${label} ago`;
}

/** Session reports use the nearest day throughout. The terminal also shows seconds. */
export function reportedAge(at: number, now: number, precision: "seconds" | "minutes"): string {
    const s = seconds(at, now);
    return ageWords(s >= 60 ? nearest(s) : precision === "seconds" ? `${s}s` : "now");
}
