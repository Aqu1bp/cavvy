import type { Tokens } from "marked";
import { codeLanguage, type CodeLanguage } from "../util/code-language";

const titles: Partial<Record<CodeLanguage, string>> = {
    typescript: "TypeScript", tsx: "TSX", javascript: "JavaScript", jsx: "JSX", python: "Python", rust: "Rust", go: "Go",
    shellscript: "Shell", json: "JSON", yaml: "YAML", toml: "TOML", markdown: "Markdown", html: "HTML", css: "CSS",
    sql: "SQL", diff: "Diff", swift: "Swift", kotlin: "Kotlin", java: "Java", c: "C", cpp: "C++", csharp: "C#",
    ruby: "Ruby", php: "PHP", powershell: "PowerShell", dockerfile: "Dockerfile", terraform: "Terraform", xml: "XML",
};

/** Leave an unfamiliar tag as written. The painter always gets the tag itself. */
export function codeTitle(tag: string): string {
    if (tag.toLowerCase() === "console") return "Console";
    const name = codeLanguage(tag);
    return (name && titles[name]) ?? tag;
}

/** A closing marker must be on a line of its own, at least as long as the opener. */
export function closesFence(line: string, fence: { char: string; len: number }): boolean {
    const marker = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    return !!marker && marker[0] === fence.char && marker.length >= fence.len;
}

export function closedFence(code: Tokens.Code): boolean {
    if (code.codeBlockStyle === "indented") return false;
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(code.raw)?.[1];
    if (!opener) return false;
    const raw = code.raw.trimEnd();
    const newline = raw.lastIndexOf("\n");
    return newline >= 0 && closesFence(raw.slice(newline + 1), { char: opener[0]!, len: opener.length });
}

export function codeInfo(code: Tokens.Code, streaming: boolean) {
    return { lang: code.lang?.trim().split(/\s/, 1)[0] ?? "", open: streaming && !closedFence(code) };
}
