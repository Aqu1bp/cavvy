// The folder panel's (components/FolderPicker.tsx) answers to "which folder does the button open" (the one named in
// the path field, which isn't always the one listed under it) and "what does this click in the list do" (a
// double-click opens the folder its first click went into).

export interface FolderPickState {
    /** The path field's text. */
    typed: string;
    /** The folder whose contents are listed; undefined before the first listing. */
    listed?: string;
    /** The folder the panel was last sent to (a row, Up, Home, Enter in the field). */
    going: string;
    /** That folder's listing hasn't come yet. */
    loading: boolean;
}

/**
 * The folder the panel's button opens, and whether it's still to be checked. A path typed and not gone to yet is
 * the one meant, not the folder listed; so is a folder gone to whose listing hasn't come. Either is asked for
 * first (`check`), so a path that isn't a folder is said to be one instead of something else opening. Undefined
 * with nothing in the field: nothing is named.
 */
export function folderWanted(s: FolderPickState): { path: string; check: boolean } | undefined {
    const typed = s.typed.trim();
    if (!typed) return undefined;
    if (typed !== s.listed) return { path: typed, check: true };
    if (s.loading && s.going !== s.listed) return { path: s.going, check: true };
    return { path: s.listed, check: false };
}

/**
 * A click in the folder list. `count` is the click's own count (MouseEvent.detail: 2 for a double-click's second),
 * `row` the folder whose row it landed on, `entered` the folder the click before it went into. One click goes into
 * a row's folder. A double-click opens the folder its first click went into, wherever its second lands: the rows
 * are replaced as soon as the first goes in, so the second finds "Loading…", empty space or a row of the new
 * listing, never the row itself. A click on no row forgets the folder gone into, so a later double-click there
 * opens nothing.
 */
export function listClick(entered: string | undefined, click: { count: number; row?: string }): { entered?: string; go?: string; open?: string } {
    if (click.count >= 2 && entered) return { open: entered };
    return click.row ? { entered: click.row, go: click.row } : {};
}
