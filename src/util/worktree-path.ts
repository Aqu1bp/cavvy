/** Relative to the main worktree. The server still validates every component before checkout. */
export const WORKTREES = ".claude/worktrees";

export function defaultFolder(branch: string): string {
    return branch.replaceAll("/", "-");
}

export function worktreeParent(main: string): string {
    return `${main.replace(/\/+$/, "")}/${WORKTREES}`;
}
