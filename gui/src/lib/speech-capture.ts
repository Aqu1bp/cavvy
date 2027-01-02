import worklet from "./speech-worklet.ts?worker&url";
import type { SpeechBridge } from "../../../src/transcript/speech";

export interface Capture {
    stop(): void;
}

/** Called only after Record, once the main process has validated a local
 * recognizer. Releasing the device and waiting for the last words are separate. */
export async function captureSpeech(bridge: SpeechBridge, id: string, signal: AbortSignal, fail: (reason: string) => void): Promise<Capture> {
    signal.throwIfAborted();
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, noiseSuppression: true, echoCancellation: true, autoGainControl: true },
        video: false,
    });
    let context: AudioContext | undefined, node: AudioWorkletNode | undefined;
    let closed = false, stopped = false, watchdog: number | undefined;
    const release = () => { for (const track of stream.getTracks()) if (track.readyState !== "ended") track.stop(); };
    const close = () => {
        if (closed) return;
        closed = true;
        release();
        signal.removeEventListener("abort", close);
        window.clearTimeout(watchdog);
        node?.port.close();
        node?.disconnect();
        if (context) void context.close().catch(() => {});
    };
    try {
        signal.throwIfAborted();
        signal.addEventListener("abort", close, { once: true });
        const interrupted = () => {
            if (closed || signal.aborted) return;
            close();
            fail("Microphone interrupted. Check your input and try again.");
        };
        for (const track of stream.getAudioTracks()) track.onended = interrupted;
        // Start the clock only after permission. A stalled processor must not
        // leave the input open while the editor is still showing Opening.
        watchdog = window.setTimeout(interrupted, 12_000);
        context = new AudioContext({ sampleRate: 16_000 });
        await context.audioWorklet.addModule(worklet);
        signal.throwIfAborted();
        if (closed) throw new Error("Input disconnected");
        const source = context.createMediaStreamSource(stream);
        node = new AudioWorkletNode(context, "cavvy-microphone", { channelCount: 1, channelCountMode: "explicit" });
        let queued = 0;
        let writing = Promise.resolve();
        node.onprocessorerror = interrupted;
        node.port.onmessage = ({ data }: MessageEvent<Uint8Array | "end">) => {
            if (signal.aborted || closed) return;
            if (data === "end") {
                close();
                void writing.then(() => { if (!signal.aborted) bridge.finish(id); });
                return;
            }
            queued += data.byteLength;
            if (queued > 32_000 * 45) {
                close();
                fail("Transcription fell behind. Try Compact.");
                return;
            }
            writing = writing.then(async () => {
                if (signal.aborted) return;
                if (!await bridge.write(id, data)) throw new Error("Write failed");
                queued -= data.byteLength;
            }).catch(() => { if (!signal.aborted) fail("Couldn’t finish transcribing."); });
        };
        // The worklet writes no output samples. The zeroed output keeps it
        // connected to the render clock without monitoring the microphone.
        source.connect(node).connect(context.destination);
        await context.resume();
        window.clearTimeout(watchdog);
        signal.throwIfAborted();
        if (closed) throw new Error("Input disconnected");
        return {
            stop() {
                if (stopped || closed) return;
                stopped = true;
                release();
                node?.port.postMessage("stop");
                watchdog = window.setTimeout(interrupted, 3000);
            },
        };
    } catch (error) {
        close();
        throw error;
    }
}
