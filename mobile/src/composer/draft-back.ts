// Text handed back for a session's box (unsent messages after a stop, a steer the turn never took), waiting for the
// box to take it. A machine that keeps such drafts until a client takes them (hello feature "session.drafts.kept")
// names each one (`draftId`) and sends it again with each session.open until told it's in a box
// (session.draftTaken): then the phone can let the session go without losing it. One the machine doesn't keep
// ("loose": from an older machine, or put back by the phone itself) is lost if the session is let go first.

import type { HelloResult, WireFile } from "@shared/protocol";

/** What comes back for the box: `after` what's typed (a steer the turn never took), or before it. */
export interface DraftBack {
    text: string;
    images?: { mediaType: string; data: string }[];
    files?: WireFile[];
    after: boolean;
    at: number;
    /** The machine's ids for what's in it, each kept there until the phone says it's in the box. */
    ids?: string[];
    /** Some of it isn't kept by the machine: the phone holds the only copy. */
    loose?: boolean;
}

/** The phone asks for kept drafts in its hello: a machine that lists the feature keeps them. */
export const KEPT_DRAFTS = "session.drafts.kept" as const;
export const keepsDrafts = (hello: Pick<HelloResult, "features"> | undefined) => !!hello?.features?.includes(KEPT_DRAFTS);

/** Whether only the phone has it (some of it isn't kept by the machine): the session it waits in isn't let go. */
export const onlyHere = (b: DraftBack | undefined) => !!b && (b.loose === true || !b.ids?.length);

/**
 * A draft arriving for a session, given what waits for its box (`pending`) and whether its id was put in a box
 * already: "take" it (into the box, or with what waits); "ignore" one that waits already; "retell" one in a box
 * already, which the machine sent again because it didn't hear that (its session.draftTaken was lost).
 */
export function arriving(draftId: string | undefined, pending: DraftBack | undefined, taken: (id: string) => boolean): "take" | "ignore" | "retell" {
    if (!draftId) return "take";
    if (taken(draftId)) return "retell";
    if (pending?.ids?.includes(draftId)) return "ignore";
    return "take";
}

/** Two drafts waiting for one box: one, as the desktop joins them (gui/src/state/app.ts addDraft). */
export function mergeBack(prev: DraftBack | undefined, next: DraftBack): DraftBack {
    if (!prev) return next;
    const ids = [...(prev.ids ?? []), ...(next.ids ?? [])];
    return {
        text: [prev.text, next.text].filter((t) => t).join("\n"),
        images: [...(prev.images ?? []), ...(next.images ?? [])],
        files: [...(prev.files ?? []), ...(next.files ?? [])],
        after: prev.after || next.after,
        at: next.at,
        ...(ids.length ? { ids } : {}),
        ...(onlyHere(prev) || onlyHere(next) ? { loose: true } : {}),
    };
}
