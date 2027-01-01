// What the agent uses, watched over the conversation: while it works in a page or on the simulator and that pane isn't
// open, a small live view floats at the conversation's top right, so the person sees what it does without opening
// anything. One at a time: of the two, the one the agent used last (lib/browser-float.ts floatFront).
//
// It goes a moment after the agent's turn ends, unless the pointer is on it (then a moment after it leaves), or the
// person has used it (pressed in it, resized it): then it stays, past the turn, until they close it or open it in the
// side panel. It fades in, and fades out shrinking toward its corner.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { awayMachine, type SessionHandle } from "../state/app";
import { br, browserPaneShown, browserState, loadBrowserState } from "../state/browser";
import { loadSimulatorState, simulatorPaneShown, simulatorState } from "../state/simulator";
import { settingsTab, shellLayout } from "../state/ui";
import { latestScreen, workTurns } from "../lib/agent-screen";
import { addressOf, currentTab, tabLabel } from "../lib/browser";
import { floatFront, floatHost, floatShown } from "../lib/browser-float";
import { coversConversation } from "../lib/layout";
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

/** Views closed, by session: the last turn each was closed in. It stays closed until the agent's next (a message steered in isn't one). */
const [closed, setClosed] = createSignal<ReadonlyMap<string, string>>(new Map());

export function FloatingScreens(p: { handle: SessionHandle }) {
    const id = () => p.handle.id;
    const turns = () => p.handle.view.turns;
    // Not the session's own: that's also busy compacting, with no turn.
    const busy = createMemo(() => turns().at(-1)?.status === "running");
    const lastTurn = () => turns().at(-1)?.id ?? "";
    const tab = () => currentTab(browserState(id()));
    const device = () => simulatorState(id());
    const latest = createMemo(() => latestScreen(turns(), device()?.agentAt, browserState(id())?.agentAt));
    // Where the screen it uses stands is asked for as it's first used: with the side panel closed, nothing else does.
    // Another machine's session: what this computer lends it is loaded first (lib/lent.ts).
    createEffect(
        on([latest, id, () => p.handle.ready()], ([kind, id, ready]) => {
            if (!kind || !ready) return;
            const load = kind === "browser" ? loadBrowserState : loadSimulatorState;
            void (awayMachine(id) === undefined ? Promise.resolve() : import("../lib/lent")).then(() => load(id)).catch(() => undefined);
        }),
    );
    /** Out of sight: Settings, or a panel in full screen, is over the conversation. */
    const covered = () => Boolean(settingsTab()) || coversConversation(shellLayout());

    /** One of the two: whether it would show, and how it comes and goes. */
    const view = (kind: Kind, o: { there: () => boolean; paneShown: () => boolean }) => {
        const key = () => `${kind} ${id()}`;
        const [lingering, setLingering] = createSignal(false);
        const [hovered, setHovered] = createSignal(false);
        let linger: ReturnType<typeof setTimeout> | undefined;
        const lingerFor = (ms: number) => {
            clearTimeout(linger);
            setLingering(true);
            linger = setTimeout(() => setLingering(false), ms);
        };
        createEffect(
            on([busy, lastTurn], ([now, turn], before) => {
                if (now === before?.[0]) return;
                clearTimeout(linger);
                if (now) setLingering(false);
                // Not between a message shown as sent and its own turn, when the last is an earlier one for a moment.
                else if (turn === before?.[1]) lingerFor(LINGER_MS);
            }),
        );
        onCleanup(() => clearTimeout(linger));
        // In the side panel it's theirs to use there: closing the panel doesn't bring it back floating.
        createEffect(on(o.paneShown, (shown) => shown && keep(key(), false), { defer: true }));
        const wants = createMemo(() =>
            floatShown({
                there: o.there(),
                closed: workTurns(turns()).some((t) => t.id === closed().get(key())),
                elsewhere: o.paneShown() || covered(),
                kept: kept().has(key()),
                busy: busy(),
                lingering: lingering(),
                hovered: hovered(),
                // Under the pointer it stays, though the agent goes on with the other.
                usedThisTurn: latest() === kind || hovered(),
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
            onHide: () => batch(() => (keep(key(), false), setClosed((c) => new Map(c).set(key(), lastTurn())))),
        };
        const follow = (shows: () => boolean) =>
            createEffect(
                on(shows, (v) => {
                    if (v) return batch(() => (setLeaving(false), setDrawn(true)));
                    if (!drawn()) return;
                    if (front() || o.paneShown() || covered() || !o.there()) gone();
                    else setLeaving(true);
                }),
            );
        return { wants, hovered, drawn, life, follow };
    };

    const page = view("browser", {
        there: () => {
            const t = tab();
            return Boolean(electron && br.native(id()) && t?.targetId && t.owner === "agent" && !t.failed && addressOf(t.url));
        },
        paneShown: () => browserPaneShown(id()),
    });
    const phone = view("simulator", {
        there: () => device()?.status === "ready" && Boolean(device()!.device),
        paneShown: () => simulatorPaneShown(id()),
    });
    const front: () => Kind | undefined = createMemo(() => floatFront({ browser: page.wants(), simulator: phone.wants(), hovered: page.hovered() ? "browser" : phone.hovered() ? "simulator" : undefined, latest: latest() }));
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
