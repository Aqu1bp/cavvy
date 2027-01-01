// The inspector's small rules, shared by its two contents: the side panel
// (RightPanel) and the diff reader (ReviewPane).

import type { GitFileDiff } from "@shared/protocol";

export type Change = GitFileDiff["change"];

/** A quiet word after a file's name for what's unusual about its change. A modified file, most of them, has none. */
export const CHANGE_WORD: Record<Change, string | undefined> = {
    added: "new",
    untracked: "new",
    modified: undefined,
    deleted: "deleted",
    renamed: "renamed",
    typechange: "type changed",
};

/** "gui/src/lib/" for "gui/src/lib/a.ts"; "" at the top. */
export const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "");
export const nameOf = (path: string) => path.split("/").pop() ?? path;

/** The side panel's tabs. */
export type InspectorPane = "files" | "changes" | "tasks" | "terminal" | "browser" | "simulator" | "sidechat" | "team";

/** A tab's accessible name: its label and what its marks say ("Background tasks, 4 running"), shown or not. */
export function tabName(label: string, ...marks: (string | false | undefined)[]): string {
    return [label, ...marks.filter(Boolean)].join(", ");
}

/** Closing the selected tab picks the one sliding into its place, or the previous tab at the end. */
export function neighborTab(tabs: readonly InspectorPane[], id: InspectorPane) {
    const index = tabs.indexOf(id);
    return tabs[index + 1] ?? tabs[index - 1];
}
