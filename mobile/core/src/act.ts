// The table of what the app does, by name: Swift calls these, and so do the rows and buttons of a page (page.ts).

import { getOwner, onCleanup } from "solid-js";
import { toJson } from "./json";

type Params = Record<string, any>;
export const calls: Record<string, (p: Params) => unknown> = {};
export function act(more: typeof calls) {
    Object.assign(calls, more);
    // One named for what a view shows (a file, a diff) goes as the view does, and with it what that held.
    if (getOwner()) onCleanup(() => { for (const [name, fn] of Object.entries(more)) if (name.includes(":") && calls[name] === fn) delete calls[name]; });
}

export function call(id: number, name: string, params: string) {
    const fn = calls[name];
    const run = async () => {
        if (!fn) throw new Error(`no action ${name}`);
        return fn(params ? JSON.parse(params) : {});
    };
    run().then(
        (v) => native.done(id, true, toJson(v)),
        (e) => native.done(id, false, toJson({ message: (e as Error)?.message ?? String(e), code: (e as { code?: string })?.code })),
    );
}

// Each form owns its actions until the page closes. A late save cannot reach
// a different provider or another machine's copy of the same setup.
let form = 0;
export function formActions() {
    const seq = ++form;
    return (name: string) => `${name}:${seq}`;
}
