// What the phone says after archiving with removeWorktree "ifUnused" (mobile/src/control/archive-words.ts).

import { expect, test } from "bun:test";
import { archivedLine, archivesIfUnused } from "../mobile/src/control/archive-words";

test("removed, kept with the machine's reason, or no worktree", () => {
    expect(archivedLine({ archived: true, removed: true, worktree: "/w" })).toBe("Archived; worktree removed");
    expect(archivedLine({ archived: true, removed: false, kept: "Its worktree may hold work, so it stays.", code: "not_unused" })).toBe("Archived. Its worktree may hold work, so it stays.");
    expect(archivedLine({ archived: true, removed: false })).toBe("Archived");
    // An older machine answers null: archived, its worktree kept.
    expect(archivedLine(null)).toBe("Archived");
});

test("only a machine that lists the feature is asked", () => {
    expect(archivesIfUnused({ features: ["session.archive.ifUnused"] })).toBe(true);
    expect(archivesIfUnused({ features: [] })).toBe(false);
    expect(archivesIfUnused(undefined)).toBe(false);
});
