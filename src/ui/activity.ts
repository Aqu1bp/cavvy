// What the line under a running turn says: what it's doing, how long it has taken and how much has come.
import { SPINNER_VERBS } from "./components";

const anyVerb = () => SPINNER_VERBS[Math.floor(Math.random() * SPINNER_VERBS.length)]!;

export class Activity {
    private start = 0;
    private tokens = 0;
    /** Characters since the last count of tokens. */
    private chars = 0;
    /** The model is thinking (its thinking may not be streamed at all, so nothing else moves). */
    private isThinking = false;
    /** When the agent last said anything, to tell a slow model from a stuck one. */
    private lastHeard = 0;
    /** The busy work is the agent's (a `!` command isn't), so silence means waiting on the model. */
    private agents = false;
    private verb = "Thinking";
    /** Said instead of the verb, while it's so. */
    private said?: string;

    beginTurn() {
        this.begin(anyVerb(), true);
    }

    /** Work that isn't a turn (a `!` command, /compact). */
    beginTask(verb: string) {
        this.begin(verb, false);
    }

    private begin(verb: string, agents: boolean) {
        this.start = this.lastHeard = Date.now();
        this.tokens = this.chars = 0;
        this.isThinking = false;
        this.agents = agents;
        this.verb = verb;
        this.said = undefined;
    }

    get startedAt() {
        return this.start;
    }

    elapsed() {
        return Date.now() - this.start;
    }

    say(text?: string) {
        this.said = text;
    }

    /** The agent said something, whatever it was. */
    heard() {
        this.lastHeard = Date.now();
        this.agents = true;
    }

    thinking(chars: number) {
        this.isThinking = true;
        this.chars += chars;
    }

    doneThinking() {
        this.isThinking = false;
    }

    came(chars: number) {
        this.chars += chars;
    }

    /** The request's own count, for what was guessed from its characters. */
    counted(tokens: number) {
        this.tokens += tokens;
        this.chars = 0;
        this.isThinking = false;
    }

    compacting(idle?: boolean) {
        this.verb = idle ? "Compacting while idle" : "Compacting conversation";
    }

    compacted() {
        this.verb = anyVerb();
    }

    get label() {
        return this.said ?? `${this.verb}…`;
    }

    get total() {
        return this.tokens + Math.round(this.chars / 4);
    }

    /** What the silence means: the model thinks, or (`quietOtherwise`: no tool runs or streams in) it hasn't answered yet. */
    waiting(quietOtherwise: boolean): { for: "thinking" | "model"; ms?: number } | undefined {
        const quiet = Date.now() - this.lastHeard;
        const ms = quiet >= 10_000 ? quiet : undefined;
        if (this.isThinking) return { for: "thinking", ms };
        return ms && this.agents && !this.said && quietOtherwise ? { for: "model", ms } : undefined;
    }
}
