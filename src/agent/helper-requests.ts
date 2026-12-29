// Requests outside the conversation. A helper has no tools and doesn't add a
// message to the transcript. Its account and usage still belong to the session.
import type { Settings } from "../config/settings";
import { REVIEW_REQUEST, reviewText, type ReviewStage } from "../permissions/classifier";
import { smallTarget, type ModelTarget } from "../providers/model-choice";
import { reviewTarget, type ProviderListing } from "../providers/models";
import { costOf, type CostEstimate } from "../providers/pricing";
import { modelRef, textOf, type ModelInfo, type Usage } from "../providers/types";
import type { Sampler } from "../tools/types";
import { redact } from "../util/redact";
import type { Session } from "./session";

type OnUsage = (usage: Usage, cost: CostEstimate) => void;

export interface CompletionOptions {
    main?: boolean;
    review?: ReviewStage;
    /** A title batch or a draft has already picked the model. */
    target?: ModelTarget;
    maxTokens?: number;
    stopped?: (reason: string | undefined) => void;
}

interface RequestOptions {
    signal?: AbortSignal;
    maxTokens: number;
    effort?: "low";
    review?: ReviewStage;
    session?: Session;
    onUsage?: OnUsage;
}

interface Source extends ModelTarget {
    session: Session;
    settings: Pick<Settings, "smallModel" | "reviewModel">;
    listings: ProviderListing[];
    onUsage?: OnUsage;
}

/** Project requests without a session use the CLI default and no session ledger. */
export async function oneOff({ model, client }: ModelTarget, system: string, prompt: string, options: RequestOptions) {
    const { signal, session, review, maxTokens, effort } = options;
    // Cancellation can land during model selection. A CLI would still start.
    signal?.throwIfAborted();
    const answer = await client.stream({
        model, system, messages: [{ role: "user", content: [{ type: "text", text: redact(prompt) }] }],
        tools: [], lightweight: true, signal, maxTokens, effort,
        ...(session ? { account: session.accountId(model.provider) } : {}),
        ...(review ? REVIEW_REQUEST[review] : {}),
    }, () => {});
    if (session && answer.usage) {
        const cost = costOf(answer.usage, model);
        session.recordUsage(modelRef(model), answer.usage, cost.usd, cost.unknown);
        options.onUsage?.(answer.usage, cost);
    }
    return answer;
}

export async function completeSession(source: Source, system: string, prompt: string, signal?: AbortSignal, options: CompletionOptions = {}) {
    signal?.throwIfAborted();
    const { review, maxTokens = 2048 } = options;
    let target: ModelTarget = source;
    // A configured reviewer that can't be used must throw and send the
    // decision back to the user. Only an unset reviewer can fall back.
    if (review) target = (await reviewTarget(source.settings.reviewModel)) ?? source;
    else if (options.target) target = options.target;
    else if (!options.main) target = await smallTarget(source, source.settings.smallModel, source.listings);
    const answer = await oneOff(target, system, prompt, { session: source.session, signal, maxTokens, effort: "low", review, onUsage: source.onUsage });
    options.stopped?.(answer.stopReason);
    return review ? reviewText(answer) : textOf(answer);
}

/** Capture the model at the start of an MCP sample. The user can change
 * model or conversation before the reply arrives. */
export function sessionSampler(host: { model?: ModelInfo; complete(system: string, prompt: string, signal: AbortSignal, options: CompletionOptions): Promise<string> }): Sampler {
    return async (system, prompt, signal, maxTokens) => {
        const model = host.model ? modelRef(host.model) : "unknown";
        let stopReason: string | undefined;
        const text = await host.complete(system, prompt, signal, { main: true, maxTokens, stopped: (r) => (stopReason = r) });
        return { text, model, stopReason };
    };
}
