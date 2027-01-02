import { spawn } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import type { SpeechOptions, SpeechPart } from "../transcript/speech";
import { speechOptions } from "../transcript/speech";

export interface LocalRecording {
    write(data: Uint8Array): Promise<boolean>;
    finish(): void;
    done: Promise<"ok" | "incomplete" | "failed" | "cancelled">;
}

/** Frame signed 16-bit, little-endian 16 kHz mono. A window cannot exceed 25 seconds. */
export function frameAudio(data: Uint8Array) {
    if (!(data instanceof Uint8Array) || !data.length || data.length % 2 || data.length > 25 * 16_000 * 2) return;
    const frame = Buffer.allocUnsafe(4 + data.length);
    frame.writeUInt32LE(data.length / 2, 0);
    frame.set(data, 4);
    return frame;
}

/** Keep filenames, diagnostic output and other fields out of the renderer. */
export class SpeechOutput {
    private tail = "";
    private count = 0;
    private reviewed = 0;
    private final = false;
    private partial = false;

    push(data: string, receive: (part: SpeechPart) => void) {
        this.tail += data;
        if (this.tail.length > 2 * 1024 * 1024) throw new Error("Oversized speech result");
        let at: number;
        while ((at = this.tail.indexOf("\n")) >= 0) {
            const line = this.tail.slice(0, at);
            this.tail = this.tail.slice(at + 1);
            if (this.final) throw new Error("Unexpected result after end of speech");
            const value = JSON.parse(line);
            if (value?.event === "done" && value.segments === this.count) {
                this.final = true;
                this.partial = Boolean(value.omitted);
                continue;
            }
            if (typeof value?.text !== "string" || !value.text.trim() || typeof value.language !== "string" || !value.language) {
                throw new Error("Unreadable speech result");
            }
            const { text, language, replaces } = value;
            if (value.event === "segment") {
                this.count++;
                receive({ text, language });
            } else if (value.event === "review" && Number.isInteger(replaces) &&
                replaces > 0 && replaces <= Math.min(32, this.count - this.reviewed)) {
                // A review consumes previous previews. It does not count as a new segment.
                this.reviewed = this.count;
                receive({ text, language, replaces });
            } else throw new Error("Unexpected speech result");
        }
    }

    result() {
        return !this.final || this.tail ? "failed" : this.partial ? "incomplete" : "ok";
    }
}

/** The caller has verified the entire kit. Files come directly from the
 * native picker. Microphone audio uses stdin and never needs a scratch file. */
export function recognize(
    executable: string, options: SpeechOptions, file: string | undefined,
    signal: AbortSignal, receive: (part: SpeechPart) => void, refine = false,
): LocalRecording {
    signal.throwIfAborted();
    if (process.platform !== "darwin" || process.arch !== "arm64" || !speechOptions(options) ||
        !isAbsolute(executable) || (file !== undefined && !isAbsolute(file))) throw new Error("Invalid local speech request");
    const args = ["-p", "(version 1)(allow default)(deny network*)", executable, "--stream", "--language", options.language];
    if (options.compact) args.push("--compact");
    if (options.quiet) args.push("--no-vad");
    if (file !== undefined) args.push("--", file);
    else {
        args.push("--pcm");
        if (refine) args.push("--refine");
    }
    const proc = spawn("/usr/bin/sandbox-exec", args, {
        cwd: dirname(executable),
        env: { PATH: "/usr/bin:/bin", LC_CTYPE: "UTF-8", HF_HUB_OFFLINE: "1" },
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
    });
    const output = new SpeechOutput();
    let pending = false, stopped = false, failed = false, closed = false;
    // Start the decoder in a group of its own. The optional accuracy worker
    // belongs to that same group. Neither should outlive a cancelled draft.
    const abort = () => {
        if (closed || proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
        try { process.kill(-proc.pid, "SIGKILL"); } catch { /* Already exited. */ }
    };
    const fail = () => { failed = true; abort(); };
    const done: LocalRecording["done"] = new Promise((resolve) => {
        proc.once("error", fail);
        proc.stdin.on("error", fail);
        proc.stdout.on("error", fail);
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (data: string) => {
            if (failed || signal.aborted) return;
            try { output.push(data, receive); } catch { fail(); }
        });
        proc.once("close", (code) => {
            closed = true;
            signal.removeEventListener("abort", abort);
            resolve(signal.aborted ? "cancelled" : failed || code !== 0 ? "failed" : output.result());
        });
    });
    signal.addEventListener("abort", abort, { once: true });
    if (file !== undefined) proc.stdin.end();
    return {
        done,
        write(data) {
            if (file !== undefined || signal.aborted || pending || stopped || closed || failed) return Promise.resolve(false);
            const frame = frameAudio(data);
            if (!frame) return Promise.resolve(false);
            pending = true;
            return new Promise<boolean>((resolve) => {
                proc.stdin.write(frame, (error) => {
                    pending = false;
                    resolve(!error && !signal.aborted && !failed);
                });
            });
        },
        finish() {
            if (stopped || file !== undefined || signal.aborted || closed) return;
            stopped = true;
            proc.stdin.end();
        },
    };
}
