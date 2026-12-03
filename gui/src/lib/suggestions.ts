// Suggested tasks (an agent's SuggestTask call): what the card shows and starts with, and the steps of starting one
// (claim it, start it on the machine picked, say how that went), given the calls to make. Plain functions, so any
// front end starts one the same way; the window's own calls and machines are state/suggestions.ts's.

import type { EffortLevel, ModelSummary, SuggestionStarted, SuggestionState, StartTaskParams, StartTaskResult } from "@shared/protocol";
import { RpcError } from "./rpc-error";
import type { Rpc } from "./rpc";
import { effortLevels, takesEffort } from "./effort";
import { tildify } from "./format";

// ---------------------------------------------------------------------------
// Showing what the agent wrote

/** Control, format (bidi, zero-width) and non-ASCII space characters: as src/mcp/approval.ts's visible(). */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}   -   　]/gu;

/**
 * Text an agent wrote, with what wouldn't show (a direction mark, a zero-width space) written out as ⟨U+202E⟩, so what's
 * read is what's sent. `lines`: line breaks and tabs stay (a prompt's).
 */
export function visible(s: string, lines = false): string {
    return s.replace(/\r\n/g, "\n").replace(INVISIBLE, (c) => (lines && (c === "\n" || c === "\t") ? c : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`));
}

/** The why line, unless it only says the title again. */
export function whyLine(s: Pick<SuggestionState, "title" | "why">): string | undefined {
    const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const why = s.why?.trim();
    if (!why) return undefined;
    const w = norm(why);
    const t = norm(s.title);
    return w === t || w === "" ? undefined : why;
}

// ---------------------------------------------------------------------------
// What the card starts with

/**
 * The model a task starts on: the user's pick; else the agent's hint, then the suggesting session's model, where the
 * target has it; else the target's default. With the target's models not listed (yet), the first of those named.
 */
export function chooseModel(o: { picked?: string; hint?: string; suggester?: string; targetDefault?: string; models: ModelSummary[] }): string | undefined {
    const has = (ref: string | undefined): ref is string => Boolean(ref) && o.models.some((m) => m.ref === ref);
    if (!o.models.length) return o.picked ?? o.hint ?? o.suggester ?? o.targetDefault;
    for (const ref of [o.picked, o.hint, o.suggester]) if (has(ref)) return ref;
    return o.targetDefault;
}

/** The effort it starts with: the first of these the model takes (the user's, the agent's, the suggester's on that model, the target's default). */
export function chooseEffort(model: ModelSummary | undefined, o: { picked?: EffortLevel; hint?: EffortLevel; suggester?: EffortLevel; targetDefault?: EffortLevel }): EffortLevel | undefined {
    if (!model || !takesEffort(model)) return undefined;
    const levels = effortLevels(model).map((e) => e.id);
    return [o.picked, o.hint, o.suggester, o.targetDefault].find((e): e is EffortLevel => Boolean(e) && levels.includes(e!));
}

// ---------------------------------------------------------------------------
// Starting

/** What the card asks the target machine to start. */
export interface StartPick {
    /** The suggesting session. */
    sessionId: string;
    /** Its title and machine. */
    from: { title: string; on: string | undefined };
    suggestion: SuggestionState;
    on: string | undefined;
    cwd: string;
    title: string;
    prompt: string;
    model: string;
    effort?: EffortLevel;
    worktree: boolean;
    /** The worktree an earlier Start made, before what came after failed: started in instead of making another. */
    resume?: string;
}

/** How a Start went, for the card. */
export type StartOutcome =
    | { kind: "started"; started: SuggestionStarted }
    /** Not started: what to say, and whether Try again is what to do. */
    | { kind: "failed"; message: string; retry?: boolean; resume?: string }
    /** The folder is to be trusted first: the trust dialog is up, and Start runs again once it's answered. */
    | { kind: "trust"; resume?: string }
    /** Another window took the start over (this one went quiet): the card shows how it stands. */
    | { kind: "superseded" };

/** A model's name, for the user: as the picker shows it. */
function modelLabel(ref: string, models: ModelSummary[]): string {
    const m = models.find((x) => x.ref === ref);
    return (m?.name ?? ref.split(":").slice(1).join(":")) || ref;
}

/** The connection dropped or never came up: the machine didn't answer. */
const noAnswer = (e: unknown) => !(e instanceof RpcError) || e.code === "disconnected" || e.code === "unavailable";

/** What tasks.start takes (src/server/engine.ts startTaskOnce): a title is cut at this, a longer prompt is refused. */
export const START_LIMITS = { title: 80, prompt: 20_000 };

/** What a failed tasks.start says on the card (its codes: StartTaskCode); `box`: the machine, as the user knows it. */
export function startProblem(e: unknown, pick: Pick<StartPick, "on" | "cwd" | "model" | "effort">, models: ModelSummary[], box: string): { message: string; retry?: boolean } {
    if (noAnswer(e)) return { message: `${box} didn't answer.`, retry: true };
    const err = e as RpcError;
    switch (err.code) {
        case "no_folder":
            return { message: `No folder ${tildify(err.folder ?? pick.cwd)} on ${box}.` };
        case "model_unavailable":
            return { message: `${modelLabel(pick.model, models)} isn't available on ${box}. Pick another.` };
        case "effort_unavailable":
            return { message: `${modelLabel(pick.model, models)} doesn't take ${pick.effort ?? "that"} effort. Pick another.` };
        case "not_git":
            return { message: `${tildify(pick.cwd)} isn't a Git repository. Turn off New worktree.` };
        case "worktree_failed":
            return { message: err.message || "Couldn't make the worktree.", retry: true };
        // A UserPromptSubmit hook refused the prompt: its reason, and Start once it's edited.
        case "blocked":
            return { message: err.message || "A hook refused the prompt." };
        // Something it was sent isn't taken as it is: the same again would be refused again.
        case "invalid":
            return { message: err.message || "Couldn't start it." };
        default:
            return { message: err.message || "Couldn't start it.", retry: true };
    }
}

/** The calls Start makes, separable for tests: session.suggestion on the suggesting session, tasks.start on the target. */
export interface StartCalls {
    suggestion: (params: Record<string, unknown>) => Promise<unknown>;
    link: (on: string | undefined) => Promise<Pick<Rpc, "call">>;
    trust: (folder: string, then: () => void, link: Pick<Rpc, "call">, on: string | undefined) => void;
    again: () => void;
    /** Whether this Start still stands (not let go of meanwhile): checked before anything is made or asked. */
    alive?: () => boolean;
    /** The claim was answered and taken. */
    claimed?: () => void;
    /** Whether a session id machine `on` answered with is new to this window. */
    fresh?: (sessionId: string, on: string | undefined) => boolean;
    /** The session tasks.start made, on machine `on` over `link`. */
    made?: (sessionId: string, link: Pick<Rpc, "call">, on: string | undefined) => void;
}


/** How the machines are named, and what each lists: as the window knows them (state/suggestions.ts). */
export interface StartNames {
    /** The models listed for machine `on`. */
    models: (on: string | undefined) => ModelSummary[];
    /** A machine's name for the user. */
    box: (on: string | undefined) => string;
    /** Machine `on` as a suggestion's record names it. */
    record: (on: string | undefined) => string;
    /** Machine `on` as the machine a task starts on calls it. */
    peer: (on: string | undefined) => string;
}

/**
 * Start a suggested task: claim it (refused if it isn't pending any more, or a terminal holds the session), start it
 * on the target machine, and say how it went on the suggesting session. Each failure puts it back to pending with the
 * reason, so the card (in any window, and after a reload) says it.
 */
export async function startSuggestion(pick: StartPick, calls: StartCalls, names: StartNames): Promise<StartOutcome> {
    const { sessionId, suggestion } = pick;
    const on = (params: Record<string, unknown>) => calls.suggestion({ id: sessionId, suggestionId: suggestion.id, ...params });
    // The claim's time: how this start is told from another window's that took it over.
    let claimedAt: number | undefined;
    try {
        claimedAt = ((await on({ action: "claim" })) as SuggestionState | undefined)?.claimedAt;
    } catch (e) {
        // Started or dismissed in another window meanwhile: the card shows that as it's told.
        if (e instanceof RpcError && e.code === "not_pending") return { kind: "failed", message: "" };
        if (e instanceof RpcError && e.code === "held") return { kind: "failed", message: e.message || "Close this session in the terminal to start it." };
        return { kind: "failed", message: noAnswer(e) ? "Cavvy didn't answer." : (e as Error).message, retry: noAnswer(e) };
    }
    const claim = claimedAt !== undefined ? { claimedAt } : {};
    const superseded = (e: unknown) => e instanceof RpcError && e.code === "superseded";
    const fail = async (message: string, extra: { retry?: boolean; resume?: string } = {}): Promise<StartOutcome> => {
        try {
            await on({ action: "failed", message, ...claim });
        } catch (e) {
            if (superseded(e)) return { kind: "superseded" };
        }
        return { kind: "failed", message, ...extra };
    };
    // Let go of while the claim was answered (no answer for a minute, or the destination changed): nothing is made.
    const gone = () => Boolean(calls.alive && !calls.alive());
    // Let go of after the claim was taken: given back, so the card isn't left starting.
    const letGo = async (): Promise<StartOutcome> => {
        await on({ action: "failed", message: "", ...claim }).catch(() => undefined);
        return { kind: "superseded" };
    };
    if (gone()) return letGo();
    calls.claimed?.();
    const models = names.models(pick.on);
    let link: Pick<Rpc, "call">;
    try {
        link = await calls.link(pick.on);
    } catch {
        return fail(`${names.box(pick.on)} isn't connected.`, { retry: true });
    }
    if (gone()) return letGo();
    const suggesterOn = pick.from.on;
    const params: StartTaskParams = {
        cwd: pick.cwd,
        title: pick.title,
        prompt: pick.prompt,
        model: pick.model,
        ...(pick.effort ? { effort: pick.effort } : {}),
        ...(pick.worktree ? { worktree: true } : {}),
        ...(pick.resume ? { resume: pick.resume } : {}),
        origin: {
            key: `${sessionId}#${suggestion.id}`,
            session: sessionId,
            title: pick.from.title,
            // As the target names the suggesting session's machine: the new session's agent is told to message it there.
            ...(pick.on !== suggesterOn ? { machine: names.peer(suggesterOn) } : {}),
        },
    };
    let result: StartTaskResult;
    try {
        result = await link.call("tasks.start", params as never) as StartTaskResult;
    } catch (e) {
        if (e instanceof RpcError && e.code === "needs_trust") {
            const folder = e.folder ?? pick.cwd;
            const out = await fail(`Trust ${tildify(folder)} to start it.`);
            if (out.kind === "superseded" || gone()) return { kind: "superseded" };
            calls.trust(folder, calls.again, link, pick.on);
            return { kind: "trust" };
        }
        const { message, retry } = startProblem(e, pick, models, names.box(pick.on));
        return fail(message, { retry });
    }
    if (!result.sessionId) {
        const resume = result.worktree?.path;
        // The worktree was made, and its folder is to be trusted: asked, then started in it.
        if (result.failed?.code === "needs_trust") {
            const folder = result.failed.folder ?? resume ?? pick.cwd;
            const out = await fail(`Trust ${tildify(folder)} to start it.`, { resume });
            if (out.kind === "superseded" || gone()) return { kind: "superseded" };
            calls.trust(folder, calls.again, link, pick.on);
            return { kind: "trust", resume };
        }
        // Something was made (the worktree) but not the session: Try again starts in it (Start, once a refused prompt's edited).
        return fail(result.failed?.message || "Couldn't start it.", { retry: result.failed?.code !== "blocked", resume });
    }
    // Only a session new to this window, and not the suggesting one, is taken as the one it made.
    if (result.sessionId === sessionId || (calls.fresh && !calls.fresh(result.sessionId, pick.on))) return fail("Couldn't start it.", { retry: true });
    calls.made?.(result.sessionId, link, pick.on);
    const started: SuggestionStarted = {
        sessionId: result.sessionId,
        ...(pick.on !== suggesterOn ? { machine: names.record(pick.on) } : {}),
        title: result.title,
        cwd: result.cwd,
        ...(result.worktree ? { worktree: result.worktree } : {}),
        at: Date.now(),
        ...(result.failed ? { problem: result.failed.message } : {}),
    };
    // Said on the suggesting session; if that fails, the card still shows what this window knows (and asks once more).
    for (let tries = 0; tries < 2; tries++) {
        try {
            await on({ action: "started", started, ...claim });
            break;
        } catch (e) {
            if (superseded(e)) return { kind: "superseded" };
        }
    }
    return { kind: "started", started };
}
