// Turns nobody sent: one an agent CLI started by itself, or one for the events a tool asked to be woken for (a watched
// PR). Each starts once nothing else is going on. Both apps do it this way.
import { sameCli } from "../backends/defs";
import type { BackendWake } from "../backends/types";
import { getProvider } from "../providers/registry";
import type { Agent } from "./agent";
import type { Wake, WakeQueue } from "./wakes";

/** How soon it looks again while the session is between things. */
const LOOK_AGAIN_MS = 1000;

interface WakeTurnsHost {
    agent(): Pick<Agent, "dropAdopt"> | undefined;
    wakes(): WakeQueue | undefined;
    /** The session is closed, or the app is leaving. */
    over(): boolean;
    busy(): boolean;
    /** An idle compaction under way, stopped: the wake runs on the cache that's still warm, not after a summary nobody asked for. */
    yieldCompaction(): Promise<unknown> | undefined;
    /** Messages wait to be sent, and go first: their turn's end looks again. `adopting`: a CLI's own turn is what would start. */
    queued(adopting: boolean): boolean;
    /** The session's CLI account was removed (#410): nothing runs until the user picks another. */
    needsAccount(): boolean;
    /** A model switch, no agent yet, a goal between its turns (it goes first, as with scheduled prompts): over in a moment. */
    settling(): boolean;
    /** Stopped at the usage limit until it resets: events go with the resume, or with the user's message if that's first. */
    resuming(): boolean;
    /** From the process an account change is letting go of. */
    letsGoOf(provider: string): boolean;
    adopt(w: BackendWake, label: string): void;
    start(wakes: Wake[]): void;
}

export class WakeTurns {
    /** Turns agent CLIs started by themselves, waiting for the session to be free to take them over. */
    private adopts: BackendWake[] = [];
    private timer?: ReturnType<typeof setTimeout>;

    constructor(private readonly host: WakeTurnsHost) {}

    get adopting(): boolean {
        return this.adopts.length > 0;
    }

    /** Looked at again later: the turns a CLI started itself are looked for here, not in the WakeQueue, whose poke does nothing without events of its own. */
    private readonly again = () => (this.adopting ? this.wake() : this.host.wakes()?.poke());

    wake() {
        const { host } = this;
        const yielding = host.yieldCompaction();
        if (yielding) return void yielding.then(this.again);
        if (host.over() || host.busy() || host.queued(this.adopting) || host.needsAccount()) return;
        if (host.settling()) {
            this.timer ??= setTimeout(() => {
                this.timer = undefined;
                this.again();
            }, LOOK_AGAIN_MS);
            this.timer.unref?.();
            return;
        }
        // A CLI's own turn goes first: it's running already, its events held until it's taken.
        const adopt = this.adopts.shift();
        if (adopt) return host.adopt(adopt, adopt.label?.trim() || `${getProvider(adopt.provider)?.name ?? adopt.provider} reported back`);
        if (host.resuming()) return;
        const wakes = host.wakes()?.takeForTurn() ?? [];
        if (wakes.length) host.start(wakes);
    }

    /** An agent CLI started a turn by itself: it becomes a wake turn of this session's, when it's free. */
    adopt(w: BackendWake) {
        if (this.host.over()) return;
        // Not taken over under the new account.
        if (this.host.letsGoOf(w.provider)) return this.drop(w);
        this.adopts.push(w);
        this.wake();
    }

    /** It isn't taken over (#408): what it reported is shown and told to the model, as when the session can't take one over (#305). */
    private drop(w: BackendWake) {
        this.adopts = this.adopts.filter((x) => x !== w);
        this.host.agent()?.dropAdopt(w);
    }

    /** An account change lets go of `provider`'s process: the turns it started aren't taken over. */
    dropFrom(provider: string) {
        for (const w of this.adopts.filter((x) => sameCli(x.provider, provider))) this.drop(w);
    }

    /** Another conversation, or none: what waits here goes with this one. */
    clear() {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.adopts = [];
    }
}
