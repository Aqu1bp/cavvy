// The phone's session list groups, as the desktop's sidebar: snoozed ones out of the days until they wake, settled at the end.

import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../src/server/protocol";
import { homeGroups, homeOrder } from "../mobile/src/home/groups";

const now = new Date(2026, 11, 3, 15, 0).getTime();
type R = Pick<SessionSummary, "id" | "status" | "pinned" | "updatedAt" | "settled" | "snoozedUntil">;
const row = (id: string, o: Partial<R> = {}): R => ({ id, status: "idle", pinned: false, updatedAt: now - 60_000, ...o });
const shape = (list: R[]) => homeGroups(homeOrder(list as SessionSummary[]), now).map((g) => [g.label, g.rows.map((r) => r.id)]);

describe("the phone's session groups", () => {
    test("snoozed sessions leave the days, the next to wake first; settled ones go last", () => {
        expect(
            shape([row("a"), row("late", { snoozedUntil: now + 7_200_000 }), row("soon", { snoozedUntil: now + 600_000 }), row("done", { settled: true }), row("b", { updatedAt: now - 30 * 3_600_000 })]),
        ).toEqual([
            ["Today", ["a"]],
            ["Yesterday", ["b"]],
            ["Snoozed", ["soon", "late"]],
            ["Settled", ["done"]],
        ]);
    });

    test("one waiting on you leads, snoozed or settled", () => {
        expect(shape([row("w", { status: "waiting", snoozedUntil: now + 600_000, settled: true }), row("a")])).toEqual([
            ["Needs you", ["w"]],
            ["Today", ["a"]],
        ]);
    });

    test("snoozed and settled shows under Snoozed only", () => {
        expect(shape([row("x", { settled: true, snoozedUntil: now + 600_000 })])).toEqual([["Snoozed", ["x"]]]);
    });

    test("as the desktop orders them: pinned ones lead what waits on you and what's settled, what's working leads its day", () => {
        expect(
            shape([
                row("w", { status: "waiting", updatedAt: now - 1000 }),
                row("wp", { status: "waiting", pinned: true, updatedAt: now - 9000 }),
                row("new", { updatedAt: now - 1000 }),
                row("run", { status: "running", updatedAt: now - 3_000_000 }),
                row("s", { settled: true, updatedAt: now - 1000 }),
                row("sp", { settled: true, pinned: true, updatedAt: now - 9000 }),
                row("p", { pinned: true, updatedAt: now - 30 * 3_600_000 }),
            ]),
        ).toEqual([
            ["Needs you", ["wp", "w"]],
            ["Pinned", ["p"]],
            ["Today", ["run", "new"]],
            ["Settled", ["sp", "s"]],
        ]);
    });
});
