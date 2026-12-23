// What a session asks to do, as it's written outside the app: on the Lock Screen, in a notification.

import type { Interaction } from "../../../src/server/protocol";

/** How many lines `text` takes where `wide` letters fit on one: a Lock Screen card has room for four. */
function linesOn(text: string, wide: number): number {
    const width = (w: string) => [...w].reduce((n, c) => n + (c.codePointAt(0)! > 0x2e7f ? 2 : 1), 0);
    return text.split("\n").reduce((n, line) => {
        let at = 0;
        n++;
        // Spaces take their room, at the end of a line too.
        for (const part of line.replaceAll("\t", "    ").match(/ +|[^ ]+/g) ?? []) {
            const w = width(part);
            if (at && part[0] !== " " && at + w > wide) n++, (at = 0);
            for (at += w; at > wide; at -= wide) n++;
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
    // A change's lines, under what it's made to; those around them too, which say where in the file it is, if there's room.
    const lines = (all: boolean) => [to, ...(d?.hunks ?? []).flatMap((h, i) => [...(all && i ? ["\u22ef"] : []), ...h.lines.filter((l) => all || l.t !== "ctx").map((l) => `${{ add: "+", del: "\u2212", ctx: " " }[l.t]} ${l.text}`)])].join("\n");
    const full = Boolean(edit) && linesOn(lines(true), wide) <= most;
    const change = edit ? lines(full) : undefined;
    const what = change ?? to ?? ((card.command ?? card.code ?? card.body) as string | undefined);
    if (!what) return {};
    // Anything but a command or an edit says what it does in words there's no room for beside it.
    const shell = it.toolName === "Bash" || it.toolName === "Monitor";
    // Why it's asked, where that says more than the command: the network it opens, a folder it leaves.
    const why = shell && it.reason && it.reason !== it.description;
    // Nor with characters that don't show, or break lines of their own, in what would really run (a card trims it).
    const plain = !/[^\P{C}\n\t]|[\u2028\u2029]/u.test(change ?? it.command ?? what);
    // A notebook's edit does more than its lines say.
    const whole = ((full && it.toolName !== "NotebookEdit") || (shell && !d && !why)) && plain && linesOn(what, wide) <= most && !card.danger && !(card.lines as string[]).length;
    return { detail: what, it: whole ? it.id : undefined };
}

/**
 * An answer given outside the app. `yes`: it was taken. `gone`: it had been answered, or is asked no more. `no`: it
 * wasn't sent, and won't be later. `unsure`: it was sent, and nothing came back. Each part gets `most` ms, till `until`.
 */
export async function sendAnswer(open: () => Promise<unknown>, send: () => Promise<unknown>, until: number, most = 8000): Promise<"yes" | "gone" | "no" | "unsure"> {
    const within = <T>(p: Promise<T>, late: T) => new Promise<T>((done, failed) => {
        const t = setTimeout(() => done(late), Math.max(0, Math.min(most, until - Date.now())));
        p.then(done, failed).finally(() => clearTimeout(t));
    });
    if (!(await within(open().then(() => true, () => false), false)) || Date.now() >= until) return "no";
    return within(send().then(() => "yes" as const, (e: { code?: string; message?: string }) => (e?.code === "expired" ? "gone" : e?.code !== "disconnected" || e.message === "Not connected" ? "no" : "unsure")), "unsure");
}
