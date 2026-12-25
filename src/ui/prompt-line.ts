// What typing at the prompt is (a message, a shell command, a memory), and what the line under it says for a moment.
export type InputMode = "prompt" | "bash" | "memory";

const MARKS: Record<InputMode, string> = { prompt: "", bash: "!", memory: "#" };

export class PromptLine {
    private typing: InputMode = "prompt";
    private said?: { text: string; until: number };
    private help = false;

    get mode(): InputMode {
        return this.typing;
    }

    /** What the text would start with, typed as a message. */
    get mark(): string {
        return MARKS[this.typing];
    }

    to(mode: InputMode) {
        this.typing = mode;
    }

    get hint(): string | undefined {
        return this.said && this.said.until > Date.now() ? this.said.text : undefined;
    }

    say(text: string, ms = Infinity) {
        this.said = { text, until: Date.now() + ms };
    }

    /** `text`: only if it still says that, not something said since. */
    unsay(text = this.said?.text) {
        if (this.said?.text === text) this.said = undefined;
    }

    /** The shortcuts are listed under it. */
    get helping(): boolean {
        return this.help;
    }

    toggleHelp() {
        this.help = !this.help;
    }

    closeHelp() {
        this.help = false;
    }
}
