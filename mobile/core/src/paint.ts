// The window's own highlighter (gui/src/lib/highlight-core.ts), alone in a script of its own: Swift runs it on a
// thread of its own, as the window runs it in a worker, so colouring a long file holds nothing up.

import { langOf } from "../../../gui/src/lib/format";
import { highlightLines, limits } from "../../../gui/src/lib/highlight-core";

limits.line = 5000;

/** What a token is, by the class the window gives it; 0 is plain text. */
const KINDS: Record<string, number> = { "sk-keyword": 1, "sk-string": 2, "sk-string-expression": 2, "sk-function": 3, "sk-comment": 4, "sk-constant": 5, "sk-link": 5, "sk-parameter": 6, "sk-punctuation": 6 };
const TOKEN = /<span(?: class="([^"]*)")?[^>]*>([^<]*)<\/span>|([^<]+)/g;
const plain = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Each line as lengths and kinds in turn: `[6, 1, 1, 0, …]`. */
export function runs(html: string): number[] {
    const out: number[] = [];
    for (const m of html.matchAll(TOKEN)) {
        const n = plain(m[2] ?? m[3] ?? "").length;
        const kind = KINDS[m[1]?.split(" ")[0] ?? ""] ?? 0;
        if (!n) continue;
        if (out.at(-1) === kind) out[out.length - 2]! += n;
        else out.push(n, kind);
    }
    return out;
}

/** `lang`: a language, or the file it's from. Null: it stays plain. */
(globalThis as unknown as { paint: unknown }).paint = (code: string, lang: string, done: (lines: string) => void) => {
    void highlightLines(code, lang.includes("/") || lang.includes(".") ? langOf(lang) : lang).then(
        (lines) => done(JSON.stringify(lines?.map(runs) ?? null)),
        () => done("null"),
    );
};
