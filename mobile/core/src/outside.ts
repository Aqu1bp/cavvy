// What a session asks to do, as it's written outside the app: on the Lock Screen, in a notification.

import type { Interaction } from "../../../src/server/protocol";

/** How many lines `text` takes where `wide` letters fit on one: a Lock Screen card has room for four. */
function linesOn(text: string, wide: number): number {
    const width = (w: string) => [...w].reduce((n, c) => n + (c.codePointAt(0)! > 0x2e7f ? 2 : 1), 0);
    return text.split("\n").reduce((n, line) => {
        let at = 0;
        n++;
        for (const w of line.replaceAll("\t", "    ").split(" ").map(width)) {
            if (at && at + 1 + w > wide) n++, (at = 0);
            at += (at ? 1 : 0) + w;
            for (; at > wide; at -= wide) n++;
        }
        return n;
    }, 0);
}

/**
 * A command, or a small edit. `it` is the request's id, to be allowed there, only when all of it is written there, in
 * `most` lines of `wide` letters; anything else is answered in the app. `card`: how the app asks it (views/session.ts).
 */
export function outsideWords(it: Extract<Interaction, { kind: "permission" }>, card: Record<string, unknown>, wide: number, most: number): { detail?: string; it?: string } {
    const d = it.diff;
    const edit = d && !d.truncated && !d.note && d.added + d.removed > 0 && d.added + d.removed <= most;
    const to = d && `${card.before}${card.code ?? d.path}`;
    // A change's own lines, under what it's made to; not those around them.
    const change = edit ? [to, ...d.hunks.flatMap((h) => h.lines.filter((l) => l.t !== "ctx").map((l) => `${l.t === "add" ? "+" : "\u2212"} ${l.text}`))].join("\n") : undefined;
    const what = change ?? to ?? ((card.command ?? card.code ?? card.body) as string | undefined);
    if (!what) return {};
    // Anything but a command or an edit says what it does in words there's no room for beside it.
    const shell = it.toolName === "Bash" || it.toolName === "Monitor";
    // Nor with characters that don't show, or break lines of their own, in what would really run (a card trims it).
    const plain = !/[^\P{C}\n\t]|[\u2028\u2029]/u.test(change ?? it.command ?? what);
    const whole = (change || (shell && !d)) && plain && linesOn(what, wide) <= most && !card.danger && !(card.lines as string[]).length;
    return { detail: what, it: whole ? it.id : undefined };
}
