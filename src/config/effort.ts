/** How hard a model thinks, in steps. */
export type EffortDepth = "low" | "medium" | "high" | "xhigh" | "max";
/** What an effort setting can be. "persistent" isn't a step: the model keeps at a long task, resting between checks (Codex, on GPT-6.3 Astra). */
export type Effort = EffortDepth | "persistent";
/** The steps: what a model takes when it doesn't say. */
export const EFFORT_LEVELS: EffortDepth[] = ["low", "medium", "high", "xhigh", "max"];
/** Every effort that can be set. "persistent" only runs on a model that lists it (effortFor). */
export const EFFORTS: Effort[] = [...EFFORT_LEVELS, "persistent"];
export const isEffort = (v: unknown): v is Effort => EFFORTS.includes(v as Effort);
export const isEffortDepth = (v: unknown): v is EffortDepth => EFFORT_LEVELS.includes(v as EffortDepth);

type Levels = { effortLevels?: Effort[] };

export function takesEffort(model: (Levels & { supportsReasoning?: boolean }) | undefined): boolean {
    return Boolean(model?.supportsReasoning || model?.effortLevels?.length);
}

/** The options to offer for this model, in the provider's order when it specifies them. */
export function listedEfforts(model: Levels | undefined): Effort[] {
    return model?.effortLevels?.length ? model.effortLevels : EFFORT_LEVELS;
}

/** A saved preference can use any step. The provider maps it to the nearest one. */
export function effortPreferences(model: Levels | undefined): Effort[] {
    return effortFor(model, "persistent") ? EFFORTS : EFFORT_LEVELS;
}

/** The effort `model` is asked for: persistent on one that doesn't list it is that model's default. (A step it doesn't take is its provider's to map.) */
export function effortFor(model: Levels | undefined, effort: Effort | undefined): Effort | undefined {
    return effort === "persistent" && !model?.effortLevels?.includes(effort) ? undefined : effort;
}
