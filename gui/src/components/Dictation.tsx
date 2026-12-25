import { createSignal, Show } from "solid-js";
import { Check, X } from "lucide-solid";
import { electron } from "../lib/platform";
import { insertion, microphone } from "../lib/dictation";
import { toast } from "../state/app";
import "../styles/dictation.css";

type Phase = "idle" | "setup" | "installing" | "starting" | "recording" | "transcribing" | "retry" | "insert";

export function createSession(field: () => HTMLTextAreaElement | undefined, capture: () => () => boolean, done: () => void) {
    const voice = electron?.dictation;
    const [phase, setPhase] = createSignal<Phase>("idle");
    const [seconds, setSeconds] = createSignal(0);
    let generation = 0;
    let recording: ReturnType<typeof microphone> | undefined;
    let retry: (() => void) | undefined;
    let waveform: HTMLCanvasElement | undefined;

    function reset(cancel = true) {
        generation++;
        recording?.close();
        recording = undefined;
        retry = undefined;
        if (cancel && phase() === "transcribing") void voice?.stop().catch(() => undefined);
        done();
        setPhase("idle");
    }
    function insert(text: string, start: number, end: number) {
        const ta = field();
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(start, end);
        const value = insertion(ta.value, start, end, text);
        if (!document.execCommand?.("insertText", false, value)) {
            ta.setRangeText(value, start, end, "end");
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return value.length;
    }
    async function start() {
        const ta = field();
        if (!voice || !ta) return reset();
        const current = ++generation;
        const unchanged = capture();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        setPhase("starting");
        async function processAudio(bytes: Uint8Array) {
            if (generation !== current) return;
            recording = undefined;
            setPhase("transcribing");
            try {
                const result = bytes.length ? await voice!.transcribe(bytes) : undefined;
                if (generation !== current) return;
                if (!result?.text.trim()) {
                    reset(false);
                    return toast("No speech detected", "warn");
                }
                const apply = (a: number, b: number) => {
                    const len = insert(result.text, a, b);
                    reset(false);
                    if (!len || result.raw === result.text) return;
                    const same = capture();
                    toast("Dictation cleaned up", "info", { label: "Use original", run: () => {
                        if (same()) insert(result.raw, a, a + len);
                    } });
                };
                if (unchanged()) apply(start, end);
                else {
                    retry = () => {
                        const box = field();
                        if (box) apply(box.selectionStart, box.selectionStart);
                    };
                    setPhase("insert");
                }
            } catch {
                if (generation !== current) return;
                retry = () => void processAudio(bytes);
                setPhase("retry");
            }
        }
        let stream: MediaStream | undefined;
        try {
            const installed = await voice.installed();
            if (generation !== current) return;
            if (!installed) {
                setPhase("setup");
                return;
            }
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: true } });
            if (generation !== current) return stream.getTracks().forEach(t => t.stop());
            void voice.warm().catch(() => undefined);
            setSeconds(0);
            recording = microphone(stream, (peak, elapsed) => {
                setSeconds(Math.floor(elapsed));
                const ctx = waveform?.getContext("2d");
                if (!ctx) return;
                const { width, height } = ctx.canvas;
                ctx.drawImage(ctx.canvas, -5, 0);
                ctx.clearRect(width - 5, 0, 5, height);
                const h = Math.max(3, Math.min(1, Math.sqrt(peak * 2)) * height);
                ctx.fillStyle = "#888";
                ctx.fillRect(width - 4, (height - h) / 2, 3, h);
            }, bytes => void processAudio(bytes), () => {
                reset();
                toast("Couldn’t read recording", "warn");
            });
            stream.getAudioTracks()[0]?.addEventListener("ended", finish);
            await recording.start();
            if (generation === current && phase() === "starting") setPhase("recording");
        } catch (error) {
            stream?.getTracks().forEach(t => t.stop());
            if (generation !== current) return;
            reset();
            toast(error instanceof DOMException && error.name === "NotAllowedError" ? "Allow microphone access in System Settings" : "Couldn’t start dictation", "warn");
        }
    }
    async function install() {
        const current = generation;
        setPhase("installing");
        try {
            if (await voice!.install()) toast("Dictation is ready", "info");
            else toast("Install uv to enable dictation", "warn", { label: "Instructions", run: () => void electron?.openExternal("https://docs.astral.sh/uv/getting-started/installation/") });
        } catch {
            toast("Dictation download failed", "warn");
        } finally {
            if (generation === current) reset();
        }
    }
    function finish() {
        if (phase() === "starting") reset();
        else if (phase() === "recording") recording?.finish();
    }
    const messages = {
        idle: "", setup: "Download English dictation (2+ GB)?", installing: "Downloading dictation…", starting: "Starting microphone…",
        recording: "Listening", transcribing: "Transcribing…", retry: "Couldn’t transcribe recording", insert: "Draft changed",
    };
    return {
        busy: () => ["recording", "starting", "transcribing", "retry", "insert"].includes(phase()),
        start, reset, finish,
        tray: () => <Show when={phase() !== "idle"}>
            <div class="dictation-row">
                <span role="status">{messages[phase()]}</span>
                <Show when={phase() === "recording"}>
                    <canvas ref={waveform} width="280" height="40" aria-hidden="true" />
                    <span>{Math.floor(seconds()/60)}:{String(seconds()%60).padStart(2, "0")}</span>
                    <button type="button" class="icon-btn" aria-label="Finish dictation" title="Finish dictation" onClick={finish}><Check size={16} /></button>
                </Show>
                <Show when={phase() === "setup"}><button class="btn btn-sm" onClick={() => void install()}>Download</button></Show>
                <Show when={phase() === "retry" || phase() === "insert"}>
                    <button class="btn btn-sm" onClick={() => retry?.()}>{phase() === "retry" ? "Retry" : "Insert at cursor"}</button>
                </Show>
                <button type="button" class="icon-btn" aria-label={phase() === "installing" ? "Hide download" : "Cancel dictation"} onClick={() => reset()}><X size={15} /></button>
            </div>
        </Show>,
    };
}
