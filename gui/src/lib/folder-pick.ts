// The folder panel's (components/FolderPicker.tsx) answers to "which folder does the button open" (the one named in
// the path field, which isn't always the one listed under it) and "what does this click in the list do" (a
// double-click opens the folder its first click went into).

export interface FolderPickState {
    /** The path field's text: where the panel was last sent, or what's been typed since. */
    typed: string;
    /** The folder whose contents are listed; undefined before the first listing and when the path isn't a folder. */
    listed?: string;
    /** A listing is on its way: what's listed is the folder before it (or, just opened, the last panel's). */
    loading: boolean;
}

/**
 * The folder the panel's button opens: the one the path field names, which isn't the folder listed when a path was
 * typed and not gone to, or its listing hasn't come. Then it's to be asked for first (`check`), so a path that
 * isn't a folder is said to be one instead of something else opening. Undefined with nothing in the field. Spaces
 * around a typed path are dropped (a pasted one often ends in one), but not from the folder listed.
 */
export function folderWanted(s: FolderPickState): { path: string; check: boolean } | undefined {
    const path = s.typed === s.listed ? s.typed : s.typed.trim();
    if (!path) return undefined;
    return { path, check: s.loading || path !== s.listed };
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
