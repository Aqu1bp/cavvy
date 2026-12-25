// The agent's page, watched over the conversation (the Electron desktop app). The page is the real one, at the agent's
// size, drawn scaled into the box (BrowserHostLayer); it's for watching: a click on it, or Expand, opens the Browser
// pane, where it's theirs to use. When it shows: FloatingScreens.tsx. It fades out with its card, shrinking toward its corner.

import { createEffect, on, onCleanup, onMount, Show } from "solid-js";
import { PanelRight, X } from "lucide-solid";
import { FLOAT_DEFAULT, FLOAT_MIN, PAGE_MOST, PAGE_RATIO } from "../lib/browser-float";
import { followBox } from "../lib/follow-box";
import { showBrowser } from "../state/browser";
import { setShownBrowser, unshowBrowser } from "../state/browser-host";
import { FloatFrame, floatOriginIn, savedSize, type FloatLife } from "./FloatFrame";

/** In case its leaving animation never ends (it ends at once with no motion). */
export const LEAVE_MOST_MS = 800;
const [width, saveWidth] = savedSize("cavvy.browserFloatWidth", FLOAT_DEFAULT);

export function FloatingBrowser(p: { title: string; host?: string; live: boolean; targetId: string; life: FloatLife }) {
    let float!: HTMLDivElement;
    let page!: HTMLDivElement;
    let placed = "";
    let entered = false;
    // Not rounded: the page has to sit exactly in its frame. Not while it goes: the page goes as it was, with the card.
    const place = () => {
        if (p.life.leaving) return;
        const r = page.getBoundingClientRect();
        const box = { x: r.left, y: r.top, width: r.width, height: r.height };
        const key = `${p.targetId} ${box.x} ${box.y} ${box.width} ${box.height}`;
        if (key !== placed && box.width > 0 && box.height > 0) {
            placed = key;
            setShownBrowser({ targetId: p.targetId, box, by: "float", fit: true, motion: entered ? undefined : "enter" });
            entered = true;
        }
    };
    createEffect(
        on(() => p.life.leaving, (leaving) => {
            if (!leaving) {
                // Back before it was gone: in place again, fading in with its card.
                placed = "";
                entered = false;
                place();
                return;
            }
            const to = floatOriginIn(float.getBoundingClientRect());
            const r = page.getBoundingClientRect();
            setShownBrowser((s) => (s?.by === "float" ? { ...s, motion: "leave", origin: { x: to.x - r.left, y: to.y - r.top } } : s));
            const most = setTimeout(p.life.onLeft, LEAVE_MOST_MS);
            onCleanup(() => clearTimeout(most));
        }, { defer: true }),
    );
    onMount(() => {
        // The page box moves with the conversation's layout (panels opening, the window resizing).
        const follow = followBox(page, place);
        onCleanup(() => {
            follow.stop();
            unshowBrowser("float");
        });
    });

    return (
        <FloatFrame life={p.life} ref={(el) => (float = el)} name="the agent's browser" picture={() => page} ratio={PAGE_RATIO} most={PAGE_MOST} min={FLOAT_MIN} width={width()} onWidth={saveWidth} onMoved={place}>
            <div class="br-float-card" role="region" aria-label="The agent's browser">
                <div class="br-float-head">
                    <span class={`br-live ${p.live ? "on" : ""}`} role="img" aria-label={p.live ? "The agent is using this page" : undefined} title={p.live ? "The agent is using this page" : undefined} />
                    <span class="br-float-title" title={p.title}>{p.title}</span>
                    <Show when={p.host}>{(host) => <span class="br-float-host">{host()}</span>}</Show>
                    <button class="icon-btn icon-btn-sm" aria-label="Open in the side panel" title="Open in the side panel" onClick={showBrowser}>
                        <PanelRight size={14} />
                    </button>
                    <button class="icon-btn icon-btn-sm" aria-label="Close" title="Close until the agent's next turn" onClick={() => p.life.onHide()}>
                        <X size={14} />
                    </button>
                </div>
                <div ref={page} class="br-float-page" title="Open in the side panel" onClick={showBrowser} />
            </div>
        </FloatFrame>
    );
}
