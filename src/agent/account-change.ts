// The session goes on with another account of its agent CLI, between turns. Both apps do it this way, and say it in their own.
import type { TurnNotice } from "./session-lines";
import { baseCli, sameCli } from "../backends/defs";
import { account, accountSwitch, switchHow } from "../providers/accounts";
import { getProvider } from "../providers/registry";
import type { StoppedTask } from "../server/protocol/timeline";
import { RpcError } from "../util/rpc-error";
import type { Agent } from "./agent";
import type { Session } from "./session";

/** The line kept in the conversation; `merged`: it took the place of the last one. */
type Kept = { notice: TurnNotice; merged: boolean };

export interface AccountChangeHost {
    readonly busy: boolean;
    readonly session: Pick<Session, "backends" | "messageCount" | "recordStopped" | "recordSwitch" | "setAccount">;
    readonly agent?: Pick<Agent, "accountChanged" | "model" | "releaseAccountProcess">;
    readonly schedules: { cancelLimitResume(why: "account"): unknown };
    readonly idleCompact: { disarm(): void };
}

export interface AccountChangeShows {
    /** Messages held until an account is picked for `provider` go now. */
    release(provider: string): void;
    /** Turns `provider`'s CLI started by itself that wait to be taken over don't start here. */
    dropAdopts(provider: string): void;
    /** It's changed: `line` is what's kept of it, if anything. */
    switched(to: { provider: string; name: string; account: ReturnType<typeof account> }, line?: Kept): void;
    /** What the change stopped. */
    stopped(name: string, tasks: StoppedTask[], line: Kept): void;
}

export class AccountChange {
    constructor(private readonly host: AccountChangeHost, private readonly shows: AccountChangeShows) {}

    /** Agent CLIs whose process for this session a change is letting go of, with how many such releases are under way. */
    private readonly releasing = new Map<string, number>();

    /** `provider`'s process is being let go of: a turn it starts meanwhile isn't taken over (#408). */
    letsGoOf(provider: string): boolean {
        return this.releasing.has(baseCli(provider));
    }

    async to(provider: string, id: string): Promise<void> {
        const { host, shows } = this;
        // A CLI's named instances run on its account: it's changed for all of them.
        provider = baseCli(provider);
        if (host.busy) throw new RpcError("Switch accounts once this response is done, or interrupt it first.", "busy");
        const selected = account(provider, id);
        const session = host.session;
        // The thread the conversation goes on in: the session's own instance's, where it's on one of this CLI's.
        const current = host.agent?.model.provider;
        const on = current && sameCli(current, provider) ? current : provider;
        const had = session.backends.get(on)?.id;
        // Already this one (added again under the same id, #410): what waited for an account goes now.
        if (!session.setAccount(provider, selected.id)) return shows.release(provider);
        host.schedules.cancelLimitResume("account");
        // The new account hasn't read the history: an idle compaction planned on the earlier one's cache would read it all afresh.
        if (host.agent?.accountChanged(provider)) host.idleCompact.disarm();
        const name = getProvider(provider)?.name ?? provider;
        const how = switchHow(had, session.backends.get(on)?.id, session.messageCount > 0);
        // One line, the latest of switches with no message between.
        const said = accountSwitch(provider, selected, name, how, had !== undefined && how !== "native");
        const line = said ? session.recordSwitch(said) : undefined;
        shows.switched({ provider, name, account: selected }, line);
        // The CLI's process for this session is signed in as the earlier account: it goes now, with its background
        // work, so no turn it starts by itself (a report) can be taken over under the new account. Turns it started
        // that are waiting to be taken over, or that it starts while it's let go of, aren't (#408).
        // Counted: a second switch meanwhile can finish first (nothing left to let go of), and this one's still going.
        let stopped: StoppedTask[] = [];
        this.releasing.set(provider, (this.releasing.get(provider) ?? 0) + 1);
        try {
            shows.dropAdopts(provider);
            stopped = (await host.agent?.releaseAccountProcess(provider)) ?? [];
        } finally {
            const left = (this.releasing.get(provider) ?? 1) - 1;
            if (left) this.releasing.set(provider, left);
            else this.releasing.delete(provider);
        }
        // Said under this switch's line while it's the latest; else (a prompt came meanwhile, or another switch's
        // line is said since) a line of their own, which says no switch: never this one's again (Session.recordStopped).
        if (stopped.length) shows.stopped(name, stopped, session.recordStopped(line?.notice, { provider, cli: name, tasks: stopped }));
        shows.release(provider);
    }
}
