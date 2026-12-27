// The terminal plans the restore itself. The apps see the same choices and warnings over the wire.
import { promptPreview } from "../transcript/review-comments";

export const rewindChoices = [
    { value: "both", label: "Restore both", code: true, conversation: true },
    { value: "conversation", label: "Conversation only", code: false, conversation: true },
    { value: "code", label: "Code only", code: true, conversation: false },
] as const;
export type RewindChoice = (typeof rewindChoices)[number];

export const rewindPrompt = (text: string) => promptPreview(text).replace(/\s+/g, " ").trim() || "(empty prompt)";
export const restoreAction = (action: "delete" | "create" | "write") => action === "delete" ? "Delete" : action === "create" ? "Recreate" : "Restore";

/** Only outside edits that Undo can't put back need a separate confirmation. */
export const losesEdits = (file: { outside?: boolean; undoable?: boolean }) => Boolean(file.outside && !file.undoable);
export const confirmRestore = {
    title: "Lose edits made outside Cavvy?",
    text: "Restoring files marked “changed outside” loses the edits made to them since.",
    yes: "Restore anyway",
};

type Tracked = { tracked: boolean; whole?: boolean; forked?: boolean; backends?: string[] };
const backendNames = (list: string[]) => list.map((b) => b === "claude-code" ? "Claude Code" : b === "codex" ? "Codex" : b);

/** What changed answering just this prompt. The plan also covers changes since. */
export function changedLabel(t: Tracked & { files: number }): string {
    if (t.forked) return "from before the fork";
    const missing = t.backends?.length && !t.whole ? `${backendNames(t.backends).join(" and ")} changes not tracked` : "";
    if (!t.tracked) return missing || "files not tracked";
    if (!t.files) return missing;
    return `${t.files} file${t.files === 1 ? "" : "s"} changed${missing ? " · " + missing : ""}`;
}

const FORKED_NOTE = "Files changed before the fork can only be restored from the original session.";

export function rewindWarnings(plan: Tracked & { refused?: string; restore: readonly unknown[] }, position: "above" | "below" = "below") {
    const any = plan.restore.length > 0;
    const names = !plan.whole && plan.backends ? backendNames(plan.backends) : [];
    const why = plan.refused?.replace(/\.$/, "");
    const git = names.length ? ` Use git for ${names.map((b) => `${b}'s`).join(" and ")}.` : "";
    let none: string | undefined;
    if (!any && !why) {
        if (plan.forked) none = "No file changes to undo since the fork.";
        else if (!plan.tracked) none = "File changes from then can't be undone.";
        else none = names.length ? "Cavvy made no file changes to undo since then." : "No file changes to undo since then.";
    }
    return {
        forked: plan.forked ? FORKED_NOTE : undefined,
        refused: why ? any ? `${why}: only Cavvy's edits can be restored.${git}` : `${why}, so files can't be restored. Use git.` : undefined,
        backends: names.length && !why ? `What ${names.join(" and ")} changed in files isn't undone${any ? ", except in the files " + position : ""}. Use git for that.` : undefined,
        none,
        shell: !plan.whole && !why ? "Changes made by shell commands aren't undone." : undefined,
    };
}
