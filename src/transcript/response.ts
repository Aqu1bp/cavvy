import { assistantText, textOf, type Message } from "../providers/types";
import type { Block } from "../server/protocol";

/** Restore the terminal's /copy after switching or rewinding. A later turn
 * that never produced an answer leaves the previous one available. */
export function lastReply(messages: readonly Message[]): string {
    const answer = assistantText(messages).trim();
    if (answer) return answer;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.role === "assistant" && textOf(m).trim()) return assistantText(messages.slice(0, i + 1)).trim();
    }
    return "";
}

/** The apps copy one chosen turn. Only assemble its text on demand. */
export function hasReply(blocks: readonly Block[]): boolean {
    return blocks.some((b) => b.t === "text" && b.text.trim());
}

export function replyText(blocks: readonly Block[]): string {
    const parts: string[] = [];
    for (const b of blocks) if (b.t === "text") parts.push(b.text);
    return parts.join("\n\n");
}
