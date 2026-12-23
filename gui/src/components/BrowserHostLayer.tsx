// The Electron desktop app's browser tabs, as <webview>s: real Chromium pages, which the agent drives through the app
// (desktop-electron/src/browser-host.ts) and the person uses directly. A webview lives as long as its tab and is never
// moved in the page (moving one reloads it), so they all sit in this layer: the one a Browser pane shows over the
// pane's page box, under the window's menus and dialogs (or the one the floating view shows, scaled into its box); the
// rest clipped to a pixel in the corner, behind everything, at the size the agent works at. Inside the window, so they go on rendering: Electron stops a page that's entirely
// outside it, and the agent's clicks and screenshots then fail.

import { createEffect, createSignal, For, onCleanup, onMount } from "solid-js";
import { electron } from "../lib/platform";
import { keepFocus } from "../lib/page-focus";
import { painted } from "../lib/page-painted";
import { hostedTabs, hostedTargets, setHostedTabs, setHostedTargets, shownBrowser, type HostedTab } from "../state/browser-host";

/** The size of a tab no pane shows (or the floating view shows, scaled): the agent's, as a headless browser's would be. */
export const AGENT_SIZE = { width: 1280, height: 800 };

/** The sizes tabs no pane shows are streamed at instead, to a phone. */
const [streamed, setStreamed] = createSignal<Record<string, typeof AGENT_SIZE | undefined>>({});
/** Chromium draws a webview no larger than this much of the window: asked for more, its picture is cut short. */
const DRAWN = 1.3;

export function BrowserHostLayer() {
    onMount(() => {
        const off = electron!.onBrowser((e) => {
            if (e.type === "create") setHostedTabs((tabs) => [...tabs, { key: e.key, partition: e.partition }]);
            else if (e.type === "ready") setHostedTargets((ids) => ({ ...ids, [e.key]: e.targetId }));
            else if (e.type === "size") hostedTabs().some((t) => t.key === e.key) && setStreamed((s) => ({ ...s, [e.key]: e.size && { ...e.size } }));
            else if (e.type === "sleep") {
                // Asleep (the app froze it: nobody sees it or has used it a while): hidden, so Chromium stops drawing it.
                const view = document.querySelector<HTMLElement>(`webview[data-key="${e.key}"]`);
                if (view) view.style.visibility = e.asleep ? "hidden" : "";
            } else if (e.type === "canvas") {
                // Behind the page, its own canvas's colour (desktop-electron/src/browser-host.ts): where it hasn't drawn yet,
                // as its pane widens, there's no line of another colour.
                const view = document.querySelector<HTMLElement>(`webview[data-key="${e.key}"]`);
                if (view?.parentElement) view.parentElement.style.backgroundColor = e.color;
            } else if (e.type === "destroy") {
                setHostedTabs((tabs) => tabs.filter((t) => t.key !== e.key));
                setHostedTargets(({ [e.key]: _, ...ids }) => ids);
                setStreamed(({ [e.key]: _, ...s }) => s);
            }
        });
        onCleanup(off);
        // What it can draw of a streamed page goes by the window's size.
        const again = () => setStreamed((s) => (Object.values(s).some(Boolean) ? { ...s } : s));
        addEventListener("resize", again);
        onCleanup(() => removeEventListener("resize", again));
        // The agent's clicks in a page don't take the keyboard from where the person is typing (lib/page-focus.ts).
        onCleanup(keepFocus(electron!));
    });
    // Which tabs are on screen, for the app: it freezes tabs nobody sees and nobody has used for a while.
    createEffect(() => {
        const s = shownBrowser();
        const ids = hostedTargets();
        electron!.browserShown(s ? hostedTabs().filter((t) => ids[t.key] === s.targetId).map((t) => t.key) : []);
    });
    return (
        <div class="br-host" aria-hidden="true">
            <For each={hostedTabs()}>{(t) => <HostedWebview tab={t} />}</For>
        </div>
    );
}

function HostedWebview(p: { tab: HostedTab }) {
    let wrap!: HTMLDivElement;
    let reported = "";
    let heard: typeof AGENT_SIZE | undefined;
    /** How the pane last showed it: "" (it didn't), "fill", or "fit" and the size it was given. */
    let placedAs = "";
    /** Each time the page is kept out of sight for a new size: only the latest shows it again. */
    let holding = 0;
    onMount(() => {
        // Made by hand, so the partition is set before it loads anything (it can't change after).
        const view = document.createElement("webview");
        view.setAttribute("partition", p.tab.partition);
        // Its page may ask for popups; the app says what becomes of each (desktop-electron/src/browser-host.ts).
        view.setAttribute("allowpopups", "");
        view.setAttribute("src", `about:blank#${p.tab.key}`);
        view.className = "br-host-view";
        view.dataset.key = p.tab.key;
        wrap.appendChild(view);
        createEffect(() => {
            const s = shownBrowser();
            const targetId = hostedTargets()[p.tab.key];
            const shown = s && targetId && s.targetId === targetId ? s : undefined;
            const box = shown?.box;
            const away = streamed()[p.tab.key];
            // In the pane the page is the box's size (or the one it's keeping for now: lib/page-size.ts), drawn in
            // as much of the box as shows, or a device's picked in the pane's menu, scaled to fit (`fit`); watched in
            // the floating view (scaled), or not shown, it's the agent's.
            const size = box ? (shown.page ?? (shown.fit ? AGENT_SIZE : { width: box.width, height: box.height })) : away ? { width: Math.min(away.width, Math.floor(innerWidth * DRAWN)), height: Math.min(away.height, Math.floor(innerHeight * DRAWN)) } : AGENT_SIZE;
            const scale = box && shown.fit ? Math.min(box.width / size.width, box.height / size.height) : 1;
            wrap.classList.toggle("shown", box !== undefined);
            // Watched in the floating view (the pane's device size is scaled too, and used: it isn't this).
            wrap.classList.toggle("fit", shown?.fit === true && shown.by === "float");
            wrap.classList.toggle("entering", shown?.motion === "enter");
            wrap.classList.toggle("leaving", shown?.motion === "leave");
            wrap.style.transformOrigin = shown?.origin ? `${shown.origin.x}px ${shown.origin.y}px` : "";
            const frame = shown?.frame ?? box;
            // The pane's page, rounded where it lies in a rounded corner (the floating view's is its own: browser.css).
            wrap.style.borderRadius = shown?.corners ?? "";
            Object.assign(wrap.style, box && frame ? { left: `${box.x}px`, top: `${box.y}px`, width: `${frame.width}px`, height: `${frame.height}px` } : { left: "0px", top: "0px", width: "1px", height: "1px" });
            Object.assign(view.style, { width: `${size.width}px`, height: `${size.height}px`, transform: scale === 1 ? "" : `scale(${scale})` });
            const key = `${size.width}x${size.height}`;
            // A size picked in the pane's menu (or back to filling it): the page draws at it a moment after it's given
            // it, and until then the window shows its old picture stretched or cut to the new box. It's kept out of
            // sight (its canvas colour shows: BrowserHostLayer's parent) until it has drawn at the new size.
            const as = shown?.by === "pane" ? (shown.fit ? `fit ${key}` : "fill") : "";
            if (as && placedAs && as !== placedAs && key !== reported) {
                const mine = ++holding;
                view.style.opacity = "0";
                void painted(p.tab.key, size).then(() => requestAnimationFrame(() => mine === holding && (view.style.opacity = "")));
            } else if (!as && view.style.opacity) {
                holding++;
                view.style.opacity = "";
            }
            placedAs = as;
            // One asked for is said to be so even when nothing changed: the app waits for it.
            if (key !== reported || away !== heard) {
                reported = key;
                heard = away;
                electron!.browserSized(p.tab.key, { ...size, scale: window.devicePixelRatio || 1 });
            }
        });
    });
    return <div ref={wrap} class="br-host-tab" />;
}
