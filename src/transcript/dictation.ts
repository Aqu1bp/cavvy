import type { SpeechPart } from "./speech";

// Only reviewed text enters a composer. These helpers are also used by the
// phone's local JavaScriptCore, which never receives microphone samples.
export type Correction = { heard: string; write: string };

const continuous = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
let dictionary: Intl.Segmenter | undefined;

function pieces(text: string, wordsOnly = false) {
    if (continuous.test(text) && typeof Intl.Segmenter === "function") {
        dictionary ??= new Intl.Segmenter("und", { granularity: "word" });
        const segments = Array.from(dictionary.segment(text));
        return wordsOnly ? segments.filter(p => p.isWordLike) : segments;
    }
    const pattern = wordsOnly ? /[\p{L}\p{N}\p{M}_]+(?:[.’'-][\p{L}\p{N}\p{M}_]+)*/gu : /[\p{L}\p{M}\p{N}_]+|./gsu;
    return Array.from(text.matchAll(pattern), m => ({ index: m.index, segment: m[0] }));
}

const key = (s: string) => s.normalize().toLowerCase();

export function vocabulary(value: unknown): Correction[] {
    const result = new Map<string, Correction>();
    if (Array.isArray(value)) for (const item of value) {
        if (typeof item?.heard !== "string" || typeof item?.write !== "string") continue;
        const heard = item.heard.trim(), write = item.write.trim();
        if (!heard || !write || heard.length > 100 || write.length > 100 || heard.normalize() === write.normalize() || /[\p{Cc}]/u.test(heard + write)) continue;
        const id = key(heard);
        if (result.size < 128 || result.has(id)) result.set(id, { heard, write });
    }
    return [...result.values()];
}

/** Literal phrases, longest matching phrase first. A replacement is never treated
 * as input to another correction. Never save or learn from unreviewed speech. */
export function correctSpeech(text: string, rules: Correction[]): string {
    if (!rules.length) return text;
    const table = new Map(vocabulary(rules).map(({ heard, write }) => [key(heard), write]));
    if (!table.size) return text;
    // Search only at whole-word boundaries. Use the original UTF-16 offsets
    // so normalization never rewrites the words around a correction.
    const longest = Math.max(...[...table.keys()].map((s) => s.normalize("NFD").length));
    const edges = pieces(text).map((p) => p.index);
    edges.push(text.length);
    let result = "", start = 0;
    for (let i = 0; i + 1 < edges.length; i++) {
        const at = edges[i]!;
        let end = i + 1;
        while (end + 1 < edges.length && edges[end + 1]! - at <= longest) end++;
        for (let j = end; j > i; j--) {
            const replacement = table.get(key(text.slice(at, edges[j])));
            if (!replacement) continue;
            result += text.slice(start, at) + replacement;
            start = edges[j]!;
            i = j - 1;
            break;
        }
    }
    return result + text.slice(start);
}

function gap(left: string, right: string) {
    if (!left || !right || /[\s\p{Ps}\p{Pi}‘“«]$/u.test(left) || /^[\s\p{Pe}\p{Pf}.,?!:;%…、。，？！：；،؟]/u.test(right)) return "";
    const joined = (char: string) => continuous.test(char) || /[\u3000-\u303f\uff01-\uff60]/u.test(char);
    return joined(Array.from(left.slice(-2)).at(-1)!) && joined(Array.from(right.slice(0, 2))[0]!) ? "" : " ";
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
    if ((continuous.test(spoken) || continuous.test(edited)) && typeof Intl.Segmenter !== "function") return;
    const a = pieces(spoken, true), b = pieces(edited, true);
    let first = 0, x = a.length, y = b.length;
    while (first < Math.min(x, y) && a[first]!.segment === b[first]!.segment) first++;
    while (Math.min(x, y) > first && a[x - 1]!.segment === b[y - 1]!.segment) { x--; y--; }
    // Allow a join or split, but avoid guessing at unrelated text edits.
    if (Math.min(x, y) - first !== 1 || Math.max(x, y) - first > 3) return;
    const start = a[first]!.index, end = a[x - 1]!.index + a[x - 1]!.segment.length;
    const left = b[first]!.index, right = b[y - 1]!.index + b[y - 1]!.segment.length;
    if (spoken.slice(0, start) !== edited.slice(0, left) || spoken.slice(end) !== edited.slice(right)) return;
    const heard = spoken.slice(start, end), write = edited.slice(left, right);
    if (![heard, write].every(s => /\p{L}/u.test(s) && !/[^\p{L}\p{M}\p{N}_ .’'-]/u.test(s))) return;
    // A multi-word proposal is only a join or split. A new opening such
    // as "Please meet" in place of "Meet" is an insertion.
    const joined = (s: string) => s.toLowerCase().replace(/[ .’'-]/gu, "");
    if (x !== y && joined(heard) !== joined(write)) return;
    return vocabulary([{ heard, write }])[0];
}
