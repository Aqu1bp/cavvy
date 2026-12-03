// Suggested tasks (an agent's SuggestTask call) on the phone: what Start starts with, and starting one, with the
// desktop's rules (gui/src/state/suggestions.ts). Those live beside the desktop window's state, which the phone can't
// load, so the pure parts are repeated here: chooseModel, chooseEffort, whyLine, visible, startProblem, and Start's
// claim, start, report. The phone starts a task on the suggesting session's own machine, in its folder.

import type { EffortLevel, ModelSummary, ProviderModels, SessionState, StartTaskParams, StartTaskResult, SuggestionStarted, SuggestionState } from "@shared/protocol";
import { effortLevels, takesEffort } from "../../../gui/src/lib/effort";
import { tildify } from "../../../gui/src/lib/format";

/** Control, format (bidi, zero-width) and non-ASCII space characters: as src/mcp/approval.ts's visible(). */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}   -   　]/gu;

/** Text an agent wrote, with what wouldn't show written out as ⟨U+202E⟩, so what's read is what's sent. `lines`: line breaks and tabs stay. */
export function visible(s: string, lines = false): string {
    return s.replace(/\r\n/g, "\n").replace(INVISIBLE, (c) => (lines && (c === "\n" || c === "\t") ? c : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`));
}

/** The why line, unless it only says the title again. */
export function whyLine(s: Pick<SuggestionState, "title" | "why">): string | undefined {
    const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const why = s.why?.trim();
    if (!why) return undefined;
    const w = norm(why);
    return w === norm(s.title) || w === "" ? undefined : why;
}

/** The model a task starts on: the agent's hint, then the suggesting session's model, where the machine has it; else its default. */
export function chooseModel(o: { picked?: string; hint?: string; suggester?: string; targetDefault?: string; models: ModelSummary[] }): string | undefined {
    const has = (ref: string | undefined): ref is string => Boolean(ref) && o.models.some((m) => m.ref === ref);
    if (!o.models.length) return o.picked ?? o.hint ?? o.suggester ?? o.targetDefault;
    for (const ref of [o.picked, o.hint, o.suggester]) if (has(ref)) return ref;
    return o.targetDefault;
}

/** The effort it starts with: the first of these the model takes (the agent's, the suggester's on that model, the default). */
export function chooseEffort(model: ModelSummary | undefined, o: { picked?: EffortLevel; hint?: EffortLevel; suggester?: EffortLevel; targetDefault?: EffortLevel }): EffortLevel | undefined {
    if (!model || !takesEffort(model)) return undefined;
    const levels = effortLevels(model).map((e) => e.id);
    return [o.picked, o.hint, o.suggester, o.targetDefault].find((e): e is EffortLevel => Boolean(e) && levels.includes(e!));
}

/** What tasks.start takes: a title is cut at this, a longer prompt is refused. */
export const START_LIMITS = { title: 80, prompt: 20_000 };

/** What Start would start: on the suggesting session's machine, in its folder (a new worktree where it's a Git repository). */
export interface StartPick {
    cwd: string;
    title: string;
    prompt: string;
    model?: string;
    modelInfo?: ModelSummary;
    effort?: EffortLevel;
    worktree: boolean;
}

/** The pick from the suggestion, the session and its machine's models and defaults. */
export function pickFor(s: SuggestionState, state: Pick<SessionState, "cwd" | "branch" | "model" | "effort">, lists: readonly ProviderModels[] | undefined, defaults: { model?: string; effort?: EffortLevel } | undefined): StartPick {
    const models = (lists ?? []).flatMap((g) => g.models.filter((m) => !m.deprecated));
    const model = chooseModel({ hint: s.hint?.model, suggester: state.model?.ref, targetDefault: defaults?.model, models });
    const modelInfo = models.find((m) => m.ref === model);
    const effort = chooseEffort(modelInfo, { hint: s.hint?.effort, suggester: model === state.model?.ref ? state.effort : undefined, targetDefault: defaults?.effort });
    return { cwd: state.cwd, title: visible(s.title).trim().slice(0, START_LIMITS.title), prompt: visible(s.prompt ?? "", true).trim(), model, modelInfo, effort, worktree: Boolean(state.branch) };
}

/** Why Start can't be pressed yet, if it can't. `listed`: the machine's models are known. */
export function blockedWhy(pick: StartPick, o: { connected: boolean; listed: boolean; machine: string }): string | undefined {
    if (!o.connected) return `${o.machine} isn't connected.`;
    if (!o.listed) return "Loading models…";
    if (!pick.prompt) return "Nothing to start.";
    if (pick.prompt.length > START_LIMITS.prompt) return "The prompt is too long to start.";
    if (!pick.model || !pick.modelInfo) return "No model to start it on.";
    if (!pick.cwd) return "No folder to start it in.";
    return undefined;
}

/** An error as the phone's calls reject with it. */
type Err = { code?: string; message?: string; folder?: string | null };
const noAnswer = (e: unknown) => !(e && typeof e === "object" && "code" in e && (e as Err).code) || (e as Err).code === "disconnected" || (e as Err).code === "unavailable";

/** What a failed tasks.start says on the card (its codes: StartTaskCode). */
export function startProblem(e: unknown, pick: Pick<StartPick, "cwd" | "model" | "modelInfo" | "effort">, machine: string): { message: string; retry?: boolean } {
    if (noAnswer(e)) return { message: `${machine} didn't answer.`, retry: true };
    const err = e as Err;
    const name = pick.modelInfo?.name ?? pick.model ?? "That model";
    switch (err.code) {
        case "no_folder":
            return { message: `No folder ${tildify(err.folder ?? pick.cwd)} on ${machine}.` };
        case "model_unavailable":
            return { message: `${name} isn't available on ${machine}.` };
        case "effort_unavailable":
            return { message: `${name} doesn't take ${pick.effort ?? "that"} effort.` };
        case "not_git":
            return { message: `${tildify(pick.cwd)} isn't a Git repository.` };
        case "worktree_failed":
            return { message: err.message || "Couldn't make the worktree.", retry: true };
        case "blocked":
            return { message: err.message || "A hook refused the prompt." };
        case "invalid":
            return { message: err.message || "Couldn't start it." };
        default:
            return { message: err.message || "Couldn't start it.", retry: true };
    }
}

/** How a Start went, for the card. */
export type StartOutcome =
    | { kind: "started"; started: SuggestionStarted }
    | { kind: "failed"; message: string; retry?: boolean; resume?: string }
    /** The folder is to be trusted first: asked, and Start runs again once it is. */
    | { kind: "trust"; folder: string; resume?: string }
    /** Another window took the start over: the card shows how it stands. */
    | { kind: "superseded" };

/** The calls Start makes on the session's machine, separable for tests. */
export interface StartCalls {
    suggestion: (params: Record<string, unknown>) => Promise<unknown>;
    start: (params: StartTaskParams) => Promise<StartTaskResult>;
}

/**
 * Start a suggested task, as the desktop's startSuggestion does on the suggesting session's machine: claim it (refused
 * if it isn't pending any more, or a terminal holds the session), start it, and say how it went on the suggesting
 * session. Each failure puts it back to pending with the reason, so the card (here, and in any window) says it.
 */
export async function startSuggestion(o: { sessionId: string; sessionTitle: string; suggestion: SuggestionState; pick: StartPick; machine: string; resume?: string }, calls: StartCalls): Promise<StartOutcome> {
    const { sessionId, suggestion, pick, machine } = o;
    const on = (params: Record<string, unknown>) => calls.suggestion({ id: sessionId, suggestionId: suggestion.id, ...params });
    let claimedAt: number | undefined;
    try {
        claimedAt = ((await on({ action: "claim" })) as SuggestionState | undefined)?.claimedAt;
    } catch (e) {
        const err = e as Err;
        // Started or dismissed elsewhere meanwhile: the card shows that as it's told.
        if (err.code === "not_pending") return { kind: "failed", message: "" };
        if (err.code === "held") return { kind: "failed", message: err.message || "Close this session in the terminal to start it." };
        return { kind: "failed", message: noAnswer(e) ? `${machine} didn't answer.` : err.message || "Couldn't start it.", retry: noAnswer(e) };
    }
    const claim = claimedAt !== undefined ? { claimedAt } : {};
    const fail = async (message: string, extra: { retry?: boolean; resume?: string } = {}): Promise<StartOutcome> => {
        try {
            await on({ action: "failed", message, ...claim });
        } catch (e) {
            if ((e as Err).code === "superseded") return { kind: "superseded" };
        }
        return { kind: "failed", message, ...extra };
    };
    const params: StartTaskParams = {
        cwd: pick.cwd,
        title: pick.title,
        prompt: pick.prompt,
        model: pick.model!,
        ...(pick.effort ? { effort: pick.effort } : {}),
        ...(pick.worktree ? { worktree: true } : {}),
        ...(o.resume ? { resume: o.resume } : {}),
        origin: { key: `${sessionId}#${suggestion.id}`, session: sessionId, title: o.sessionTitle },
    };
    let result: StartTaskResult;
    try {
        result = await calls.start(params);
    } catch (e) {
        if ((e as Err).code === "needs_trust") {
            const folder = (e as Err).folder ?? pick.cwd;
            const out = await fail(`Trust ${tildify(folder)} to start it.`);
            return out.kind === "superseded" ? out : { kind: "trust", folder };
        }
        const { message, retry } = startProblem(e, pick, machine);
        return fail(message, { retry });
    }
    if (!result.sessionId) {
        const resume = result.worktree?.path;
        if (result.failed?.code === "needs_trust") {
            const folder = result.failed.folder ?? resume ?? pick.cwd;
            const out = await fail(`Trust ${tildify(folder)} to start it.`, { resume });
            return out.kind === "superseded" ? out : { kind: "trust", folder, resume };
        }
        return fail(result.failed?.message || "Couldn't start it.", { retry: result.failed?.code !== "blocked", resume });
    }
    if (result.sessionId === sessionId) return fail("Couldn't start it.", { retry: true });
    const started: SuggestionStarted = {
        sessionId: result.sessionId,
        title: result.title,
        cwd: result.cwd,
        ...(result.worktree ? { worktree: result.worktree } : {}),
        at: Date.now(),
        ...(result.failed ? { problem: result.failed.message } : {}),
    };
    // Said on the suggesting session; if that fails, the card still shows what the phone knows (and asks once more).
    for (let tries = 0; tries < 2; tries++) {
        try {
            await on({ action: "started", started, ...claim });
            break;
        } catch (e) {
            if ((e as Err).code === "superseded") return { kind: "superseded" };
        }
    }
    return { kind: "started", started };
}
