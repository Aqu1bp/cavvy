// What an agent that went over the suggested tasks says of each: in plain words, how much it matters, and whether it's
// done already. Kept beside the list (suggested-notes.json in Cavvy's folder), by "session#id": the sessions' own
// records stay as their agents wrote them.
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import { validNote, type SuggestionNote } from "./suggestion-note";
export * from "./suggestion-note";

const notesFile = () => join(cavvyHome(), "suggested-notes.json");

/** A task as an agent names it: short, and nothing of the session it's from. `key`: "session#id". */
export const noteRef = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 8);

/** What an agent says of one task: only what changed, where there's a note already. */
export type NoteChange = Partial<Omit<SuggestionNote, "rank">> & { ref: string };

/** One task as an agent reads it. */
export interface NotedTask {
    ref: string;
    title: string;
    /** When it was suggested, ms. */
    at: number;
    note?: SuggestionNote;
    /** Asked for by its ref: what its own agent wrote. */
    why?: string;
    prompt?: string;
}

/** What a session's agent may read and say of the suggested tasks: those the user tagged there, or all of its project's where it sorts them. */
export interface NotesHost {
    /** Undefined: none, and the tools aren't offered. */
    scope(): "all" | "tagged" | undefined;
    list(): NotedTask[];
    /** In full; a ref that isn't one is left out. */
    read(refs: readonly string[]): Promise<NotedTask[]>;
    /** Saves them, and `order` (refs, most important first) as their places. The refs saved, and why any others weren't. */
    save(changes: readonly NoteChange[], order?: readonly string[]): { saved: string[]; refused: string[] };
}

/** `change` over the note there was: the whole note, or why it isn't one yet. */
export function changedNote(had: SuggestionNote | undefined, change: NoteChange, rank: number): SuggestionNote | string {
    const { ref: _, ...said } = change;
    const given = Object.fromEntries(Object.entries(said).filter(([, v]) => v !== undefined));
    const next = { ...had, ...given, rank: had?.rank ?? rank };
    const note = validNote(next);
    if (!note) return "level, kind and title are needed the first time";
    if (!note.text) return "text is needed the first time";
    if (note.level === "done" && !note.done) return "done says why nothing is left to do";
    return note;
}

/** Kept as they are now, of the tasks still known (`known`: "session#id"). */
export function writeNotes(notes: Record<string, unknown>, known: ReadonlySet<string>) {
    writeJson(notesFile(), Object.fromEntries(Object.entries(notes).filter(([key]) => known.has(key))), 0o600);
}

export function readNotes(): Record<string, unknown> {
    try {
        const v = JSON.parse(readFileSync(notesFile(), "utf8"));
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
        // None yet, or unreadable: the tasks show as their agents wrote them.
        return {};
    }
}
