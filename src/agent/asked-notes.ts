// What the person was asked during a turn and what they answered, written where the conversation says it was asked.
import type { UserMessage } from "../providers/types";
import type { AgentOptions } from "./agent";
import type { Session } from "./session";

/** What it needs of the agent. */
export interface AskedNotesHost {
    readonly cutOff: boolean;
    readonly o: Pick<AgentOptions, "host">;
    readonly running: boolean;
    readonly session: Pick<Session, "push">;
}

export class AskedNotes {
    constructor(private readonly host: AskedNotesHost) {}

    /** What CLIs asked the user, not in the history yet, in order. `inTurn`: whether the turn it was asked in still runs. */
    private askedLater: { message: UserMessage; inTurn: () => boolean }[] = [];

    /** What needs the history left as it is meanwhile (holdingAsked), counted. */
    private askedHolds = 0;

    /**
     * What a CLI asked the user and what they said, in the history (src/agent/asked.ts): at once in the turn it was
     * asked in, ahead of the reply. From its background work after that, once nothing else is being written: between
     * an API model's calls and their results it would break the request, and in another CLI's turn it would count as
     * heard by that CLI (syncBackend).
     */
    noteAsked(message: UserMessage, inTurn: () => boolean) {
        this.askedLater.push({ message, inTurn });
        this.placeAsked();
    }

    /** Write what waited (noteAsked). Called when what it waited on is over, or (`last`) as the session's file is let go. */
    placeAsked(last = false) {
        if (!last && (this.host.cutOff || this.askedHolds)) return;
        const waits = !last && (this.host.running || Boolean(this.host.o.host.placingTurn?.()));
        for (const a of this.askedLater.splice(0)) {
            if (waits && !a.inTurn()) this.askedLater.push(a);
            else this.host.session.push(a.message);
        }
    }

    /** `work` changes the history over an await, or puts the next message in the place the host was told. */
    async holdingAsked<T>(work: () => T | Promise<T>): Promise<T> {
        this.askedHolds++;
        try {
            return await work();
        } finally {
            this.askedHolds--;
            this.placeAsked();
        }
    }
}
