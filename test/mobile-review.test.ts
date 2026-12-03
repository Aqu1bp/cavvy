// The phone's Changes views (mobile/src/git/review.ts, changes.ts): the same choices as the desktop's reader
// (gui/src/lib/review-stack.ts, review-menu.ts), which the phone copies only because those import a type it can't
// typecheck; and This session's fallback to Uncommitted with a machine that refuses the scope.

import { describe, expect, test } from "bun:test";
import * as desk from "../gui/src/lib/review-menu";
import * as stack from "../gui/src/lib/review-stack";
import * as phone from "../mobile/src/git/review";
import { listing, load, sessionShown } from "../mobile/src/git/changes";

const turns = [
    { id: 1, prompt: "one", startedAt: 1, endedAt: 2 },
    { id: 2, prompt: "two", startedAt: 3 },
];
const worktreeTurns = [{ id: 7, prompt: "w", startedAt: 1, endedAt: 2, n: 4 }];

describe("the phone's Changes views match the desktop's", () => {
    test("viewMenu, for the cases the reader meets", () => {
        const cases: Parameters<typeof desk.viewMenu>[0][] = [
            { place: { scope: "session" }, repo: true, turns, busy: true, session: true },
            { place: { scope: "session" }, repo: true, turns, busy: false, session: false },
            { place: { scope: "session" }, repo: true, turns, busy: false },
            { place: { scope: "turn" }, turnId: 1, repo: true, turns, busy: false, session: true, base: "main" },
            { place: { scope: "branch", worktree: "/w" }, repo: true, turns: [...turns, ...worktreeTurns], busy: false, session: true },
            { place: { scope: "uncommitted" }, repo: false, busy: false },
        ];
        for (const c of cases) expect(phone.viewMenu(c)).toEqual(desk.viewMenu(c));
    });

    test("labels, the fallback, marks and pieces", () => {
        expect(phone.viewLabel("turn", 7, worktreeTurns)).toBe(desk.viewLabel("turn", 7, worktreeTurns));
        expect(phone.viewLabel("session")).toBe(desk.viewLabel("session"));
        for (const [s, shown] of [["session", undefined], ["session", true], ["branch", false]] as const) expect(phone.shownFor(s, shown)).toBe(stack.shownFor(s, shown));
        expect(phone.SINCE).toEqual(stack.SINCE);
        const f = { hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [] }, { oldStart: 9, oldLines: 1, newStart: 9, newLines: 2, lines: [] }], added: 3, removed: 1, pieces: [{ label: "Turn 1", hunks: 1, added: 1, removed: 1 }, { label: "On feature", hunks: 1, added: 2, removed: 0, note: "Not in the folder" }] };
        expect(phone.pieceDiffs(f)).toEqual(stack.pieceDiffs(f));
        const refused = Object.assign(new Error("unknown changes scope: session"), { code: "invalid" });
        expect(phone.refusesScope(refused)).toBe(stack.refusesScope(refused));
        expect(phone.sessionShownBy({ sessionShown: true })).toBe(true);
        expect(phone.sessionShownBy({ sessionShown: true, worktree: "/w" })).toBeUndefined();
    });
});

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
