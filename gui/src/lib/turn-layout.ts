// How a turn is split into notices, work and the answer, before either app draws it.
import type { Block, NoticeBlock, SessionState, Turn } from "@shared/protocol";
import { groupBlocks, type Item } from "./activity";
import type { Seg } from "./live-line";
import { hasReply } from "../../../src/transcript/response";
import { hasErrorCard, hasLimitCard, leadingNotices, quietBlocks, quietWake, shownBlocks } from "../../../src/transcript/notices";

/** Only notices can confirm which files mentioned in the prompt were attached. */
export const promptNotices = (blocks: readonly Block[]) => blocks.flatMap((b) => (b.t === "notice" ? [b.text] : []));

/** A wake has no prompt row. What woke the turn is the first line of its work, or a line above the reply. */
export function wakeNotice(prompt: Turn["prompt"], id = "prompt"): NoticeBlock | null {
    return quietWake(prompt) ? { t: "notice", id, level: "info", text: prompt!.text, wake: true } : null;
}

export function turnItems(turn: Turn, last: boolean, wake = wakeNotice(turn.prompt)): Item[] {
    const rows = groupBlocks(quietBlocks(shownBlocks(turn.blocks), !!wake, last));
    return wake && rows.length ? [{ kind: "block", block: wake }, ...rows] : rows;
}

/** Indices keep the mounted rows in place as the content of a segment changes.
 * The log folds away the steps and interim text through the last step. */
export function workLog(segments: Seg<Item>[]) {
    const end = segments.findLastIndex((s) => s.kind === "work") + 1;
    const lead = end ? leadingNotices(segments) : 0;
    const inside: number[] = [];
    const outside: number[] = [];
    const all: number[] = [];
    for (let i = lead; i < segments.length; i++) {
        const s = segments[i]!;
        (i < end && (s.kind === "work" || s.interim) ? inside : outside).push(i);
        all.push(i);
    }
    return { lead, inside, outside, all };
}

export function sameLog(a: ReturnType<typeof workLog> | undefined, b: ReturnType<typeof workLog>) {
    return !!a && a.lead === b.lead && a.all.length === b.all.length && a.inside.length === b.inside.length && a.inside.every((n, i) => n === b.inside[i]);
}

export const END_TEXT: Partial<Record<Turn["status"], string>> = {
    aborted: "Stopped",
    error: "Stopped with an error",
    denied: "Stopped after a declined tool call",
    max_turns: "Stopped at the turn limit",
    blocked: "Blocked by a hook",
};

/**
 * How a command's row ends when its turn ended and it didn't: what the row says first (src/backends/codex-live.ts,
 * which leaves one running). It stays in the conversation, so it tells later that the turn's command outlived it.
 */
const LEFT_RUNNING = "Still running in the background";

/**
 * How a stopped turn's line reads. A command it started can outlast it (Codex leaves one running; any CLI's
 * background command does): then the line says so.
 */
export function turnEnd(turn: Turn, state: Pick<SessionState, "backgroundTasks">): string | undefined {
    if (turn.status === "error" && hasErrorCard(turn.blocks)) return;
    if (turn.status !== "aborted") return END_TEXT[turn.status];
    const calls = new Set(turn.blocks.flatMap((b) => (b.t === "tool" ? [b.id] : [])));
    const left = (state.backgroundTasks ?? []).filter((t) => t.kind === "shell" && t.toolUseId !== undefined && calls.has(t.toolUseId));
    if (left.some((t) => t.status === "running")) return "Stopped. A command it started is still running.";
    // It ran on past the stop, however it ended since (by itself, by the user's Stop, with Cavvy). The list of what
    // ran is only kept a while: the command's own row says so for good (LEFT_RUNNING).
    const after = left.some((t) => turn.endedAt !== undefined && (t.endedAt ?? 0) > turn.endedAt);
    if (after || turn.blocks.some((b) => b.t === "tool" && b.output?.startsWith(LEFT_RUNNING))) return "Stopped. A command it started ran on after that.";
    return END_TEXT.aborted!;
}

/** Actions under a finished reply. When a limit stopped it before it said a
 * word, the card stands alone. Each client knows whether it can fork here. */
export function turnFooter(turn: Turn, canFork: boolean) {
    const copy = hasReply(turn.blocks);
    const fork = canFork && !turn.archived;
    if (!copy && ((!fork && !turn.endedAt) || hasLimitCard(turn.blocks))) return;
    return { copy, fork, at: turn.endedAt };
}
