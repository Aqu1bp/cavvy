import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { AudioLines, BookOpen, FolderOpen, Mic, Settings2, ShieldCheck, Square, X } from "lucide-solid";
import { correctionHint, insertSpeech, speechPatch, vocabulary, type Correction } from "../../../src/transcript/dictation";
import { accuracyLanguages, compactLanguages, type SpeechAccess, type SpeechBridge, type SpeechStart, type SpeechPart } from "../../../src/transcript/speech";
import { captureSpeech, type Capture } from "../lib/speech-capture";
import { Dialog } from "./ui/Dialog";
import "../styles/dictation.css";

type Phase = "loading" | "ready" | "choosing" | "opening" | "recording" | "reading" | "finishing";
const status: Record<Phase, string> = {
    loading: "Opening…", ready: "On this Mac", choosing: "Checking LocalSpeech…",
    opening: "Opening…", recording: "Recording", reading: "Transcribing…", finishing: "Finishing…",
};

export default function Dictation(p: {
    speech: SpeechBridge;
    selection?: { text: string; start: number; end: number };
    insert?: (result: { text: string; cursor: number }) => boolean;
    close: () => void;
}) {
    const bridge = p.speech;
    const [installed, setInstalled] = createSignal(false);
    const [compact, setCompact] = createSignal(false);
    const [quiet, setQuiet] = createSignal(false);
    const [language, setLanguage] = createSignal("auto");
    const [detected, setDetected] = createSignal("");
    const [draft, setDraft] = createSignal("");
    const [phase, setPhase] = createSignal<Phase>("loading");
    const [problem, setProblem] = createSignal("");
    const [rules, setRules] = createSignal<Correction[]>([]);
    const [editing, setEditing] = createSignal<"words" | "settings">();
    const [access, setAccess] = createSignal<SpeechAccess>({ shared: false, shortcut: false, remote: false });
    const [setting, setSetting] = createSignal(false);
    const [notice, setNotice] = createSignal("");
    const busy = () => phase() !== "ready";
    const canKeep = () => (phase() === "finishing" || phase() === "reading") && draft().length > 0;
    const names = new Intl.DisplayNames(undefined, { type: "language", fallback: "none" });
    const fallback: Record<string, string> = {
        ba: "Bashkir", bo: "Tibetan", ff: "Fula", kam: "Kamba", kea: "Kabuverdianu", luo: "Luo", umb: "Umbundu",
    };
    const name = (code: string) => names.of(code) ?? fallback[code] ?? code;
    const choices = createMemo(() => [...(compact() ? compactLanguages : accuracyLanguages)].sort((a, b) => name(a).localeCompare(name(b))));
    let field: HTMLTextAreaElement | undefined;
    let picker: HTMLInputElement | undefined;
    let job: { id: string; control: AbortController; mic?: Capture; received?: boolean } | undefined;
    let recent: string[] = [];
    let spoken = "", prefix: string | undefined;
    function edit(next: string) {
        if (prefix === undefined && spoken && draft().endsWith(spoken)) prefix = draft().slice(0, -spoken.length);
        recent = [];
        setDraft(next);
    }
    // Updating textarea.value ends an in-progress conversion. Let the input
    // method commit the edit, then replay speech and its revisions in order.
    let pending: SpeechPart[] | undefined;
    function append(part: SpeechPart) {
        const current = draft();
        const patch = speechPatch(current, recent, part, rules());
        if (!patch) return false;
        recent = patch.recent;
        spoken = recent.slice(-4).join("") || patch.add;
        prefix = undefined;
        setDetected(part.language);
        const el = field;
        const range = el && document.activeElement === el ? [el.selectionStart, el.selectionEnd] as const : undefined;
        setDraft(current.slice(0, current.length - patch.erase.length) + patch.add);
        if (el && range) el.setSelectionRange(...range);
        else if (el) el.scrollTop = el.scrollHeight;
        return true;
    }
    function committed(value: string) {
        const waiting = pending;
        pending = undefined;
        if (draft() !== value) edit(value);
        if (waiting) for (const part of waiting) append(part);
    }
    function suggestion() {
        if (prefix === undefined || !draft().startsWith(prefix)) return;
        const hint = correctionHint(spoken, draft().slice(prefix.length));
        if (hint && !rules().some((r) => r.heard === hint.heard && r.write === hint.write)) return hint;
    }
    let gone = false;

    function stopJob() {
        if (!job) return;
        job.control.abort();
        bridge.cancel(job.id);
        job = undefined;
    }
    function failed(message: string) {
        stopJob();
        setPhase("ready");
        setProblem(message);
    }
    onMount(() => {
        const unlisten = bridge.listen((event) => {
            if (event.kind === "access") return void setAccess(event.access);
            if (!job || event.id !== job.id) return;
            if (event.kind === "failed") return failed(compact() ? "Transcription stopped. Check the recording." : "Transcription stopped. Check the recording or try Compact.");
            if (event.kind === "done") {
                if (event.omitted) setProblem("Some speech could not be transcribed.");
                else if (!job.received) setProblem(quiet() ? "No speech found." : "No speech found. Try Quiet speech.");
                job.control.abort();
                job = undefined;
                setPhase("ready");
                return;
            }
            if (pending) {
                pending.push(event.part);
                if (event.part.replaces == null) job.received = true;
            } else if (append(event.part)) job.received = true;
        });
        onCleanup(unlisten);
        void bridge.info().then((settings) => {
            if (gone) return;
            setAccess(settings.access);
            setRules(settings.rules);
            setInstalled(settings.installed);
            setPhase("ready");
        }).catch(() => { if (!gone) failed("Couldn’t open dictation."); });
    });
    onCleanup(() => { gone = true; stopJob(); });

    function over(e: DragEvent) {
        e.stopPropagation();
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = busy() ? "none" : "copy";
    }
    function drop(e: DragEvent, folder = false) {
        over(e);
        if (busy()) return;
        const files = e.dataTransfer?.files;
        if (files?.length !== 1) return setProblem(folder ? "Drop one LocalSpeech folder." : "Drop one recording at a time.");
        void start(folder ? "choose" : "file", files[0]);
    }

    async function start(input: "choose" | "microphone" | "file", file?: File) {
        if (busy() || access().remote) return;
        const id = crypto.randomUUID();
        const control = new AbortController();
        const ours = () => !gone && job?.id === id;
        job = { id, control };
        recent = [];
        setProblem("");
        setDetected("");
        setPhase(input === "choose" ? "choosing" : "opening");
        try {
            const result: SpeechStart = input === "choose" ? await bridge.choose(id, file) :
                await bridge.start(id, input === "file" ? file! : "microphone", { compact: compact(), language: language(), quiet: quiet() });
            if (!ours()) return;
            if (result === "inactive") return failed("Bring Cavvy to the front and try again.");
            if (result === "missing") return failed("Choose an intact LocalSpeech folder for this version of Cavvy.");
            if (result === "failed") return failed("Couldn’t start dictation. Check the selected file and try again.");
            if (result === "cancelled" || input === "choose") {
                if (result === "started") setInstalled(true);
                job = undefined;
                setPhase("ready");
                return;
            }
            if (input === "file") return setPhase("reading");
            const mic = await captureSpeech(bridge, id, control.signal, (message) => { if (ours()) failed(message); });
            if (!ours() || !job) return;
            job.mic = mic;
            setPhase("recording");
        } catch (error) {
            if (!ours()) return;
            if (input !== "microphone") return failed("Couldn’t open the selection. Choose a local file and try again.");
            failed(error instanceof DOMException && error.name === "NotAllowedError" ?
                "Allow Cavvy to use the microphone in System Settings." : "Couldn’t start recording. Check your microphone.");
        }
    }

    function stop() {
        if (phase() === "recording" && job?.mic) {
            setPhase("finishing");
            job.mic.stop();
        } else {
            stopJob();
            setPhase("ready");
        }
    }

    async function configure(key: "shared" | "shortcut", on: boolean) {
        if (setting()) return;
        setSetting(true);
        setNotice("");
        try {
            const state = await bridge.configure(key, on);
            setAccess(state);
            if (state[key] !== on) setNotice(key === "shortcut" ? "That shortcut is unavailable." : "Check the model folder and try again.");
        } catch { setNotice("Couldn’t change that setting."); } finally { setSetting(false); }
    }

    async function copy() {
        try {
            await navigator.clipboard.writeText(draft());
            p.close();
        } catch { setProblem("Couldn’t copy. Select the text and press ⌘C."); }
    }
    function insert() {
        if (busy() || !p.selection || !p.insert || !draft().trim()) return;
        const { text, start, end } = p.selection;
        if (!p.insert(insertSpeech(text, draft(), start, end))) setProblem("The message changed. Copy your transcript first.");
    }
    const close = () => editing() ? setEditing(undefined) : p.close();
    const settings = () => (
        <button class="icon-btn" aria-label="Dictation settings" title="Dictation settings" disabled={busy()}
            onClick={() => { setNotice(""); setEditing("settings"); }}><Settings2 size={16} /></button>
    );

    return (
        <Dialog open onClose={close} width={538} icon={<AudioLines size={18} />}
            title={editing() === "settings" ? "What should Cavvy allow until it quits?" : editing() ? "Which words should I remember?" : installed() ? "What should I transcribe?" : "Set up offline dictation?"}
            footer={
                <Show when={!editing()} fallback={<button class="btn" onClick={close}>Done</button>}>
                    <Show when={!installed() && (access().shared || access().shortcut)}>{settings()}</Show>
                    <span class="dlg-foot-note speech-state" role="status">
                        <Show when={phase() !== "recording"} fallback={<i class="speech-dot" />}>
                            <Show when={busy()} fallback={<ShieldCheck size={14} />}><AudioLines size={14} /></Show>
                        </Show>
                        {status[phase()]}<Show when={detected()}> · {name(detected())}</Show>
                    </span>
                    <button class="btn" onClick={close}>Cancel</button>
                    <Show when={installed()} fallback={
                        <button class="btn btn-primary" disabled={busy()} onClick={() => void start("choose")}>Choose folder</button>
                    }>
                        <button class={p.insert ? "btn" : "btn btn-primary"} disabled={busy() || !draft().trim()} onClick={() => void copy()}>Copy</button>
                        <Show when={p.insert}><button class="btn btn-primary" disabled={busy() || !draft().trim()} onClick={insert}>Insert</button></Show>
                    </Show>
                </Show>
            }>
            <Show when={editing() === "settings"}>
                <div class="speech-permissions">
                    <label>
                        <input type="checkbox" checked={access().shortcut} disabled={setting()}
                            onChange={(e) => void configure("shortcut", e.currentTarget.checked)} />
                        Open dictation from any app with ⇧⌥⌘D
                    </label>
                    <label>
                        <input type="checkbox" checked={access().shared} disabled={setting() || (!installed() && !access().shared)}
                            onChange={(e) => void configure("shared", e.currentTarget.checked)} />
                        Transcribe audio from paired devices on this network
                    </label>
                </div>
                <Show when={notice()}><div class="speech-problem" role="alert">{notice()}</div></Show>
            </Show>
            <Show when={editing() === "words"}>
                <Corrections rules={rules()} suggestion={suggestion()} save={async (next) => {
                    if (!await bridge.save(next)) return false;
                    setRules(next);
                    return true;
                }} />
            </Show>
            <Show when={!editing()}>
                <Show when={installed()} fallback={<p class="speech-folder" onDragOver={over} onDrop={(e) => drop(e, true)}>Choose the LocalSpeech folder on this Mac or drop it here.</p>}>
                    <div class="speech-settings">
                        <select aria-label="Model" disabled={busy()} value={compact() ? "compact" : "accuracy"} onChange={(e) => {
                            setCompact(e.currentTarget.value === "compact");
                            if (compact() && !compactLanguages.includes(language())) setLanguage("auto");
                        }}>
                            <option value="accuracy">Accuracy</option>
                            <option value="compact">Compact</option>
                        </select>
                        <select aria-label="Spoken language" disabled={busy()} value={language()} onChange={(e) => setLanguage(e.currentTarget.value)}>
                            <option value="auto">Automatic</option>
                            <For each={choices()}>{(code) => <option value={code}>{name(code)}</option>}</For>
                        </select>
                        <label><input type="checkbox" disabled={busy()} checked={quiet()} onChange={(e) => setQuiet(e.currentTarget.checked)} /> Quiet speech</label>
                        <button class="icon-btn" aria-label="Vocabulary" title="Vocabulary" disabled={busy()} onClick={() => setEditing("words")}><BookOpen size={15} /></button>
                        {settings()}
                    </div>
                    <textarea class="speech-text" ref={field} value={draft()} aria-label="Transcript"
                        placeholder={phase() === "recording" ? "Listening for speech…" : busy() ? undefined : "Record or drop an audio file here."}
                        onDragOver={over} onDrop={(e) => drop(e)}
                        onCompositionStart={() => { pending ??= []; }}
                        onCompositionEnd={(e) => committed(e.currentTarget.value)}
                        onInput={(e) => edit(e.currentTarget.value)} />
                    <div class="speech-actions">
                        <Show when={!access().remote} fallback={<>
                            <span role="status">Transcribing for a paired device…</span>
                            <button class="btn" disabled={setting()} onClick={() => void configure("shared", false)}>Stop sharing</button>
                        </>}>
                            <Show when={busy()} fallback={
                                <>
                                    <button class="btn" onClick={() => void start("microphone")}><Mic size={15} /> Record</button>
                                    <input ref={picker} type="file" hidden aria-label="Recording" accept="audio/*,video/*,.opus,.ogg,.flac,.webm,.mkv,.caf,.amr,.mpga"
                                        onChange={(e) => {
                                            const file = e.currentTarget.files?.[0];
                                            e.currentTarget.value = "";
                                            if (file) void start("file", file);
                                        }} />
                                    <button class="btn" onClick={() => picker?.click()}><FolderOpen size={15} /> Audio file</button>
                                    <button class="speech-change" onDragOver={over} onDrop={(e) => drop(e, true)}
                                        onClick={() => void start("choose")}>Change folder</button>
                                </>
                            }>
                                <button class="btn" onClick={stop}>
                                    <Show when={canKeep()} fallback={<><Square size={11} fill="currentColor" /> Stop</>}>Keep text</Show>
                                </button>
                            </Show>
                        </Show>
                    </div>
                </Show>
                <Show when={problem()}><div class="speech-problem" role="alert">{problem()}</div></Show>
            </Show>
        </Dialog>
    );
}

function Corrections(p: { rules: Correction[]; suggestion?: Correction; save: (rules: Correction[]) => Promise<boolean> }) {
    const [heard, setHeard] = createSignal(""), [write, setWrite] = createSignal("");
    const [busy, setBusy] = createSignal(false), [problem, setProblem] = createSignal("");
    const [undo, setUndo] = createSignal<Correction[]>();
    async function save(next: Correction[], restoring = false) {
        if (busy()) return;
        const before = p.rules;
        const clean = vocabulary(next);
        if (JSON.stringify(clean) === JSON.stringify(before)) {
            return setProblem(before.length === 128 ? "Edit or remove a correction first." : "Enter a new correction of up to 100 characters.");
        }
        setBusy(true);
        try {
            if (!await p.save(clean)) throw new Error();
            setProblem("");
            setUndo(restoring ? undefined : before);
            setHeard("");
            setWrite("");
        } catch { setProblem("Couldn’t save corrections."); } finally { setBusy(false); }
    }
    return (
        <>
            <p>Corrections apply to future speech on this Mac.</p>
            <Show when={!heard() && !write() ? p.suggestion : undefined} keyed>
                {(item) => <button class="btn speech-suggestion" disabled={busy()} onClick={() => {
                    setHeard(item.heard);
                    setWrite(item.write);
                }}>Use “{item.heard}” → “{item.write}”</button>}
            </Show>
            <form class="speech-words" onSubmit={(e) => { e.preventDefault(); void save([...p.rules, { heard: heard(), write: write() }]); }}>
                <input aria-label="What you heard" placeholder="What you heard" maxlength="100" value={heard()} onInput={(e) => setHeard(e.currentTarget.value)} />
                <input aria-label="Write instead" placeholder="Write instead" maxlength="100" value={write()} onInput={(e) => setWrite(e.currentTarget.value)} />
                <button class="btn" disabled={busy() || !heard().trim() || !write().trim()}>Save</button>
            </form>
            <Show when={problem()}><div class="speech-problem" role="alert">{problem()}</div></Show>
            <Show when={undo()}>{(previous) => <div><button class="btn" disabled={busy()} onClick={() => void save(previous(), true)}>Undo</button></div>}</Show>
            <For each={p.rules}>{(rule) =>
                <div class="speech-words">
                    <span>{rule.heard}</span><span>{rule.write}</span>
                    <button class="icon-btn" disabled={busy()} aria-label={"Remove " + rule.heard} onClick={() => void save(p.rules.filter((x) => x !== rule))}><X size={14} /></button>
                </div>
            }</For>
        </>
    );
}
