// What archiving a session says it did (control/actions.ts), in a toast.

import type { ArchiveResult, HelloResult } from "@shared/protocol";

/** The toast for an archive whose worktree stays: the machine's reason, else that it stays. */
export const keptLine = (reason: string | undefined) => (reason ? `Archived. ${reason}` : "Archived. Its worktree stays");

/** The machine takes `removeWorktree: "ifUnused"`: the worktree goes with the session only when nothing in it would be lost. */
export const archivesIfUnused = (hello: Pick<HelloResult, "features"> | undefined) => !!hello?.features?.includes("session.archive.ifUnused");

/** What archiving with `removeWorktree: "ifUnused"` did: its worktree removed, kept (the machine says why), or none. */
export function archivedLine(r: ArchiveResult | null): string {
    if (!r?.archived) return "Archived";
    return r.removed ? "Archived; worktree removed" : r.kept ? keptLine(r.kept) : "Archived";
}
