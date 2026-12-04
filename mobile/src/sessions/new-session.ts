// How a new session is asked for (app/new.tsx), by what its machine takes. A machine that says
// "session.create.intent" in hello takes it all in one session.create, under its own rules: a worktree of its own
// where that makes sense ("auto"), the effort checked against the model, the first message checked (an unknown
// /command) before anything is made. An older one: made, then its effort set, then the message sent, as before.
// The mode is asked for only when the user picked one: otherwise the project's own default applies, as the desktop's
// Home does (#420).

import type { EffortLevel, HelloResult, PermissionModeId, SessionCreateParams } from "@shared/protocol";
import { slashName } from "../../../gui/src/lib/commands";

export interface NewSession {
    cwd: string;
    /** "provider:model", when one is chosen (the machine's default, else). */
    model?: string;
    /** Picked here: none leaves the project's default. */
    mode?: PermissionModeId;
    effort?: EffortLevel;
    text: string;
    images?: { mediaType: string; data: string }[];
    /** Send a leading /word as a message ("Send as message" after "Unknown command"). */
    literal?: boolean;
    /** The user picked this folder itself (a worktree from the list, one just made): no worktree of its own. */
    direct: boolean;
    /** What projects.inspect said of the folder (an older server: whether it offers a worktree of its own). */
    ownOffered: boolean;
}

export const takesIntent = (hello: Pick<HelloResult, "features"> | undefined) => !!hello?.features?.includes("session.create.intent");

export type Plan =
    /** One call: the session made with its first message in it. */
    | { kind: "intent"; create: SessionCreateParams }
    /**
     * An older machine: `check` the /command first (commands.list), make it, then `effort`, then send `text`.
     */
    | { kind: "steps"; check?: string; create: SessionCreateParams; effort?: EffortLevel; send: { text: string; images?: { mediaType: string; data: string }[]; literal?: boolean } };

export function planNew(n: NewSession, intent: boolean): Plan {
    const base: SessionCreateParams = { cwd: n.cwd, ...(n.model ? { model: n.model } : {}), ...(n.mode ? { mode: n.mode } : {}) };
    if (intent)
        return {
            kind: "intent",
            create: { ...base, ...(n.direct ? {} : { worktree: "auto" as const }), ...(n.effort ? { effort: n.effort } : {}), text: n.text, ...(n.images?.length ? { images: n.images } : {}), ...(n.literal ? { literal: true } : {}) },
        };
    const command = n.literal ? undefined : slashName(n.text);
    return {
        kind: "steps",
        ...(command ? { check: command } : {}),
        create: { ...base, ...(!n.direct && n.ownOffered ? { worktree: { about: n.text } } : {}) },
        ...(n.effort ? { effort: n.effort } : {}),
        send: { text: n.text, ...(n.images?.length ? { images: n.images } : {}), ...(n.literal ? { literal: true } : {}) },
    };
}

/** What a refused start says, in the desktop's words (gui/src/state/suggestions.ts startProblem); undefined: the machine's own. */
export function startProblem(code: string | undefined, o: { model?: string; effort?: string; machine: string }): string | undefined {
    if (code === "model_unavailable") return `${o.model ?? "That model"} isn't available on ${o.machine}. Pick another.`;
    if (code === "effort_unavailable") return `${o.model ?? "That model"} doesn't take ${o.effort ?? "that"} effort. Pick another.`;
    return undefined;
}
