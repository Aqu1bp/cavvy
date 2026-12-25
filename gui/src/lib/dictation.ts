export const MAX_SAMPLES = 120 * 16000;

/** A selection is replaced as one native undo step. Keep whitespace already around it. */
export function insertion(source: string, start: number, end: number, transcript: string) {
    const left = source.slice(0, start);
    const right = source.slice(end);
    const words = transcript.trim();
    const before = /[\p{L}\p{N}.,!?)]$/u.test(left) && !/^[.,!?)]/.test(words);
    const after = /^[\p{L}\p{N}]/u.test(right);
    return (before ? " " : "") + words + (after ? " " : "");
}

export function microphone(stream: MediaStream, level: (peak: number, seconds: number) => void, finish: (bytes: Uint8Array) => void, failed: () => void) {
    const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
    const context = new AudioContext({ sampleRate: 16000 });
    const chunks: Blob[] = [];
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    const release = () => {
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        stream.getTracks().forEach(t => t.stop());
    };
    const close = () => {
        if (closed) return;
        closed = true;
        if (recorder.state !== "inactive") recorder.stop();
        release();
        void context.close();
    };
    const stop = () => {
        if (recorder.state !== "inactive") recorder.stop();
        release();
    };
    const start = async () => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        const began = performance.now();
        let last = -100;
        function draw(now: number) {
            if (closed || recorder.state === "inactive") return;
            if (now - last >= 60) {
                last = now;
                analyser.getFloatTimeDomainData(samples);
                let peak = 0;
                for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
                level(peak, Math.max(0, now - began) / 1000);
            }
            frame = requestAnimationFrame(draw);
        }
        recorder.ondataavailable = e => { if (!closed) chunks.push(e.data); };
        recorder.onerror = () => { if (!closed) failed(); };
        recorder.onstop = async () => {
            release();
            if (closed) return;
            try {
                const encoded = await new Blob(chunks).arrayBuffer();
                const audio = await context.decodeAudioData(encoded);
                if (closed) return;
                const source = audio.getChannelData(0);
                const pcm = new Int16Array(Math.min(MAX_SAMPLES, source.length));
                for (let i = 0; i < pcm.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(source[i]! * 32768)));
                close();
                finish(new Uint8Array(pcm.buffer));
            } catch {
                if (!closed) failed();
            }
        };
        recorder.start();
        timer = setTimeout(stop, MAX_SAMPLES / 16);
        frame = requestAnimationFrame(draw);
        void context.resume().catch(() => undefined);
    };
    return { start, close, finish: stop };
}
