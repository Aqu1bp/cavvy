// What approving a plan offers on the phone (mobile/src/plans/approve-modes.ts): the machine's modes, the one it
// names first; an older machine's three otherwise.

import { describe, expect, test } from "bun:test";
import { approveLabel, planModes } from "../mobile/src/plans/approve-modes";

describe("a plan's approval", () => {
    test("an older machine: Accept edits first, then Manual and Auto", () => {
        expect(planModes({})).toEqual({ primary: "acceptEdits", others: ["default", "auto"] });
        expect(planModes({ modes: [] })).toEqual({ primary: "acceptEdits", others: ["default", "auto"] });
    });
    test("the machine's modes, the one it names first, the rest in its order", () => {
        expect(planModes({ modes: ["acceptEdits", "default", "auto"], primary: "auto" })).toEqual({ primary: "auto", others: ["acceptEdits", "default"] });
        expect(planModes({ modes: ["default", "acceptEdits"] })).toEqual({ primary: "default", others: ["acceptEdits"] });
    });
    test("a primary it doesn't offer: its first", () => {
        expect(planModes({ modes: ["default", "auto"], primary: "acceptEdits" })).toEqual({ primary: "default", others: ["auto"] });
    });
    test("labels: the desktop's words, short beside another", () => {
        expect(approveLabel("default")).toBe("Approve, ask for edits");
        expect(approveLabel("default", true)).toBe("Ask for edits");
        expect(approveLabel("auto")).toBe("Auto mode");
        expect(approveLabel("bypassPermissions")).toBe("Approve, bypass");
        expect(approveLabel("bypassPermissions", true)).toBe("Bypass");
    });
});
