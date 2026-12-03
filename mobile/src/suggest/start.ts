// Suggested tasks (an agent's SuggestTask call) on the phone: what Start starts with and starting one, with the
// desktop's rules and steps (gui/src/lib/suggestions.ts). The phone starts a task on the suggesting session's own
// machine, in its folder, with what the desktop would pick: it has no pickers of its own.

import type { EffortLevel, ModelSummary, ProviderModels, SessionState, SuggestionState } from "@shared/protocol";
import { chooseEffort, chooseModel, START_LIMITS, startSuggestion, visible, type StartCalls, type StartOutcome } from "../../../gui/src/lib/suggestions";
import type { Machine } from "../state/machine";

export { visible, whyLine, type StartOutcome } from "../../../gui/src/lib/suggestions";

/** What Start would start: on the suggesting session's machine, in its folder (a new worktree where it's a Git repository). */
export interface CardPick {
    cwd: string;
    title: string;
    prompt: string;
    model?: string;
    modelInfo?: ModelSummary;
    effort?: EffortLevel;
    worktree: boolean;
}

/** The pick from the suggestion, the session and its machine's models and defaults. */
export function pickFor(s: SuggestionState, state: Pick<SessionState, "cwd" | "branch" | "model" | "effort">, lists: readonly ProviderModels[] | undefined, defaults: { model?: string; effort?: EffortLevel } | undefined): CardPick {
    const models = (lists ?? []).flatMap((g) => g.models.filter((m) => !m.deprecated));
    const model = chooseModel({ hint: s.hint?.model, suggester: state.model?.ref, targetDefault: defaults?.model, models });
    const modelInfo = models.find((m) => m.ref === model);
    const effort = chooseEffort(modelInfo, { hint: s.hint?.effort, suggester: model === state.model?.ref ? state.effort : undefined, targetDefault: defaults?.effort });
    return { cwd: state.cwd, title: visible(s.title).trim().slice(0, START_LIMITS.title), prompt: visible(s.prompt ?? "", true).trim(), model, modelInfo, effort, worktree: Boolean(state.branch) };
}

/** Why Start can't be pressed yet, if it can't. `listed`: the machine's models are known. */
export function blockedWhy(pick: CardPick, o: { connected: boolean; listed: boolean; machine: string }): string | undefined {
    if (!o.connected) return `${o.machine} isn't connected.`;
    if (!o.listed) return "Loading models…";
    if (!pick.prompt) return "Nothing to start.";
    if (pick.prompt.length > START_LIMITS.prompt) return "The prompt is too long to start.";
    if (!pick.model || !pick.modelInfo) return "No model to start it on.";
    if (!pick.cwd) return "No folder to start it in.";
    return undefined;
}

/** What Start needs of the machine: its name, and its calls (the suggestion's, and tasks.start, which may take a while). */
export type StartMachine = Pick<Machine, "name" | "call">;

/**
 * Start a suggested task on the suggesting session's machine, as the desktop does (lib/suggestions.ts startSuggestion).
 * `trust`: the folder is to be trusted first; `again` starts once more after it is.
 */
export function startOn(
    machine: StartMachine,
    o: { sessionId: string; sessionTitle: string; suggestion: SuggestionState; pick: CardPick; models: ModelSummary[]; resume?: string },
    trust: StartCalls["trust"],
    again: () => void,
): Promise<StartOutcome> {
    const { pick } = o;
    return startSuggestion(
        { sessionId: o.sessionId, from: { title: o.sessionTitle, on: undefined }, suggestion: o.suggestion, on: undefined, cwd: pick.cwd, title: pick.title, prompt: pick.prompt, model: pick.model!, effort: pick.effort, worktree: pick.worktree, resume: o.resume },
        {
            suggestion: (params) => machine.call("session.suggestion", params as never, 60_000),
            link: async () => ({ call: (method, params) => machine.call(method, params, 120_000) }),
            trust,
            again,
        },
        // One machine: the suggesting session's, by its name.
        { models: () => o.models, box: () => machine.name, record: () => machine.name, peer: () => machine.name },
    );
}
