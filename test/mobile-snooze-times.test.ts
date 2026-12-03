// The phone's Custom… snooze (mobile/src/sessions/snooze-times.ts): days and quarter hours, local time.

import { describe, expect, test } from "bun:test";
import { CUSTOM_DAYS, customAt, customDays, dayStart, pickedOf } from "../mobile/src/sessions/snooze-times";

const now = new Date(2026, 11, 3, 15, 7).getTime(); // a Thursday
const wd = (at: number) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(at).getDay()]!;

describe("the phone's custom snooze", () => {
    test("today, tomorrow, then days by name and date", () => {
        const days = customDays(now, wd);
        expect(days.length).toBe(CUSTOM_DAYS);
        expect(days.slice(0, 3).map((d) => d.label)).toEqual(["Today", "Tomorrow", "Sat 5"]);
        expect(days[1]!.start).toBe(new Date(2026, 11, 4).getTime());
    });
    test("a day and a time make the moment, and back", () => {
        const at = customAt(dayStart(now, 2), 9, 30);
        expect(new Date(at).toString()).toBe(new Date(2026, 11, 5, 9, 30).toString());
        expect(pickedOf(at, now)).toEqual({ day: 2, hour: 9, minute: 30 });
        expect(pickedOf(new Date(2026, 11, 3, 18, 8).getTime(), now)).toEqual({ day: 0, hour: 18, minute: 15 });
    });
});
