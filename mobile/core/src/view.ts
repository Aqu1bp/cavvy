// Views: what a screen shows, worked out from the window's state and sent to Swift as JSON each time it changes.
// A view's parts can be views of their own (a session's turns), so a word streamed into one sends that part alone.

import { catchError, createRenderEffect, createRoot } from "solid-js";

/**
 * As JSON Swift can read. A text cut within a character (an emoji's first half) has a half with no other, which Swift's
 * reader takes for no JSON at all: the whole screen would stay empty for it.
 */
export function toJson(v: unknown): string {
    const json = JSON.stringify(v ?? null);
    // Whole characters are written as they are, so one escaped is a half; after a pair of backslashes it's only text.
    return json.includes("\\ud") ? json.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/g, (m) => (m === "\\\\" ? m : "\ufffd")) : json;
}

type Make = (params: Record<string, never>) => () => unknown;
const makes = new Map<string, Make>();
const open = new Map<string, () => void>();

/** Says what view `name` shows: `make` is run once for each opened, and what it returns is run again as what it reads changes. */
export function view<P extends object = Record<string, never>>(name: string, make: (params: P) => () => unknown) {
    makes.set(name, make as unknown as Make);
}

export function openView(id: string, name: string, params: string) {
    closeView(id);
    const make = makes.get(name);
    if (!make) throw new Error(`no view ${name}`);
    createRoot((end) => {
        open.set(id, end);
        // One that fails (what it shows went from under it) stays as it was: thrown on, it would stop whatever was
        // changing the window's state, half-way, for every other view.
        catchError(
            () => {
                const value = make(params ? JSON.parse(params) : {});
                let last: string | undefined;
                createRenderEffect(() => {
                    const json = toJson(value());
                    if (json === last) return;
                    last = json;
                    native.emit(id, json);
                });
            },
            (e) => console.error(`view ${name}:`, e),
        );
    });
}

export function closeView(id: string) {
    open.get(id)?.();
    open.delete(id);
}
