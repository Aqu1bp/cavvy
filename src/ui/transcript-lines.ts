// How parts of the conversation look, one line at a time.

import type { ToolDisplay } from "../tools/types";
import { redact } from "../util/redact";
import { textOf, type TodoItem, type Message, type TextPart } from "../providers/types";
import { stripAnsi } from "../util/ansi-text";
import { inline } from "./markdown";
import { theme, strike, truncate, bold, wrapLine, width } from "./ansi";
import type { Tool } from "../tools/types";
import { BULLET } from "./components";

/** A reply's rendered lines, as they're printed while streaming. */
export function assistantLines(lines: string[]): string[] {
    return lines.flatMap((l, i) => (i === 0 ? ["", `${BULLET} ${l}`] : [`  ${l}`]));
}

/** A call's display without the secrets in it: a diff's file text, a preview. */
export function shownDisplay(d: ToolDisplay): ToolDisplay {
    return {
        ...d,
        ...(d.summary !== undefined ? { summary: redact(d.summary) } : {}),
        ...(d.body !== undefined ? { body: redact(d.body) } : {}),
        ...(d.diff ? { diff: { path: d.diff.path, before: redact(d.diff.before), after: redact(d.diff.after) } } : {}),
    };
}

export function displayTitle(title: string, tool?: Tool<any>): string {
    if (!tool) return title;
    // "Edit(src/x.ts)" reads better as "Update(src/x.ts)"
    if (tool.name === "Edit" || tool.name === "MultiEdit") return title.replace(/^(Multi)?Edit\(/, "Update(");
    return title;
}

export function renderTodos(todos: TodoItem[], cols: number): string[] {
    return todos.map((todo, i) => {
        const t = { status: todo.status, text: redact((todo.status === "in_progress" ? todo.activeForm : undefined) ?? todo.content) };
        const prefix = i === 0 ? "  ⎿  " : "     ";
        if (t.status === "completed") return theme.muted(prefix) + theme.success("☒ ") + strike(theme.muted(truncate(t.text, cols - 10)));
        if (t.status === "in_progress") return theme.muted(prefix) + theme.accent("◼ ") + bold(truncate(t.text, cols - 10));
        return theme.muted(prefix) + "☐ " + truncate(t.text, cols - 10);
    });
}

/**
 * Thinking as it's shown: its markdown styled (Codex's summaries open with a **bold** title), wrapped to fit
 * beside the ✻. Links aren't terminal hyperlinks: thinking is cut to its last lines, which could drop a link's end.
 */
export function thinkingLines(text: string, cols: number): string[] {
    // Escape codes in the model's own text (a raw hyperlink, a color) are taken out first, for the same reason.
    return text.split("\n").flatMap((l) => wrapLine(inline(stripAnsi(l), false), cols - 4));
}

/** A muted rule across the width with a label: where the resumed history starts and ends. */
export function historyRule(label: string, cols: number): string {
    const head = `── ${truncate(label, Math.max(10, cols - 8))} `;
    return theme.subtle(head + "─".repeat(Math.max(2, cols - 2 - width(head))));
}

/**
 * A Claude Code or Codex turn's text without the note that closes it, "[Codex used: Bash(…), Edit(…)]",
 * and the actions the note lists. The note is the message's last text part (or that part's last
 * paragraph), on one line: a mention of one in the reply itself is just text.
 */
export function splitActionsNote(m: Message): { text: string; actions: string[] } {
    const parts = (m.content as Message["content"][number][]).filter((p): p is TextPart => p.type === "text");
    const last = parts.at(-1)?.text.trimEnd() ?? "";
    const note = /(?:^|\n\n)\[([\w][\w .-]*) used: ([^\n]*)\]$/.exec(last);
    if (!note) return { text: textOf(m).trim(), actions: [] };
    // Each action starts with a tool's name and "(": split on the commas before one.
    const actions = note[2]!.split(/, (?=(?:and \d+ more$|[\w.-]+\())/).map((a) => a.trim()).filter(Boolean);
    const text = [...parts.slice(0, -1).map((p) => p.text), last.slice(0, note.index)].join("").trim();
    return { text, actions };
}
