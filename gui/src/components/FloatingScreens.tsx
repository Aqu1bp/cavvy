// What the agent uses, watched over the conversation: while it works in a page or on the simulator and that pane isn't
// open, a small live view floats at the conversation's top right, so the person sees what it does without opening
// anything. One at a time: of the two, the one the agent used last (lib/browser-float.ts floatFront).
//
// It goes a moment after the agent's turn ends, unless the pointer is on it (then a moment after it leaves), or the
// person has used it (pressed in it, resized it): then it stays, past the turn, until they close it or open it in the
// side panel. It fades in, and fades out shrinking toward its corner.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import type { SessionHandle } from "../state/app";
import { br, browserActivityAt, browserPaneShown, browserState } from "../state/browser";
import { simulatorPaneShown, simulatorState } from "../state/simulator";
import { settingsTab } from "../state/ui";
import { latestScreen } from "../lib/agent-screen";
import { addressOf, currentTab, tabLabel } from "../lib/browser";
import { floatFront, floatHost, floatShown } from "../lib/browser-float";
import { electron } from "../lib/platform";
import type { FloatLife } from "./FloatFrame";
import { FloatingBrowser } from "./FloatingBrowser";
import { FloatingSimulator } from "./FloatingSimulator";

/** It stays this long after the agent's turn ends, so its last picture can be seen. */
const LINGER_MS = 4000;
/** And this long after the pointer leaves it, once the turn is over. */
const AFTER_HOVER_MS = 2000;

type Kind = "browser" | "simulator";
/** Views the person has used, by session: each stays after the agent's turn, until they close it. */
const [kept, setKept] = createSignal<ReadonlySet<string>>(new Set());
function keep(key: string, on: boolean) {
    setKept((s) => {
        if (s.has(key) === on) return s;
        const next = new Set(s);
        if (on) next.add(key);
        else next.delete(key);
        return next;
    });
}

export function FloatingScreens(p: { handle: SessionHandle }) {
    const id = () => p.handle.id;
    const busy = () => Boolean(p.handle.view.state.busy);
    const tab = () => currentTab(browserState(id()));
    const device = () => simulatorState(id());
    const [turnStart, setTurnStart] = createSignal(0);
    const latest = createMemo(() => latestScreen(p.handle.view.turns.at(-1), device()?.agentAt));

    /** One of the two: whether it would show, and how it comes and goes. */
    const view = (kind: Kind, o: { there: () => boolean; paneShown: () => boolean; used: () => boolean }) => {
        const key = () => `${kind} ${id()}`;
        const [lingering, setLingering] = createSignal(false);
        const [dismissed, setDismissed] = createSignal(false);
        const [hovered, setHovered] = createSignal(false);
        let linger: ReturnType<typeof setTimeout> | undefined;
        const lingerFor = (ms: number) => {
            clearTimeout(linger);
            setLingering(true);
            linger = setTimeout(() => setLingering(false), ms);
        };
        createEffect(
            on(busy, (now, before) => {
                clearTimeout(linger);
                if (now && !before) {
                    setDismissed(false);
                    setLingering(false);
                } else if (!now && before) lingerFor(LINGER_MS);
            }),
        );
        onCleanup(() => clearTimeout(linger));
        // In the side panel it's theirs to use there: closing the panel doesn't bring it back floating.
        createEffect(on(o.paneShown, (shown) => shown && keep(key(), false), { defer: true }));
        const wants = createMemo(() =>
            floatShown({
                there: o.there(),
                closed: dismissed(),
                // Where it goes instead (the side panel, or Settings over the conversation).
                elsewhere: o.paneShown() || Boolean(settingsTab()),
                kept: kept().has(key()),
                busy: busy(),
                lingering: lingering(),
                hovered: hovered(),
                usedThisTurn: o.used(),
            }),
        );
        // Drawn while it shows, and while it fades away after. In the side panel, or with the other in its place, it goes at once.
        const [drawn, setDrawn] = createSignal(false);
        const [leaving, setLeaving] = createSignal(false);
        const gone = () => batch(() => {
            setLeaving(false);
            setDrawn(false);
            setHovered(false);
        });
        const life: FloatLife = {
            get leaving() {
                return leaving();
            },
            onLeft: () => leaving() && gone(),
            onHover: (on) => {
                setHovered(on);
                if (!on && !busy()) lingerFor(AFTER_HOVER_MS);
            },
            onKeep: () => keep(key(), true),
            onHide: () => batch(() => (keep(key(), false), setDismissed(true))),
        };
        const follow = (shows: () => boolean) =>
            createEffect(
                on(shows, (v) => {
                    if (v) return batch(() => (setLeaving(false), setDrawn(true)));
                    if (!drawn()) return;
                    if (wants() || o.paneShown() || settingsTab() || !o.there()) gone();
                    else setLeaving(true);
                }),
            );
        return { wants, hovered, drawn, life, follow };
    };
    createEffect(on(busy, (now, before) => now && !before && setTurnStart(Date.now())));

    const page = view("browser", {
        there: () => {
            const t = tab();
            return Boolean(electron && br.native(id()) && t?.targetId && t.owner === "agent" && !t.failed && addressOf(t.url));
        },
        paneShown: () => browserPaneShown(id()),
        used: () => browserActivityAt(id()) >= turnStart(),
    });
    const phone = view("simulator", {
        there: () => device()?.status === "ready" && Boolean(device()!.device),
        paneShown: () => simulatorPaneShown(id()),
        used: () => latest() === "simulator",
    });
    const front = createMemo(() => floatFront({ browser: page.wants(), simulator: phone.wants(), hovered: page.hovered() ? "browser" : phone.hovered() ? "simulator" : undefined, latest: latest() }));
    page.follow(() => front() === "browser");
    phone.follow(() => front() === "simulator");

    return (
        <>
            <Show when={page.drawn() && tab()?.targetId}>
                <FloatingBrowser title={tabLabel(tab()!)} host={floatHost(tab()!.url, tabLabel(tab()!))} live={busy()} targetId={tab()!.targetId!} life={page.life} />
            </Show>
            <Show when={phone.drawn() && device()?.device}>
                <FloatingSimulator id={id()} device={device()!.device!} screen={device()!.screen} life={phone.life} />
            </Show>
        </>
    );
}
