import type { SpeechPart } from "./speech";

// Only reviewed text enters a composer. These helpers are also used by the
// phone's local JavaScriptCore, which never receives microphone samples.
export type Correction = { heard: string; write: string };

export function vocabulary(value: unknown): Correction[] {
    const result = new Map<string, Correction>();
    if (Array.isArray(value)) for (const item of value) {
        if (typeof item?.heard !== "string" || typeof item?.write !== "string") continue;
        const heard = item.heard.trim(), write = item.write.trim();
        if (!heard || !write || heard === write || heard.length > 100 || write.length > 100 || /[\p{Cc}]/u.test(heard + write)) continue;
        result.set(heard.toLowerCase(), { heard, write });
        if (result.size === 128) break;
    }
    return [...result.values()];
}

/** Literal phrases, longest matching phrase first. A replacement is never treated
 * as input to another correction. Never save or learn from unreviewed speech. */
export function correctSpeech(text: string, rules: Correction[]): string {
    if (!rules.length) return text;
    const ordered = vocabulary(rules).sort((a, b) => b.heard.length - a.heard.length);
    if (!ordered.length) return text;
    const choices = ordered.map(({ heard }) => heard.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("|");
    const match = new RegExp("(?<![\\p{L}\\p{M}\\p{N}_])(?:" + choices + ")(?![\\p{L}\\p{M}\\p{N}_])", "giu");
    const table = new Map(ordered.map(({ heard, write }) => [heard.toLowerCase(), write]));
    return text.replace(match, (found) => table.get(found.toLowerCase()) ?? found);
}

function gap(left: string, right: string) {
    if (!left || !right || /[\s\p{Ps}\p{Pi}‘“«]$/u.test(left) || /^[\s\p{Pe}\p{Pf}.,?!:;%…、。，？！：；،؟]/u.test(right)) return "";
    const joined = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\u3000-\u303f\uff01-\uff60]/u;
    return joined.test(Array.from(left.slice(-2)).at(-1)!) && joined.test(Array.from(right.slice(0, 2))[0]!) ? "" : " ";
}

/** Append to the current edited draft, never a copy from when recognition started. */
export function speechTail(before: string, part: string, rules: Correction[] = []) {
    const next = correctSpeech(part.trim(), rules);
    return gap(before, next) + next;
}

/** On any edit the caller clears recent, even if the text now ends in
 * identical words. A late review must never turn into an append. */
export function speechPatch(before: string, recent: readonly string[], part: SpeechPart, rules: Correction[] = []) {
    const n = part.replaces;
    if (n === undefined) {
        const add = speechTail(before.slice(-2), part.text, rules);
        return { erase: "", add, recent: [...recent.slice(-31), add] };
    }
    if (!Number.isInteger(n) || n < 1 || n > 32 || n > recent.length || !part.text.trim()) return;
    const erase = recent.slice(-n).join("");
    if (!erase || !before.endsWith(erase)) return;
    const left = before.slice(0, -erase.length);
    return { erase, add: speechTail(left.slice(-2), part.text, rules), recent: [] as string[] };
}

/** Swift and the browser both supply UTF-16 offsets. An invalid/stale selection
 * must not erase any text or split a surrogate pair. */
export function insertSpeech(text: string, speech: string, start: number, end: number) {
    const valid = (at: number) => Number.isInteger(at) && at >= 0 && at <= text.length &&
        !(at > 0 && at < text.length && /[\ud800-\udbff]/.test(text[at - 1]!) && /[\udc00-\udfff]/.test(text[at]!));
    if (!valid(start) || !valid(end) || end < start) start = end = text.length;
    if (!speech.trim()) return { text, cursor: end };
    const left = text.slice(0, start), right = text.slice(end);
    const head = left + gap(left, speech) + speech;
    return { text: head + gap(speech, right) + right, cursor: head.length };
}

/** Offer one changed name or word on opening Vocabulary. A suggestion never
 * saves a rule. Preserve the exact spelling, ignoring unchanged punctuation. */
export function correctionHint(spoken: string, edited: string): Correction | undefined {
    if (!spoken || !edited || spoken === edited || spoken.length > 4096 || edited.length > 4096) return;
    const parts = (s: string) => [...s.matchAll(/[\p{L}\p{N}\p{M}_]+(?:[.’'-][\p{L}\p{N}\p{M}_]+)*/gu)];
    const a = parts(spoken), b = parts(edited);
    let first = 0, x = a.length, y = b.length;
    while (first < Math.min(x, y) && a[first]![0] === b[first]![0]) first++;
    while (Math.min(x, y) > first && a[x - 1]![0] === b[y - 1]![0]) { x--; y--; }
    // Allow a join or split, but avoid guessing at unrelated text edits.
    if (Math.min(x, y) - first !== 1 || Math.max(x, y) - first > 3) return;
    const start = a[first]!.index, end = a[x - 1]!.index + a[x - 1]![0].length;
    const left = b[first]!.index, right = b[y - 1]!.index + b[y - 1]![0].length;
    if (spoken.slice(0, start) !== edited.slice(0, left) || spoken.slice(end) !== edited.slice(right)) return;
    const heard = spoken.slice(start, end), write = edited.slice(left, right);
    if (![heard, write].every(s => /\p{L}/u.test(s) && !/[^\p{L}\p{M}\p{N}_ .’'-]/u.test(s))) return;
    // A multi-word proposal is only a join or split. A new opening such
    // as "Please meet" in place of "Meet" is an insertion.
    const joined = (s: string) => s.toLowerCase().replace(/[ .’'-]/gu, "");
    if (x !== y && joined(heard) !== joined(write)) return;
    return vocabulary([{ heard, write }])[0];
}
