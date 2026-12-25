// A model as the window lists it.

import { steersMidTurn } from "../backends/defs";
import { readsPdf } from "../providers/files";
import { modelRef, type ModelInfo } from "../providers/types";
import { getProvider, providerLabel } from "../providers/registry";
import type { ModelSummary } from "./protocol/accounts";

export function modelSummary(m: ModelInfo): ModelSummary {
    const p = getProvider(m.provider);
    return {
        ref: modelRef(m),
        provider: m.provider,
        // A removed instance by the name it had: the session still on it says whose it was.
        providerName: providerLabel(m.provider),
        ...(p ? {} : { unavailable: true as const }),
        id: m.id,
        name: m.name ?? m.id,
        ...(m.resolvedModel ? { resolvedModel: m.resolvedModel, resolvedFor: m.resolvedFor } : {}),
        contextWindow: m.contextWindow,
        maxOutput: m.maxOutput,
        pricing: m.pricing,
        pricingEstimated: m.pricingEstimated,
        supportsImages: m.supportsImages,
        supportsPdf: readsPdf(m),
        supportsReasoning: m.supportsReasoning,
        effortLevels: m.effortLevels,
        defaultEffort: m.defaultEffort,
        supportsFastMode: m.supportsFastMode,
        deprecated: m.deprecated,
        ...(steersMidTurn(m.provider) ? {} : { steers: false as const }),
    };
}
