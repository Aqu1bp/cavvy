const rate = 16_000;
const hop = 320;

/** Match the on-device live windows. Prefer a pause of at least 420 ms. For
 * uninterrupted speech cut at the quietest frame of the last second. A pause
 * is a boundary, never a reason to throw away quiet samples. */
export class SpeechWindows {
    private samples = new Float32Array(rate * 9);
    private length = 0;
    private checked = 0;
    private limit = rate * 5;
    private peak = 0;
    private quiet = 0;
    private best = Infinity;
    private end = 0;

    constructor(private emit: (pcm: Uint8Array) => void) {}

    add(input: Float32Array) {
        for (let pos = 0; pos < input.length;) {
            const count = Math.min(input.length - pos, this.limit - this.length);
            this.samples.set(input.subarray(pos, pos + count), this.length);
            pos += count;
            this.length += count;
            while (this.checked + hop <= this.length) {
                let power = 0;
                for (let i = 0; i < hop; ++i) {
                    const sample = this.samples[this.checked++]!;
                    power += sample * sample;
                }
                power /= hop;
                this.peak = Math.max(power, this.peak * 0.987);
                this.quiet = power < Math.max(this.peak * 0.006, 1e-9) ? this.quiet + 1 : 0;
                if (this.checked >= rate && this.quiet >= 21) {
                    this.cut(this.checked);
                    continue;
                }
                if (this.checked >= this.limit - rate && power <= this.best) {
                    this.best = power;
                    this.end = this.checked;
                }
                if (this.checked >= this.limit) this.cut(this.end || this.checked);
            }
        }
    }

    finish() {
        if (this.length) this.cut(this.length);
    }

    private cut(at: number) {
        const bytes = new Uint8Array(2 * at);
        const out = new DataView(bytes.buffer);
        for (let i = 0; i < at; ++i) {
            out.setInt16(2 * i, Math.max(-32768, Math.min(32767, Math.round(this.samples[i]! * 32768))), true);
        }
        this.samples.copyWithin(0, at, this.length);
        this.length -= at;
        this.checked = this.peak = this.quiet = this.end = 0;
        this.best = Infinity;
        this.limit = rate * 9;
        this.emit(bytes);
    }
}
