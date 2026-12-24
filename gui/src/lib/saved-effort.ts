// What Settings shows for the effort new sessions start with. Apart from effort.ts, which the window loads at startup.

import type { EffortLevel, ModelSummary } from "@shared/protocol";
import { effortOn } from "./effort";

/**
 * The effort new sessions start with, as Settings shows it, and whether the default model (`s.model`, else or
 * with its provider gone the automatic one, as a new session starts) offers persistent. Until the models are listed, as it's set.
 */
export function savedEffort(models: ModelSummary[], s: { model?: string; autoModel?: string; effort?: EffortLevel }): { value?: EffortLevel; persistent: boolean } {
    const gone = !models.some((x) => x.ref.split(":")[0] === s.model?.split(":")[0]);
    const m = models.find((x) => x.ref === (gone ? s.autoModel : s.model));
    const value = models.length ? effortOn(m, s.effort) : s.effort;
    return { value, persistent: (effortOn(m, "persistent") ?? value) === "persistent" };
}
