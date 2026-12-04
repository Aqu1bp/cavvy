import type { ModelSummary } from "@shared/protocol";
import { modelName } from "../../../gui/src/lib/model-label";

/** A model as the composer names it: its own name, without its maker's or an id ("Opus 5.5", not "Claude Opus 5.5 (claude-opus-5-5)"). */
export function shortModel(m?: Pick<ModelSummary, "name" | "id">): string {
    if (!m) return "Model";
    return modelName(m).replace(/^(Claude|OpenAI|Google|Gemini)\s+/i, "") || m.id;
}
