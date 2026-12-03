// What Rewind says, as the desktop's dialog says it (gui/src/components/RewindDialog.tsx, whose words live in the
// component and so can't be imported here): each prompt's line, why only Cavvy's edits can be restored, and what's
// left out. Plain functions of the server's plan, tested from test/.

import type { RewindPlanInfo, RewindTargetInfo } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";

/** "Claude Code", "Claude Code and Codex". */
export const names = (backends: string[]) => backends.join(" and ");

/** What answering the prompt changed in files, as far as Cavvy knows. */
export function changedLabel(t: RewindTargetInfo): string {
    if (t.forked) return "from before the fork";
    // Without a record of the whole folder, Claude Code and Codex change files with their own tools that Cavvy doesn't see.
    const untracked = t.backends?.length && !t.whole ? `${names(t.backends)} changes not tracked` : undefined;
    if (!t.tracked) return untracked ?? "files not tracked";
    if (t.files) return untracked ? `${plural(t.files, "file")} changed · ${untracked}` : `${plural(t.files, "file")} changed`;
    return untracked ?? "no file changes";
}

/** The warnings over the list of files, in order. */
export function planWarnings(plan: RewindPlanInfo): string[] {
    const out: string[] = [];
    if (plan.forked) out.push("Files changed before the fork can only be restored in the original session.");
    if (plan.refused) {
        const why = plan.refused.replace(/\.$/, "");
        out.push(
            plan.restore.length
                ? `${why}: only Cavvy's edits can be restored.${plan.backends?.length ? ` Use git for ${names(plan.backends.map((b) => `${b}'s`))}.` : ""}`
                : `${why}, so files can't be restored. Use git.`,
        );
    } else if (plan.backends?.length && !plan.whole) out.push(`What ${names(plan.backends)} changed in files isn't undone${plan.restore.length ? ", except in the files below" : ""}. Use git for that.`);
    return out;
}

/** The line over the files, counting those past the list's end too. */
export function filesHead(plan: RewindPlanInfo): string {
    const n = plan.restore.length + (plan.more ?? 0);
    return plan.whole ? `${plural(n, "file")} changed since then:` : `Cavvy changed ${plural(n, "file")} ${plan.forked ? "in this session since the fork" : "since then"}:`;
}

/** With no files to restore: what's said instead (nothing when the refusal has said it). */
export function noFilesLine(plan: RewindPlanInfo): string | undefined {
    if (plan.refused) return undefined;
    if (plan.forked) return "No file changes to undo since the fork.";
    if (!plan.tracked) return "File changes from then can't be undone.";
    return plan.backends?.length && !plan.whole ? "Cavvy made no file changes to undo since then." : "No file changes to undo since then.";
}

/** Shell commands' changes aren't undone: said unless everything is covered, or the refusal has said it. */
export const shellNote = (plan: RewindPlanInfo) => (!plan.whole && !plan.refused ? "Changes made by shell commands aren't undone." : undefined);

/** The toast after a rewind, and its Undo's label when the files can be put back. */
export function rewoundToast(o: { code: boolean; conversation: boolean; restored: number; failed: number; undo: boolean }): { text: string; undo?: string } {
    const both = o.conversation && !o.failed;
    const text = o.code && o.restored ? `Restored ${plural(o.restored, "file")}${both ? " and the conversation" : ""}` : "Rewound the conversation";
    return { text, ...(o.undo ? { undo: both ? "Undo files" : "Undo" } : {}) };
}
