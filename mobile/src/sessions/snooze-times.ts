// Custom… in the snooze sheet (app/snooze.tsx): a day and a time picked by touch, as the desktop's Custom… dialog takes a
// date and time (gui/src/components/RowExtras.tsx). Times are the phone's own, as the desktop's are the window's; the
// machine is sent the moment.

/** The days offered: today and the next two weeks. */
export const CUSTOM_DAYS = 15;
/** The minutes past the hour offered. */
export const CUSTOM_MINUTES = [0, 15, 30, 45] as const;

/** Midnight of the day `days` after `now`'s. */
export function dayStart(now: number, days = 0): number {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

/** The days to pick from: "Today", "Tomorrow", then "Fri 5". */
export function customDays(now: number, weekday: (at: number) => string): { label: string; start: number }[] {
    return Array.from({ length: CUSTOM_DAYS }, (_, i) => {
        const start = dayStart(now, i);
        const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : `${weekday(start)} ${new Date(start).getDate()}`;
        return { label, start };
    });
}

/** The moment on `start`'s day at `hour`:`minute`, local time. */
export function customAt(start: number, hour: number, minute: number): number {
    const d = new Date(start);
    d.setHours(hour, minute, 0, 0);
    return d.getTime();
}

/** A moment as the picker shows it: its day (the one of `customDays` it's on), hour and quarter. */
export function pickedOf(at: number, now: number): { day: number; hour: number; minute: number } {
    const d = new Date(at);
    const day = Math.round((dayStart(at) - dayStart(now)) / 86_400_000);
    const minute = CUSTOM_MINUTES.reduce((best, m) => (Math.abs(m - d.getMinutes()) < Math.abs(best - d.getMinutes()) ? m : best), 0 as number);
    return { day: Math.max(0, Math.min(CUSTOM_DAYS - 1, day)), hour: d.getHours(), minute };
}
