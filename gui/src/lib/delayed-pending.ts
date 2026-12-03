/** Delayed feedback: shows only after a wait, and clears at once when work finishes or is superseded. */
export class DelayedPending {
    private timer?: ReturnType<typeof setTimeout>;
    constructor(private show: () => void, private delayMs = 400) {}
    start() {
        this.cancel();
        this.timer = setTimeout(this.show, this.delayMs);
    }
    finish() { this.cancel(); }
    cancel() { clearTimeout(this.timer); }
}
