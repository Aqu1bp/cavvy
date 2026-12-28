// The values used to start a task, including a user edit or a combination of several suggestions.
import { isEffort, listedEfforts, takesEffort } from "../config/effort";
import type { EffortLevel, GuiSettings, ModelSummary, SessionState, SuggestionFrom, SuggestionState } from "../server/protocol";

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
    const levels = listedEfforts(model);
    return [o.picked, o.hint, o.suggester, o.targetDefault].find((e): e is EffortLevel => isEffort(e) && levels.includes(e));
}

/** An open session has the current model and title. The page knows the project
 * to use if the session's worktree has gone away. */
export function suggestionSource(open?: Pick<SessionState, "title" | "cwd" | "model" | "effort" | "branch">, page?: SuggestionFrom): SuggestionFrom | undefined {
    return open ? { title: open.title ?? "", cwd: page?.cwd ?? open.cwd, model: open.model?.ref, effort: open.effort, git: page?.git ?? Boolean(open.branch) } : page;
}

export function suggestionChoices(o: {
    home?: string;
    on?: string;
    from?: SuggestionFrom;
    hint?: SuggestionState["hint"];
    models: ModelSummary[];
    defaults?: Pick<GuiSettings, "model" | "effort">;
    picked: { cwd?: string; model?: string; effort?: EffortLevel; worktree?: boolean };
}) {
    const { home, on, from, hint, models, defaults, picked } = o;
    const ref = chooseModel({ picked: picked.model, hint: hint?.model, suggester: from?.model, targetDefault: defaults?.model, models });
    const model = models.find((m) => m.ref === ref);
    return {
        home, on, ref, model,
        effort: chooseEffort(model, { picked: picked.effort, hint: hint?.effort, suggester: ref === from?.model ? from?.effort : undefined, targetDefault: defaults?.effort }),
        cwd: picked.cwd ?? (on === home ? from?.cwd ?? "" : ""),
        worktree: picked.worktree ?? Boolean(from?.git),
    };
}
