// What Rewind says: each prompt's line, the heading over the files and the line when there are none are the desktop's
// (gui/src/lib/rewind-words.ts). The warnings over the files, the shell line and the toast are still written in the
// desktop's dialog (gui/src/components/RewindDialog.tsx), so they're said here the same way, from its shared parts.

import type { RewindPlanInfo } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";
import { names, onlyOwnEdits } from "../../../gui/src/lib/rewind-words";

export { changedLabel, filesHeading, noFilesLine } from "../../../gui/src/lib/rewind-words";

/** The warnings over the list of files, in order, as RewindDialog shows them. */
export function planWarnings(plan: RewindPlanInfo): string[] {
    const out: string[] = [];
    if (plan.forked) out.push("Files changed before the fork can only be restored in the original session.");
    if (plan.refused) out.push(onlyOwnEdits(plan.refused, plan.backends, plan.restore.length > 0));
    else if (plan.backends?.length && !plan.whole) out.push(`What ${names(plan.backends)} changed in files isn't undone${plan.restore.length ? ", except in the files below" : ""}. Use git for that.`);
    return out;
}

/** Shell commands' changes aren't undone: said unless everything is covered, or the refusal has said it. */
export const shellNote = (plan: RewindPlanInfo) => (!plan.whole && !plan.refused ? "Changes made by shell commands aren't undone." : undefined);

/** The toast after a rewind, and its Undo's label when the files can be put back. */
export function rewoundToast(o: { code: boolean; conversation: boolean; restored: number; failed: number; undo: boolean }): { text: string; undo?: string } {
    const both = o.conversation && !o.failed;
    const text = o.code && o.restored ? `Restored ${plural(o.restored, "file")}${both ? " and the conversation" : ""}` : "Rewound the conversation";
    return { text, ...(o.undo ? { undo: both ? "Undo files" : "Undo" } : {}) };
}
