import { expect, test } from "bun:test";
import { MarkdownRenderer } from "../gui/src/lib/markdown";
import { terminalLinks } from "../gui/src/lib/terminal-links";
import { markdown } from "../mobile/core/src/md";

function links(text: string, file: (path: string) => string | null | undefined) {
    const desktop = new MarkdownRenderer(), pending = new Set<string>();
    const asked: [string[], string[]] = [[], []];
    const ask = (index: 0 | 1) => (path: string) => {
        asked[index].push(path);
        return file(path);
    };
    const html = desktop.segments(text, false, ask(0)).map((s) => s.kind === "html" ? s.html : "").join("");
    const blocks = markdown(text, { lookup: ask(1), pending });
    const files = blocks.flatMap((row) => row.k === "p" ? row.r.filter((r) => r.f) : []);
    // Desktop checks both a reply cache and a block cache. The distinct paths and their order must agree.
    expect({ text, paths: [...new Set(asked[1])] }).toEqual({ text, paths: [...new Set(asked[0])] });
    expect([...pending]).toEqual([...desktop.pending]);
    return { html, files, blocks, asked: asked[0], mobile: asked[1], pending };
}

test("a reply opens the same file at the same line on both screens", () => {
    for (const [text, path] of [
        ["See (src/page.ts:7:3), please.", "src/page.ts"],
        ["See `src/with space.ts:7`", "src/with space.ts"],
        ["[See](src/with%20space.ts#L7C3)", "src/with space.ts"],
        ["[See](file:///tmp/notes.md#L7)", "/tmp/notes.md"],
        ["[See](file://localhost/tmp/notes.md#L7)", "/tmp/notes.md"],
    ] as const) {
        const { html, files, asked } = links(text, (p) => "/found" + (p.startsWith("/") ? p : "/" + p));
        expect(asked).toEqual([path]);
        expect(files).toHaveLength(1);
        expect(files[0]?.l).toBe(7);
        expect(html).toContain(`data-file="${files[0]!.f}" data-line="7"`);
    }
});

test("a label, code or punctuation inside another link never triggers a second lookup", () => {
    for (const text of [
        "[src/readme.md](#chapter)", "[**src/readme.md**](https://example.com)",
        "[`src/readme.md`](//example.com/x)", "[See](file://other.example/a.ts)",
        "[See](//example.com/src/page.ts)", "[src/no.ts](mailto:me@example.com)",
        "See &lt;src/main.ts&gt;",
    ]) {
        const { asked, files } = links(text, () => undefined);
        expect(asked).toEqual([]);
        expect(files).toEqual([]);
    }
    const pending = links("[src/ignore.ts](src/actual.ts)", () => undefined);
    expect([...pending.pending]).toEqual(["src/actual.ts"]);
    expect(pending.files).toEqual([]);
    const known = links("[src/ignore.ts](src/actual.ts)", () => "/found.ts");
    expect(known.files).toMatchObject([{ t: "src/ignore.ts", f: "/found.ts" }]);
    expect(known.pending.size).toBe(0);
    expect(known.html).toContain('data-file="/found.ts"');
});

test("both readers bound lookups in a long paragraph and leave punctuation outside links", () => {
    const names = Array.from({ length: 210 }, (_, i) => `src/page-${i}.ts`);
    const reply = names.map((name) => `(${name}),`).join(" ");
    const { html, files, asked, mobile } = links(reply, (p) => "/found/" + p);
    expect(asked).toEqual(names.slice(0, 200));
    expect(mobile).toEqual(asked);
    expect(files.map((r) => r.t)).toEqual(asked);
    expect(html.match(/class="md-file"/g)).toHaveLength(200);
});

test("the terminal panel accepts the same ranges as a reply alongside compiler positions", () => {
    for (const text of ["src/a.ts:17-20", "src/a.ts#L17C3-L20C2", "src/a.ts(17,3)"]) {
        const [link] = terminalLinks(`At ${text}.`);
        expect(link).toMatchObject({ kind: "path", path: "src/a.ts", line: 17, start: 3, end: 3 + text.length });
        if (!text.includes("-20")) expect(link).toHaveProperty("col", 3);
    }
});

test("a percent in a local image name works without treating remote addresses as paths", () => {
    const local = links("![Progress](100%.png)", () => null);
    expect(local.html).toContain(`data-image-file="100%.png"`);
    expect(local.blocks).toEqual([{ k: "img", f: "100%.png", alt: "Progress" }]);
    for (const target of ["//example.com/100%.png", "https://example.com/100%.png", "file://other.example/100%.png"]) {
        const result = links(`![Progress](${target})`, () => null);
        expect(result.html).not.toContain("<img");
        expect(result.blocks[0]?.k).not.toBe("img");
    }
});
