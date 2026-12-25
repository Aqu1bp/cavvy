// A live session's usage, limits, speed and context.

import type { AgentEvent } from "../agent/agent";
import { claudeCodeWindow } from "../providers/anthropic-models";
import type { Usage } from "../providers/types";
import type { PlanLimits } from "../server/protocol";
import { redact } from "../util/redact";
import { signInAdvice } from "./account-login";
import type { CliTurn } from "./claude-live";
import { type ClaudeBlock, type ClaudeControl, type ClaudeFields, claudeNumber, claudeRecord, claudeText } from "./claude-protocol";
import { claudeReportedCompactAt } from "./compact-at";
import { creditsNote, limitAccountLabel, limitNews, limitNotice, limitStopOf, limitStopReport, mergeLimits, nearLimitWords, parseClaudeRateLimit, resetPhrase, resetSentence } from "./limits";
import type { CliEventSink } from "./live/types";
import type { BackendTurn, SessionHost } from "./types";

interface UsageHost {
    readonly def: { id: string; name: string };
    readonly cfg: Pick<BackendTurn, "accountId" | "model" | "fastMode">;
    readonly session: Pick<SessionHost, "usage" | "compactsAt" | "context">;
    readonly events: CliEventSink;
    readonly control: ClaudeControl;
    readonly sessionId?: string;
    readonly cur?: CliTurn;
    stopping(ref: string): boolean;
    emit(e: AgentEvent): void;
}

export class ClaudeLiveUsage {
    // Per CLI turn.
    failure?: string;
    private diagnostic?: string;
    private signedOut = false;
    private limitHit = false;
    private reachedNoted = false;
    private billedToPlan = false;
    private resolvedModel?: string;
    private contextTokens?: number;
    /** It said it's compacting its context, and not yet that it's done. */
    private compacting = false;
    /** The models it was asked about (askCompactAt). */
    private compactAsked = new Set<string>();
    /** The last /autocompact sent: once it's answered, where it compacts is asked again. */
    private autocompact?: string;
    /** What the process runs on, which isn't the turn's while a restart waits for its background work. */
    private cliOn: { accountId: string; model: string };
    private limits?: PlanLimits;
    private fastModeNotice?: string;
    private fastModeObserved = false;

    constructor(
        private readonly host: UsageHost,
        /** What each CLI session had spent (by account:session id): a resumed session's totals include it. */
        private spending: Map<string, number>,
        /** The plan-limit statuses each account was last told of (the backend's: a new process doesn't tell them again). */
        private limitSeen: Map<string, string>,
    ) {
        this.cliOn = { accountId: this.host.cfg.accountId ?? "default", model: this.host.cfg.model.id };
    }

    modelChanged(id: string) {
        this.cliOn.model = id;
    }

    autocompactSent(uuid: string) {
        this.autocompact = uuid;
    }

    reset() {
        this.failure = undefined;
        this.diagnostic = undefined;
        this.signedOut = false;
        this.limitHit = false;
        this.reachedNoted = false;
        this.limits = undefined;
        this.contextTokens = undefined;
    }

    start(m: ClaudeFields) {
        // No API key behind it: the turn runs on the user's plan, not per-token billing.
        this.billedToPlan = m.apiKeySource === "none";
        if (typeof m.model === "string") this.resolvedModel = m.model;
    }

    ended() {
        this.compacting = false;
    }

    result(m: ClaudeFields, turn: CliTurn | undefined, ids: string[]) {
        this.recordUsage(m, Boolean(turn && turn.kind === "user"));
        if (this.autocompact && [turn?.ref, ...ids].includes(this.autocompact)) {
            this.autocompact = undefined;
            this.compactAsked.clear();
        }
        void this.askCompactAt();
        return this.failureOf(m);
    }

    stopLimit() {
        return this.limitHit ? limitStopOf(this.limits, this.limits?.reached ? this.limits.resetsAt : undefined) : undefined;
    }

    assistant(m: ClaudeFields, blocks: ClaudeBlock[]): boolean {
        const u = claudeRecord(claudeRecord(m.message)?.usage);
        if (u) {
            const tokens = claudeNumber(u.input_tokens) + claudeNumber(u.cache_read_input_tokens) + claudeNumber(u.cache_creation_input_tokens) + claudeNumber(u.output_tokens);
            if (tokens && tokens !== this.contextTokens && this.host.cur?.kind !== "hidden") this.host.session.context?.(tokens, claudeCodeWindow(this.resolvedModel));
            this.contextTokens = tokens;
        }
        if (typeof m.error === "string" && m.error) {
            this.onAssistantError(m.error);
            const detail = blocks.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n");
            if (detail.trim()) this.diagnostic = redact(detail);
            return true;
        }
        return false;
    }

    status(m: ClaudeFields) {
        // Its own compaction, at a full context: nothing else comes until it's done (about a minute at 370K).
        // A sub-agent's isn't said (2.1.354).
        if (m.status === "compacting") {
            if (this.host.cur && this.host.stopping(this.host.cur.ref)) return;
            this.compacting = true;
            this.host.emit({ type: "activity", text: "Compacting conversation" });
        } else if (this.compacting) {
            // Done, or it couldn't: either way the model's request follows. A stop says so itself.
            this.compacting = false;
            if (!this.host.cur || !this.host.stopping(this.host.cur.ref)) this.host.emit({ type: "activity", text: "Thinking" });
        }
    }

    private failureOf(m: ClaudeFields): string | undefined {
        if (m.subtype === "success" && !m.is_error) return undefined;
        const errs = Array.isArray(m.errors) ? m.errors.filter((x: unknown) => typeof x === "string") : [];
        let failure = this.failure ?? redact(errs.join("; ") || (typeof m.result === "string" && m.result) || `${this.host.def.name} ended the turn with ${claudeText(m.subtype) ?? "an unknown result"}`);
        if (this.signedOut) failure = `${this.host.def.name} isn't signed in, or its sign-in expired. ${signInAdvice(this.host.def.id, this.host.cfg.accountId)}`;
        return failure && this.diagnostic && !failure.includes(this.diagnostic) ? `${failure} ${this.diagnostic}` : failure;
    }

    /** A result's tokens and spend; `ours`: it answers a prompt of ours (a report turn that made no request counts nothing). */
    private recordUsage(m: ClaudeFields, ours: boolean) {
        const u = claudeRecord(m.usage) ?? {};
        const cache = claudeRecord(u.cache_creation);
        const total = typeof m.total_cost_usd === "number" && Number.isFinite(m.total_cost_usd) ? m.total_cost_usd : undefined;
        const sid = typeof m.session_id === "string" ? m.session_id : this.host.sessionId;
        const spentKey = sid ? `${this.host.cfg.accountId ?? "default"}:${sid}` : undefined;
        const before = spentKey ? this.spending.get(spentKey) : undefined;
        // Each result's total_cost_usd includes the session's earlier ones: what's new is this result's.
        const spent = total === undefined ? undefined : before === undefined ? total : Math.max(0, total - before);
        if (total !== undefined && spentKey) this.spending.set(spentKey, Math.max(total, before ?? 0));
        const usage: Usage = {
            inputTokens: claudeNumber(u.input_tokens),
            outputTokens: claudeNumber(u.output_tokens),
            cacheReadTokens: claudeNumber(u.cache_read_input_tokens),
            cacheWriteTokens: claudeNumber(u.cache_creation_input_tokens),
            ...(cache ? { cacheWrite1hTokens: claudeNumber(cache.ephemeral_1h_input_tokens) } : {}),
            cost: this.billedToPlan && !this.fastModeObserved ? 0 : spent,
            billing: this.billedToPlan && !this.fastModeObserved ? "plan" : "api",
        };
        const nothing = !ours && !usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens && !usage.cacheWriteTokens && !spent;
        if (nothing) return;
        const mixedPlanCost = this.billedToPlan && this.fastModeObserved && m.fast_mode_state !== "on";
        if (mixedPlanCost) {
            this.host.emit({ type: "notice", level: "info", message: "Claude Code changed speed during this turn. The displayed cost is its total estimate; the share covered by your plan is not reported." });
            usage.costEstimated = true;
        }
        const modelUsage = claudeRecord(m.modelUsage) ?? {};
        const models = Object.keys(modelUsage);
        const served = models.length === 1 ? models[0] : models.find((id) => id === this.resolvedModel);
        if (served) usage.resolvedModel = `${this.host.def.id}:${served}`;
        const window = Object.values(modelUsage).map((x) => claudeRecord(x)?.contextWindow).find((x): x is number => typeof x === "number" && Number.isFinite(x));
        this.host.session.usage(usage, { contextTokens: this.contextTokens, contextWindow: window });
    }

    /** Where it compacts by itself: asked once a model has answered, once per process and model, and after an /autocompact (no model call; under a second). */
    private async askCompactAt() {
        const { accountId, model } = this.cliOn;
        // Not in a /compact of Cavvy's, whose host takes no such news: at the next turn.
        if (this.compactAsked.has(model) || !this.host.session.compactsAt) return;
        this.compactAsked.add(model);
        const r = await this.host.control({ subtype: "get_context_usage" });
        const at = r?.subtype === "success" ? claudeReportedCompactAt(r.response ?? {}) : undefined;
        if (at === undefined) return;
        // The turn's host may have changed meanwhile, for a /compact's too.
        if (this.host.session.compactsAt) this.host.session.compactsAt({ provider: this.host.def.id, accountId, model, at });
        else this.compactAsked.delete(model);
    }

    reportFastMode(m: ClaudeFields) {
        if (m.fast_mode_state === "on") this.fastModeObserved = true;
        if (!this.host.cfg.fastMode || typeof m.fast_mode_state !== "string" || m.fast_mode_state === "on") return;
        const reason = typeof m.fast_mode_disabled_reason === "string" ? m.fast_mode_disabled_reason.replace(/_/g, " ") : m.fast_mode_state;
        if (reason === this.fastModeNotice) return;
        this.fastModeNotice = reason;
        this.host.emit({ type: "notice", level: "warn", message: `Claude Code is not using fast mode (${reason}). Account, organization settings or capacity can limit availability.` });
    }

    private onAssistantError(error: string) {
        if (error === "authentication_failed") {
            this.signedOut = true;
            this.failure = `Claude Code isn't signed in, or its sign-in expired. ${signInAdvice(this.host.def.id, this.host.cfg.accountId)}`;
        } else if (error === "rate_limit") {
            this.limitHit = true;
            this.noteLimits(limitStopReport(this.host.def.id, this.host.cfg.accountId ?? "default"), true);
            this.failure = this.limitFailure();
        } else if (error === "billing_error") this.failure = "Claude Code reported a billing problem with the account it's signed in to.";
        else this.failure = `Claude Code reported an error: ${error}`;
    }

    private noteLimits(limits: PlanLimits, partial: boolean) {
        this.limits = mergeLimits(this.limits, limits, partial);
        this.host.events({ t: "limits", limits, partial });
    }

    private limitFailure(): string {
        return `${limitAccountLabel(this.host.def.id, this.host.cfg.accountId)}: usage limit reached. ${resetSentence(this.limits?.resetsAt, "Claude Code")} Choose another account with /account or the plan meter, then send again.`;
    }

    onRateLimit(info: ClaudeFields) {
        const parsed = parseClaudeRateLimit(info, Date.now(), this.host.cfg.accountId ?? "default");
        if (parsed) this.noteLimits(parsed.limits, parsed.partial);
        const w = parsed?.limits.windows.find((x) => x.id === info.rateLimitType);
        const news = typeof info.status === "string" && limitNews(this.limitSeen, `${this.host.cfg.accountId ?? "default"}:${claudeText(info.rateLimitType) ?? ""}`, info.status, w?.resetsAt);
        if (info.status !== "rejected" && info.status !== "allowed_warning") return;
        const which = w ? `${w.label.charAt(0).toLowerCase()}${w.label.slice(1)} ` : "";
        if (info.status === "rejected") {
            if (this.limitHit) this.failure = this.limitFailure();
            if (this.reachedNoted) return;
            this.reachedNoted = true;
            // On extra usage it isn't a stop: the turn goes on, and it costs.
            const credits = creditsNote(this.limits, "extra usage");
            this.host.emit({ type: "notice", level: "warn", message: `${limitAccountLabel(this.host.def.id, this.host.cfg.accountId)}: ${which}usage limit reached${credits}. ${resetSentence(this.limits?.resetsAt, "Claude Code")}`, data: { source: this.host.def.id, limit: limitNotice(this.host.def.id, this.host.cfg.accountId, this.limits, { window: w?.label, credits: Boolean(credits) }) } });
        } else if (news) this.host.emit({ type: "notice", level: "info", message: `${limitAccountLabel(this.host.def.id, this.host.cfg.accountId)}: ${nearLimitWords(w?.usedPercent, which)}${w?.resetsAt ? ` It resets ${resetPhrase(w.resetsAt)}.` : ""}`, data: { source: this.host.def.id } });
    }
}
