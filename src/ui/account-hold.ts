// A session whose CLI account was removed: what's sent waits until the user picks another.
import { baseCli, sameCli } from "../backends/defs";
import { getProvider } from "../providers/registry";
import { removedAccount, removedAccountNote } from "../providers/accounts";
import type { Draft } from "./editor";
import type { QueuedDraft, PromptQueue } from "./queue";
import type { ModelInfo } from "../providers/types";
import type { SessionSchedules } from "../agent/schedule-host";
import type { Session } from "../agent/session";
import type { FollowUp } from "../agent/queue-store";
import type { ToolState } from "../tools/types";

/** What it needs of the app. */
interface AccountHoldHost {
    readonly busy: boolean;
    readonly model?: Pick<ModelInfo, "provider">;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    readonly queue: Pick<PromptQueue, "next" | "putFirst" | "queueUpdated" | "returnQueued" | "take">;
    readonly schedules: Pick<SessionSchedules, "poke">;
    readonly session: Session;
    submitText(input: string | Draft, followUp?: FollowUp, drained?: boolean): Promise<void>;
    readonly toolState: Pick<ToolState, "wakes">;
}

export class AccountHold {
    constructor(private readonly host: AccountHoldHost) {}

    // ---- A removed CLI account (#410): nothing runs on an account the user didn't choose.

    /** Messages held because the account this session used for a CLI (`provider`) was removed: sent once the user picks one. */
    heldForAccount?: { provider: string; drafts: QueuedDraft[] };

    /** What was held when Cavvy last closed on the session. */
    restore(provider: string, drafts: QueuedDraft[]) {
        this.heldForAccount = { provider, drafts };
    }

    /** What's held waits for an account of `provider`'s CLI now: the model picked is on it. */
    heldFor(provider: string) {
        if (this.heldForAccount) this.heldForAccount = { ...this.heldForAccount, provider };
    }

    /** The session's model is a CLI, and the account this session selected for it was removed: the CLI and the account's id. */
    removedAccount(): { provider: string; id: string } | undefined {
        const provider = baseCli(this.host.model?.provider);
        const id = provider && this.host.session ? removedAccount(provider, this.host.session.accountId(provider)) : undefined;
        return provider && id ? { provider, id } : undefined;
    }

    /**
     * Nothing may run until the user picks an account for the session's CLI: its account was removed, or messages are
     * held for one (even if it's back, added again under its id: picking it sends them first).
     */
    needsAccount(): { provider: string; id: string } | undefined {
        const gone = this.removedAccount();
        if (gone) return gone;
        const provider = baseCli(this.host.model?.provider);
        return provider && this.heldForAccount?.provider === provider ? { provider, id: this.host.session.accountId(provider) } : undefined;
    }

    /**
     * The session's CLI account was removed: `draft` (a message about to go) and what's queued behind it are held, not
     * stored or sent, until the user picks an account for the CLI (/account): releaseForAccount sends them then.
     */
    holdForAccount(gone: { provider: string; id: string }, draft: Draft) {
        const drafts = [...(this.heldForAccount?.drafts ?? []), { ...draft, mode: "queue" as const }, ...this.host.queue.take()];
        this.heldForAccount = { provider: gone.provider, drafts };
        this.host.queue.queueUpdated();
        this.host.notice(`${removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id)} Use /account.`, "warn");
    }

    /** An account was picked for `provider`'s CLI (setAccount): the messages held for one go now, in order, each once. */
    releaseForAccount(provider: string) {
        const held = this.heldForAccount;
        if (!sameCli(this.host.model?.provider, provider) || this.removedAccount()) return;
        if (!sameCli(held?.provider, provider)) {
            // What waited for it meanwhile (a watch's events, a schedule) can go now.
            this.host.toolState.wakes?.poke();
            this.host.schedules.poke();
            return;
        }
        this.releaseHeld();
    }

    /**
     * What was held for an account goes, in order, each once: ahead of anything sent meanwhile. Busy (a message sent
     * while the switch let the CLI go), they run when its turn ends, as queued ones do. Otherwise the first goes once
     * the command that picked the account (/account) is done; until its turn starts, what's sent waits behind them
     * (draining), and leaving the session meanwhile hands them back to the prompt (leaveHeld).
     */
    releaseHeld() {
        const held = this.heldForAccount;
        if (!held) return;
        this.heldForAccount = undefined;
        this.host.queue.putFirst(held.drafts);
        this.host.queue.queueUpdated();
        if (this.host.busy) return;
        const token = {};
        const session = this.host.session;
        this.draining = token;
        setTimeout(() => {
            if (this.draining !== token) return;
            if (this.host.session !== session) {
                this.draining = undefined;
                return;
            }
            const next = this.host.queue.next();
            this.host.queue.queueUpdated();
            if (!next) {
                this.draining = undefined;
                return;
            }
            // Its turn takes over the reservation (startTurn ends it); a command that starts none ends it here.
            void this.host.submitText(next, undefined, true).finally(() => {
                if (this.draining === token) this.draining = undefined;
            });
        }, 0);
    }

    /** Released messages waiting for their turn to start (releaseHeld): what's sent meanwhile queues behind them. */
    get waiting(): boolean {
        return this.draining !== undefined;
    }
    private draining?: object;

    /** A turn has started: what's sent waits behind that one. */
    taken() {
        this.draining = undefined;
    }

    /**
     * Leaving the session (another, or a new one). What's held for its account stays saved with it, held, for when
     * it's opened again; one not saved yet comes back to the prompt. Released ones whose turn hasn't started yet
     * come back to the prompt rather than run in the next session.
     */
    leaveHeld() {
        if (this.draining) {
            this.draining = undefined;
            this.host.queue.returnQueued();
        }
        const held = this.heldForAccount;
        if (!held) return;
        this.heldForAccount = undefined;
        if (this.host.session.persisted) return;
        this.host.queue.putFirst(held.drafts);
        this.host.queue.returnQueued();
        this.host.notice(`${held.drafts.length === 1 ? "The message held for an account is" : "The messages held for an account are"} back in the prompt.`);
    }
}
