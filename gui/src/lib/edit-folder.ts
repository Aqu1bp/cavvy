/**
 * Whether a turn's edit (its path as the tool gave it: relative to the session's folder, `~/…`, or absolute) is in the
 * session's folder `cwd` itself: not in one of the other worktrees the turn worked in (`others`, which have rows of
 * their own; the deepest folder that holds it has it, so one in this folder inside a main checkout listed too is this
 * folder's), and not anywhere else at all (a CLI's own plan file in its home, say: not a change to the project).
 */
export function editInFolder(path: string, cwd: string, others: readonly string[], home?: string): boolean {
    const abs = path.startsWith("/") ? path : home && path.startsWith("~/") ? `${home}/${path.slice(2)}` : `${cwd}/${path.replace(/^\.\//, "")}`;
    const holder = [cwd, ...others].filter((d) => abs.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0];
    return holder === cwd;
}
