import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import { Mic } from "lucide-solid";
import { electron } from "../lib/platform";
import { toast } from "../state/app";

type Session = ReturnType<typeof import("./Dictation").createSession>;
const [active, setActive] = createSignal<symbol>();

/** Keep the recorder and its controls out of the startup bundle. Only one split owns the mic. */
export function createDictation(key: () => string, field: () => HTMLTextAreaElement | undefined, capture: () => () => boolean) {
    const [session, setSession] = createSignal<Session>();
    let id: symbol | undefined;
    let held = false;
    function done() {
        held = false;
        if (id && active() === id) setActive(undefined);
        id = undefined;
        setSession(undefined);
    }
    function cancel() {
        const current = session();
        if (current) current.reset();
        else done();
    }
    async function start(hold: boolean) {
        if (active()) return;
        held = hold;
        const mine = id = Symbol();
        setActive(id);
        try {
            const { createSession } = await import("./Dictation");
            if (id !== mine) return;
            const current = createSession(field, capture, done);
            setSession(current);
            await current.start();
        } catch {
            if (id !== mine) return;
            cancel();
            toast("Couldn’t start dictation", "warn");
        }
    }
    function keydown(e: KeyboardEvent) {
        if (id && e.key === "Escape") {
            e.preventDefault();
            e.stopImmediatePropagation();
            cancel();
        } else if (e.target === field() && e.ctrlKey && e.shiftKey && e.code === "Space") {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (!e.repeat) void start(true);
        }
    }
    function release(e: Event) {
        if (!held || (e instanceof KeyboardEvent && e.code !== "Space")) return;
        held = false;
        const current = session();
        if (current) current.finish();
        else cancel();
    }
    if (electron?.dictation) {
        createEffect(on(key, cancel, { defer: true }));
        window.addEventListener("keydown", keydown, true);
        window.addEventListener("keyup", release, true);
        window.addEventListener("blur", release);
        onCleanup(() => {
            cancel();
            window.removeEventListener("keydown", keydown, true);
            window.removeEventListener("keyup", release, true);
            window.removeEventListener("blur", release);
        });
    }
    return {
        busy: () => session()?.busy() ?? false,
        button: () => <Show when={electron?.dictation}>
            <button type="button" class="icon-btn bar-attach" title="Dictate · Hold ⌃⇧Space" aria-label="Dictate" aria-keyshortcuts="Control+Shift+Space"
                disabled={!!active()} onMouseDown={e => e.preventDefault()} onClick={() => void start(false)}>
                <Mic size={16} />
            </button>
        </Show>,
        tray: () => <Show when={session()}>{s => s().tray()}</Show>,
    };
}
