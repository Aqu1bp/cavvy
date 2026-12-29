// The running turn's one indicator: its live line, always the turn's last row.
// What it says is chosen here, from the turn's blocks and the session's state;
// LiveLine.tsx draws it and rolls between states. Also here: which finished
// turns stay open because a steer carried their work on (a chain), what a
// turn folds away and what it says then ("Worked for 2m 5s"), the glide's arithmetic, and the
// pace at which rows that land together come in.

import { createMemo } from "solid-js";
import type { AgentRun, Block, Interaction, ThinkingBlock, ToolBlock, Turn } from "@shared/protocol";
import { sleepSeconds, tildify, turnDuration } from "./format";
import { firstStep, liveCommand } from "../../../src/transcript/command-row";
import { toolLive } from "@shared/timeline";
import { commandDescription, runningVerb, toolLabel } from "../../../src/transcript/tool-words";
import { endingText } from "../../../src/transcript/response";
import { staysInTurn } from "../../../src/transcript/cards";

export type LiveKind = "think" | "tool" | "wait" | "bg" | "special" | "work";

export interface LiveLineState {
    /** A new key is a new state: the line rolls to it. The same key updates in place (a thought's latest line). */
    key: string;
    kind: LiveKind;
    label: string;
    /** What it's about: the file, the command, the thought being written. */
    detail?: string;
    /** The detail is code (a path, a command). */
    mono?: boolean;
    /** Said before the timer: "of 4m" for a wait, "1.2k chars" while a call arrives. */
    meta?: string;
    /** The background command a call is about started then (ms): said as "started 2m ago". */
    jobSince?: number;
    /** When this state began (ms), when it's known; else the line counts from when it first showed it. */
    since?: number;
    /** A running call that may say what it's at: when it does, that is the line (stepOf). */
    steps?: ToolBlock;
    /** A running command's call: the line opens to it on a click, the block its row opens to (LiveLine.tsx). */
    opens?: ToolBlock;
    /** The call it's about, for find. */
    toolId?: string;
    /** The whole of it, on hover. Never a command: a long one made a wall of a tooltip; its row opens to it, with Copy. */
    title?: string;
}

/** Labels that say more than "Working": the turn (or the session, between turns) is in a special state. */
const SPECIAL = /^(Retrying|Compacting|Interrupting|Connecting|Waiting for background|Checking the goal)/;

export function specialActivity(label: string | undefined): boolean {
    return Boolean(label && SPECIAL.test(label));
}

export interface LiveInput {
    blocks: Block[];
    activity?: { label: string; since: number; detail?: string };
    interactions: Interaction[];
    /** Settings → Show thinking: the thought itself on the line, or only "Thinking". */
    showThinking: boolean;
    /** The session's folder and the home folder: a file is named from the first, else from ~/ (linePath). */
    cwd?: string;
    home?: string;
    /** A turn a steer ended (heldTurns) shows a call still under way as its row: what the session is doing is that call. */
    rowsLive?: boolean;
}

/** Where the line names files from (LiveInput). */
type Where = Pick<LiveInput, "cwd" | "home">;

/** A file as the line names it: from the session's folder when it's in it, else from ~/ when it's in the home folder, else whole. */
export function linePath(path: string, where: Where = {}): string {
    const root = where.cwd?.replace(/\/+$/, "");
    if (root && path.startsWith(`${root}/`) && path.length > root.length + 1) return path.slice(root.length + 1);
    return tildify(path, where.home?.replace(/\/+$/, ""));
}

/** A call's argument as the line says it: the file it's about (its input's path, as the argument starts) named by linePath. */
function argOf(t: ToolBlock, arg: string | undefined, where: Where): string | undefined {
    if (!arg?.startsWith("/")) return arg;
    const i = t.input ?? {};
    const path = [i.file_path, i.notebook_path, i.path].find((v): v is string => typeof v === "string" && v.startsWith("/") && arg.startsWith(v));
    return path ? linePath(path, where) + arg.slice(path.length) : arg;
}

/** What a request for the user is waiting on, in the line's words. */
function waitLabel(i: Interaction, where: Where): { label: string; detail?: string; mono?: boolean } {
    switch (i.kind) {
        case "question":
            return { label: "Waiting for your answer" };
        case "plan":
            return { label: "Waiting for plan review" };
        case "secret":
            return { label: "Waiting for a secret", detail: i.name };
        case "signin":
            return { label: "Waiting for you to sign in", detail: i.name };
        case "confirm":
            return { label: "Waiting for your OK", detail: i.title };
        default: {
            // A command by what it's for, else its first step (the card has all of it); no command or file: what the card
            // asks, in its words (never the call as code, "BrowserAct(click e4)").
            const words = i.command !== undefined ? i.description?.trim() : undefined;
            const what = words ? undefined : i.command !== undefined ? firstStep(i.command) : i.path && linePath(i.path, where);
            return { label: "Waiting for approval", detail: words || what || i.heading, mono: Boolean(what) };
        }
    }
}

/**
 * Claude Code's wait on its background work ("Waiting for background command: bun test · Esc to stop it"; a
 * semicolon between several), or the goal's ("Waiting for background tasks"): what it waits for, by name.
 */
export function backgroundWait(label: string): string | undefined {
    const m = /^Waiting for (background .*?)(?: · Esc to stop (?:it|them))?$/.exec(label);
    if (!m) return undefined;
    const names = m[1]!
        .split("; ")
        .map((part) => /^background [\w -]+?: (.+)$/.exec(part)?.[1]?.trim())
        .filter(Boolean);
    return names.join(", ");
}

/** The latest line of a thought, as it's written. */
function latestLine(text: string): string | undefined {
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i]!.replace(/[*_`#>]/g, "").trim();
        if (l) return l;
    }
    return undefined;
}

/** Calls whose argument is words, not code: a question, a search, the tools looked for. */
const WORDS = new Set(["AskUserQuestion", "WebSearch", "web_search", "ToolSearch"]);

/**
 * The step a running call last said it's at ("Waiting for box to start", "Installing Codex"): its last line, without
 * the dots of something under way. Where there is one it is the line, and nothing beside it: one line, one thing
 * going on (LiveLine.tsx reads it, for the one call the line is about).
 */
export function stepOf(t: ToolBlock | undefined): string | undefined {
    const last = t?.progress?.trimEnd().split("\n").pop()?.replace(/\x1b\[[0-9;]*m/g, "").replace(/(?:…|\.\.\.)$/, "").trim();
    return last ? (last.length > 80 ? `${last.slice(0, 79)}…` : last) : undefined;
}

function toolState(t: ToolBlock, where: Where): LiveLineState {
    const { verb, arg: whole } = toolLabel(t);
    const arg = argOf(t, whole, where);
    const description = commandDescription(t);
    const command = t.name === "Bash" ? String(t.input?.command ?? "").trim() : "";
    // A command reads as its description, else its first step: all of it is too long for a line (the card shows it).
    if (t.status === "awaiting") {
        const asks = t.name === "AskUserQuestion" || t.name === "ExitPlanMode";
        return { key: `wait:${t.id}`, kind: "wait", label: runningVerb(t), detail: asks ? undefined : command ? (description ?? firstStep(command)) : [verb, arg].filter(Boolean).join(" "), toolId: t.id, title: command ? undefined : whole };
    }
    if (t.status === "streaming") {
        return { key: `tool:${t.id}:streaming`, kind: "tool", label: runningVerb(t), detail: t.name === "Bash" && arg ? firstStep(arg) : arg, mono: true, since: t.startedAt, toolId: t.id };
    }
    const wait = t.name === "Bash" && t.status === "running" ? sleepSeconds(t.input?.command) : undefined;
    const base = { key: `tool:${t.id}:${t.status}`, kind: "tool" as const, since: t.startedAt, toolId: t.id, jobSince: t.job?.startedAt };
    if (t.name === "Bash") {
        // Its description is the label when it has one ("Run the transcript tests"), else "Running" and its first step;
        // all of it a click away (opens).
        const label = t.status === "queued" ? runningVerb(t) : wait ? "Waiting" : (description ?? "Running");
        return { ...base, label, detail: liveCommand(t), mono: true, meta: wait ? `of ${turnDuration(wait * 1000)}` : undefined, opens: t.status === "running" ? t : undefined };
    }
    // How long it rests at most: a message wakes it sooner.
    if (t.name === "Sleep") return { ...base, label: runningVerb(t), meta: arg ? `of ${arg}` : undefined };
    // A search's query is words, not code. A call that may say what it's at (a server being set up) is handed over
    // for that: its steps aren't read here, where reading them would have every one redo this over the whole turn.
    return { ...base, label: runningVerb(t), detail: arg, mono: !t.agent && !WORDS.has(t.name), steps: t.status === "running" && t.name !== "Task" && t.name !== "Agent" && !t.agent ? t : undefined, title: whole };
}

/** First awaiting input, otherwise the latest running call, then one still arriving or queued. */
function currentTool(blocks: Block[]): ToolBlock | undefined {
    let current: ToolBlock | undefined;
    for (const block of blocks) {
        if (block.t !== "tool" || !toolLive(block)) continue;
        if (block.status === "awaiting") return block;
        if (block.status === "running" || current?.status !== "running") current = block;
    }
    return current;
}

/** A note after the answer leaves the caret where it was. Starting a tool ends that answer. */
export function writingId(blocks: readonly Block[], activity: LiveInput["activity"]): string | undefined {
    return activity?.label === "Writing" ? endingText(blocks)?.id : undefined;
}

export function unfinishedThought(b: Block | undefined): ThinkingBlock | undefined {
    return b?.t === "thinking" && b.durationMs === undefined ? b : undefined;
}

/** A generic Thinking label can outlast the block. Only move the live thought out of history. */
export function liveThoughtId(line: LiveLineState | undefined, blocks: readonly Block[] | undefined): string | undefined {
    if (line?.kind !== "think") return;
    return unfinishedThought(blocks?.at(-1))?.id;
}

/** A thought or command can keep changing while the same call stays current.
 * Only a change to the list or a tool status should require another scan. */
export function createLiveLine(blocks: () => Block[] | undefined, context: () => Omit<LiveInput, "blocks">) {
    const tool = createMemo(() => {
        const list = blocks();
        return list && currentTool(list);
    });
    // Let the view handle a bad tool input. A memo that throws can stay
    // stale and miss the correction, even when the view handles its error.
    const line = createMemo(() => {
        try {
            const list = blocks();
            return list && liveLine({ blocks: list, ...context() }, tool);
        } catch (error) {
            return { error };
        }
    });
    return () => {
        const current = line();
        if (current && "error" in current) throw current.error;
        return current;
    };
}

/** A sub-agent has its own waiting state, even when another agent has the first request. */
export function createAgentLine(run: () => AgentRun | undefined, context: () => Pick<LiveInput, "showThinking" | "cwd" | "home">) {
    const active = createLiveLine(() => {
        const a = run();
        return a?.status === "running" ? a.blocks ?? [] : undefined;
    }, () => ({ interactions: [], ...context() }));
    const wait: LiveLineState = { key: "wait", kind: "wait", label: "Waiting for you" };
    return () => run()?.status === "waiting" ? wait : active();
}

/**
 * What the running turn's live line says, or nothing while the answer streams (its caret says it's working).
 * In order: a request waiting for the user; a special state (a retry, a compaction, a wait on background work);
 * the call under way (one waiting for approval first); the thought being written; else the session's activity.
 */
export function liveLine(o: LiveInput, selected?: () => ToolBlock | undefined): LiveLineState | undefined {
    const pending = o.interactions[0];
    if (pending && !(pending.kind === "question" && pending.nonblocking)) {
        const w = waitLabel(pending, o);
        // Timed from when it was asked, not from when the session was opened.
        return { key: `wait:${pending.id}`, kind: "wait", ...w, since: pending.since };
    }
    const a = o.activity;
    if (a && specialActivity(a.label)) {
        const names = backgroundWait(a.label);
        if (names !== undefined) return { key: "bg", kind: "bg", label: "Waiting for background", detail: names || a.detail, since: a.since, title: a.label };
        const [head, ...rest] = a.label.split(" · ");
        return { key: `special:${head!.split(" ")[0]}`, kind: "special", label: head!, detail: a.detail ?? (rest.join(" · ") || undefined), since: a.since, title: [a.label, a.detail].filter(Boolean).join("\n") };
    }
    const last = o.blocks.at(-1);
    // A command the user ran ("!ls") has its own card, running.
    if (last?.t === "shell" && last.running) return undefined;
    const current = selected ? selected() : currentTool(o.blocks);
    if (current) return toolState(current, o);
    if (last?.t === "text" && a?.label === "Writing") return undefined;
    const thought = unfinishedThought(last);
    if (thought && (!a || a.label === "Thinking")) {
        return { key: "think", kind: "think", label: "Thinking", detail: o.showThinking ? latestLine(thought.text) : undefined, since: thought.startedAt ?? a?.since };
    }
    if (!a) return { key: "work", kind: "work", label: "Working" };
    // Writing, but the text hasn't arrived yet: the caret will say so in a moment.
    if (a.label === "Writing") return undefined;
    if (a.label === "Thinking") return { key: "think", kind: "think", label: "Thinking", since: a.since };
    // The call it's on is a row in the turn a steer ended, which says what it is: here only that it works, and how long.
    if (o.rowsLive) return { key: "work:rows", kind: "work", label: "Working", since: a.since };
    return { key: `work:${a.label}`, kind: "work", label: a.label, detail: a.detail, since: a.since, title: a.detail };
}

/** How an output line reads: a failure, a pass, or plain. */
export function lineTone(line: string): "er" | "ok" | undefined {
    // "FAIL" as a runner prints it (not " 0 fail" in a summary), or a count of failures above zero.
    if ((/\berror\b|\bfailed\b|✗/i.test(line) || /\bFAIL\b|\b[1-9]\d* fail/.test(line)) && !/^\s*(no|0)\s/i.test(line)) return "er";
    if (/✓|\bpass(ed)?\b/i.test(line) && !/\b[1-9]\d* fail/.test(line)) return "ok";
    return undefined;
}

/**
 * Finished turns whose work stays open: a steer ended each, and the turn it started (or one after that) is still
 * running. The server ends a turn when a steered message is drained and starts the next with it
 * (runtime.ts drainedTurn); the chain folds together once its last turn ends.
 */
export function heldTurns(turns: readonly Pick<Turn, "id" | "status" | "prompt">[]): Set<string> {
    const held = new Set<string>();
    let carried = false;
    for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i]!;
        const next = turns[i + 1];
        carried = Boolean(next?.prompt?.steered && (next.status === "running" || carried));
        if (carried && t.status !== "running") held.add(t.id);
    }
    return held;
}

/** A finished turn's work, folded: "Worked for 2m 5s", or "Worked briefly" under a second (never "0s"). */
export function workedLabel(startedAt?: number, endedAt?: number): string | undefined {
    if (startedAt === undefined || endedAt === undefined) return undefined;
    const ms = Math.max(0, endedAt - startedAt);
    return ms < 1000 ? "Worked briefly" : `Worked for ${turnDuration(ms)}`;
}

/** A turn's rows as TurnView lays them out: a run of steps (Activity's groupBlocks), or a block of its own. */
type Row = { kind: "activity"; card?: string } | { kind: "block"; block: { t: string; text?: string; compacted?: boolean; wake?: boolean } };

export type Seg<R> = { kind: "work"; items: R[] } | { kind: "item"; item: R; interim: boolean };

/** Text blocks that have said something (workSegments). */
const spoken = new WeakSet<object>();

/**
 * Work (tool runs, thinking) vs what's said: the reply, notices. What the model said on its way (`interim`) folds
 * away with the work once the turn is done. The reply is what it said after its last step; when it ended on a
 * step (a background wait, a stop), it's the last thing it said, so that never folds away. Notices (errors) never do.
 * What happened to the work while it ran (a compaction, Cavvy's or the CLI's; a wake that joined the turn) folds with
 * it, in its place: when a step or the reply came after it. One after the reply, or in a turn without steps (a
 * /compact of its own), stays where it happened.
 */
export function workSegments<R extends Row>(items: R[]): Seg<R>[] {
    // A plan's card isn't work, nor a suggested task's: they stay in their turn when the work folds away.
    const isWork = (it: Row) => (it.kind === "activity" ? !staysInTurn(it.card) : it.block.t === "thinking");
    const isText = (it: Row) => it.kind === "block" && it.block.t === "text";
    const duringWork = (it: Row) => it.kind === "block" && (it.block.t === "compact" || (it.block.t === "notice" && (it.block.compacted === true || it.block.wake === true)));
    // Something said: a blank block (a CLI's stray newlines) isn't a reply. Text only grows, so once a block has said
    // something it's not read again: read in a memo, each word streamed into it ran this again, and every run of
    // work in the turn was handed its items anew.
    const said = (it: Row) => {
        if (!isText(it)) return false;
        const block = (it as { block: { text?: string } }).block;
        if (spoken.has(block)) return true;
        if (!block.text?.trim()) return false;
        spoken.add(block);
        return true;
    };
    const lastWork = items.findLastIndex(isWork);
    const lastText = items.findLastIndex(said);
    // Where the reply starts: after the last step, or at the last thing said when nothing was after it.
    const reply = lastText > lastWork ? lastWork : lastText;
    // A step or the reply after it: what happened before them happened while it worked.
    const workEnds = Math.max(lastWork, lastText);
    const out: Seg<R>[] = [];
    items.forEach((it, i) => {
        if (isWork(it)) {
            const prev = out[out.length - 1];
            if (prev?.kind === "work") prev.items.push(it);
            else out.push({ kind: "work", items: [it] });
        } else out.push({ kind: "item", item: it, interim: (i < reply && isText(it)) || (lastWork >= 0 && i < workEnds && duringWork(it)) });
    });
    return out;
}

/** How long a state shows on the live line, at least, before the line moves on to another: long enough to read it. */
export const DWELL_MS = 400;

/** A state the line shows at once, without waiting for the one before to be read: the user must act on it, or it's a retry or a stop. */
export function urgent(s: LiveLineState | undefined): boolean {
    return s?.kind === "wait" || s?.kind === "special";
}

/** How long until the live line may move on from a state it began showing at `shownAt`: 0 for now. */
export function dwellLeft(shownAt: number | undefined, now: number): number {
    return shownAt === undefined ? 0 : Math.max(0, shownAt + DWELL_MS - now);
}

/** A glide never covers more than this: farther, the content starts this far off and slides the rest of the way in. */
export const GLIDE_MAX = 240;

/**
 * Where a glide starts: the content is drawn `delta` px lower than it is (the distance the end moved) plus what's
 * left of a glide still running, so back-to-back growth is one motion; never farther than `max`. Undefined:
 * nothing to glide.
 */
export function glideFrom(delta: number, running = 0, max = GLIDE_MAX): number | undefined {
    const from = Math.max(-max, Math.min(max, delta + running));
    return Math.abs(from) < 1 ? undefined : from;
}

/** Rows that land together (a fast agent's calls finishing in one update) come in one after another, this far apart. */
export const STAGGER_MS = 50;
/** No row waits longer than this to come in, however many land at once. */
export const STAGGER_MAX = 200;
/** When the row to come in next may start (ms). */
let nextRow = -Infinity;

/** How long a row landing at `now` waits to come in: `step` after the row before it started, and never long. */
export function staggerDelay(now: number, step = STAGGER_MS): number {
    const delay = Math.min(STAGGER_MAX, Math.max(0, nextRow - now));
    nextRow = now + delay + step;
    return delay;
}

/**
 * A row of a running turn's work, just made: its step-in (transcript.css) waits for the rows that landed before
 * it (--enter). `step`: STAGGER_MS as the motion settings have it (0: no motion, no wait).
 */
export function enterRow(el: HTMLElement, step: number) {
    if (!step) return;
    // Placed in the page by then; only a running turn's rows wait (not those of a finished turn's opened work).
    queueMicrotask(() => {
        if (!el.closest?.('.turn[aria-busy="true"]')) return;
        const delay = staggerDelay(performance.now(), step);
        if (delay) el.style.setProperty("--enter", `${delay}ms`);
    });
}
