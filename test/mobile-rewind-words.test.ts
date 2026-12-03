// What the phone's Rewind says, as the desktop's dialog does.

import { describe, expect, test } from "bun:test";
import type { RewindPlanInfo } from "../src/server/protocol";
import { changedLabel, filesHeading as filesHead, noFilesLine, planWarnings, rewoundToast, shellNote } from "../mobile/src/control/rewind-words";

const plan = (o: Partial<RewindPlanInfo> = {}): RewindPlanInfo => ({ index: 0, planId: "p", restore: [], skipped: [], tracked: true, ...o });
const file = (path: string) => ({ path, action: "write" as const, outside: false });

describe("the phone's rewind words", () => {
    test("a folder recorded whole: Claude Code's changes are in the list, no git note, no shell note", () => {
        const p = plan({ whole: true, backends: ["Claude Code"], restore: [file("a.ts")], more: 3 });
        expect(planWarnings(p)).toEqual([]);
        expect(filesHead(p)).toBe("4 files changed since then:");
        expect(shellNote(p)).toBeUndefined();
        expect(changedLabel({ index: 0, text: "x", files: 2, tracked: true, whole: true, backends: ["Claude Code"] })).toBe("2 files changed");
    });

    test("not whole: Cavvy's own edits, and what the CLI did is left to git", () => {
        const p = plan({ backends: ["Claude Code"], restore: [file("a.ts")] });
        expect(planWarnings(p)).toEqual(["What Claude Code changed in files isn't undone, except in the files below. Use git for that."]);
        expect(filesHead(p)).toBe("Cavvy changed 1 file since then:");
        expect(shellNote(p)).toBe("Changes made by shell commands aren't undone.");
        expect(changedLabel({ index: 0, text: "x", files: 0, tracked: true, backends: ["Codex"] })).toBe("Codex changes not tracked");
    });

    test("refused: one line says why, and nothing else repeats it", () => {
        const some = plan({ refused: "Another session is working here.", backends: ["Codex"], restore: [file("a.ts")] });
        expect(planWarnings(some)).toEqual(["Another session is working here: only Cavvy's edits can be restored. Use git for Codex's."]);
        expect(shellNote(some)).toBeUndefined();
        const none = plan({ refused: "Another session is working here." });
        expect(planWarnings(none)).toEqual(["Another session is working here, so files can't be restored. Use git."]);
    });

    test("a prompt that changed no files says nothing of it, as on the desktop", () => {
        expect(changedLabel({ index: 0, text: "x", files: 0, tracked: true })).toBe("");
        expect(noFilesLine(plan())).toBe("No file changes to undo since then.");
    });

    test("the toast offers Undo when the files can be put back", () => {
        expect(rewoundToast({ code: true, conversation: true, restored: 2, failed: 0, undo: true })).toEqual({ text: "Restored 2 files and the conversation", undo: "Undo files" });
        expect(rewoundToast({ code: true, conversation: false, restored: 1, failed: 0, undo: true })).toEqual({ text: "Restored 1 file", undo: "Undo" });
        expect(rewoundToast({ code: false, conversation: true, restored: 0, failed: 0, undo: false })).toEqual({ text: "Rewound the conversation" });
    });
});
