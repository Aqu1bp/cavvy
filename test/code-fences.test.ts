import { expect, test } from "bun:test";
import { MarkdownRenderer, settle } from "../src/transcript/markdown";
import { markdown } from "../mobile/core/src/md";
import { renderMarkdown } from "../src/ui/markdown";
import { stripAnsi } from "../src/ui/ansi";

for (const [marker, line] of [["````", "```"], ["~~~", "```"], ["```", "text ~~~"], ["~~~", "x~~~"]] as const) {
    test(`${marker} stays open through ${line} in the same reply`, () => {
        const id = marker + line;
        const desktop = new MarkdownRenderer();
        const start = marker + "cts title\nconst answer = 7;\n" + line + "\n";
        const body = start + "const more = 8;\n";
        const end = body + marker + marker[0] + "  ";
        for (const [source, open] of [[start, true], [body, true], [end, false]] as const) {
            const window = desktop.segments(source, true)[0];
            const phone = markdown(source, { streaming: true, id })[0];
            expect(window?.kind).toBe("code");
            expect(phone?.k).toBe("code");
            if (window?.kind !== "code" || phone?.k !== "code") throw Error("Missing block");
            expect(window.lang).toBe("cts");
            expect(phone.lang).toBe(window.lang);
            expect(phone.text).toBe(window.code);
            expect(window.open).toBe(open);
            expect(!!phone.open).toBe(open);
        }
        for (const suffix of [marker, marker + "  ", marker + marker[0] + "\n"]) {
            expect(settle(body + suffix)).toBe(body + suffix);
        }
        const complete = markdown(body, { id })[0];
        expect(complete?.k === "code" && !complete.open).toBe(true);
        const lines = renderMarkdown(end, 120).map(stripAnsi);
        expect(lines).toContain(line);
        expect(lines).toContain("const more = 8;");
    });
}

test("the phone preserves the syntax tag when displaying a heading", () => {
    for (const [tag, heading] of [["cts", "TypeScript"], ["c#", "C#"], ["sql", "SQL"], ["tsx", "TSX"], ["console", "Console"], ["custom-mode", "custom-mode"], ["constructor", "constructor"], ["", ""]] as const) {
        const code = markdown("```" + tag + "\nkeep & copy\n```")[0];
        expect(code?.k).toBe("code");
        if (code?.k !== "code") throw Error("Missing code");
        expect(code.lang).toBe(tag);
        expect(code.title ?? code.lang).toBe(heading);
        expect(code.text).toBe("keep & copy");
    }
});
