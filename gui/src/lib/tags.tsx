// Tags in a message: @file, @"a path with spaces", @"a suggested task". Which are real, so only those look like tags:
// in the box, one picked from its menu or found by name; in a sent message, one that was attached. Loaded with the first @.
import { createSignal, type JSX } from "solid-js";
import { tagKey } from "../../../src/agent/suggestion-tags";
import type { SuggestionMatch } from "@shared/protocol";
import type { TextPiece } from "@words/commands";

export interface Tag {
    start: number;
    end: number;
    /** What it names: no @, no quotes. */
    name: string;
    /** Written with quotes, as a task's is, and a path with spaces. */
    quoted: boolean;
}

export function tagsIn(text: string): Tag[] {
    return [...text.matchAll(/(^|\s)@(?:"([^"\n]{1,200})"|([^\s"]+))/g)].flatMap((m) => {
        const start = m.index! + m[1]!.length;
        const name = m[2] ?? m[3]!.replace(/[.,;:!?)]+$/, "");
        return name ? [{ start, end: start + 1 + name.length + (m[2] === undefined ? 0 : 2), name, quoted: m[2] !== undefined }] : [];
    });
}

/** Where a message box's names are looked up: a folder on a machine. */
export interface TagPlace {
    key: () => string;
    call: (method: "fs.mentions" | "suggestions.find", params: { query: string; limit?: number }) => Promise<unknown>;
    timer?: ReturnType<typeof setTimeout>;
}

/** Suggested tasks by words of their titles; none from a machine whose Cavvy is from before it had them. */
export const findTasks = (at: TagPlace, query: string) => at.call("suggestions.find", { query }).catch(() => []) as Promise<SuggestionMatch[]>;

const known = new Map<string, boolean>();
const [found, setFound] = createSignal(0);
const at = (place: TagPlace, t: Tag) => `${place.key()}\n${t.quoted ? '"' : ""}${t.name}`;

/** One picked from the menu, as it was put in: it's there. */
export const picked = (place: TagPlace, tag: string) => (tagsIn(tag).forEach((t) => known.set(at(place, t), true)), setFound((n) => n + 1));

async function look(place: TagPlace, { name, quoted }: Tag): Promise<boolean> {
    const [files, tasks] = await Promise.all([place.call("fs.mentions", { query: name.replace(/^\.\//, ""), limit: 5 }).catch(() => []) as Promise<string[]>, quoted ? findTasks(place, name) : []]);
    const plain = (s: string) => s.replace(/^\.\//, "").replace(/\/$/, "");
    return files.some((f) => plain(f) === plain(name)) || tasks.some((t) => tagKey(t.title) === tagKey(name));
}

/** The tags in what's being written that name something. Those not known yet are looked up once typing rests. */
export function liveTags(text: string, place: TagPlace): Tag[] {
    found();
    const tags = tagsIn(text);
    const asked = tags.filter((t) => !known.has(at(place, t)));
    clearTimeout(place.timer);
    if (asked.length)
        place.timer = setTimeout(() => {
            for (const t of asked.slice(0, 20)) {
                const key = at(place, t);
                if (known.has(key)) continue;
                known.set(key, false);
                void look(place, t).then((yes) => yes && (known.set(key, true), setFound((n) => n + 1)));
            }
        }, 150);
    return tags.filter((t) => known.get(at(place, t)));
}

/** One tag as it's drawn. In the box (`live`) its quotes keep their room, unseen: the layer's letters stay under the field's. */
export const drawTag = (text: string, live?: boolean): JSX.Element =>
    text[1] === '"' ? <span class="hl-tag">@{live && <i>"</i>}{text.slice(2, -1)}{live && <i>"</i>}</span> : <span class="hl-tag">{text}</span>;

/** The tags of a message sent or waiting: a quoted one (nothing else is written so), and a file its turn says was attached ("Attached a.ts"). */
export function sentTags(text: string, said: readonly string[]): Tag[] {
    const attached = said.flatMap((s) => (s.startsWith("Attached ") ? [s.slice(9)] : [])).join(", ").replace(/“[^”]*”/g, "");
    const has = (name: string) => `, ${attached}, `.replaceAll("/, ", ", ").includes(`, ${name.replace(/^\.\//, "").replace(/\/$/, "")}, `);
    return tagsIn(text).filter((t) => t.quoted || has(t.name));
}
/** Such a message, its tags drawn. */
export function sentText(text: string, said: readonly string[]): JSX.Element {
    const out: (JSX.Element | string)[] = [];
    let from = 0;
    for (const t of sentTags(text, said)) {
        out.push(text.slice(from, t.start), drawTag(text.slice(t.start, t.end)));
        from = t.end;
    }
    return [...out, text.slice(from)] as unknown as JSX.Element;
}

/** The composer's pieces (lib/commands textPieces) with its tags cut out of the plain ones. */
export function withTags(pieces: TextPiece[], tags: readonly Tag[]): TextPiece[] {
    let start = 0;
    return pieces.flatMap((p) => {
        const from = start;
        start += p.text.length;
        if (p.kind) return [p];
        const out: TextPiece[] = [];
        let done = 0;
        for (const t of tags) {
            if (t.start < from + done || t.end > start) continue;
            out.push({ text: p.text.slice(done, t.start - from) }, { text: p.text.slice(t.start - from, t.end - from), kind: "tag" });
            done = t.end - from;
        }
        return [...out, { text: p.text.slice(done) }].filter((x) => x.text);
    });
}
