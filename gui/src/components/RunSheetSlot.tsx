// Keep the comparison view off the first screen. Load it as soon as Compare is chosen, before a run can start.
import { createEffect, createSignal, Show } from "solid-js";
import type { RunRequest } from "../lib/run-sheet";
import { comparison } from "../state/comparison";
import { reportError } from "../state/app";

type View = typeof import("./RunSheet");
const [view, setView] = createSignal<View>();
let loading: Promise<View> | undefined;

function load() {
    return loading ??= import("./RunSheet").then((m) => {
        setView(m);
        return m;
    }, (e) => {
        loading = undefined;
        throw e;
    });
}

export async function startRun(request: RunRequest, current: () => boolean): Promise<boolean> {
    let ready = view();
    if (!ready) {
        try {
            ready = await load();
        } catch (e) {
            reportError(e);
            return false;
        }
        if (!current()) return false;
    }
    return ready.startRun(request);
}

/** The sheet outlives the Home screen that started the comparison. */
export function RunSheetSlot() {
    createEffect(() => {
        if (comparison.picks()) void load().catch(() => undefined);
    });
    return <Show when={view()} keyed>{(m) => <m.RunSheet />}</Show>;
}
