// The page a CLI's sign-in wants opened, from what it prints.

/** An address only the machine that says it reaches. */
export const own = (u: URL) => /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.localhost)$/.test(u.hostname);

/** The sessions whose sign-in was started here: its page opens by itself, once. Another device's doesn't. */
export const startedHere = new Set<string>();

/** Said to be one, or one as they look ("Enter AB12-CD34 at …"). Not "Claude Code". */
const CODE = /\bcode\b|\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;
/**
 * The page, once its whole link is printed; null when what's printed is to be read first (a code to type on the page),
 * undefined while there's none yet. Not a link to the machine itself: that's where the page calls back.
 */
export function signInPage(printed: string): string | null | undefined {
    // A link's text may be cut or styled: what it leads to is said beside it.
    const text = printed.replace(/\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g, " $1 ").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ");
    for (const m of text.matchAll(/https?:\/\/[^\s\x1b\x07]+(?=\s)/g)) {
        if (!URL.canParse(m[0]) || own(new URL(m[0]))) continue;
        return CODE.test(text.slice(0, m.index)) ? null : m[0];
    }
    return undefined;
}
