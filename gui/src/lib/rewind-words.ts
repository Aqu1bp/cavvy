// What the rewind dialog says of each prompt and of its plan: plain functions of the server's answers
// (RewindTargetInfo, RewindPlanInfo), so any front end says the same.

import type { RewindPlanInfo, RewindTargetInfo } from "@shared/protocol";
import { plural } from "./format";

/** "Claude Code", "Claude Code and Codex". */
export const names = (backends: string[]) => backends.join(" and ");

/**
 * Why everything can't be restored, and what can: one line ("Another session is working here: only Cavvy's edits can be
 * restored."), which also says where the rest is when Claude Code or Codex answered since ("Use git for Claude Code's").
 * With none of Cavvy's edits to restore either (`any` false): "…, so files can't be restored. Use git."
 */
export const onlyOwnEdits = (refused: string, backends: string[] | undefined, any: boolean) =>
    any ? `${refused.replace(/\.$/, "")}: only Cavvy's edits can be restored.${backends?.length ? ` Use git for ${names(backends.map((b) => `${b}'s`))}.` : ""}` : `${refused.replace(/\.$/, "")}, so files can't be restored. Use git.`;

/** What answering the prompt changed in files, as far as Cavvy knows. */
export function changedLabel(t: RewindTargetInfo): string {
    if (t.forked) return "from before the fork";
    // Without a record of the whole folder, Claude Code and Codex change files with their own tools that Cavvy doesn't see.
    const untracked = t.backends?.length && !t.whole ? `${names(t.backends)} changes not tracked` : undefined;
    if (!t.tracked) return untracked ?? "files not tracked";
    if (t.files) return untracked ? `${plural(t.files, "file")} changed · ${untracked}` : `${plural(t.files, "file")} changed`;
    return untracked ?? "";
}

/** How many files the plan restores, those past the list's end too. */
export const listedCount = (plan: Pick<RewindPlanInfo, "restore" | "more"> | undefined) => (plan?.restore.length ?? 0) + (plan?.more ?? 0);

/** The heading over the files a plan restores: changed since then (the whole folder's record), else Cavvy's own changes. */
export const filesHeading = (plan: Pick<RewindPlanInfo, "restore" | "more" | "whole" | "forked">) =>
    plan.whole ? `${plural(listedCount(plan), "file")} changed since then:` : `Cavvy changed ${plural(listedCount(plan), "file")} ${plan.forked ? "in this session since the fork" : "since then"}:`;

/** What a plan with no files to restore says (with none of its refusal's). */
export const noFilesLine = (plan: Pick<RewindPlanInfo, "forked" | "tracked" | "backends" | "whole">) =>
    plan.forked ? "No file changes to undo since the fork." : plan.tracked ? (plan.backends?.length && !plan.whole ? "Cavvy made no file changes to undo since then." : "No file changes to undo since then.") : "File changes from then can't be undone.";
