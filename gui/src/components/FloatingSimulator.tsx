// The simulator the agent uses, watched over the conversation: the device itself, in its bezel, with its buttons beside
// it while the pointer is on it. It's for watching: a click opens the Simulator pane, where it's theirs to use. When it
// shows: FloatingScreens.tsx. Its pictures come as the pane's do, at the size it's drawn, only while it's on screen.

import { createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { PanelRight, X } from "lucide-solid";
import type { SimulatorDevice } from "@shared/protocol";
import { DEVICE_DEFAULT, DEVICE_MIN, deviceLong, deviceWidth } from "../lib/browser-float";
import type { Size } from "../lib/simulator";
import { simulatorPicture } from "../lib/simulator-picture";
import { app } from "../state/app";
import { showSimulator, sim } from "../state/simulator";
import { FloatFrame, savedSize, type FloatLife } from "./FloatFrame";
import { LEAVE_MOST_MS } from "./FloatingBrowser";
import "../styles/simulator-float.css";

const [long, saveLong] = savedSize("cavvy.simulatorFloatSize", DEVICE_DEFAULT);

/** `screen`: its size in device pixels, as last told; a picture says it anew. */
export function FloatingSimulator(p: { id: string; device: SimulatorDevice; screen?: Size & { scale: number }; life: FloatLife }) {
    let canvas!: HTMLCanvasElement;
    const id = () => p.id;
    const stream = sim.stream(id);
    const [connected, setConnected] = createSignal(stream.state === "open");
    const [awake, setAwake] = createSignal(document.visibilityState === "visible");
    const [size, setSize] = createSignal<Size>();
    /** It comes in with its first picture, and isn't there while none can come: never an empty device, or an old picture. */
    const [drawn, setDrawn] = createSignal(false);
    const ratio = () => {
        const s = size() ?? p.screen;
        return s?.width ? s.height / s.width : 2622 / 1206;
    };
    const watching = () => awake() && connected() && app.conn === "open";
    const picture = simulatorPicture({ stream, id, canvas: () => canvas, on: watching, sized: setSize, drew: () => setDrawn(true) });

    onMount(() => {
        const unstate = stream.onState((s) => setConnected(s === "open"));
        void stream.connect();
        const seen = () => setAwake(document.visibilityState === "visible");
        document.addEventListener("visibilitychange", seen);
        onCleanup(() => {
            unstate();
            document.removeEventListener("visibilitychange", seen);
        });
    });
    onCleanup(() => {
        picture.close();
        void stream.call("simulator.unwatch", { id: id() }).catch(() => undefined);
        stream.close();
    });
    createEffect(
        on([watching, () => p.device.udid, long], ([watch, udid], before) => {
            if (before && before[1] !== udid) {
                picture.clear();
                setSize(undefined);
                setDrawn(false);
            }
            if (watch) return void stream.call("simulator.watch", { id: id(), side: Math.ceil(long() * (window.devicePixelRatio || 1)) }).catch(() => undefined);
            // Out of sight it keeps what it shows; with no connection, that would be old.
            if (awake()) setDrawn(false);
            if (connected()) void stream.call("simulator.unwatch", { id: id() }).catch(() => undefined);
        }),
    );
    createEffect(() => {
        if (!p.life.leaving) return;
        const most = setTimeout(p.life.onLeft, LEAVE_MOST_MS);
        onCleanup(() => clearTimeout(most));
    });

    const open = () => showSimulator();
    return (
        <FloatFrame
            life={p.life}
            class={drawn() ? "sim-float" : "sim-float waiting"}
            name="the simulator"
            picture={() => canvas}
            ratio={ratio()}
            // Not blown up: a point there is a CSS pixel here, as in the pane.
            most={(size() ?? p.screen)?.width ? (size() ?? p.screen)!.width / (p.screen?.scale ?? 3) : 402}
            min={deviceWidth(DEVICE_MIN, ratio())}
            width={deviceWidth(long(), ratio())}
            onWidth={(w) => saveLong(w === undefined ? undefined : Math.round(deviceLong(w, ratio())))}
        >
            <div class="sim-float-tools">
                <button class="icon-btn icon-btn-sm" aria-label="Close" title="Close until the agent's next turn" onClick={() => p.life.onHide()}>
                    <X size={14} />
                </button>
                <button class="icon-btn icon-btn-sm" aria-label="Open in the side panel" title="Open in the side panel" onClick={open}>
                    <PanelRight size={14} />
                </button>
            </div>
            <div class="sim-float-device" role="region" aria-label={`${p.device.name}, used by the agent`} title={p.device.name} style={{ "--short": String(Math.min(ratio(), 1)), "--round": p.device.kind === "ipad" ? "0.03" : "0.12" }} onClick={open}>
                <canvas ref={canvas} style={{ "aspect-ratio": String(1 / ratio()) }} />
            </div>
        </FloatFrame>
    );
}
