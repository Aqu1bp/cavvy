// Where each account's plan stands: its limits, the models it's served, and its sign-in, as the CLIs report them with a turn and as they're asked without one.
import { redact } from "../util/redact";
import { findCli } from "../backends/cli";
import { checkAgentPlan, checkPlanLimits, type AgentCliStatus } from "../backends/index";
import { reportedOf } from "../backends/plan-meter";
import { readAgentConfig, providerLabel } from "../providers/registry";
import { cliAccounts, accountProvider, accountSharingWarning } from "../providers/accounts";
import { agentCli, AGENT_CLIS } from "../backends/defs";
import { loadPlanLimits, loadServedModels, savePlanLimits } from "./limits-store";
import { mergeLimits, limitAccountLabel } from "../backends/limits";
import { planLimitKey, type ServedModel, type AccountInfo } from "./protocol";
import type { MergeHow } from "../backends/limits";
import type { PlanLimits } from "./protocol";
import type { EngineOptions, EngineClient } from "./engine";
import type { ServerEvent } from "./protocol/events";
import type { Runtime } from "./runtime";

/** What it needs of the engine. */
export interface PlanUsageHost {
    broadcast(ev: ServerEvent): void;
    readonly clients: Set<EngineClient>;
    failed(msg: string, e?: unknown): void;
    log(msg: string): void;
    readonly o: Pick<EngineOptions, "problem">;
    readonly runtimes: Map<string, Runtime>;
    readonly stopping: boolean;
}

export class PlanUsage {
    constructor(private readonly host: PlanUsageHost) {}

    limits = new Map<string, PlanLimits>();

    /** Never let a delayed report or a different account replace this account's meter. `full`, `statusUnsaid`: as mergeLimits takes them. */
    limitsReported(limits: PlanLimits, partial: boolean, o: boolean | MergeHow = false) {
        const key = planLimitKey(limits.provider, limits.accountId);
        const prev = this.limits.get(key);
        if (prev && prev.at > limits.at) return;
        const merged = mergeLimits(prev, limits, partial, o);
        this.limits.set(key, merged);
        // Heard from: its checks that said nothing are behind it.
        this.limitMisses.delete(key);
        this.limitWhy.delete(key);
        this.saveLimits();
        this.host.broadcast({ type: "limits", limits: merged });
    }

    /** The limits saved when the server last ran, for accounts that still exist; shown with their age until a newer report. */
    loadLimits() {
        for (const l of loadPlanLimits()) {
            // Any agent CLI that reports plan limits, for an account it still has.
            if (agentCli(l.provider)?.caps.planLimits === "none" || !agentCli(l.provider) || !cliAccounts(l.provider).some((a) => a.id === (l.accountId ?? "default"))) continue;
            const key = planLimitKey(l.provider, l.accountId);
            const prev = this.limits.get(key);
            if (!prev || prev.at < l.at) this.limits.set(key, l);
        }
        for (const s of loadServedModels()) if (agentCli(s.provider) && cliAccounts(s.provider).some((a) => a.id === s.accountId)) this.served.set(JSON.stringify([s.provider, s.accountId, s.model]), s);
    }

    /** The model each alias was last served as, by CLI, account and alias (a model limit covers it or not): saved with the limits. */
    served = new Map<string, ServedModel>();

    /** A session's CLI served `model` (an alias, say) as `served` on this account. */
    modelServed(provider: string, accountId: string, model: string, served: string) {
        const key = JSON.stringify([provider, accountId, model]);
        if (this.served.get(key)?.served === served) return;
        this.served.delete(key);
        this.served.set(key, { provider, accountId, model, served });
        if (this.served.size > 200) this.served.delete(this.served.keys().next().value!);
        this.saveLimits();
        this.host.broadcast({ type: "served", served: { provider, accountId, model, served } });
    }

    /** A session's CLI said where it compacts, and it's news (compact-at.ts has it): the others on that model show it too. */
    compactAtReported() {
        for (const rt of this.host.runtimes.values()) rt.refreshCompactAt();
    }

    saveLimits() {
        try {
            savePlanLimits([...this.limits.values()], [...this.served.values()]);
        } catch (e) {
            this.host.failed(`Couldn't save plan limits: ${(e as Error).message}`, e);
        }
    }

    readonly planChecks = new AbortController();

    checkingPlans: Promise<void> = Promise.resolve();

    /** Plan checks queued or running (limits.refresh), and when each account's last one started: by planLimitKey. */
    private limitJobs = new Map<string, LimitJob>();

    private limitAsked = new Map<string, number>();

    /** When each account's sign-in and plan were last asked for. */
    private statusAsked = new Map<string, number>();

    /** Each account's checks in a row that said nothing, and the reason last logged for it. */
    private limitMisses = new Map<string, number>();

    private limitWhy = new Map<string, string>();

    /** Every check not settled yet, including one stopped by its account's removal: the server waits for them as it stops. */
    limitUnsettled = new Set<Promise<void>>();

    /** Checks running now, and those waiting for one of the LIMIT_CHECKS_AT_ONCE places. */
    private limitRunning = 0;

    private limitWaiting: { give: (placed: boolean) => void; signal: AbortSignal }[] = [];

    /**
     * Where the plans stand now, asked of the CLIs without a turn (checkPlanLimits): when their usage is opened (the
     * rail's card, Settings → Usage), and as time passes while a window is connected (limitsTick). `plans`: those
     * accounts, else every account of each CLI turned on. An account has one check at a time (asked again meanwhile,
     * that one answers), and isn't asked again while the oldest figure shown for it (or its last check) is a few
     * minutes old (PlanCheck.olderThan), unless, when its usage is opened, one of its windows has reset since. A couple of checks run at a time
     * (Claude Code's take a process of a few hundred MB each). What a check can't read leaves the last report.
     */
    refreshLimits(plans?: { provider: string; accountId?: string }[], o: PlanCheck = {}): Promise<void> {
        return Promise.all((plans ?? this.planAccounts()).map((p) => this.refreshPlan(p.provider, p.accountId ?? "default", o))).then(() => undefined);
    }

    /** Every account of each CLI turned on. */
    private planAccounts(): { provider: string; accountId: string }[] {
        return AGENT_CLIS.filter((d) => readAgentConfig(d.id)).flatMap((d) => cliAccounts(d.id).filter((a) => !a.invalid).map((a) => ({ provider: d.id, accountId: a.id })));
    }

    private limitsTicking = false;

    /**
     * Plans kept current while a window is connected to show them: each account whose oldest figure shown (or
     * last check) is limitTiming.everyMs old is asked, one after another (in the background, one process at a
     * time). One whose windows all came with a turn since isn't asked; one with a window its turns don't report
     * (another model's) is, as that figure would go stale. After a check that said nothing, once more
     * limitTiming.retryMs later, then at the usual pace again. Every limitTiming.tickMs.
     */
    async limitsTick(): Promise<void> {
        if (this.limitsTicking || this.host.stopping || !this.host.clients.size) return;
        this.limitsTicking = true;
        try {
            for (const p of this.planAccounts()) {
                if (this.host.stopping || !this.host.clients.size) break;
                const again = this.limitMisses.get(planLimitKey(p.provider, p.accountId)) === 1;
                await this.refreshPlan(p.provider, p.accountId, { olderThan: again ? limitTiming.retryMs : limitTiming.everyMs, background: true });
            }
        } finally {
            this.limitsTicking = false;
        }
    }

    /** Whether an account's CLI reports plan limits and is turned on, and the account exists. */
    private planKnown(provider: string, accountId: string): boolean {
        const def = agentCli(provider);
        if (!def || def.caps.planLimits === "none" || !readAgentConfig(provider) || this.host.stopping) return false;
        return this.hasAccount(provider, accountId);
    }

    /** Whether an account's plan can be checked now: its CLI reports limits and is turned on, the account exists and isn't signed out or on an API key. */
    private limitCheckable(provider: string, accountId: string): boolean {
        if (!this.planKnown(provider, accountId)) return false;
        const status = this.accountStatus.get(`${provider}:${accountId}`);
        return !(status?.signedIn === false || status?.apiKey);
    }

    private refreshPlan(provider: string, accountId: string, o: PlanCheck = {}): Promise<void> {
        if (!this.planKnown(provider, accountId)) return Promise.resolve();
        const key = planLimitKey(provider, accountId);
        // Queued or running: that check answers this too, and what it didn't cover (the plan's name, a forced check) is asked after it.
        const current = this.limitJobs.get(key);
        if (current) return current.done.then(() => this.refreshPlan(provider, accountId, o));
        const now = Date.now();
        const prev = this.limits.get(key);
        const since = Math.max(prev ? reportedOf(prev, now) : 0, this.limitAsked.get(key) ?? 0);
        const reset = !o.background && prev?.windows.some((w) => w.resetsAt !== undefined && w.resetsAt > since && w.resetsAt <= now);
        const stale = !(now - since < (o.olderThan ?? limitTiming.freshMs) && !reset);
        const statusDue = Boolean(o.status) && now - (this.statusAsked.get(key) ?? 0) >= (o.olderThan ?? limitTiming.everyMs);
        if (!(stale && this.limitCheckable(provider, accountId)) && !statusDue) return Promise.resolve();
        const abort = new AbortController();
        const stop = () => abort.abort();
        this.planChecks.signal.addEventListener("abort", stop, { once: true });
        const job: LimitJob = { provider, abort, done: Promise.resolve() };
        let placed = false;
        // Still this account's check: not stopped (the account removed, the CLI turned off, the server stopping).
        const alive = () => !abort.signal.aborted && this.limitJobs.get(key) === job && this.planKnown(provider, accountId);
        // And its limits still wanted: not signed out, or on an API key, by what its status says now.
        const wanted = () => alive() && this.limitCheckable(provider, accountId);
        job.done = this.limitPlace(abort.signal)
            .then(async (got): Promise<void> => {
                placed = got;
                if (!got) return;
                if (statusDue && alive()) {
                    this.statusAsked.set(key, Date.now());
                    try {
                        const { status, limits } = await checkAgentPlan(provider, abort.signal, accountId);
                        if (!alive()) return;
                        if (this.noteStatus(provider, accountId, status)) this.host.broadcast({ type: "models.changed" });
                        // Codex on a plan says where its limits stand from the same app-server.
                        if (limits) return this.limitsReported(limits, false, true);
                    } catch {
                        // Left as it was.
                    }
                }
                // By what its status says now: an account signed in since is asked in the same go.
                if (!stale || !wanted()) return;
                this.limitAsked.set(key, Date.now());
                let why: string | undefined;
                const r = await checkPlanLimits(provider, abort.signal, accountId, (reason) => (why = reason)).catch((e) => void (why = (e as Error).message));
                if (!wanted()) return;
                if (r) this.limitsReported(r.limits, false, { full: r.full, statusUnsaid: r.statusUnsaid });
                else this.limitMissed(provider, accountId, why);
            })
            .catch(() => undefined)
            .finally(() => {
                this.planChecks.signal.removeEventListener("abort", stop);
                if (placed) this.limitFree();
                this.limitUnsettled.delete(job.done);
                if (this.limitJobs.get(key) === job) this.limitJobs.delete(key);
            });
        this.limitJobs.set(key, job);
        this.limitUnsettled.add(job.done);
        return job.done;
    }

    /** A check that said nothing: counted (limitsTick asks once more, sooner), and why goes in the log, once for each reason. */
    private limitMissed(provider: string, accountId: string, why = "no answer") {
        const key = planLimitKey(provider, accountId);
        this.limitMisses.set(key, (this.limitMisses.get(key) ?? 0) + 1);
        if (this.limitWhy.get(key) === why) return;
        this.limitWhy.set(key, why);
        this.host.log(`Plan limits of ${limitAccountLabel(provider, accountId)} weren't read: ${why.slice(0, 200)}`);
        // Kept without which account: its name is the user's own word for it.
        this.host.o.problem?.({ message: `Plan limits of ${providerLabel(provider)} weren't read: ${why.slice(0, 200)}` });
    }

    private hasAccount(provider: string, accountId: string): boolean {
        return cliAccounts(provider).some((a) => a.id === accountId && !a.invalid);
    }

    /** Waits for one of the places for a plan check (true), or until `signal` gives up waiting (false); limitFree gives a place back. */
    private limitPlace(signal: AbortSignal): Promise<boolean> {
        if (signal.aborted) return Promise.resolve(false);
        if (this.limitRunning < LIMIT_CHECKS_AT_ONCE) {
            this.limitRunning++;
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            const entry = { give: (placed: boolean) => (signal.removeEventListener("abort", leave), resolve(placed)), signal };
            const leave = () => {
                this.limitWaiting = this.limitWaiting.filter((w) => w !== entry);
                resolve(false);
            };
            signal.addEventListener("abort", leave, { once: true });
            this.limitWaiting.push(entry);
        });
    }

    private limitFree() {
        const next = this.limitWaiting.shift();
        if (next) next.give(true);
        else this.limitRunning--;
    }

    /** An account removed: its check is stopped (its answer isn't wanted), and its next isn't held back. */
    forgetLimitChecks(provider: string, accountId: string) {
        const key = planLimitKey(provider, accountId);
        this.limitJobs.get(key)?.abort.abort();
        this.limitJobs.delete(key);
        for (const m of [this.limitAsked, this.statusAsked, this.limitMisses, this.limitWhy]) m.delete(key);
    }

    /** A CLI turned off: its checks are stopped. */
    stopLimitChecks(provider: string) {
        for (const [key, job] of this.limitJobs) {
            if (job.provider !== provider) continue;
            job.abort.abort();
            this.limitJobs.delete(key);
        }
    }

    /**
     * Without a turn: is each account of a CLI in use signed in, on what plan,
     * and, for Codex on a ChatGPT plan, where its limits stand (Claude Code says
     * only in a turn). At start; Settings' account checks and turning a CLI on
     * ask the same (accountsList, connectCli).
     */
    checkPlans(): Promise<void> {
        const run = async () => {
            const checks = AGENT_CLIS.filter((d) => readAgentConfig(d.id) && findCli(d.id, d.cli))
                .flatMap((d) => cliAccounts(d.id).filter((a) => !a.invalid).map((a) => ({ provider: d.id, id: a.id })));
            const changed = await Promise.all(checks.map(async ({ provider, id }) => {
                if (this.host.stopping) return false;
                try {
                    this.statusAsked.set(planLimitKey(provider, id), Date.now());
                    const { status, limits } = await checkAgentPlan(provider, this.planChecks.signal, id);
                    if (this.host.stopping) return false;
                    if (limits) this.limitsReported(limits, false, true);
                    return this.noteStatus(provider, id, status);
                } catch {
                    // Left as it was: Settings asks again.
                    return false;
                }
            }));
            if (changed.some(Boolean) && !this.host.stopping) this.host.broadcast({ type: "models.changed" });
        };
        const p = this.checkingPlans.then(run, run).catch(() => undefined);
        this.checkingPlans = p;
        return p;
    }

    accountStatus = new Map<string, Partial<AccountInfo>>();

    /** What the CLI said of an account's sign-in; true when that's news. */
    noteStatus(provider: string, id: string, status: AgentCliStatus): boolean {
        const key = `${provider}:${id}`;
        const next: Partial<AccountInfo> = { signedIn: status.signedIn, description: status.description, email: status.email, plan: status.plan, apiKey: status.apiKey, ...(status.free ? { free: true } : {}) };
        if (JSON.stringify(next) === JSON.stringify(this.accountStatus.get(key))) return false;
        this.accountStatus.set(key, next);
        return true;
    }

    async accountsList(provider: string, refresh = false): Promise<AccountInfo[]> {
        if (!agentCli(provider)) accountProvider(provider);
        return Promise.all(cliAccounts(provider).map(async (a) => {
            if (a.invalid) return { ...a, description: "Invalid account folder: use a non-empty absolute path with no '..'" };
            const key = `${provider}:${a.id}`;
            if (refresh) {
                try {
                    // Codex on a plan says where its limits stand from the same app-server.
                    const { status, limits } = await checkAgentPlan(provider, undefined, a.id);
                    this.noteStatus(provider, a.id, status);
                    if (limits) this.limitsReported(limits, false, true);
                } catch (e) {
                    this.accountStatus.set(key, { description: redact((e as Error).message).slice(0, 400) });
                }
            }
            const sharing = agentCli(provider)?.account ? accountSharingWarning(provider, a.id) : undefined;
            return { ...a, ...this.accountStatus.get(key), ...(sharing ? { sharing } : {}) };
        }));
    }
}

/** A plan check (Engine.refreshPlan): queued, then running; stopped by `abort`. */
export interface LimitJob {
    provider: string;
    done: Promise<void>;
    abort: AbortController;
}

/** How a plan is asked where it stands (Engine.refreshLimits). */
export interface PlanCheck {
    /** How old the account's oldest figure, or its last check, must be for it to be asked: limitTiming.freshMs unless given. */
    olderThan?: number;
    /** Its sign-in and plan are asked for too (a plan changed since: its name), when last asked limitTiming.everyMs ago. */
    status?: boolean;
    /** Nobody asked (limitsTick): a window that has reset since is no reason to ask, as the meter shows a reset by itself. */
    background?: boolean;
}

/** Plan checks that run at once, across accounts (each of Claude Code's is a process of a few hundred MB). */
export const LIMIT_CHECKS_AT_ONCE = 2;

/**
 * When plans are asked where they stand (refreshLimits): a check costs Claude Code a process of its own for a few
 * seconds. `freshMs`: one reported or checked this recently isn't asked again when its usage is opened. While a
 * window is connected, every `tickMs` the accounts whose oldest figure (or last check) is `everyMs` old are asked,
 * one at a time; after a check that said nothing, once more `retryMs` later (a computer just awake, not online
 * yet), then every `everyMs` again. Changeable for tests.
 */
export const limitTiming = { freshMs: 3 * 60_000, everyMs: 10 * 60_000, retryMs: 2 * 60_000, tickMs: 60_000 };
