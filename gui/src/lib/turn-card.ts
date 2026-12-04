// A finished turn's changes card ("3 files, +42 −7" under the turn): what it shows, decided from the server's
// answer for the turn (session.gitChanges, scope "turn", summary) and the turn's own edits. TurnView.tsx's
// ChangesCard asks for the answer, keeps it and draws the card; any front end draws the same from `turnCard`.

import type { FileDiff, GitChangesInfo, Turn, TurnPlace } from "@shared/protocol";
import { editInFolder } from "./edit-folder";
import { firstChangedLine, plural } from "./format";
import { cardShape, incompleteLine, placeRows, placesTotal, sharedLine, type OwnPlace, type PlaceRow } from "./turn-places";

/** The server's answer for the turn, or its error. */
export type TurnAnswer = GitChangesInfo & { error?: string };

/** `pathToken`: the name hides a registered value (GitFileDiff.pathToken): reviewed and opened by it. */
export type Changed = { path: string; status: FileDiff["status"]; added: number; removed: number; line?: number; pathToken?: string; since?: "changed" | "gone"; /** Moved: its old name. */ from?: string; change?: string };

/** A file on the card: `at`, where its first change is when the answer was cut short (GitFileDiff.at). */
export type CardFile = Changed & { at?: number };

/** The files listed before "N more files". */
export const FILES_SHOWN = 6;

/** What a finished turn changed, file by file (its edits' diffs, added up), with where the first edit landed. */
export function turnChanges(t: Turn): Changed[] {
    const files = new Map<string, Changed>();
    for (const b of t.blocks) {
        if (b.t !== "tool" || b.status !== "ok" || !b.diff) continue;
        const f = files.get(b.diff.path) ?? { path: b.diff.path, status: b.diff.status, added: 0, removed: 0, line: firstChangedLine(b.diff) };
        f.added += b.diff.added;
        f.removed += b.diff.removed;
        files.set(b.diff.path, f);
    }
    return [...files.values()];
}

/** The answer, when it's this turn's (`snapshotId`), from a repository, and not an error. */
export function goodAnswer(r: TurnAnswer | undefined, snapshotId: number | undefined): TurnAnswer | undefined {
    return r?.repo && r.turnId === snapshotId && !r.error ? r : undefined;
}

/**
 * It lists work committed on a branch the folder then left: whether the folder has it now is read again as each later
 * turn ends (TurnView's ChangesCard).
 */
export function listsLeftWork(r: TurnAnswer): boolean {
    return r.files.some((f) => f.since !== undefined || f.pieces !== undefined);
}

/** The turn's own edits in this folder: another worktree's row has its own, and one outside both isn't the project's. */
export function folderEdits(turn: Turn, cwd: string, ok: TurnAnswer | undefined, home?: string): Changed[] {
    const others = (ok?.places ?? []).map((w) => w.path);
    return turnChanges(turn).filter((f) => editInFolder(f.path, cwd, others, home));
}

/**
 * The snapshot was read and found nothing where the turn's edits wrote, and may not have read them (a file Git
 * ignores): they're shown from the edits themselves, with no view of them to review, so a file opens in the editor.
 * Where it read them all (editsSeen), nothing is what they left: an edit and its undo.
 */
export function showsEditsOnly(ok: TurnAnswer | undefined, edits: readonly Changed[]): boolean {
    return !!ok?.snapshotAvailable && !ok.files.length && !ok.more && edits.length > 0 && !ok.editsSeen;
}

/** The snapshot's files, unless only the edits can say what the turn did. */
export function showsSnapshot(ok: TurnAnswer | undefined, edits: readonly Changed[]): boolean {
    return !!ok?.snapshotAvailable && !showsEditsOnly(ok, edits);
}

/**
 * The files the card lists for its own folder. `answered`: the server's answer for the turn is in (an error counts).
 * None until it is: drawn from the edits first, the card would come and go for an edit and its undo, and change its
 * counts for the rest. A turn with no snapshot (ids start at 1), or an error for answer: the edits.
 */
export function cardFiles(ok: TurnAnswer | undefined, edits: Changed[], answered: boolean, snapshotId: number | undefined): CardFile[] {
    return showsSnapshot(ok, edits) ? ok!.files : answered || !snapshotId ? edits : [];
}

export function filesTotal(files: readonly CardFile[]): { added: number; removed: number } {
    return files.reduce((a, f) => ({ added: a.added + f.added, removed: a.removed + f.removed }), { added: 0, removed: 0 });
}

/** The other worktrees the turn worked in (sub-agents' own, one it entered): with its own folder, the card's places. */
export function cardPlaces(ok: TurnAnswer | undefined): TurnPlace[] {
    return (ok?.places ?? []).filter((w) => w.files !== 0);
}

/** Its own folder as a place: the files listed and, from the snapshot, those it didn't list. */
export function ownPlace(files: readonly CardFile[], ok: TurnAnswer | undefined, snapshot: boolean): OwnPlace | undefined {
    return files.length ? { files: files.length + (snapshot ? ok?.more ?? 0 : 0), ...filesTotal(files) } : undefined;
}

/** What the snapshot left out, in a line; why, in its tooltip. */
export function incompleteNote(ok: TurnAnswer | undefined): { text: string; detail: string } | undefined {
    const r = ok;
    return r && (r.incomplete || r.notes?.length) ? incompleteLine(r.notes, !!r.incomplete) : undefined;
}

/** Where others in this app worked too while the turn ran a command there: some of the files may be theirs. */
export function sharedNote(places: readonly TurnPlace[], titleOf: (sessionId: string) => string | undefined, ok: TurnAnswer | undefined, snapshot: boolean): string | undefined {
    return sharedLine(places, titleOf, snapshot ? ok?.others : undefined);
}

/** Whether there's a card at all. */
export function cardShown(files: readonly CardFile[], places: readonly TurnPlace[], incomplete: unknown, setAside: string | undefined): boolean {
    return !!(files.length || places.length || incomplete || setAside);
}

/**
 * Which card: its own folder's files ("files"), nothing of its own and why below ("none"), one other worktree's files
 * ("worktree"), a row per place ("places").
 */
export function cardPart(shape: "files" | "worktree" | "places", files: readonly CardFile[], ok: TurnAnswer | undefined, setAside: string | undefined): "files" | "none" | "worktree" | "places" | undefined {
    if (shape === "files" && (files.length || ok?.incomplete)) return "files";
    if (setAside && shape === "files") return "none";
    if (shape === "worktree") return "worktree";
    if (shape === "places") return "places";
    return undefined;
}

/** The own folder's card's title. */
export function filesTitle(snapshot: boolean, files: readonly CardFile[], own: OwnPlace | undefined): string {
    return !snapshot && !files.length ? "Turn snapshot incomplete" : plural(own?.files ?? 0, "changed file");
}

/** A file's tags, in order; `title`, the tag's tooltip. */
export function fileTags(f: CardFile): { text: string; title?: string }[] {
    const tags: { text: string; title?: string }[] = [];
    if (f.status === "added") tags.push({ text: "new" });
    if (f.status === "deleted") tags.push({ text: "deleted" });
    if (f.change === "renamed" && f.from) tags.push({ text: "renamed", title: `Renamed from ${f.from}` });
    // Committed on a branch the folder then left: not there as the turn left it.
    if (f.since) tags.push({ text: f.since === "gone" ? "not in folder" : "changed since" });
    return tags;
}

/** One other worktree's card's title: not this session's folder, so it says where. */
export function worktreeTitle(one: TurnPlace): string {
    return `${one.files !== undefined ? plural(one.files!, "changed file") : "Changes"} in ${one.main ? "the main checkout" : "another worktree"}`;
}

/** Only a place summed up has something to review: one whose summary failed would open its whole branch. */
export function placeReviewable(place: TurnPlace): boolean {
    return Boolean(place.from || place.base);
}

/** The whole card, decided at once: for a front end that doesn't track each part on its own. */
export interface TurnCard {
    shown: boolean;
    part: ReturnType<typeof cardPart>;
    /** The answer, when it's good. */
    ok?: TurnAnswer;
    /** The own folder's files are the snapshot's (reviewed as the turn's), not the edits' (`editsOnly`: opened in the editor). */
    snapshot: boolean;
    editsOnly: boolean;
    files: CardFile[];
    total: { added: number; removed: number };
    own?: OwnPlace;
    places: TurnPlace[];
    rows: PlaceRow[];
    /** The "files" card's title. */
    title: string;
    /** The card's head, whichever part it is: its title, and the "+a −d" beside it (none: no counts to show). None for a card that's only its notes. */
    head?: { title: string; stat?: { added?: number; removed?: number } };
    setAside?: string;
    shared?: string;
    incomplete?: { text: string; detail: string };
}

export function turnCard(o: { turn: Turn; cwd: string; answer?: TurnAnswer; home?: string; titleOf?: (sessionId: string) => string | undefined }): TurnCard {
    const ok = goodAnswer(o.answer, o.turn.snapshotId);
    const edits = folderEdits(o.turn, o.cwd, ok, o.home);
    const snapshot = showsSnapshot(ok, edits);
    const files = cardFiles(ok, edits, o.answer !== undefined, o.turn.snapshotId);
    const places = cardPlaces(ok);
    const own = ownPlace(files, ok, snapshot);
    const setAside = ok?.setAside;
    const incomplete = incompleteNote(ok);
    const part = cardPart(cardShape(own, places), files, ok, setAside);
    const rows = placeRows(own, places);
    const title = filesTitle(snapshot, files, own);
    const total = filesTotal(files);
    const head: TurnCard["head"] =
        part === undefined
            ? undefined
            : part === "worktree"
              ? { title: worktreeTitle(places[0]!), stat: places[0]!.files !== undefined ? places[0] : undefined }
              : part === "places"
                ? { title: `Changes in ${rows.length} places`, stat: placesTotal(rows) }
                : part === "none"
                  ? { title: "No changed files" }
                  : { title, stat: files.length ? total : undefined };
    return {
        shown: cardShown(files, places, incomplete, setAside),
        part,
        ok,
        snapshot,
        editsOnly: showsEditsOnly(ok, edits),
        files,
        total,
        own,
        places,
        rows,
        title,
        head,
        setAside,
        shared: sharedNote(places, o.titleOf ?? (() => undefined), ok, snapshot),
        incomplete,
    };
}
