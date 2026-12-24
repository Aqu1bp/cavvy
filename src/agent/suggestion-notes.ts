// What an agent that went over the suggested tasks says of each: in plain words, how much it matters, and whether it's
// done already. Kept beside the list (suggested-notes.json in Cavvy's folder), by "session#id": the sessions' own
// records stay as their agents wrote them.
import { readFileSync } from "fs";
import { join } from "path";
import { visible } from "../mcp/approval";
import { cavvyHome } from "../config/paths";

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

const line = (v: unknown, max: number) => (typeof v === "string" ? visible(v.replace(/\s+/g, " ").trim()).text.slice(0, max) : "");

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

export function readNotes(): Record<string, unknown> {
    try {
        const v = JSON.parse(readFileSync(join(cavvyHome(), "suggested-notes.json"), "utf8"));
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
        // None yet, or unreadable: the tasks show as their agents wrote them.
        return {};
    }
}
