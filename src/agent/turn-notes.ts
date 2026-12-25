// The words Cavvy adds around a turn: reminders, mode and model notes, the names of messages from other sessions.

import { redactedLine } from "../util/redact";
import type { ToolDisplay } from "../tools/types";
import { notReadOnly } from "../permissions/read-only";
import { promptNotes } from "./checkpoints";
import { MODE_INFO } from "../permissions/modes";
import type { PermissionMode } from "../permissions/modes";
import type { Wake } from "./wakes";
import { pastedTexts } from "../providers/files";
import type { UserContent, TextPart, Message } from "../providers/types";

/** Messages steered with, as one text: one with only images or files adds none. */
export function joinSteered(texts: readonly string[], sep: string): string {
    return texts.filter((t) => t.trim()).join(sep);
}

/** A prompt's words as hooks and checkpoints read them: its text parts, then pasted texts. */
export function promptTextOf(content: readonly UserContent[]): string {
    return [...content.filter((p): p is TextPart => p.type === "text").map((p) => p.text), ...pastedTexts(content)].join("\n");
}

/** A message from another session that joined a turn, as kept with it (meta.peers). */
export type PeerNote = { from: { id: string; title: string }; text: string };

/** Names one message from another session in the turn's events (peer_message, peer_withdrawn). */
export function peerKey(w: Wake): string {
    return `${w.from?.id ?? ""}:${w.at}`;
}

export function reminder(text: string): TextPart {
    return { type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` };
}

/** Notes that say where something is now: only the latest of each kind matters. */
export type StateKind = "mode" | "model";

export interface PendingNote {
    text: string;
    kind?: StateKind;
    /** For a state note: where it was when the model last heard ("" when that's unknown, after a rewind). */
    from?: string;
}

/** `own`: an agent CLI's model, whose CLI has its own way to present a plan and tells it. */
export const planNote = (own: boolean) =>
    `Plan mode is now active. The user wants you to research and plan before changing anything. Do not edit files, run commands that change state, or commit; those tools will be refused. Explore with read-only tools, then present your plan${own ? "" : " with the ExitPlanMode tool"}. If the user only asked a question, just answer it.`;

/**
 * What a mode means, for a model whose tools Cavvy checks. An agent CLI runs in its own counterpart of the mode
 * (BackendPermission.ownMode), which asks for other things than Cavvy's does: it hears the mode's name only.
 */
export function modeMeaning(to: PermissionMode, own: boolean): string {
    return own ? "." : `: ${MODE_INFO[to].description}`;
}

/** What the model hears when the mode went from `from` (as it last heard) to `to`. */
export function modeNote(from: string, to: PermissionMode, own = false): string {
    if (to === "plan") return planNote(own);
    if (from === "plan") return `Plan mode has ended. The permission mode is now "${MODE_INFO[to].label}"; you can make changes again.`;
    return `The user switched the permission mode to "${MODE_INFO[to].label}"${modeMeaning(to, own)}`;
}

/** Which state a note (a reminder's text) reports, this version's wording or an earlier one's. */
export function stateKind(note: string): StateKind | undefined {
    if (/^(Plan mode is now active\.|Plan mode has ended\.|The user switched the permission mode to |The permission mode is ")/.test(note)) return "mode";
    if (/^(The user switched the model to |You are running as )/.test(note)) return "model";
    return undefined;
}

/**
 * A message without its notes on the mode or model: in the transcript a
 * backend is given of turns it missed they're stale ("You are now running
 * as" another model), and its own turn says where things are now.
 */
export function withoutStateNotes(m: Message): Message {
    if (m.role !== "user") return m;
    const content = m.content.filter((p) => p.type !== "text" || !promptNotes({ ...m, content: [p] }).some((n) => stateKind(n)));
    return content.length === m.content.length ? m : { ...m, content };
}

/**
 * What a read-only agent hears when it tries to change something. For a
 * command: what in it isn't read-only (so it doesn't send the same command
 * again), and which ones do run.
 */
export function readOnlyRefusal(toolName: string, command?: string, why?: string): string {
    if (toolName !== "Bash") return "This is a read-only agent: that action isn't allowed. Report what should be changed instead.";
    const what = why ?? (command !== undefined ? notReadOnly(command) : undefined);
    return `This is a read-only agent, and ${what ?? "this command isn't read-only"}. Only read-only commands run: plain commands such as cat, rg, wc or git log, and pipes of them, with no loops, subshells, $(…) or > redirects. Tests, builds and scripts don't run either. Leave out or replace just that part, or report what should be run or changed instead.`;
}

/** A /goal command, which a CLI backend runs as its own. */
export const GOAL_COMMAND = /^\s*\/goal(\s|$)/i;

/** Longest summary a permission prompt shows: it heads the prompt, so the rest of what's asked stays in view. */
export const MAX_PREVIEW_SUMMARY = 200;

/**
 * A preview's summary as the prompts show it: one plain line, redacted and bounded (redactedLine). Part of it can come
 * from the model (a title, an element's name), which mustn't fake or hide what's asked.
 */
export function oneLineSummary(d: ToolDisplay | undefined): ToolDisplay | undefined {
    return d?.summary ? { ...d, summary: redactedLine(d.summary, MAX_PREVIEW_SUMMARY) } : d;
}
