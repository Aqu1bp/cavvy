// Images a conversation shows, asked of the machine as the desktop asks
// (gui/src/state/images.ts): those you sent with a message, by where it is in
// the session (session.promptImages), those a call's result brought, by their
// key (session.toolImage), and the files a reply links to (fs.image, which
// reads the file and checks it's an image). A few dozen are kept: one can be
// megabytes.

import { router } from "expo-router";
import type { Turn } from "@shared/protocol";
import { imageSize, type Size } from "../../../gui/src/lib/image-view";
import type { Machine } from "../state/machine";
import { Store } from "../state/store";

export interface Pic {
    /** A data: URI, made once. */
    uri: string;
    /** Its size in pixels, from its header, when that says: a reply's image is drawn its own shape from the first frame. */
    size?: Size;
}

const KEEP = 24;
const kept = new Map<string, Promise<Pic[]>>();
/** Those that came, to draw at once when a row is drawn again (no placeholder for a frame). */
const ready = new Map<string, Pic[]>();

/** One fetch per key, the most recent kept; a failed one is asked again next time. */
function cached(key: string, fetch: () => Promise<Pic[]>): Promise<Pic[]> {
    const have = kept.get(key);
    if (have) {
        kept.delete(key);
        kept.set(key, have);
        return have;
    }
    const p = fetch();
    kept.set(key, p);
    p.then(
        (got) => kept.get(key) === p && ready.set(key, got),
        () => kept.get(key) === p && kept.delete(key),
    );
    while (kept.size > KEEP) {
        const old = kept.keys().next().value!;
        kept.delete(old);
        ready.delete(old);
    }
    return p;
}

const uriOf = (i: { mediaType: string; data: string }): Pic => ({ uri: `data:${i.mediaType};base64,${i.data}` });

const promptKey = (machine: Machine, sessionId: string, imagesKey: string) => `${machine.id}\0${sessionId}\0p:${imagesKey}`;
const toolKey = (machine: Machine, sessionId: string, key: string) => `${machine.id}\0${sessionId}\0t:${key}`;
const replyKey = (machine: Machine, sessionId: string, reply: string, path: string) => `${machine.id}\0${sessionId}\0r:${reply}\0${path}`;

/** A message's images, if they're here already. */
export const promptPicsNow = (machine: Machine, sessionId: string, imagesKey: string): Pic[] | undefined => ready.get(promptKey(machine, sessionId, imagesKey));
/** A call's image, if it's here already. */
export const toolPicNow = (machine: Machine, sessionId: string, key: string): Pic | undefined => ready.get(toolKey(machine, sessionId, key))?.[0];

/** A message's images, fetched by where it is and kept by what they are (its imagesKey). */
export function promptPics(machine: Machine, sessionId: string, pos: NonNullable<Turn["pos"]>, imagesKey: string): Promise<Pic[]> {
    return cached(promptKey(machine, sessionId, imagesKey), () => machine.call("session.promptImages", { id: sessionId, seg: pos.seg, index: pos.index }).then((r) => r.images.map(uriOf)));
}

/** An image a call's result brought: what the model looked at. */
export function toolPic(machine: Machine, sessionId: string, key: string): Promise<Pic> {
    return cached(toolKey(machine, sessionId, key), () => machine.call("session.toolImage", { id: sessionId, key }).then((i) => [uriOf(i)])).then((a) => a[0]!);
}

/** A failure that's down to the connection, not the image: asked again once the machine (and the session on it) is back. */
export const transient = (e: unknown) => {
    const code = (e as { code?: string } | undefined)?.code;
    return code === "disconnected" || code === "not_open" || code === "timeout";
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const SEXTET = new Uint8Array(128);
for (let i = 0; i < 64; i++) SEXTET[B64.charCodeAt(i)] = i;

/** The first `bytes` of base64 data, decoded: enough for an image's header without decoding all of it. */
function head(b64: string, bytes: number): Uint8Array {
    const chars = Math.min(b64.length - (b64.length % 4), Math.ceil(bytes / 3) * 4);
    const out = new Uint8Array((chars / 4) * 3);
    for (let i = 0, o = 0; i < chars; i += 4) {
        const n = (SEXTET[b64.charCodeAt(i) & 127]! << 18) | (SEXTET[b64.charCodeAt(i + 1) & 127]! << 12) | (SEXTET[b64.charCodeAt(i + 2) & 127]! << 6) | SEXTET[b64.charCodeAt(i + 3) & 127]!;
        out[o++] = (n >> 16) & 255;
        out[o++] = (n >> 8) & 255;
        out[o++] = n & 255;
    }
    return out;
}

/** A JPEG's size can come after its metadata; the other kinds say it in their first bytes. */
const sized = (i: { mediaType: string; data: string }): Pic => ({ ...uriOf(i), size: imageSize(head(i.data, i.mediaType === "image/jpeg" ? 65_536 : 32)) });

/** A file a reply links to, if it's been read already: null when it can't be shown. */
export function replyPicNow(machine: Machine, sessionId: string, reply: string, path: string): Pic | null | undefined {
    const got = ready.get(replyKey(machine, sessionId, reply, path));
    return got ? (got[0] ?? null) : undefined;
}

/**
 * A file a reply links to, read once per reply (a later reply reads it again: a screenshot may have been taken again
 * under the same name). Null when it can't be shown (no such file, not an image, too large), which is kept; rejects
 * while the machine can't be asked, to be asked again.
 */
export function replyPic(machine: Machine, sessionId: string, reply: string, path: string): Promise<Pic | null> {
    return cached(replyKey(machine, sessionId, reply, path), () =>
        machine.call("fs.image", { sessionId, path }).then(
            (i) => [sized(i)],
            (e) => {
                if (transient(e)) throw e;
                return [];
            },
        ),
    ).then((a) => a[0] ?? null);
}

/** What the viewer shows. */
export const viewing = new Store<{ pics: Pic[]; index: number } | undefined>(undefined);

/** Opens the viewer on these images, at `index`. */
export function viewPics(pics: Pic[], index: number) {
    if (!pics.length) return;
    viewing.set({ pics, index: Math.max(0, Math.min(index, pics.length - 1)) });
    router.push("/image" as never);
}

let opening = false;

/** Opens the viewer on the images a call's result brought, at the one at `index`: those that can be had. None, `otherwise`. */
export function viewToolPics(machine: Machine, sessionId: string, keys: readonly string[], index: number, otherwise?: () => void) {
    if (opening) return;
    opening = true;
    void Promise.all(keys.map((k) => toolPic(machine, sessionId, k).catch(() => null)))
        .then((got) => {
            const shown = got.filter((x): x is Pic => !!x);
            if (!shown.length) return otherwise?.();
            // Those that are gone aren't there to step to: the one tapped is counted among the rest.
            viewPics(shown, got.slice(0, index).filter(Boolean).length);
        })
        .finally(() => {
            opening = false;
        });
}
