// The phone's unread dot: a session that was working and comes back stopped (its machine restarted) counts as unread,
// by the desktop's rule (gui/src/lib/session-status.ts stoppedUnread).

import { describe, expect, mock, test } from "bun:test";
import type { SessionSummary } from "../src/server/protocol";

mock.module("expo-sqlite/kv-store", () => ({ Storage: { getItemSync: () => null, setItemSync: () => undefined, removeItemSync: () => undefined } }));
mock.module("expo-secure-store", () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }));
const { isUnread, markSeen, noteStopped, seen } = await import("../mobile/src/state/seen");

const at = 1_800_000_000_000;
const s = (id: string, o: Partial<SessionSummary> = {}) => ({ id, status: "idle", updatedAt: at, ...o }) as SessionSummary;

describe("the phone's unread after a restart", () => {
    test("working before, stopped now, nothing written since it was seen: unread", () => {
        markSeen("m|a", at);
        const now = s("a", { stopped: true });
        expect(isUnread("m|a", now)).toBe(false);
        noteStopped([s("a", { status: "running" })], [now], (id) => `m|${id}`);
        expect(isUnread("m|a", now)).toBe(true);
    });

    test("stopped while you weren't told it worked, or never working: as it was", () => {
        markSeen("m|b", at);
        noteStopped([s("b")], [s("b", { stopped: true })], (id) => `m|${id}`);
        expect(isUnread("m|b", s("b", { stopped: true }))).toBe(false);
        const before = seen.get()["m|b"];
        noteStopped([s("b", { status: "running" })], [s("b")], (id) => `m|${id}`);
        expect(seen.get()["m|b"]).toBe(before);
    });

    test("one the phone hadn't heard of yet doesn't light up", () => {
        noteStopped([], [s("c", { stopped: true })], (id) => `m|${id}`);
        expect(seen.get()["m|c"]).toBeUndefined();
    });
});
