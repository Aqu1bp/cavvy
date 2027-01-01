// A CLI process belongs to the account that started it. Keep the decision to
// take over its spontaneous turns with the account switch, on both front ends.
import { baseCli } from "../backends/cli-id";
import type { BackendWake } from "../backends/types";
import { account, accountSwitch, removedAccount, removedAccountNote, switchHow } from "../providers/accounts";
import { getProvider } from "../providers/registry";
import { modelRef, type ModelInfo } from "../providers/types";
import { RpcError } from "../server/rpc-error";
import type { StoppedTask } from "../server/protocol";
import type { CliGoals } from "./cli-goals";
import type { Agent } from "./agent";
import type { IdleCompactTimer } from "./idle-compact";
import type { SessionSchedules } from "./schedule-host";
import type { Session } from "./session";

export function modelIdentity(session: Session, model?: ModelInfo): string {
    return model ? `${modelRef(model)}|${session.accountId(model.provider)}` : "";
}

/** Even when a removed account comes back under its old id, held messages
 * wait for the user's explicit pick before anything can run. */
export function accountNeeded(session: Session, provider?: string, held = false) {
    if (!provider || !session) return;
    const id = session.accountId(provider);
    if (held || removedAccount(provider, id)) return { provider, id };
}

/** A quiet fallback on reopen is not permission to send held drafts to
 * another provider. An explicit model choice is. */
export function heldAfterChoice(session: Session, model: ModelInfo, name: string, held: number, quiet = false) {
    const gone = accountNeeded(session, model.provider);
    if (gone) return { hold: gone.provider, note: quiet ? undefined : removedAccountNote(name, gone.id, false) };
    if (held && !quiet) return { send: `Sending ${held === 1 ? "the message" : `the ${held} messages`} held for an account to ${model.name ?? model.id}.` };
}

type Change = ReturnType<Session["recordSwitch"]>;

interface Host {
    session: Session;
    model?: ModelInfo;
    agent?: Agent;
    busy: boolean;
    idleCompact: IdleCompactTimer;
    schedules: SessionSchedules;
    cliGoals: CliGoals;
}

interface View {
    switched(name: string, selected: ReturnType<typeof account>, change?: Change): void;
    stopped(name: string, tasks: StoppedTask[], change: Change): void;
    ready(): void;
}

export class SessionAccounts {
    private pending: BackendWake[] = [];
    private releasing = new Map<string, number>();

    get waiting() { return this.pending.length > 0; }
    take() { return this.pending.shift(); }

    /** The old process's report still reaches the conversation, but never
     * becomes a turn on the new account. */
    accept(w: BackendWake, agent?: Agent): boolean {
        if (this.releasing.has(baseCli(w.provider))) {
            agent?.dropAdopt(w);
            return false;
        }
        this.pending.push(w);
        return true;
    }

    async select(host: Host, provider: string, id: string, view: View) {
        if (host.busy) throw new RpcError("Switch accounts once this response is done, or interrupt it first.", "busy");
        const { session, agent } = host;
        const selected = account(provider, id);
        // All instances use one account, but each has its own conversation.
        // Describe what happens to the conversation on screen.
        const cli = baseCli(provider);
        const active = host.model?.provider;
        const thread = active && baseCli(active) === cli ? active : provider;
        const had = session.backends.get(thread)?.id;
        if (!session.setAccount(provider, selected.id)) return view.ready();

        host.schedules.cancelLimitResume("account");
        // The previous account's cache is no basis for an idle compaction.
        if (agent?.accountChanged(cli)) host.idleCompact.disarm();
        const name = getProvider(thread)?.name ?? thread;
        const how = switchHow(had, session.backends.get(thread)?.id, session.messageCount > 0);
        host.cliGoals.accountChanged(cli, how === "native");
        const switched = accountSwitch(thread, selected, name, how, had !== undefined && how !== "native");
        const change = switched && session.recordSwitch(switched);
        view.switched(name, selected, change);

        // A second switch can finish before the first process has stopped.
        this.releasing.set(cli, (this.releasing.get(cli) ?? 0) + 1);
        let stopped: StoppedTask[];
        try {
            const old = this.pending;
            this.pending = old.filter((w) => baseCli(w.provider) !== cli);
            for (const w of old) if (baseCli(w.provider) === cli) agent?.dropAdopt(w);
            stopped = (await agent?.releaseAccountProcess(cli)) ?? [];
        } finally {
            const left = this.releasing.get(cli)! - 1;
            if (left) this.releasing.set(cli, left);
            else this.releasing.delete(cli);
        }

        if (host.session !== session || session.isReleased) return;
        if (stopped.length) {
            // Session merges this with its switch only if nothing intervened.
            const result = session.recordStopped(change?.notice, { provider: thread, cli: name, tasks: stopped });
            view.stopped(name, stopped, result);
        }
        view.ready();
    }
}
