// What's handed to Swift, as text. Nothing is imported here: the shims use it before anything else is loaded.

/**
 * As JSON Swift can read. A text cut within a character (an emoji's first half) has a half with no other, which Swift's
 * reader takes for no JSON at all: the whole screen would stay empty for it.
 */
export function toJson(v: unknown): string {
    const json = JSON.stringify(v ?? null);
    // Whole characters are written as they are, so one escaped is a half; after a pair of backslashes it's only text.
    return json.includes("\\ud") ? json.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/g, (m) => (m === "\\\\" ? m : "\ufffd")) : json;
}
