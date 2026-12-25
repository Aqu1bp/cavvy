// A turn that ended with something not signed in: the sign-in is put in front of the user, and the agent goes on after it.
import type { TurnEndReason } from "./agent";
import { findRecipe, signInRecipes } from "./sign-in-recipes";
import type { SessionSignIns } from "./sign-ins";
import type { WakeQueue } from "./wakes";

/** What a turn that ended says of its sign-ins. */
interface EndedTurn {
    /** It stopped because this isn't signed in (the session's own CLI, gcloud for Vertex). */
    signedOutStop?: { target: string; account: string; advice: string };
    signIns: { unasked?: { target: string } };
}

interface SignInOfferHost {
    ask: SessionSignIns["ask"];
    /** The user's own sign-ins (settings). */
    own(): Parameters<typeof signInRecipes>[0];
    wakes(): Pick<WakeQueue, "push"> | undefined;
    notice(message: string, level: "warn"): void;
    closed(): boolean;
}

export class SignInOffer {
    constructor(private readonly host: SignInOfferHost) {}

    /** Turns that have ended as they should, since the session was opened. */
    private readonly turnsDone = { user: 0, schedule: 0, wake: 0 };

    /** A turn is over; `by`: who started it. */
    turnEnded(reason: TurnEndReason | undefined, turn: EndedTurn, by: "user" | "schedule" | "wake") {
        if (reason === "done") this.turnsDone[by]++;
        if (this.host.closed()) return;
        if (reason === "error" && turn.signedOutStop) this.offer(turn.signedOutStop, by);
        // A command in the turn said something isn't signed in, and the agent didn't ask: the user is asked all the same.
        else if (reason === "done" && turn.signIns.unasked) this.offer({ target: turn.signIns.unasked.target, account: "", advice: "" }, by, true);
    }

    /**
     * The turn stopped because something isn't signed in: its card, and once it's signed in (there, or later) the
     * agent is told to carry on. Where there's nothing to show, the way to do it by hand is said after all.
     * `unasked`: the turn ended as usual, but a command in it said something isn't signed in and the agent didn't
     * ask; nothing is shown for one the user has already put off.
     */
    private offer(out: { target: string; account: string; advice: string }, by: "user" | "schedule" | "wake", unasked = false) {
        const name = findRecipe(out.target, signInRecipes(this.host.own()))?.name ?? out.target;
        // Dismissed instead: nothing to carry on with, and the user knows.
        const why = unasked ? "Something you ran earlier needed it" : "A turn of yours stopped because it wasn't signed in";
        // A turn that has worked since: the user went on by themselves, and there's nothing left to carry on with. A
        // schedule's says nothing of what the user sent, but can be the stopped one of a schedule, run again.
        const done = () => this.turnsDone.user + (by === "user" ? 0 : this.turnsDone.schedule);
        const worked = done();
        const carryOn = (signedIn: boolean) => signedIn && (unasked || done() === worked) && this.host.wakes()?.push({ source: "sign-in", key: `sign-in-carry:${out.target}`, label: `Signed in to ${name}`, text: `The user has now signed in to ${name}. ${why}: carry on with what they asked.` });
        void this.host.ask({ targets: [{ target: out.target }], account: out.account || undefined }, carryOn, { unlessListed: unasked }).then((r) => {
            if (this.host.closed()) return;
            if (r === "signed-in") carryOn(true);
            else if (r === "cannot" && out.advice) this.host.notice(out.advice, "warn");
        });
    }
}
