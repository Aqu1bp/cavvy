import { baseCli } from "../backends/cli-id";

/** The reviewer when none is set and there's an Anthropic key. */
export const DEFAULT_REVIEW_MODEL = "anthropic:claude-sonnet-5-5";
export const DEFAULT_REVIEW_NAME = "Sonnet 5.5";

/**
 * Only a known one-request provider can review actions. An agent CLI runs
 * whole turns, even when its named instance bills through an API. The model
 * list can arrive before the providers, which list instances under their CLI.
 * The runtime still checks the actual client in reviewTarget.
 */
export function reviewerFilter(providers: readonly { id: string; kind: string }[] | undefined) {
    const allowed = new Set(providers?.filter((p) => p.kind && p.kind !== "agent").map((p) => p.id));
    return (m: { provider: string }) => allowed.has(baseCli(m.provider));
}
