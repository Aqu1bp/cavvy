// The phone's Changes (mobile/src/git/changes.ts): This session's fallback to Uncommitted with a machine that refuses
// the scope. Its views and labels are the desktop's own (gui/src/lib/review-menu.ts, review-stack.ts).

import { describe, expect, test } from "bun:test";
import { listing, load, sessionShown } from "../mobile/src/git/changes";

describe("This session on the phone", () => {
    const session = (call: (method: string, params: any) => Promise<any>) => ({ key: "m|s1", id: "s1", machine: { call } }) as never;

    test("the machine's answer says whether it has something to show; whitespace is ignored as on the desktop", async () => {
        let sent: any;
        await load(session(async (_m, p) => ((sent = p), { repo: true, scope: "uncommitted", files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, sessionShown: true })), { scope: "uncommitted" });
        expect(sessionShown.get()["m|s1"]).toBe(true);
        expect(sent.ignoreWhitespace).toBe(true);
        expect(sent.summary).toBeUndefined();
    });

    test("an older machine refusing the scope: back to Uncommitted", async () => {
        await load(
            session(async () => {
                throw Object.assign(new Error("unknown changes scope: session"), { code: "invalid" });
            }),
            { scope: "session" },
        );
        expect(sessionShown.get()["m|s1"]).toBeUndefined();
        expect(listing("m|s1", { scope: "session" }).get().error).toContain("unknown changes scope");
    });

    test("the menu's count asks for the summary only, kept apart from the list", async () => {
        let sent: any;
        await load(session(async (_m, p) => ((sent = p), { repo: true, scope: "session", files: [], added: 3, removed: 1, tracked: true, bases: [], more: 0 })), { scope: "session", summary: true });
        expect(sent.summary).toBe(true);
        expect(listing("m|s1", { scope: "session", summary: true }).get().answer?.added).toBe(3);
        expect(listing("m|s1", { scope: "session" }).get().answer).toBeUndefined();
    });
});
