// What a session's row offers (rename, pin, archive, delete and the like), sent to the machine the session is on:
// for a window that isn't on that machine (manager.ts), and for the phone, which is on none (mobile/core/src/hub.ts).

import { snoozeRequestProblem } from "../server/snooze-rules";
import { RELAYED_ARCHIVE_OFFER, RELAYED_SESSION_METHODS } from "../server/protocol";

type Relayed = (typeof RELAYED_SESSION_METHODS)[number] | typeof RELAYED_ARCHIVE_OFFER;
export type RelayAnswer = { worktree: true } | { unsaved: true } | { title: string } | null;

/** The call, checked: throws for one a row doesn't offer. Given how to ask that machine, asks it. */
export function relayedCall(method: string, id: unknown, params: Record<string, unknown>): (ask: (method: Relayed, params: Record<string, unknown>) => Promise<unknown>) => Promise<RelayAnswer> {
    const known = method === RELAYED_ARCHIVE_OFFER ? RELAYED_ARCHIVE_OFFER : RELAYED_SESSION_METHODS.find((m) => m === method);
    if (!known) throw new Error("Open the session to do that.");
    if (typeof id !== "string" || !/^[\w.-]{1,120}$/.test(id)) throw new Error("That isn't a session's id.");
    if (known === "session.snooze") {
        const problem = snoozeRequestProblem(params.until);
        if (problem) throw new Error(problem);
    }
    // Each with what it takes and nothing else (archiving never removes a worktree from here), and nothing of
    // what the server answers is passed on, but the two flags and the new title below.
    const sent =
        known === "session.rename" ? { id, title: typeof params.title === "string" ? params.title.slice(0, 300) : "" }
        : known === "session.pin" ? { id, pinned: params.pinned === true }
        : known === "session.settle" ? { id, settled: params.settled === true }
        : known === "session.archive" ? { id, archived: params.archived === true }
        : known === "session.neverSettle" ? { id, on: params.on === true }
        : known === "session.snooze" ? { id, until: params.until }
        : { id };
    return async (ask) => {
        const answer = await ask(known, sent);
        // Only that it has one: where it is and what removing it would take are that machine's to ask about.
        if (known === RELAYED_ARCHIVE_OFFER) return answer && typeof answer === "object" && (answer as { worktree?: unknown }).worktree ? { worktree: true } : null;
        // A delete there that had nothing to put in its trash: no Undo here either.
        if (known === "session.delete") return answer && typeof answer === "object" && (answer as { unsaved?: unknown }).unsaved === true ? { unsaved: true } : null;
        // The title it was given there, for the row's toast and its Undo here.
        if (known === "session.regenerateTitle") {
            const title = answer && typeof answer === "object" ? (answer as { title?: unknown }).title : undefined;
            return typeof title === "string" ? { title: title.slice(0, 300) } : null;
        }
        return null;
    };
}
