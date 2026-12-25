// What a switch of a CLI's account did, in words, for both apps.

import type { NoticeAccount, StoppedTask } from "../server/protocol";

/** "resumed", "new thread": how a switch's conversation goes on, in a word. */
export function switchWord(how: NoticeAccount["how"]): string {
    return how === "handoff" ? "new thread" : "resumed";
}

/** What a switch's word means, for its tooltip and a screen reader. */
export function switchMeaning(a: NoticeAccount): string {
    const said =
        a.how === "native"
            ? "Same session, resumed: this account shares its history."
            : a.how === "returned"
              ? "Its earlier thread on this account is picked up again, with what happened since."
              : `New thread: this conversation was handed over${a.dropped ? " (this account doesn't share the earlier thread)" : ""}.`;
    return `Switched to ${a.cli} · ${a.name}. ${said}`;
}

/** The tasks a switch stopped, for a tooltip: each by its description, then its command (Codex's are their command). */
export function stoppedTasksTip(provider: string, tasks: StoppedTask[]): string {
    const line = (t: StoppedTask) => (provider === "codex" ? `$ ${t.command ?? t.label}` : t.command ? `${t.label}\n  $ ${t.command}` : t.label);
    return ["Stopped by the switch's restart:", ...tasks.map(line)].join("\n");
}

/** A switch as one line of text (the terminal, a copy, find): "Codex · Second · resumed", then what it stopped. */
export function accountNoticeText(a: NoticeAccount): string {
    const line = `${a.cli} · ${a.name} · ${switchWord(a.how)}`;
    const stopped = a.stopped ?? [];
    if (!stopped.length) return line;
    return `${line}\n${stoppedText(stopped)}`;
}

/** What a switch stopped, in a line: "Stopped: <its description>", or "3 tasks stopped". */
export function stoppedText(tasks: StoppedTask[]): string {
    return tasks.length === 1 ? `Stopped: ${tasks[0]!.label}` : `${tasks.length} tasks stopped`;
}

/**
 * A CLI's model catalog (its models, and their effort and speed options) is listed by its starting account only:
 * said where a session on another account picks a model.
 */
export function catalogSentence(cli: string, source: string, selected: string): string {
    return `${cli}'s model list, with each model's effort and speed options, comes from its starting account (${source}); ${selected} may not offer all of them.`;
}
