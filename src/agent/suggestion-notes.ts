// What an agent that went over the suggested tasks says of each: in plain words, how much it matters, and whether it's
// done already. Kept beside the list (suggested-notes.json in Cavvy's folder), by "session#id": the sessions' own
// records stay as their agents wrote them.
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { visible } from "../mcp/approval";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import { redact } from "../util/redact";

export const NOTE_LEVELS = ["now", "next", "later", "done"] as const;
export const NOTE_KINDS = ["lost", "security", "asks", "broken", "misleading", "speed", "visual", "tests"] as const;
export const NOTE_LIMITS = { title: 80, text: 400, more: 240, done: 60 };

export interface SuggestionNote {
    level: (typeof NOTE_LEVELS)[number];
    /** What it costs the user. */
    kind: (typeof NOTE_KINDS)[number];
    /** What goes wrong, as a user would say it. */
    title: string;
    /** What happens. */
    text: string;
    /** When the user would notice it, and how sure it is (seen, or only read in the code). */
    when?: string;
    sure?: string;
    /** Its place in the whole list, first first. */
    rank: number;
    /** `done`: why nothing is left to do. */
    done?: string;
}

const line = (v: unknown, max: number) => (typeof v === "string" ? visible(redact(v).replace(/\s+/g, " ").trim()).text.slice(0, max) : "");

/** A note as read or received, held to its shape; undefined when it isn't one. */
export function validNote(v: unknown): SuggestionNote | undefined {
    const x = v as Record<string, unknown> | null;
    if (!x || typeof x !== "object") return undefined;
    const level = NOTE_LEVELS.find((l) => l === x.level);
    const kind = NOTE_KINDS.find((k) => k === x.kind);
    const title = line(x.title, NOTE_LIMITS.title);
    if (!level || !kind || !title) return undefined;
    const done = level === "done" ? line(x.done, NOTE_LIMITS.done) : "";
    const when = line(x.when, NOTE_LIMITS.more);
    const sure = line(x.sure, NOTE_LIMITS.more);
    return { level, kind, title, text: line(x.text, NOTE_LIMITS.text), rank: typeof x.rank === "number" && Number.isFinite(x.rank) ? x.rank : 0, ...(when ? { when } : {}), ...(sure ? { sure } : {}), ...(done ? { done } : {}) };
}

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
