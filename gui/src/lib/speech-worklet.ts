import { SpeechWindows } from "./speech-windows";

declare class AudioWorkletProcessor {
    readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;
declare const sampleRate: number;

class Microphone extends AudioWorkletProcessor {
    private windows = new SpeechWindows((data) => this.port.postMessage(data, [data.buffer]));
    private closed = false;

    constructor() {
        super();
        this.port.onmessage = () => {
            this.closed = true;
            this.windows.finish();
            this.port.postMessage("end");
        };
    }

    process(inputs: Float32Array[][]) {
        if (sampleRate !== 16_000) throw new Error("Unsupported sample rate");
        const input = inputs[0]?.[0];
        if (input && !this.closed) this.windows.add(input);
        return !this.closed;
    }
}

registerProcessor("cavvy-microphone", Microphone);
