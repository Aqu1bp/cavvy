// What the message box reads as you type, for the list above it: the /command, $skill or @mention at the caret,
// read as the desktop's composer reads them (gui/src/components/Composer.tsx); and what a picked mention puts in.

import type { CommandInfo, McpResourceInfo } from "@shared/protocol";
import { skillToken } from "../../../gui/src/lib/commands";

/** What's being typed at the caret that the list answers: a /command (the whole box), a $skill or an @mention (from `start` to the caret, `end`). */
export type Token = { kind: "command"; query: string } | { kind: "skill" | "file"; query: string; start: number; end: number };

export type Suggestion = { kind: "command"; cmd: CommandInfo; skill?: boolean } | { kind: "file"; path: string } | { kind: "resource"; res: McpResourceInfo };

/** The token at the caret, read as the desktop's composer reads it. */
export function tokenAt(text: string, caret: number): Token | undefined {
    if (/^\/\S*$/.test(text)) return { kind: "command", query: text.slice(1).toLowerCase() };
    const upto = text.slice(0, Math.min(caret, text.length));
    const skill = skillToken(upto);
    if (skill) return { kind: "skill", query: skill.query, start: skill.start, end: upto.length };
    const m = upto.match(/(?:^|\s)@("?[^\s"]*)$/);
    if (m) return { kind: "file", query: m[1]!.replace(/^"/, ""), start: upto.length - m[1]!.length - 1, end: upto.length };
    return undefined;
}

export const sameToken = (a: Token | undefined, b: Token | undefined) =>
    a === b || (!!a && !!b && a.kind === b.kind && a.query === b.query && (a.kind === "command" || (b.kind !== "command" && a.start === b.start && a.end === b.end)));

/** What goes in the box for a mention: `@path` (quoted with a space in it), then a space, except after a folder, whose files come next. */
export function mentionText(item: Exclude<Suggestion, { kind: "command" }>): string {
    if (item.kind === "resource") return `@${item.res.mention} `;
    const path = item.path.includes(" ") ? `"${item.path}"` : item.path;
    return `@${path}${item.path.endsWith("/") ? "" : " "}`;
}
