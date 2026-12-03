// How VoiceOver reads a session row's state (mobile/src/sessions/said.ts): one that stopped, unseen, isn't "Done".

import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../src/server/protocol";
import { meta, said } from "../mobile/src/sessions/said";

const now = 1_800_000_000_000;
const row = (o: Partial<SessionSummary>) => ({ id: "a", status: "idle", messages: 2, updatedAt: now - 120_000, ...o }) as SessionSummary;

describe("a session row's spoken state", () => {
    test("unread: how it ended", () => {
        expect(said(row({}), true, now)).toBe("Done");
        expect(said(row({ stopped: true }), true, now)).toBe("Stopped");
    });
    test("read: when it last moved", () => {
        expect(said(row({ stopped: true }), false, now)).toBe(said(row({}), false, now));
        expect(said(row({ stopped: true }), false, now)).not.toBe("Stopped");
    });
    test("at work or waiting: what it's doing", () => {
        expect(said(row({ status: "waiting", waitingKind: "permission" }), false, now)).toBe("Needs approval");
    });
});

describe("a snoozed or woken session's row", () => {
    test("woke and not opened since: Woke, as the desktop's row says", () => {
        expect(said(row({ woke: true }), false, now)).toBe("Woke");
        // Unread says how it ended first; waiting says what it needs.
        expect(said(row({ woke: true }), true, now)).toBe("Done");
        expect(said(row({ woke: true, status: "waiting", waitingKind: "question" }), false, now)).toBe("Has a question");
    });
    test("snoozed: when it wakes", () => {
        const at = now + 3_600_000;
        expect(said(row({ snoozedUntil: at }), false, now)).toStartWith("Wakes ");
        expect(meta(row({ snoozedUntil: at }), false, now)).not.toStartWith("Wakes");
    });
});
