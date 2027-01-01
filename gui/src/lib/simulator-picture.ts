// A simulator's pictures drawn on a canvas, for its pane (SimulatorPane.tsx) and the live view over the conversation
// (FloatingSimulator.tsx): each is acknowledged as it comes, and only the latest waits while one decodes.

import type { SimulatorImageFrame } from "@shared/browser-wire";
import type { SimStream } from "../state/simulator";
import type { Size } from "./simulator";

/**
 * `on`: whether pictures are wanted now. `sized`: the screen's size in device pixels, before the first picture of that
 * size is drawn. `drew`: a picture was drawn.
 */
export function simulatorPicture(o: { stream: SimStream; id: () => string; canvas: () => HTMLCanvasElement | undefined; on: () => boolean; sized: (size: Size) => void; drew: () => void }) {
    let closed = false;
    /** What was asked for before a clear() isn't drawn after it. */
    let generation = 0;
    let size: Size | undefined;
    let decoding = false;
    let waiting: { picture: SimulatorImageFrame; epoch: number } | undefined;

    // The canvas takes each picture as it is, without copying it.
    const show = (picture: ImageBitmap | null) => {
        const ctx = o.canvas()?.getContext("bitmaprenderer");
        if (ctx) ctx.transferFromImageBitmap(picture);
        else picture?.close();
    };
    const wanted = (epoch: number) => !closed && epoch === generation && o.on();
    const paint = async (f: SimulatorImageFrame, epoch: number) => {
        decoding = true;
        try {
            if (wanted(epoch)) {
                const next = await createImageBitmap(new Blob([f.data]));
                if (!wanted(epoch)) return next.close();
                if (size?.width !== f.width || size.height !== f.height) o.sized((size = { width: f.width, height: f.height }));
                show(next);
                o.drew();
            }
        } catch {
            // An undecodable picture doesn't stall the next.
        } finally {
            decoding = false;
            const next = waiting;
            waiting = undefined;
            if (next && !closed) void paint(next.picture, next.epoch);
        }
    };
    const unframe = o.stream.onSimulatorFrame((f) => {
        o.stream.notify("simulator.ack", { id: f.sessionId, frameId: f.frameId });
        if (closed || f.sessionId !== o.id()) return;
        if (decoding) waiting = { picture: f, epoch: generation };
        else void paint(f, generation);
    });
    return {
        /** What was drawn belongs to another device, or to none. */
        clear() {
            generation++;
            size = undefined;
            show(null);
        },
        close() {
            closed = true;
            waiting = undefined;
            unframe();
        },
    };
}
