// What the phone keyboard typed into a terminal, page or simulator, worked out from what a hidden input says it
// holds (KeyCatcher.tsx).

/**
 * What the input held before `next`, after it was told to empty while it held `before`: it may not have, since the
 * native input drops a clear that comes while a key's change is on its way. Typed into without emptying, it still
 * starts with `before`; a Backspace without emptying (already sent with the key) leaves a start of it; emptied, all of
 * `next` is new.
 */
export function heldBefore(before: string, next: string, lastKey: string): string {
    if (before && next.startsWith(before)) return before;
    if (before && lastKey === "Backspace" && before.startsWith(next)) return next;
    return "";
}

/**
 * What iOS's smart punctuation made of what was typed, as typed: React Native can't turn it off for an input, and a
 * shell needs `--flag` and straight quotes. (The second hyphen replaces the first with a dash: a Backspace, then this.)
 */
const PLAIN: Record<string, string> = { "—": "--", "–": "--", "“": '"', "”": '"', "‘": "'", "’": "'" };

export const plainText = (s: string) => s.replace(/[–—‘’“”]/g, (c) => PLAIN[c] ?? c);

/**
 * What changed from `was` to `now`, as keys: characters deleted from the end, then text typed. By characters, not
 * UTF-16 units (an emoji deleted is one Backspace). Typing at the end, the usual case, is read without walking the
 * text, which can be long (it's only let go of when typing pauses).
 */
export function typedSince(was: string, now: string): { deleted: number; typed: string } {
    if (now.startsWith(was)) return { deleted: 0, typed: now.slice(was.length) };
    if (was.startsWith(now)) return { deleted: Array.from(was.slice(now.length)).length, typed: "" };
    const a = Array.from(was);
    const b = Array.from(now);
    let same = 0;
    while (same < a.length && same < b.length && a[same] === b[same]) same++;
    return { deleted: a.length - same, typed: b.slice(same).join("") };
}
