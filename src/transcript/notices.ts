// How a notice reads (#426): what it is decides how it's drawn (TurnView's Notice), and what it says is the least
// that only words can say. Plain functions of the block and the time (no DOM, so they're tested from test/).

import { stoppedText, switchWord, type Block, type NoticeBlock, type NoticeLimit, type ScheduleInfo } from "../server/protocol";
import { schedulePhase } from "../agent/schedule-info";
import { untilText } from "../util/time";
import { resetLabel, resetsBrief } from "../backends/limit-time";
import { answerReads, staysInTurn } from "./cards";

const CLI_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
export const cliName = (id: string, providers: readonly { id: string; name?: string }[]) => CLI_NAMES[id] ?? providers.find((p) => p.id === id)?.name ?? id;

/** A /goal verdict starts with its own mark (src/agent/goal.ts): shown as an icon instead. */
export const GOAL_MARK = /^([◎✓✗]) /;

/**
 * How a notice is drawn: a switch's line between turns, what a switch stopped on a line of its own (said after a
 * message came), a CLI's compaction as a rule, an info line, a warning's pill, an error's card.
 */
export type NoticeKind = "switch" | "stopped" | "compacted" | "info" | "warn" | "error";

export function noticeKind(b: NoticeBlock): NoticeKind {
    if (b.account) return "switch";
    if (b.stopped) return "stopped";
    if (b.compacted) return "compacted";
    return b.level;
}

/** A CLI's compaction, on its rule. */
export const COMPACTED_LABEL = "Context compacted";

/** The last turn's latest limit card: it's the one that says whether the session picks up again by itself (and changes that). */
function latestLimitCard(lastTurn: Block[] | undefined): Block | undefined {
    return lastTurn?.findLast((x) => x.t === "notice" && x.level === "error" && x.limit);
}

/** Whether this is the last turn's latest limit card (a turn since has moved on from it). */
export function isLatestLimitCard(b: NoticeBlock, lastTurn: Block[] | undefined): boolean {
    return Boolean(b.limit) && latestLimitCard(lastTurn)?.id === b.id;
}

/**
 * The resume waiting to pick the session up again, if this limit's card is the one to show it: the card is the last
 * turn's latest limit. If a CLI reports back in a turn of its own, the composer lists the pending resume.
 */
export function waitingResume(b: NoticeBlock, lastTurn: Block[] | undefined, schedules: ScheduleInfo[] | undefined): (ScheduleInfo & { nextAt: number }) | undefined {
    if (b.level !== "error" || !b.limit) return undefined;
    const resume = schedules?.find((s) => s.kind === "resume");
    if (resume?.nextAt === undefined) return undefined;
    return isLatestLimitCard(b, lastTurn) ? (resume as ScheduleInfo & { nextAt: number }) : undefined;
}

/** The schedules the composer lists: a waiting resume is the limit card's to show, when there is one. */
export function listedSchedules(schedules: ScheduleInfo[], lastTurn: Block[] | undefined): ScheduleInfo[] {
    return latestLimitCard(lastTurn) ? schedules.filter((s) => s.kind !== "resume") : schedules;
}

/** "3:40 PM" today, "Thu 3:40 PM" on another day. */
export function untilLabel(ms: number, now: number): string {
    return resetsBrief(resetLabel(ms, now, true));
}

/** A limit card shows a clock time until the job is waiting for the current turn. */
export function continuationLabel(s: ScheduleInfo & { nextAt: number }, now: number, countdown = false): string {
    if (schedulePhase(s) === "due") return "Continues when this turn ends";
    const time = `Continues at ${untilLabel(s.nextAt, now)}`;
    return countdown && s.nextAt - now >= 60_000 ? `${time} · in ${untilText(s.nextAt, now)}` : time;
}

/** A window's name in a sentence: "5-hour", "weekly". */
function windowWord(w: string): string {
    return /^[A-Z][a-z]/.test(w) ? w.charAt(0).toLowerCase() + w.slice(1) : w;
}

/**
 * A limit, in a few words: stopping the turn, "Second is out of its 5-hour limit until 3:40 PM"; on credits, "Using
 * credits until 3:40 PM"; reached, "5-hour limit reached".
 */
export function limitTitle(l: NoticeLimit, level: NoticeBlock["level"], now: number, timeSaid = false): string {
    const until = !timeSaid && l.resetsAt !== undefined && l.resetsAt > now ? ` until ${untilLabel(l.resetsAt, now)}` : "";
    if (level === "error") return `${l.name} is out of its ${l.window ? `${windowWord(l.window)} ` : "usage "}limit${until}`;
    if (l.credits) return `Using credits${until}`;
    return `${l.window ? `${l.window} limit` : "Usage limit"} reached`;
}

/** A warning's pill: its title, and what folds under it (none when the title is all of it). */
export function warnParts(b: NoticeBlock, now: number): { title: string; body?: string } {
    if (b.limit) return { title: limitTitle(b.limit, "warn", now) };
    if (b.title) return { title: b.title, ...(b.text.trim() ? { body: b.text } : {}) };
    return { title: b.text };
}

/** Where a CLI's or Cavvy's error names who stopped: "Claude Code stopped: API Error: 500 …". */
const STOPPED = /^([^\n:]{3,60}?(?:stopped|failed|error)):\s+([\s\S]+)$/i;

/** An error's card: one short sentence, and what was said with it (in monospace: a CLI's raw words). */
/** `timeSaid`: a limit's card says when it resets under its title, so the title doesn't. */
export function errorParts(b: NoticeBlock, now: number, timeSaid = false): { title: string; body?: string } {
    if (b.limit) return { title: limitTitle(b.limit, "error", now, timeSaid) };
    if (b.title) return { title: b.title, ...(b.text.trim() ? { body: b.text } : {}) };
    const m = STOPPED.exec(b.text.trim());
    return m ? { title: m[1]!, body: m[2]! } : { title: b.text };
}

/** A notice's text as runs of plain text and `code` (each odd one is code). */
export function codeRuns(text: string): string[] {
    const runs = text.split("`");
    // An unpaired backtick is just a backtick.
    if (runs.length % 2 === 0) return [text];
    return runs;
}

/** What a run of text reads as, its backticks gone where they mark code. */
export function plainOf(text: string): string {
    return codeRuns(text).join("");
}

/** A switch's line as it reads (find counts this): who, the word, then what it stopped. */
export function switchLine(b: NoticeBlock): string {
    const a = b.account!;
    const stopped = a.stopped ?? [];
    const sub = stopped.length ? stoppedText(stopped) : "";
    return [`${a.cli} · ${a.name} ${switchWord(a.how)}`, sub].filter(Boolean).join("\n");
}

/** A notice as it reads on the page, everything folded under it included (find.ts counts matches in this). */
export function noticeReads(b: NoticeBlock, now: number): string {
    if (b.answered) return answerReads(b.answered);
    switch (noticeKind(b)) {
        case "switch":
            return switchLine(b);
        case "stopped":
            return stoppedText(b.stopped!.tasks);
        case "compacted":
            return COMPACTED_LABEL;
        case "warn": {
            const w = warnParts(b, now);
            return [plainOf(w.title), w.body ? plainOf(w.body) : undefined, ...(b.details ?? [])].filter(Boolean).join("\n");
        }
        case "error": {
            const e = errorParts(b, now);
            return [plainOf(e.title), e.body ? plainOf(e.body) : undefined, ...(b.details ?? [])].filter(Boolean).join("\n");
        }
        default:
            return [plainOf(b.text), ...(b.details ?? [])].join("\n");
    }
}

/**
 * The blocks a turn shows. A limit that stopped the turn has a card that says it: the turn's earlier "limit reached"
 * warning goes (one on credits stays: it isn't the same news).
 */
export function shownBlocks(blocks: Block[]): Block[] {
    const stopped = blocks.some((b) => b.t === "notice" && b.level === "error" && b.limit);
    if (!stopped) return blocks;
    return blocks.filter((b) => !(b.t === "notice" && b.level === "warn" && b.limit && !b.limit.credits));
}

/** A turn started by a wake event (not by the user or another session): no row of its own; it folds into the work log. */
export function quietWake(prompt: { wake?: boolean; background?: true; from?: unknown } | undefined): boolean {
    return Boolean(prompt?.wake && !prompt.from);
}

/** Whether a compaction block has a summary to show (the server clears a CLI's old placeholder: shownCompactSummary). */
export function hasCompactSummary(summary: string): boolean {
    return Boolean(summary.trim());
}

/**
 * A quiet turn's blocks: once something comes after it, without its "limit reached" (what came next says how things
 * stand: the reply, or the card of the turn the limit stopped). The last turn keeps it: nothing else says it yet.
 */
export function quietBlocks(blocks: Block[], quiet: boolean, last: boolean | undefined): Block[] {
    if (!quiet || last) return blocks;
    return blocks.filter((b) => !(b.t === "notice" && b.level === "warn" && b.limit && !b.limit.credits));
}

/** A turn's row that is work (lib/live-line.ts workSegments): a run of steps, a thought. */
export function isWorkRow(it: { kind: string; card?: string; block?: { t: string } }): boolean {
    return it.kind === "activity" ? !staysInTurn(it.card) : it.block?.t === "thinking";
}

/** The turn has an error card: it says how the turn ended, so no "Stopped with an error" line under it. */
/** The turn said nothing and stopped on a plan's limit: its line says all of it, with no row of actions under it. */
export function onlyLimit(blocks: Block[]): boolean {
    return blocks.some((b) => b.t === "notice" && b.level === "error" && Boolean(b.limit)) && !blocks.some((b) => b.t === "text" && b.text.trim());
}

export function hasErrorCard(blocks: Block[]): boolean {
    return blocks.some((b) => b.t === "notice" && b.level === "error" && !b.account);
}

/**
 * How many of a turn's first segments are notices from before its first step: they sit above "Worked for", where
 * they happened. A mid-turn one stays in its place, in time order. A compaction or a wake happened to the work (it
 * folds with it, lib/live-line.ts workSegments), so it's under "Worked for" even before the first step. An answered
 * question's card is one of them.
 */
export function leadingNotices<S extends { kind: string; item?: { kind: string; card?: string; block?: { t: string; compacted?: boolean; wake?: boolean } } }>(segs: S[]): number {
    let n = 0;
    const lead = (s: S) => s.kind === "item" && (s.item?.card === "answer" || (s.item?.kind === "block" && s.item.block?.t === "notice" && !s.item.block.compacted && !s.item.block.wake));
    while (n < segs.length && lead(segs[n]!)) n++;
    return n;
}
