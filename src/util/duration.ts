/** The same units for a timer counting whole seconds and for a rounded report. */
function seconds(s: number): string {
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The live terminal clock shows only completed seconds. */
export function elapsed(ms: number): string {
    return seconds(Math.floor(ms / 1000));
}

/** Task reports use the nearest second even for short tasks. */
export function taskDuration(ms: number): string {
    return seconds(Math.round(ms / 1000));
}

export function duration(ms: number): string {
    return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : taskDuration(ms);
}

/** Turn-level copy uses seconds even for very brief work. */
export function turnDuration(ms: number): string {
    return ms < 1000 ? "0s" : taskDuration(ms);
}
