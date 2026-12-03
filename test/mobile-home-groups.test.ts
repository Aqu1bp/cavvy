// The phone's session list groups, as the desktop's sidebar: snoozed ones out of the days until they wake, settled at the end.

import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../src/server/protocol";
import { homeGroups } from "../mobile/src/home/groups";

const now = new Date(2026, 11, 3, 15, 0).getTime();
type R = Pick<SessionSummary, "id" | "status" | "pinned" | "updatedAt" | "settled" | "snoozedUntil">;
const row = (id: string, o: Partial<R> = {}): R => ({ id, status: "idle", pinned: false, updatedAt: now - 60_000, ...o });
const shape = (list: R[]) => homeGroups(list, now).map((g) => [g.label, g.rows.map((r) => r.id)]);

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
});
