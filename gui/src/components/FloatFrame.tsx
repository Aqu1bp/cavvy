// The frame of a live view floating over the conversation (FloatingBrowser, FloatingSimulator), at its top right: how
// it comes and goes, and its free edges (left, bottom, and the corner between), which resize it keeping its picture's shape.

import { createEffect, createSignal, on, onCleanup, onMount, type JSX } from "solid-js";
import { clampFloat, dragWidth, floatMax, keyWidth, type FloatEdge, type FloatRoom } from "../lib/browser-float";
import { frameDrag } from "../lib/drag";
import { dockHeight } from "../state/ui";

/** What a view needs to know of its coming and going (FloatingScreens.tsx). */
export interface FloatLife {
    leaving: boolean;
    onLeft: () => void;
    onHover: (on: boolean) => void;
    onKeep: () => void;
    onHide: () => void;
}

export function FloatFrame(p: {
    life: FloatLife;
    ref?: (el: HTMLDivElement) => void;
    class?: string;
    /** Named for its resize handle: "Resize the agent's browser". */
    name: string;
    /** The picture in it: what's around it is the frame's. */
    picture: () => HTMLElement;
    /** The picture's height for its width, and the widest it's drawn. */
    ratio: number;
    most: number;
    min: number;
    /** The width it was given, and a new one (none: the usual one again). */
    width: number;
    onWidth: (w: number | undefined) => void;
    /** It was drawn at another width, during a drag. */
    onDrag?: () => void;
    children: JSX.Element;
}) {
    let float!: HTMLDivElement;
    const [room, setRoom] = createSignal<FloatRoom>();
    /** The width while an edge is dragged; saved on release. */
    const [dragged, setDragged] = createSignal<number>();
    const max = () => (room() ? floatMax(room()!, p.ratio, p.most) : Infinity);
    const clamp = (w: number) => clampFloat(w, max(), p.min);
    const width = () => clamp(dragged() ?? p.width);
    // Its room: the stage less the margin at its right (on both sides), from its top down to the composer's dock less that margin.
    const measure = () => {
        const stage = float.offsetParent as HTMLElement | null;
        if (!stage) return;
        const margin = parseFloat(getComputedStyle(float).right) || 0;
        const picture = p.picture();
        setRoom({
            w: stage.clientWidth - 2 * margin,
            h: stage.clientHeight - float.offsetTop - dockHeight() - margin,
            chromeW: float.offsetWidth - picture.offsetWidth,
            chromeH: float.offsetHeight - picture.offsetHeight,
        });
    };
    onMount(() => {
        const stage = new ResizeObserver(measure);
        if (float.offsetParent) stage.observe(float.offsetParent);
        onCleanup(() => stage.disconnect());
    });
    createEffect(on(dockHeight, measure, { defer: true }));

    /** Ends the drag under way, if any: on release, and when the view goes away in the middle of one. */
    let stop: (() => void) | undefined;
    onCleanup(() => stop?.());
    const start = (edge: FloatEdge) => (e: PointerEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        stop?.();
        measure();
        const target = e.currentTarget as HTMLElement;
        target.setPointerCapture(e.pointerId);
        const [x, y, from] = [e.clientX, e.clientY, width()];
        document.body.classList.add("resizing");
        document.body.style.setProperty("--drag-cursor", getComputedStyle(target).cursor);
        float.classList.add("resizing");
        // Drawn once a frame, the page moved with it in the same frame; saved on release.
        const drag = frameDrag({
            show: (w) => (setDragged(w), p.onDrag?.()),
            commit: (w) => {
                if (w !== undefined) p.onWidth(w);
                setDragged(undefined);
            },
        });
        const move = (ev: PointerEvent) => drag.move(clamp(dragWidth(from, edge, ev.clientX - x, ev.clientY - y, p.ratio)));
        const end = () => {
            stop = undefined;
            drag.end();
            document.body.classList.remove("resizing");
            document.body.style.removeProperty("--drag-cursor");
            float.classList.remove("resizing");
            target.removeEventListener("pointermove", move);
            target.removeEventListener("lostpointercapture", end);
        };
        stop = end;
        target.addEventListener("pointermove", move);
        target.addEventListener("lostpointercapture", end);
    };
    const usual = () => p.onWidth(undefined);

    return (
        <div
            ref={(el) => (float = el, p.ref?.(el))}
            class={`br-float ${p.class ?? ""} ${p.life.leaving ? "leaving" : ""}`}
            style={room() ? { width: `${width()}px` } : undefined}
            // Pressed anywhere in it (its bar, an edge, the picture): it's been used, and stays.
            onPointerDown={() => p.life.onKeep()}
            onPointerEnter={() => p.life.onHover(true)}
            onPointerLeave={() => p.life.onHover(false)}
            onAnimationEnd={(e) => e.target === float && p.life.leaving && p.life.onLeft()}
        >
            {p.children}
            {/* The free edges, and the corner between with its handle (which the keyboard can use too). */}
            <div class="br-float-edge left" aria-hidden="true" onPointerDown={start("left")} onDblClick={usual} />
            <div class="br-float-edge bottom" aria-hidden="true" onPointerDown={start("bottom")} onDblClick={usual} />
            <div
                class="br-float-grip"
                role="separator"
                aria-label={`Resize ${p.name}`}
                aria-valuenow={width()}
                tabIndex={0}
                title="Drag to resize · double-click for the usual size"
                onPointerDown={start("corner")}
                onDblClick={usual}
                onKeyDown={(e) => {
                    const w = keyWidth(width(), e.key, p.min < 200 ? 20 : 40);
                    if (w === undefined) return;
                    e.preventDefault();
                    p.life.onKeep();
                    p.onWidth(clamp(w));
                }}
            >
                {/* Around the card's corner, a little outside it (the corner's center is at 17,7 here). */}
                <svg class="br-float-arc" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3.5 3V7A13.5 13.5 0 0 0 17 20.5H21" />
                </svg>
            </div>
        </div>
    );
}

/** A size kept across sessions and restarts, under `key`. */
export function savedSize(key: string, usual: number): [() => number, (n: number | undefined) => void] {
    const [size, setSize] = createSignal(Number(globalThis.localStorage?.getItem(key)) || usual);
    return [size, (n) => {
        setSize(n ?? usual);
        try {
            if (n === undefined) localStorage.removeItem(key);
            else localStorage.setItem(key, String(n));
        } catch { /* private mode */ }
    }];
}
