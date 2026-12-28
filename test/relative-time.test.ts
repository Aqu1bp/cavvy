import { expect, test } from "bun:test";
import { ago, agoText, since } from "../gui/src/lib/format";
import { reportedAge } from "../src/util/age";
import { updateView } from "../gui/src/lib/app-update";

const now = new Date(2026, 9, 24, 12).getTime();
const day = 86_400_000;

test("the last update check says how long ago, or gives the date on its own", () => {
    const base = { available: false, changes: [], behind: 0, checking: false, installed: "abc1234", latest: "def5678" };
    for (const days of [0, 3, 7, 90, 400]) {
        const at = now - days * day;
        const when = days === 0 ? "just now" : days < 7 ? "3d ago" : ago(at, now);
        expect(updateView({ ...base, checkedAt: at }, 0, now)?.detail).toBe(`Built from main abc1234 · checked ${when}`);
    }
});

test("recent and narrow places agree through a day and keep their different day and date rules", () => {
    for (const [ms, expected] of [
        [-20_000, "now"], [0, "now"], [44_499, "now"], [44_500, "1m"], [89_500, "2m"],
        [3_599_499, "60m"], [3_599_500, "1h"], [day - 1, "1d"],
    ] as const) {
        expect(ago(now - ms, now)).toBe(expected);
        expect(since(now - ms, now)).toBe(expected);
    }
    expect(ago(now - 1.8 * day, now)).toBe("2d");
    expect(since(now - 1.8 * day, now)).toBe("1d");
    expect(ago(now - (7 * day - 501), now)).toBe("7d");
    for (const days of [7, 400]) {
        const at = now - day * days;
        const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: days > 365 ? "numeric" : undefined }).format(at);
        expect(ago(at, now)).toBe(date);
        expect(agoText(at, now)).toBe(date);
    }
    for (const [days, label] of [[7, "1w"], [34, "4w"], [35, "1mo"], [364, "12mo"], [365, "1y"]] as const) {
        expect(since(now - day * days, now)).toBe(label);
    }
});

test("terminal and model reports agree past the first minute and use days for old sessions", () => {
    for (const [ms, short] of [[-1, 0], [0, 0], [1_500, 2], [59_499, 59]] as const) {
        expect(reportedAge(now - ms, now, "seconds")).toBe(`${short}s ago`);
        expect(reportedAge(now - ms, now, "minutes")).toBe("just now");
    }
    for (const [ms, label] of [[59_500, "1m"], [3_599_500, "1h"], [1.8 * day, "2d"], [400 * day, "400d"]] as const) {
        for (const format of ["seconds", "minutes"] as const) expect(reportedAge(now - ms, now, format)).toBe(`${label} ago`);
    }
});
