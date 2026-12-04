// The server's answer for a finished turn's changes card (session.gitChanges, scope "turn", summary), as the desktop's
// card asks for it (gui/src/components/TurnView.tsx ChangesCard): one request per turn on screen (or about to be), a
// good answer kept for the session's turn (the snapshot doesn't change), one cut short or failed asked again later.
// What the card shows from it is decided by gui/src/lib/turn-card.ts, as on the desktop.

import type { Turn } from "@shared/protocol";
import { coalesce, type Slot } from "@shared/coalesce";
import type { TurnAnswer } from "../../../gui/src/lib/turn-card";

/** Turns' answers kept, the oldest asked first to go: each is a summary (counts and a few files). */
export const RECORDED_KEPT = 400;

/** The desktop's default (Settings → Review → Ignore whitespace), which the phone has no setting for. */
export const IGNORE_WHITESPACE = true;

export type AskTurn = (snapshotId: number) => Promise<TurnAnswer>;

export class TurnAnswers {
    private recorded = new Map<string, TurnAnswer>();
    private asking = new Map<string, Slot<TurnAnswer>>();
    constructor(private kept = RECORDED_KEPT) {}

    /** What's kept for `key` (the session's turn, and what it depends on). */
    keptFor(key: string): TurnAnswer | undefined {
        return this.recorded.get(key);
    }

    /**
     * The answer for `key`: kept, or asked (once at a time per key). A good one (not failed, not cut short) is kept; a
     * failed one comes back with `error`, the caller keeping what it showed.
     */
    get(key: string, snapshotId: number, ask: AskTurn): Promise<TurnAnswer> {
        const kept = this.recorded.get(key);
        if (kept) return Promise.resolve(kept);
        // Cards asking at once share one request (the same `why`): a snapshot's answer is the same whoever asks.
        return coalesce(this.asking, key, () =>
            ask(snapshotId)
                .catch((e): TurnAnswer => ({ repo: true, scope: "turn", files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0, error: e instanceof Error ? e.message : String(e) }))
                .then((a) => {
                    if (!a.error && !a.incomplete) {
                        this.recorded.set(key, a);
                        if (this.recorded.size > this.kept) this.recorded.delete(this.recorded.keys().next().value!);
                    }
                    return a;
                }),
            "turn",
        );
    }
}

export const turnAnswers = new TurnAnswers();

/** The last turn that's no longer running: what a card listing left work is read again on (gui/src/state/changes.ts lastEnded). */
export function lastEnded(turns: readonly Pick<Turn, "id" | "status">[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i]!.status !== "running") return turns[i]!.id;
    return undefined;
}

/**
 * What a card's answer is kept under: the session's turn, and, once it lists work committed on a branch the folder then
 * left (`left`), the last turn ended and the folder's changes from here (a commit, a push): the card asks again as
 * they move, as the desktop's does.
 */
export function answerKey(sessionKey: string, snapshotId: number, left: { ended?: string; outside: number } | undefined): string {
    return `${sessionKey}\0${snapshotId}\0${IGNORE_WHITESPACE ? 1 : 0}\0${left ? `${left.ended ?? ""}:${left.outside}` : ""}`;
}
