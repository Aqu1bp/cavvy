// The session's model and account: choosing them, switching, and what waits when an account was removed.
import type { WakeTurns } from "../agent/wake-turns";
import { AccountChange, type AccountChangeHost } from "../agent/account-change";
import { baseCli, sameCli } from "../backends/defs";
import { updateSettings, type Settings } from "../config/settings";
import { nativeGoals, loopGoalDropped, type GoalController } from "../agent/goal";
import { modelSummary } from "./model-summary";
import { redact } from "../util/redact";
import type { Queued, MessageQueue } from "./message-queue";
import type { TurnNotice } from "../agent/session-lines";
import { getProvider } from "../providers/registry";
import { removedAccount, removedAccountNote } from "../providers/accounts";
import { defaultModelFrom, clientFor, resolveModelInfo, lookupModel } from "../providers/models";
import { unavailableReason, fallbackNotice } from "../providers/model-refs";
import { parseModelRef, modelRef, type AttachedPart, type ProviderClient, type ModelInfo } from "../providers/types";
import type { Agent } from "../agent/agent";
import type { AutoClassifier } from "../permissions/classifier";
import type { OneShot } from "../agent/one-shot";
import type { Engine } from "./engine";
import type { SessionGoal } from "./session-goal";
import type { NoticeData } from "./protocol/timeline";
import type { SessionSchedules } from "../agent/schedule-host";
import type { Sending } from "./sending";
import type { Session } from "../agent/session";
import type { SessionState } from "./protocol/session";
import type { ToolState } from "../tools/types";
import type { SessionView } from "./timeline";
import type { Workspace } from "./workspace";
import type { IdleCompactTimer } from "../agent/idle-compact";

/** What it needs of the runtime. */
interface SessionModelHost {
    readonly agent?: Agent;
    dropAgent(): void;
    readonly busy: boolean;
    readonly classifier: Pick<AutoClassifier, "setComplete">;
    readonly closed: boolean;
    readonly oneShot: Pick<OneShot, "complete">;
    readonly conversationStarted: boolean;
    readonly engine: Pick<Engine, "fallbackModel" | "listings" | "plans" | "refreshListings" | "reloadSettings">;
    fastModeEnabled(): boolean;
    readonly goal: Pick<GoalController, "clear">;
    readonly goals: Pick<SessionGoal, "native">;
    readonly idleCompact: Pick<IdleCompactTimer, "disarm">;
    makeAgent(): void;
    readonly model?: ModelInfo;
    nativeSearch(): boolean;
    notice(text: string, level?: "info" | "warn" | "error", data?: NoticeData): void;
    readonly queue: Pick<MessageQueue, "changeAccount" | "holdForAccount" | "items" | "release">;
    readonly schedules: Pick<SessionSchedules, "cancelLimitResume" | "poke">;
    readonly sending: Pick<Sending, "runQueued">;
    readonly session: AccountChangeHost["session"] & Pick<Session, "accountId" | "model" | "recordNotice">;
    setState(patch: Partial<SessionState>): void;
    settings(): Settings;
    switchNotice(n: TurnNotice, merged: boolean): void;
    readonly toolState: Pick<ToolState, "wakes">;
    readonly view: Pick<SessionView, "state">;
    readonly wakeTurns: Pick<WakeTurns, "dropFrom">;
    readonly ws: Pick<Workspace, "absent" | "cwd" | "settings">;
}

export class SessionModel {
    readonly accountChange: AccountChange;
    /** The model picked, and what asks it (none with its key gone, or its folder). */
    private current?: ModelInfo;
    private client?: ProviderClient;

    get model(): ModelInfo | undefined {
        return this.current;
    }

    get asks(): ProviderClient | undefined {
        return this.client;
    }

    constructor(private readonly host: SessionModelHost) {
        this.accountChange = new AccountChange(host, {
            release: (provider) => this.releaseForAccount(provider),
            dropAdopts: (provider) => host.wakeTurns.dropFrom(provider),
            switched: ({ provider }, line) => this.accountShown(provider, line),
            stopped: (_name, _tasks, line) => host.switchNotice(line.notice, line.merged),
        });
    }

    /** The model an agent CLI served for the model asked for ("claude-opus-5-5" for "opus"), from its usage. */
    servedModel?: string;

    /**
     * Which model the CLI served the alias as, on this account, as its usage says (`ref`; none: as before): a model's
     * limit (Fable's) covers it or not. Kept for the account too, for Home and other sessions on it.
     */
    served(ref: string | undefined) {
        this.servedModel = (ref && parseModelRef(ref)?.id) || this.servedModel;
        if (this.servedModel === this.host.view.state.servedModel) return;
        this.host.setState({ servedModel: this.servedModel });
        const { model } = this.host;
        if (this.servedModel && model?.provider) this.host.engine.plans.modelServed(model.provider, this.host.session.accountId(model.provider), model.id, this.servedModel);
    }

    /** The model's window as the agent has it now: its CLI may have said it with its usage (Claude Code's models list none), or what it said was another account's. */
    windowSeen() {
        const { agent } = this.host;
        const contextWindow = agent?.model.contextWindow;
        if (!this.current || !agent || contextWindow === this.current.contextWindow) return;
        this.current = { ...this.current, contextWindow };
        this.host.setState({ model: modelSummary(this.current) });
    }

    switching?: Promise<unknown>;

    /** The model being set up (as it opens, or switched), if it is. */
    get modelSetup(): Promise<unknown> | undefined {
        return this.switching;
    }

    track<T>(p: Promise<T>): Promise<T> {
        const t = p.finally(() => {
            if (this.switching === t) this.switching = undefined;
        });
        this.switching = t;
        return t;
    }

    async initModel() {
        const candidates = [this.host.session.model, this.host.ws.settings.model ?? this.host.engine.fallbackModel].filter((r): r is string => Boolean(r && parseModelRef(r)));
        // The first that couldn't be used (the session's own, else the default): said once, by name, with what's used instead.
        let missed: string | undefined;
        const tell = async () => {
            if (!missed || !this.current) return;
            const why = (await unavailableReason(missed)) ?? (missed === this.host.session.model ? "The model this session used isn't available" : "The default model isn't available");
            this.host.notice(fallbackNotice(why, this.current), "warn");
        };
        for (const ref of new Set(candidates)) {
            if (await this.setModel(ref, { quiet: true })) return tell();
            // The session's own model, or (a new session) the default it would have started on. An older session that
            // never recorded one isn't told of a default it didn't use.
            if (ref === this.host.session.model || this.host.session.messageCount === 0) missed ??= ref;
        }
        let listings = this.host.engine.listings;
        let pick = defaultModelFrom(listings);
        if (!pick) {
            listings = await this.host.engine.refreshListings();
            pick = defaultModelFrom(listings);
        }
        if (pick && (await this.setModel(modelRef(pick), { quiet: true }))) return tell();
        this.host.setState({ model: undefined });
    }

    /** The user picked a model: a prompt sent while it's being set up waits, and starts with it. */
    switchModel(ref: string, opts: { persist?: boolean } = {}): Promise<boolean> {
        // After the one under way (the session's own, as it opens), so this one has the last word.
        const before = this.switching;
        return this.track((async () => {
            if (before) await before.catch(() => undefined);
            return this.setModel(ref, opts);
        })());
    }

    /** The model and, for a CLI, its account: what a resume waiting for a usage limit belongs to. */
    limitIdentity(): string {
        return this.current ? `${modelRef(this.current)}|${this.host.session.accountId(this.current.provider)}` : "";
    }

    setAccount(provider: string, id: string): Promise<void> {
        return this.accountChange.to(provider, id);
    }

    /** Another account may serve the alias as another model: known again from its first usage. Only for the session's own CLI: another's account doesn't serve its model. */
    private accountShown(provider: string, line?: { notice: TurnNotice; merged: boolean }) {
        if (sameCli(provider, this.current?.provider)) {
            this.servedModel = undefined;
            this.windowSeen();
        }
        this.host.setState({ accounts: { "claude-code": this.host.session.accountId("claude-code"), codex: this.host.session.accountId("codex") }, servedModel: this.servedModel });
        // Where the CLI's model list comes from is the model picker's to say (#426).
        if (line) this.host.switchNotice(line.notice, line.merged);
    }

    /** The session's model is a CLI, and the account this session selected for it was removed: the CLI and the account's id. */
    private removedAccount(): { provider: string; id: string } | undefined {
        const provider = baseCli(this.current?.provider);
        const id = provider ? removedAccount(provider, this.host.session.accountId(provider)) : undefined;
        return provider && id ? { provider, id } : undefined;
    }

    /**
     * Nothing may run until the user picks an account for the session's CLI: its account was removed, or messages are
     * held for one (even if it's back, added again under its id: picking it sends them first).
     */
    needsAccount(): { provider: string; id: string } | undefined {
        const gone = this.removedAccount();
        if (gone) return gone;
        const provider = baseCli(this.current?.provider);
        return provider && this.host.queue.items.some((q) => q.account === provider) ? { provider, id: this.host.session.accountId(provider) } : undefined;
    }

    /** What the server runs itself, with no model (a `!command`, /loop, /schedules, /trust): it needs no account. */
    runsHere(q: { text: string; literal?: boolean; attachments?: AttachedPart[] }): boolean {
        if (q.literal) return false;
        const t = q.text.trim();
        return (t.startsWith("!") && !q.attachments?.length) || /^\/(loop|schedules|trust)(?=\s|$)/i.test(t);
    }

    /**
     * The session's CLI account was removed: `q` (a message about to go) and what waits behind it are held, not
     * stored or sent, until the user picks an account for the CLI (releaseForAccount sends them then). The GUI's
     * model picker opens on its accounts (accountNeeded). `say`: the notice that asks for one.
     */
    holdForAccount(gone: { provider: string; id: string }, q?: Omit<Queued, "id" | "mode">, say = true) {
        this.host.queue.holdForAccount(gone.provider, q);
        if (say) this.host.notice(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id), "warn");
    }

    /** An account was picked for `provider`'s CLI (setAccount): the messages held for one go now, in order, each once. */
    private releaseForAccount(provider: string) {
        if (this.host.closed || !sameCli(this.current?.provider, provider) || this.removedAccount()) return;
        const held = this.host.queue.items.filter((q) => sameCli(q.account, provider));
        if (!held.length) {
            // What waited for it meanwhile (a watch's events, a schedule) can go now.
            this.host.toolState.wakes?.poke();
            this.host.schedules.poke();
            return;
        }
        this.releaseHeld(held);
    }

    /**
     * Messages held for an account go, in order, each once: the first now (the session is busy at once, so what's
     * sent next waits behind them), the rest as queued ones do.
     */
    private releaseHeld(held: Queued[]) {
        this.host.queue.release(held);
        // Busy (a message sent while the switch let the CLI go): they run when its turn ends, as queued ones do.
        if (!this.host.busy) void this.host.sending.runQueued(false);
    }

    /** Switch models. Returns false when the provider can't be used. */
    async setModel(ref: string, opts: { quiet?: boolean; persist?: boolean } = {}): Promise<boolean> {
        const parsed = parseModelRef(ref);
        const def = parsed && getProvider(parsed.provider);
        if (!parsed || !def) {
            if (!opts.quiet) this.host.notice(`Unknown model "${ref}"`, "error");
            return false;
        }
        let client: ProviderClient;
        try {
            client = await clientFor(parsed.provider);
        } catch (e) {
            if (!opts.quiet) this.host.notice(redact((e as Error).message), "error");
            return false;
        }
        let info = this.host.engine.listings.find((l) => l.provider.id === parsed.provider)?.models.find((m) => m.id === parsed.id) ?? resolveModelInfo(ref);
        if (!info) return false;
        if (!info.contextWindow && def.kind !== "anthropic") info = (await lookupModel(ref).catch(() => undefined)) ?? info;
        // Its folder is gone: the model is shown, and there's no agent to run anything.
        if (this.host.ws.absent) {
            this.current = info;
            this.host.setState({ model: modelSummary(info), effort: this.host.settings().effort });
            return true;
        }
        // The model it was on, if the conversation has begun (none to tell of before the first prompt).
        const prev = this.host.conversationStarted ? this.current : undefined;
        this.current = info;
        this.servedModel = undefined;
        if (this.host.view.state.servedModel !== undefined) this.host.setState({ servedModel: undefined });
        this.client = client;
        this.host.schedules.cancelLimitResume("model");
        // A CLI's own goal stays with that CLI: another provider doesn't carry it on, and it pauses there (#412). The
        // pause goes on while the agent takes the new model, never with the agent still on the CLI's (waited on below).
        const leaving = this.host.goals.native.switched(this.host.agent?.model.provider, info);
        // Nor does the loop's go on with a CLI, which keeps goals of its own (and gets /goal and the tab's buttons).
        if (nativeGoals(info.provider)) {
            const dropped = this.host.goal.clear();
            const said = dropped && loopGoalDropped(dropped, info.provider);
            if (said) {
                this.host.session.recordNotice("info", said);
                this.host.notice(said, "info");
            }
        }
        this.host.classifier.setComplete((system, prompt, signal, o) => this.host.oneShot.complete(system, prompt, signal, o));
        if (!this.host.agent) this.host.makeAgent();
        else {
            this.current = info = this.host.agent.setModel(info, client);
            this.host.agent.searchesNatively(this.host.nativeSearch());
            if (prev) this.host.agent.noteModelChange(modelRef(prev), info);
            // Before it, a note still queued (one a rewind to the start kept) would be about another model.
            else this.host.agent.dropStateNote("model");
        }
        await leaving;
        if (opts.persist) {
            try {
                updateSettings("user", this.host.ws.cwd, (s) => (s.model = ref));
                this.host.engine.reloadSettings();
            } catch (e) {
                this.host.notice(`Switched for this session only. ${redact((e as Error).message)}`, "warn");
            }
        }
        this.host.setState({ model: modelSummary(info), effort: this.host.settings().effort, fastMode: this.host.fastModeEnabled() });
        // A CLI whose account this session used was removed (#410): asked for now, and what's held waits for it.
        const gone = this.removedAccount();
        const held = this.host.queue.items.filter((q) => q.account);
        if (gone) {
            this.host.queue.changeAccount(held, gone.provider);
            if (!opts.quiet) this.host.notice(removedAccountNote(getProvider(gone.provider)?.name ?? def.name, gone.id, false), "warn");
        } else if (held.length && !opts.quiet) {
            // The user picked a model that runs without that account: where they chose to run, so what was held for
            // an account goes there now, once each, in order. Not as the session opens (quiet), on whatever model
            // it could open with: that isn't the user's choice, and they stay held.
            this.host.notice(`Sending ${held.length === 1 ? "the message" : `the ${held.length} messages`} held for an account to ${info.name ?? info.id}.`);
            this.releaseHeld(held);
        }
        return true;
    }

    /** A provider was removed or turned off: a session on it shows that its model can't run (its next message says why). */
    providerGone(provider: string) {
        if (this.current?.provider === provider) this.host.setState({ model: { ...modelSummary(this.current), unavailable: true } });
    }

    /** The model's details arrived (listings refreshed). */
    refreshModelInfo() {
        if (!this.current) return;
        const m = this.host.engine.listings.find((l) => l.provider.id === this.current!.provider)?.models.find((x) => x.id === this.current!.id);
        if (!m) return;
        this.current = this.host.agent?.modelDetails(m) ?? m;
        this.host.setState({ model: modelSummary(this.current), fastMode: this.host.fastModeEnabled() });
    }

    /** A provider's key changed: rebuild the client, or deselect the model when the key is gone. */
    async keyChanged(providerId: string) {
        if (this.current?.provider !== providerId) {
            if (!this.current) await this.track(this.initModel());
            return;
        }
        try {
            this.client = await clientFor(providerId);
            this.host.agent?.clientChanged(this.client);
        } catch {
            this.current = undefined;
            this.client = undefined;
            this.host.dropAgent();
            this.host.setState({ model: undefined });
            await this.track(this.initModel());
        }
    }
}
