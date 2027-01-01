import { expect, test } from "bun:test";
import { langOf } from "../src/util/code-language";
import { highlightLines } from "../gui/src/lib/highlight-core";
import { langFromPath, normalizeLang } from "../src/ui/highlight";

test.each([
    ["src/ui/app.MTS", "typescript", "js"],
    ["tools\\source.cTs", "typescript", "js"],
    ["header.hh", "cpp", "c"],
    ["script.kts", "kotlin", "c"],
    ["run.ps1", "powershell", "sh"],
    ["docker/Dockerfile.dev", "dockerfile", "sh"],
    ["dir\\Dockerfile", "dockerfile", "sh"],
    ["GNUmakefile", "make", "sh"],
    [".env.local", "shellscript", "sh"],
    [".environment.ts", "typescript", "js"],
    ["win\\repo\\.zshrc", "shellscript", "sh"],
    ["logo.SVG", "xml", "html"],
    ["example.plist", "xml", "html"],
    ["query.psql", "sql", "sql"],
    ["review.patch", "diff", "diff"],
    ["code.ipynb", "json", "json"],
    ["rules.tf", "terraform", undefined],
    ["docs.md", "markdown", undefined],
] as const)("%s uses the same language as its code block", (path, name, family) => {
    expect(langOf(path)).toBe(name);
    expect(langFromPath(path)).toBe(family);
    expect(normalizeLang(name)).toBe(family);
});

test("directories, unknown types and inherited names stay plain", async () => {
    for (const path of ["js", "dir.ts/file", "src.mts\\noext", "a.rs/", ".environment", "p.constructor", "__proto__", "a.unknown"]) {
        expect(langOf(path)).toBeUndefined();
        expect(langFromPath(path)).toBeUndefined();
    }
    for (const tag of ["constructor", "__proto__", "foo"]) {
        expect(normalizeLang(tag)).toBeUndefined();
        expect(await highlightLines("const x = 1", tag)).toBeUndefined();
    }
});

test("a file, a mixed-case tag with spaces and a short alias load the same grammar", async () => {
    for (const [name, aliases, code, token] of [
        ["typescript", [langOf("app.mts"), " TS ", "cTs"], "const one: number = 1", "sk-constant"],
        ["dockerfile", [langOf("docker\\Dockerfile.dev"), "docker"], "FROM alpine", "sk-keyword"],
        ["terraform", [langOf("deploy.tf"), "tf"], 'variable "location" {}', "sk-function"],
    ] as const) {
        // Compiling a grammar can use the first line's time limit. Check its text, then
        // compare colours on a different input so the line cache can't answer for it.
        const cold = await highlightLines(code + " ", name);
        expect(cold?.[0]?.replace(/<[^>]*>/g, "")).toBe(code + " ");
        const lines = await highlightLines(code, name);
        expect(lines?.[0]).toContain(token);
        if (name === "typescript") expect(lines?.[0]).toContain("sk-keyword");
        for (const tag of aliases) {
            expect(tag).toBeDefined();
            expect(await highlightLines(code, tag)).toEqual(lines);
        }
    }
});
