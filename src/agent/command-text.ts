import { withoutReviewQuotes } from "../util/review-quotes";

// Shared with the graphical composer. Keep this module independent of the file system.

/** The terminal keeps a draft that may become a command apart from the queued prompts. */
export const slashDraft = (text: string) => text.startsWith("/") && !text.startsWith("//");

/** "//", absolute paths and filenames are messages. Only look at the first word while typing. */
function firstWord(text: string) {
    const m = /^\s*\/(\S+)/.exec(text);
    const word = m?.[1];
    return word && !word.includes("/") && !word.includes(".") ? m : undefined;
}

export function slashName(text: string): string | undefined {
    return firstWord(text)?.[1]!.toLowerCase();
}

export function slashCommand(text: string): { name: string; args: string } | undefined {
    const m = firstWord(text);
    if (m) return { name: m[1]!.toLowerCase(), args: text.slice(m[0].length).trim() };
}

/**
 * `text` as words to an agent CLI, which may read any that starts with "/" as a command of its own (OpenCode and Grok
 * trim it first; one they don't have gets no answer from the model). A zero-width space, which trimming leaves, goes
 * before it, and a space so it isn't part of a path.
 */
export function asWords(text: string): string {
    return /^\s*\//.test(text) ? `\u200b ${text}` : text;
}

/**
 * The command names an agent CLI lists as its own (Claude Code's system/init
 * slash_commands: its built-ins, skills and plugins), bounded and checked like
 * custom commands' names.
 */
export function cliCommandNames(v: unknown): string[] | undefined {
    if (!Array.isArray(v)) return undefined;
    return v
        .slice(0, 1000)
        .filter((n): n is string => typeof n === "string" && n.length <= 100)
        .map((n) => n.replace(/^\//, "").toLowerCase())
        .filter((n) => /^[a-z0-9_][a-z0-9:_-]*$/.test(n));
}

/** Skills the model will be told about. Offsets point into the unchanged draft. */
export function* skillReferences(text: string) {
    if (!text.includes("$")) return;
    for (const m of withoutReviewQuotes(text, true).matchAll(/(^|[\s(])\$([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=[\s.,;:!?)]|$)/g)) {
        const raw = m[2]!.replace(/:+$/, "");
        if (!/[a-z]/.test(raw)) continue; // A shell variable ($HOME) or price ($5).
        const start = m.index! + m[1]!.length;
        yield { name: raw.toLowerCase(), start, end: start + 1 + raw.length };
    }
}
