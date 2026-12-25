// The frame of a live view floating over the conversation (FloatingBrowser, FloatingSimulator): how it comes and goes,
// where it is (dragged from anywhere in it but a button, within the conversation and clear of the composer), and its
// edges and corners, which resize it keeping its picture's shape.

import { createEffect, createSignal, For, on, onCleanup, onMount, type JSX } from "solid-js";
import { clampFloat, FLOAT_EDGES, FLOAT_PLACE, floatBox, floatMax, floatPlace, gripCorner, keyWidth, resizeBox, type FloatEdge, type FloatPlace, type FloatRoom } from "../lib/browser-float";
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

/** What ends a drag, wherever it happens. */
const ENDS = ["pointerup", "pointercancel", "blur"] as const;
/** A press that travels this far moves it; less is a click. */
const MOVES_AT = 4;
/** One place for them all: the page and the device take turns in it. Kept across sessions and restarts. */
const PLACE_KEY = "cavvy.floatPlace";
const [place, setPlace] = createSignal<FloatPlace>(savedPlace());
function savedPlace(): FloatPlace {
    const [x, y] = (globalThis.localStorage?.getItem(PLACE_KEY) ?? "").split(" ").map(Number);
    return x! >= 0 && x! <= 1 && y! >= 0 && y! <= 1 ? { x: x!, y: y! } : FLOAT_PLACE;
}
function savePlace(to: FloatPlace) {
    setPlace(to);
    try {
        localStorage.setItem(PLACE_KEY, `${to.x} ${to.y}`);
    } catch { /* private mode */ }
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
    /** It was drawn at another size or place. */
    onMoved?: () => void;
    children: JSX.Element;
}) {
    let float!: HTMLDivElement;
    const [room, setRoom] = createSignal<FloatRoom>();
    /** Its width and place during a drag; saved on release. */
    const [dragged, setDragged] = createSignal<{ width: number; place: FloatPlace }>();
    const max = () => (room() ? floatMax(room()!, p.ratio, p.most) : Infinity);
    const clamp = (w: number) => clampFloat(w, max(), p.min);
    const width = () => clamp(dragged()?.width ?? p.width);
    const at = () => dragged()?.place ?? place();
    const box = () => floatBox(at(), width(), room()!, p.ratio);
    // Its room, whose top right the stylesheet puts it at (it's moved from there by `translate`): the stage less the margin at its right (on both sides), from its top down to the composer's dock less that margin.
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
    // Dragged, or its room changed (the composer grew): only its place may have, which no observer tells of.
    createEffect(on(() => room() && box(), () => p.onMoved?.(), { defer: true }));

    /** Ends the drag under way, if any: on release, and when the view goes away in the middle of one. */
    let stop: (() => void) | undefined;
    onCleanup(() => stop?.());
    /** Follows the pointer from `e` until it's let go. `to`: the box for its travel, once it has gone `after` far. */
    const drag = (e: PointerEvent, cursor: string, after: number, to: (dx: number, dy: number) => ReturnType<typeof floatBox>, commit: (d: { width: number; place: FloatPlace }) => void) => {
        stop?.();
        const [x, y] = [e.clientX, e.clientY];
        const was = place();
        const held = e.currentTarget as HTMLElement;
        let going = false;
        // Drawn once a frame, the page moved with it in the same frame; saved on release.
        const frames = frameDrag<{ width: number; place: FloatPlace }>({
            show: setDragged,
            commit: (d) => {
                if (d) commit(d);
                setDragged(undefined);
            },
        });
        const move = (ev: PointerEvent) => {
            if (ev.pointerId !== e.pointerId) return;
            const [dx, dy] = [ev.clientX - x, ev.clientY - y];
            if (!going) {
                if (Math.hypot(dx, dy) < after) return;
                going = true;
                // From here the pointer is its own (the edge's, or the view's): what it's let go over isn't clicked.
                held.setPointerCapture(e.pointerId);
                document.body.classList.add("resizing");
                document.body.style.setProperty("--drag-cursor", cursor);
                // Its handle shows it, unless it's only being moved.
                float.classList.toggle("resizing", held !== float);
            }
            const b = to(dx, dy);
            frames.move({ width: b.width, place: floatPlace(b, room()!, was) });
        };
        const end = (ev?: Event) => {
            if (ev instanceof PointerEvent && ev.pointerId !== e.pointerId) return;
            stop = undefined;
            frames.end();
            document.body.classList.remove("resizing");
            document.body.style.removeProperty("--drag-cursor");
            float.classList.remove("resizing");
            window.removeEventListener("pointermove", move);
            for (const type of ENDS) window.removeEventListener(type, end);
        };
        stop = end;
        window.addEventListener("pointermove", move);
        for (const type of ENDS) window.addEventListener(type, end);
    };
    const resize = (edge: () => FloatEdge) => (e: PointerEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        measure();
        const [from, was, by] = [box(), at(), edge()];
        drag(e, getComputedStyle(e.currentTarget as HTMLElement).cursor, 1, (dx, dy) => resizeBox(from, was, by, dx, dy, room()!, p), (d) => (savePlace(d.place), p.onWidth(d.width)));
    };
    const press = (e: PointerEvent) => {
        // Pressed anywhere in it (its bar, an edge, the picture): it's been used, and stays.
        p.life.onKeep();
        if (e.button !== 0 || (e.target as Element).closest("button, .br-float-edge, .br-float-grip")) return;
        measure();
        const from = box();
        drag(e, "grabbing", MOVES_AT, (dx, dy) => ({ ...from, left: from.left + dx, top: from.top + dy }), (d) => savePlace(d.place));
    };
    const usual = () => p.onWidth(undefined);

    return (
        <div
            ref={(el) => (float = el, p.ref?.(el))}
            class={`br-float ${p.class ?? ""} ${p.life.leaving ? "leaving" : ""}`}
            data-side={place().x > 0.5 ? "right" : "left"}
            style={room() ? { width: `${width()}px`, translate: `${box().left + width() - room()!.w}px ${box().top}px`, "transform-origin": floatOrigin(at()) } : undefined}
            onPointerDown={press}
            onPointerEnter={() => p.life.onHover(true)}
            onPointerLeave={() => p.life.onHover(false)}
            onAnimationEnd={(e) => e.target === float && p.life.leaving && p.life.onLeft()}
        >
            {p.children}
            <For each={FLOAT_EDGES}>{(edge) => <div class={`br-float-edge ${edge}`} aria-hidden="true" onPointerDown={resize(() => edge)} onDblClick={usual} />}</For>
            {/* The corner with its handle, which the keyboard can use too. */}
            <div
                class={`br-float-grip ${gripCorner(place())}`}
                role="separator"
                aria-label={`Resize ${p.name}`}
                aria-valuenow={width()}
                tabIndex={0}
                title="Drag to resize · double-click for the usual size"
                onPointerDown={resize(() => gripCorner(place()))}
                onDblClick={usual}
                onKeyDown={(e) => {
                    const w = keyWidth(width(), e.key, p.min < 200 ? 20 : 40, gripCorner(place()));
                    if (w === undefined) return;
                    e.preventDefault();
                    p.life.onKeep();
                    p.onWidth(clamp(w));
                }}
            >
                {/* Around the card's corner, a little outside it (the corner's center is at 17,7 here, and turned to the others). */}
                <svg class="br-float-arc" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3.5 3V7A13.5 13.5 0 0 0 17 20.5H21" />
                </svg>
            </div>
        </div>
    );
}

/** The point it goes toward, and the page drawn over it with it: the corner, or the edge, it's at. */
export const floatOrigin = (at: FloatPlace = place()) => `${at.x * 100}% ${at.y * 100}%`;
export const floatOriginIn = (r: { left: number; top: number; width: number; height: number }) => ({ x: r.left + place().x * r.width, y: r.top + place().y * r.height });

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
