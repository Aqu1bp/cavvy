// The worker that makes thumbnails (lib/thumbnail.ts): loaded with the first image that needs one.

import type { ThumbRequest, ThumbResponse } from "./thumbnail-size";

let worker: Worker | undefined;
let sequence = 0;
const pending = new Map<number, (url: string | undefined) => void>();
/** A worker with nothing to do goes after this long (its own heap stays while it lives), and is started again when needed. */
const IDLE_MS = 60_000;
let idle: ReturnType<typeof setTimeout> | undefined;

/** A job done: with none left, the worker goes in a while, unless it has work again then or was replaced. */
function rest() {
    clearTimeout(idle);
    const active = worker;
    if (!active || pending.size) return;
    idle = setTimeout(() => {
        if (worker !== active || pending.size) return;
        worker = undefined;
        active.terminate();
    }, IDLE_MS);
}

function start(): Worker {
    const active = new Worker(new URL("./thumbnail-worker.ts", import.meta.url), { type: "module" });
    active.onmessage = (event: MessageEvent<ThumbResponse>) => {
        const done = pending.get(event.data.id);
        pending.delete(event.data.id);
        done?.(event.data.error ? undefined : event.data.url);
        rest();
    };
    const fail = () => {
        if (worker !== active) return;
        worker = undefined;
        active.terminate();
        for (const done of pending.values()) done(undefined);
        pending.clear();
    };
    active.onerror = (event) => {
        event.preventDefault();
        fail();
    };
    active.onmessageerror = fail;
    return active;
}

/** A worker that hasn't answered by then won't (one that can't start, say): the image itself is shown. */
const ANSWER_MS = 3000;

/** A thumbnail of an image, as a data: URL; undefined when it can't be made. */
export function thumbnail(image: { blob: Blob; mediaType: string } | { data: string; mediaType: string }): Promise<string | undefined> {
    return new Promise((resolve) => {
        const id = ++sequence;
        clearTimeout(idle);
        const late = setTimeout(() => pending.get(id)?.(undefined), ANSWER_MS);
        const done = (url: string | undefined) => {
            clearTimeout(late);
            pending.delete(id);
            resolve(url);
            rest();
        };
        try {
            worker ??= start();
            pending.set(id, done);
            worker.postMessage({ id, ...image } satisfies ThumbRequest);
        } catch {
            done(undefined);
        }
    });
}
