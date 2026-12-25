// A completion outside the conversation: the auto-mode reviewer, titles, summaries, git drafts, an MCP server's sampling.
import type { Settings } from "../config/settings";
import { REVIEW_REQUEST, reviewText, type ReviewStage } from "../permissions/classifier";
import { clientFor, resolveModelInfo, reviewTarget, smallModelFor, type ProviderListing } from "../providers/models";
import { costOf } from "../providers/pricing";
import { modelRef, textOf, type ModelInfo, type ProviderClient } from "../providers/types";
import type { Sampler } from "../tools/types";
import { redact } from "../util/redact";
import type { Session } from "./session";

interface OneShotHost {
    model(): ModelInfo | undefined;
    client(): ProviderClient | undefined;
    session(): Session;
    listings(): ProviderListing[];
    settings(): Pick<Settings, "smallModel" | "reviewModel">;
    /** What it used is in the session's totals. */
    used?(): void;
}

export interface OneShotOptions {
    /** On the session's own model, not a small one. */
    main?: boolean;
    review?: ReviewStage;
    target?: OneShotTarget;
    maxTokens?: number;
    stopped?: (reason: string | undefined) => void;
}

export interface OneShotTarget {
    model: ModelInfo;
    client: ProviderClient;
}

export class OneShot {
    constructor(private readonly host: OneShotHost) {}

    async complete(system: string, prompt: string, signal?: AbortSignal, opts: OneShotOptions = {}): Promise<string> {
        // The reviewer, or with none the session's own model.
        const { model, client } = opts.target ?? (opts.review ? ((await reviewTarget(this.host.settings().reviewModel)) ?? this.own()) : opts.main ? this.own() : await this.smallTarget());
        // Stopped while the model was being picked (the session closed): a CLI would still start for it.
        signal?.throwIfAborted();
        const res = await client.stream(
            // Not a session message, so redacted here (WebFetch pages, reviewer prompts). On Claude Code or Codex, through
            // the session's account, not the CLI's default.
            { model, system, messages: [{ role: "user", content: [{ type: "text", text: redact(prompt) }] }], tools: [], maxTokens: opts.maxTokens ?? 2048, effort: "low", lightweight: true, signal, account: this.host.session().accountId(model.provider), ...(opts.review ? REVIEW_REQUEST[opts.review] : {}) },
            () => {},
        );
        if (res.usage) {
            const c = costOf(res.usage, model);
            this.host.session().recordUsage(modelRef(model), res.usage, c.usd, c.unknown);
            this.host.used?.();
        }
        opts.stopped?.(res.stopReason);
        return opts.review ? reviewText(res) : textOf(res);
    }

    /**
     * Who answers these: smallModel on whichever provider (Claude Code and Codex answer them too, backends/one-off.ts),
     * else a small model of the session's provider, else its own.
     */
    async smallTarget(): Promise<OneShotTarget> {
        const { smallModel } = this.host.settings();
        const set = smallModel ? resolveModelInfo(smallModel) : undefined;
        if (set) {
            try {
                return { model: set, client: await clientFor(set.provider) };
            } catch {
                // Its provider was removed or turned off: as when none is set.
            }
        }
        const { model, client } = this.own();
        return { model: smallModelFor(model.provider, this.host.listings()) ?? model, client };
    }

    private own(): OneShotTarget {
        const model = this.host.model();
        const client = this.host.client();
        if (!model || !client) throw new Error("No model is selected.");
        return { model, client };
    }

    /** MCP sampling: the session's own model, the server's token limit, and why it stopped. */
    readonly sample: Sampler = async (system, prompt, signal, maxTokens) => {
        let stopReason: string | undefined;
        const text = await this.complete(system, prompt, signal, { main: true, maxTokens, stopped: (r) => (stopReason = r) });
        const model = this.host.model();
        return { text, model: model ? modelRef(model) : "unknown", stopReason };
    };
}
