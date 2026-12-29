// A reply's single line breaks (src/transcript/markdown.ts): models put one thing on each line, so they're kept, as the
// terminal keeps them. A Markdown file's own lines flow on: the file's view hides the breaks (styles/files.css).

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MarkdownRenderer } from "../gui/src/lib/markdown";

const html = (r: InstanceType<typeof MarkdownRenderer>, text: string, streaming = false, lookup?: () => null) =>
    r.segments(text, streaming, lookup).map((s) => (s.kind === "html" ? s.html : s.code)).join("").replace(/\n/g, "").replaceAll('<br class="soft">', "↵");
const drawn = (text: string, lookup?: () => null) => html(new MarkdownRenderer(), text, false, lookup);

test("each line of a paragraph, a list item and a quote stays a line; nothing else gains one", () => {
    for (const lookup of [undefined, () => null]) {
        expect(drawn("one\ntwo\nthree", lookup)).toBe("<p>one↵two↵three</p>");
        expect(drawn("**Name**\nsee `a.ts`\nand src/b.ts\n", lookup)).toBe("<p><strong>Name</strong>↵see <code>a.ts</code>↵and src/b.ts</p>");
        expect(drawn("- a\n  b\n- c", lookup)).toBe("<ul><li>a↵b</li><li>c</li></ul>");
        expect(drawn("> a\n> b", lookup)).toBe("<blockquote><p>a↵b</p></blockquote>");
        // One asked for in Markdown's own way isn't doubled; a new paragraph, a table and code have none.
        expect(drawn("a  \nb\n\nc", lookup)).toBe("<p>a<br>b</p><p>c</p>");
        expect(drawn("```\na\nb\n```\n\n| a |\n|---|\n| 1 |", lookup)).not.toContain("↵");
        expect(drawn("a & b &amp; <b>\nc", lookup)).toBe("<p>a &amp; b &amp; &lt;b&gt;↵c</p>");
    }
});

test("while it's written it reads as it will once it's done, a character at a time", () => {
    const text = "Rain taps the glass,\nthe **gutters** sing.\nA `puddle` holds\nthe sky.\n\n- one\n  more\n- two\n";
    const r = new MarkdownRenderer();
    for (let i = 1; i <= text.length; i++) expect({ i, seen: html(r, text.slice(0, i), true) }).toEqual({ i, seen: html(new MarkdownRenderer(), text.slice(0, i), true) });
    expect(html(r, text)).toBe(drawn(text));
});

test("a Markdown file's view hides them", () => {
    expect(readFileSync(new URL("../gui/src/styles/files.css", import.meta.url), "utf8")).toMatch(/\.fv-md br\.soft \{\s*display: none;\s*\}/);
});
