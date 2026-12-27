// Side chats: a question about a session, asked without adding to it. A side
// chat is a session of its own, hidden (it isn't listed), whose model is sent
// the parent's conversation before its own messages. Not copied into it: the
// parent's messages as they were when it opened, the same objects, so an open
// side chat keeps no second copy of them (a parent whose messages aren't held
// in memory, read for it, lets go of them again). Its own messages never reach
// the parent. It starts in the parent's permission mode, then keeps its own, and
// works in the parent's folder: its edits are real ones there, as another
// session's would be. On Claude Code and Codex its CLI session is a copy of the
// parent's (NativeFork, a fork made with its first question), which knows all the
// parent's does. Codex's lasts as long as its process: gone, the next question
// makes a new one, of the parent as it is by then. Anywhere else, or where that
// can't be copied, its CLI is handed the parent's messages written out. A session
// with nothing in it yet can have one too: it's a question in that folder. It's
// discarded when it's closed or its parent is.

import { join } from "path";
import { cavvyHome } from "../config/paths";
import { toolCallsOf, type Message } from "../providers/types";
import type { NativeFork } from "./agent";

/** The parent's conversation as the side chat sees it, frozen when it opened (or its copy was made again). */
export interface SideChatOrigin {
    /** The parent session's id. */
    of: string;
    /** Its messages up to `cut` (sideChatCut). Shared with the parent, never changed here. */
    context: readonly Message[];
    /** Its CLI's own session, to copy for the first question. */
    fork?: NativeFork;
}

/** What Cavvy sees a session doing: its state in words, and what runs in it, a line each. */
export interface ParentNow {
    state: "working" | "waiting" | "idle";
    /** The tool calls it's running. */
    calls: readonly string[];
    /** What it waits for the user to allow or answer. */
    asks: readonly string[];
    /** What it runs in the background. */
    background: readonly string[];
}

/**
 * How much of a conversation a side chat is given: all of it, but a reply whose tool calls haven't come back
 * (a turn under way) stops before that reply. What it's given always ends where a next message can follow.
 */
export function sideChatCut(messages: readonly Message[]): number {
    const last = messages.at(-1);
    if (last?.role === "assistant" && toolCallsOf(last).length) return messages.length - 1;
    return messages.length;
}

/** Said to the side chat's model with its first question. */
export const SIDE_CHAT_REMINDER =
    "This is a side chat: the user is asking about the conversation above without adding to it. What's said here never reaches that session or its agent, which may still be working. Answer the question; don't carry on that session's task, and don't change files unless the user asks you to here.";

/** Said instead, when the session it's beside has nothing in it yet. */
export const SIDE_CHAT_REMINDER_EMPTY =
    "This is a side chat beside a session that hasn't started yet: what's said here never reaches that session. Answer the question; don't change files unless the user asks you to here.";

/** At most this many of a list, each on one line of at most this many characters. */
const LISTED = { items: 20, chars: 200 };

const COPY_NOTE = "This is a side chat:";
const SINCE_NOTE = "The session this side chat is about, as Cavvy sees it now:";

/** A message of the side chat's without what went beside it about the session (forkReminder, sinceReminder): a new copy is told how that is now. */
export function withoutSideNotes(m: Message): Message {
    if (m.role !== "user") return m;
    return { ...m, content: m.content.filter((p) => p.type !== "text" || ![COPY_NOTE, SINCE_NOTE].some((n) => p.text.startsWith(`<system-reminder>\n${n}`))) };
}

function listed(title: string, items: readonly string[]): string {
    if (!items.length) return "";
    const lines = items.slice(0, LISTED.items).map((x) => `- ${x.replace(/\s+/g, " ").trim().slice(0, LISTED.chars)}`);
    if (items.length > lines.length) lines.push(`- and ${items.length - lines.length} more`);
    return `\n${title}\n${lines.join("\n")}`;
}

/**
 * Said instead to a copy of the parent's CLI session. Claude Code writes into a copy that the session before it ended:
 * a call under way was interrupted, background work failed or stopped. It isn't so (of a session at rest, with
 * nothing in the background, it writes nothing: an interruption there is a real one), and a model that isn't told
 * that, and what the session is really doing, answers that the work has stopped (seen on 2.1.358). Codex writes that
 * a turn under way was interrupted on purpose, and nothing of background work (0.180.0).
 */
export function forkReminder(now: ParentNow, cli: string): string {
    return [
        `${COPY_NOTE} the user is asking about the conversation above without adding to it. By "you", "it" or "the work" they mean the session above, not this side chat, so answer about the session.`,
        ...copyNotices(now, cli),
        `Cavvy runs the session and watches its process. Its state now: ${described(now)}`,
        `What's said here never reaches the session or its agent. Answer the question; don't carry on the session's task or wait for, redo or stop what it runs, and don't change files unless the user asks you to here. Tasks can't be suggested from a side chat: mention such a problem in your answer.`,
    ].join("\n");
}

/** What of the copy's end isn't so, if its CLI wrote any. */
function copyNotices(now: ParentNow, cli: string): string[] {
    if (cli === "codex")
        return now.state === "idle"
            ? []
            : [
                  `The session never ended or stopped. Codex only wrote that its last turn was interrupted because it opened a copy of the conversation for this side chat: that notice, at the end of the conversation, comes from the copying and is false. Don't repeat it or weigh it against what follows. (Where the user interrupted it earlier in the conversation, that was real.)`,
              ];
    if (now.state !== "idle")
        return [
            `The session never ended or stopped. Claude Code only wrote that because it opened a copy of the conversation for this side chat: every notice at the end of the conversation that a previous session or process ended, that a call was interrupted or its outcome is unknown, or that a background task didn't finish and failed or stopped, comes from the copying and is false. Don't repeat those notices or weigh them against what follows. (Where the user interrupted it earlier in the conversation, that was real.)`,
        ];
    if (now.background.length)
        return [
            `Claude Code opened a copy of the conversation for this side chat, and wrote at its end that background tasks didn't finish and failed or stopped as the previous session ended. That comes from the copying and is false: they go on, as listed below. Don't repeat those notices or weigh them against what follows. (A call that was interrupted there is real: that turn was stopped.)`,
        ];
    return [];
}

/** Said to that copy with a later question: the session as it is by then. `moved`: it has gone on since the copy was made. */
export function sinceReminder(now: ParentNow, moved: boolean): string {
    return `${SINCE_NOTE} ${described(now)}${moved ? "\nIt has gone on since the conversation you have, which doesn't show what it did meanwhile. Where the answer depends on that, say you don't see it rather than guess." : ""}`;
}

function described(now: ParentNow): string {
    const state =
        now.state === "working"
            ? "it's working on a turn."
            : now.state === "waiting"
              ? "it's in the middle of a turn, stopped until the user answers it there."
              : now.background.length
                ? "its last turn is over, and what it left running in the background goes on."
                : "its last turn is over, and nothing is running.";
    return `${state}${listed("Waiting for the user there, not run or done yet:", now.asks)}${listed("Running there now:", now.calls)}${listed("Running there in the background:", now.background)}`;
}

/** What the side chat's model is told with its first question: of the conversation it's given, or that there's none yet. */
export function sideChatReminder(context: readonly Message[]): string {
    return context.length ? SIDE_CHAT_REMINDER : SIDE_CHAT_REMINDER_EMPTY;
}

/** Where side chats keep their files while they're open: a folder each, removed with it. Never listed with the sessions. */
export function sideChatsDir(): string {
    return join(cavvyHome(), "side-chats");
}

/** A side chat's own folder. */
export function sideChatDir(id: string): string {
    return join(sideChatsDir(), id.replace(/[^\w.-]/g, "_"));
}

/** What a side chat's model is sent: the parent's conversation, then its own. */
export function withContext(context: readonly Message[] | undefined, own: Message[]): Message[] {
    return context?.length ? [...context, ...own] : own;
}
