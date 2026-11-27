// The agent's browser or simulator, watched over the conversation: while the agent uses one in a turn, a small live
// view of it floats at the top right, as the desktop's floating browser does (gui/src/components/FloatingBrowser.tsx),
// until a moment after the turn ends (pip-rule.ts). Pressed, it opens that pane full screen, where it's yours to use;
// dragged, it goes to the nearest corner; pinched, it grows or shrinks; its ✕ puts it away until the next turn.
//
// The page is watched at the agent's own size and drawn scaled: the machine sizes the page to whoever watches it, and a
// view this small would shrink the page the agent is working in. The machine keeps one watch per connection, so a pane
// opened from here takes the watch over: going, this leaves it running for the pane.

import { useEffect, useMemo, useRef, useState } from "react";
import { PixelRatio, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import Animated, { FadeIn, FadeOut, runOnJS, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Turn } from "@shared/protocol";
import { cornerRadius } from "../../../gui/src/lib/simulator";
import type { OpenSession } from "../state/app";
import { readJson, writeJson } from "../state/persist";
import { Store, useStore } from "../state/store";
import { lift } from "../ui/Glass";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { X } from "../ui/icons";
import { agentPane, cornerAt, fitWidth, LINGER_MS, MARGIN, nearestCorner, pipShown, type PaneKind, type Room } from "./pip-rule";
import { frameUri, Picture, sessionReady, usePaneLive, type Frame } from "./stream";

/** The panes on screen, as "<session key>\0<kind>": the floating view steps aside for its own. */
export const panesShown = new Store<ReadonlySet<string>>(new Set());
const paneKey = (sessionKey: string, kind: PaneKind) => `${sessionKey}\0${kind}`;

/** A pane says it's on screen while it's mounted. Called after its watch, so closing, its unwatch goes first. */
export function usePaneShown(sessionKey: string, kind: PaneKind) {
    useEffect(() => {
        const k = paneKey(sessionKey, kind);
        panesShown.set((s) => new Set(s).add(k));
        return () =>
            panesShown.set((s) => {
                const next = new Set(s);
                next.delete(k);
                return next;
            });
    }, [sessionKey, kind]);
}

/** The agent's page size (src/browser/page.ts AGENT_VIEWPORT): watched at it, its page isn't resized. */
const AGENT_PAGE = { width: 1280, height: 800, scale: 1 };
/** Its width at first, and the least a pinch makes it. */
const WIDTH: Record<PaneKind, number> = { browser: 184, simulator: 112 };
const LEAST: Record<PaneKind, number> = { browser: 140, simulator: 84 };
/** Its shape before a picture says: a page's, a phone's. */
const SHAPE: Record<PaneKind, number> = { browser: 800 / 1280, simulator: 2.17 };
/** A simulator's corners grow with it, as a phone's do (gui/src/lib/simulator.ts cornerRadius). */
const PHONE_ROUND = cornerRadius("iphone", 100) / 100;
/** Under the line of what runs (LiveWork's pill sits in the title's band). */
const BELOW_TOP = 40;
const SPRING = { damping: 22, stiffness: 240, mass: 0.8 };

// Where it was last put and how big it was made, kept as the desktop keeps its floating view's width: it comes back so.
const CORNER_KEY = "pipCorner";
const WIDTH_KEY = "pipWidth";
let placedIn = Math.min(3, Math.max(0, Math.trunc(readJson<number>(CORNER_KEY, 0)) || 0));
const putIn = (i: number) => {
    placedIn = i;
    writeJson(CORNER_KEY, i || undefined);
};
const madeWidth: Partial<Record<PaneKind, number>> = readJson<Partial<Record<PaneKind, number>>>(WIDTH_KEY, {}) ?? {};
const sizedTo = (kind: PaneKind, width: number) => {
    madeWidth[kind] = Math.round(width);
    writeJson(WIDTH_KEY, madeWidth);
};
const widthOf = (kind: PaneKind) => {
    const w = madeWidth[kind];
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : WIDTH[kind];
};
/** The picture's longest side the simulator is asked for, in device pixels, at this width. */
const sideFor = (width: number) => Math.ceil(width * SHAPE.simulator * PixelRatio.get());

export function Pip({ s, sessionKey, busy, last, top, bottom }: { s: OpenSession; sessionKey: string; busy: boolean; last: Turn | undefined; top: number; bottom: number }) {
    const used = agentPane(last);
    const { live } = usePaneLive(s);
    const paneOpen = useStore(panesShown, (set) => (used ? set.has(paneKey(sessionKey, used)) : false));
    // A moment after the turn ends it goes; put away, it's away until the next turn.
    const [endedAt, setEndedAt] = useState<number | undefined>(undefined);
    const [, setTick] = useState(0);
    const [wasBusy, setWasBusy] = useState(busy);
    if (busy !== wasBusy) {
        setWasBusy(busy);
        setEndedAt(busy ? undefined : Date.now());
    }
    const lingering = endedAt !== undefined && Date.now() - endedAt < LINGER_MS;
    useEffect(() => {
        if (endedAt === undefined) return;
        const t = setTimeout(() => setTick((n) => n + 1), Math.max(0, endedAt + LINGER_MS - Date.now()));
        return () => clearTimeout(t);
    }, [endedAt]);
    const [hiddenIn, setHiddenIn] = useState<string | undefined>(undefined);
    const shown = pipShown({ used, busy, lingering, hiddenThisTurn: !!last && hiddenIn === last.id, paneOpen, live });
    if (!shown || !used) return null;
    return <Floating key={used} s={s} sessionKey={sessionKey} kind={used} top={top} bottom={bottom} onHide={() => setHiddenIn(last?.id)} />;
}

function Floating({ s, sessionKey, kind, top, bottom, onHide }: { s: OpenSession; sessionKey: string; kind: PaneKind; top: number; bottom: number; onHide: () => void }) {
    const p = usePalette();
    const screen = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const kb = useKeyboardState((k) => (k.isVisible ? k.height : 0));
    // How far the message box goes up with the keyboard (its KeyboardStickyView's offset, on the session screen).
    const lifted = kb ? kb - insets.bottom + 6 : 0;
    const frames = useMemo(() => new Store<Frame | undefined>(undefined), []);
    const shape = useStore(frames, (f) => (f && f.width > 0 ? f.height / f.width : SHAPE[kind]));
    // Where it can be: under the title and what runs, over the message box and keyboard.
    const room = useMemo<Room>(
        () => ({ width: screen.width, up: top + BELOW_TOP, floor: screen.height - bottom - lifted - MARGIN }),
        [screen.width, screen.height, top, bottom, lifted],
    );
    const least = LEAST[kind];
    const [first] = useState(() => {
        const width = fitWidth(widthOf(kind), least, shape, room);
        return { width, at: cornerAt(placedIn, { width, height: width * shape }, room) };
    });
    // The simulator's picture is asked for at the size it's drawn: made bigger, a sharper one.
    const side = useRef(sideFor(first.width));

    // Watched while it shows; the pictures come one at a time, each acknowledged, as the panes take them.
    useEffect(() => {
        const off = s.machine.on((e) => {
            if (kind === "simulator" && e.type === "simulator.frame" && e.sessionId === s.id) {
                void s.machine.call("simulator.ack", { id: s.id, frameId: e.frameId }).catch(() => undefined);
                if (typeof e.data === "string") frames.set({ uri: frameUri(e.data), width: e.width, height: e.height });
            } else if (kind === "browser" && e.type === "browser.frame" && e.sessionId === s.id) {
                void s.machine.call("browser.ack", { id: s.id, frameId: e.frameId }).catch(() => undefined);
                frames.set({ uri: frameUri(e.data), width: e.width, height: e.height, tab: e.tab });
            }
        });
        void sessionReady(s)
            .then(async () => {
                if (kind === "browser") await s.machine.call("browser.watch", { id: s.id, ...AGENT_PAGE });
                else await s.machine.call("simulator.watch", { id: s.id, side: side.current });
            })
            .catch(() => undefined);
        return () => {
            off();
            // Its pane, opened, has the watch now.
            if (panesShown.get().has(paneKey(sessionKey, kind))) return;
            void s.machine.call(kind === "browser" ? "browser.unwatch" : "simulator.unwatch", { id: s.id }).catch(() => undefined);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [s, kind]);

    const where = useSharedValue(room);
    const tall = useSharedValue(shape);
    const width = useSharedValue(first.width);
    const corner = useSharedValue(placedIn);
    const x = useSharedValue(first.at.x);
    const y = useSharedValue(first.at.y);
    const from = useSharedValue({ x: 0, y: 0, width: 0 });
    // The room changed (the keyboard came, the message box grew) or the picture's shape is known: it goes along, at the
    // size it was made as far as there's room (made smaller for the keyboard, it's that size again once it goes).
    useEffect(() => {
        where.value = room;
        tall.value = shape;
        const w = fitWidth(widthOf(kind), least, shape, room);
        const c = cornerAt(corner.value, { width: w, height: w * shape }, room);
        width.value = withSpring(w, SPRING);
        x.value = withSpring(c.x, SPRING);
        y.value = withSpring(c.y, SPRING);
    }, [room, shape, least, kind, where, tall, width, corner, x, y]);

    const open = () => router.push({ pathname: `/${kind}` as never, params: { key: sessionKey, machine: s.machine.id } });
    const resized = (w: number) => {
        sizedTo(kind, w);
        if (kind !== "simulator" || sideFor(w) === side.current) return;
        side.current = sideFor(w);
        void s.machine.call("simulator.watch", { id: s.id, side: side.current }).catch(() => undefined);
    };
    const gesture = useMemo(() => {
        const drag = Gesture.Pan()
            .minDistance(6)
            .maxPointers(1)
            .onStart(() => {
                from.value = { x: x.value, y: y.value, width: width.value };
            })
            .onUpdate((e) => {
                x.value = from.value.x + e.translationX;
                y.value = from.value.y + e.translationY;
            })
            .onEnd((e) => {
                // Where it was headed, a little ahead: a flick goes to the corner it was thrown at.
                const size = { width: width.value, height: width.value * tall.value };
                const corners = [0, 1, 2, 3].map((i) => cornerAt(i, size, where.value));
                const i = nearestCorner(corners, { x: x.value + e.velocityX * 0.12, y: y.value + e.velocityY * 0.12 });
                corner.value = i;
                runOnJS(putIn)(i);
                x.value = withSpring(corners[i]!.x, { ...SPRING, velocity: e.velocityX });
                y.value = withSpring(corners[i]!.y, { ...SPRING, velocity: e.velocityY });
            });
        // Pinched, it grows or shrinks from its corner, keeping its shape.
        const pinch = Gesture.Pinch()
            .onStart(() => {
                from.value = { x: x.value, y: y.value, width: width.value };
            })
            .onUpdate((e) => {
                const w = fitWidth(from.value.width * e.scale, least, tall.value, where.value);
                const c = cornerAt(corner.value, { width: w, height: w * tall.value }, where.value);
                width.value = w;
                x.value = c.x;
                y.value = c.y;
            })
            .onEnd(() => {
                runOnJS(resized)(width.value);
            });
        const press = Gesture.Tap()
            .runOnJS(true)
            .maxDistance(10)
            .onEnd((_e, ok) => {
                if (ok) open();
            });
        return Gesture.Race(pinch, drag, press);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [kind, sessionKey, s, least]);
    const placed = useAnimatedStyle(() => ({
        width: width.value,
        height: width.value * tall.value,
        transform: [{ translateX: x.value }, { translateY: y.value }],
    }));
    const rounded = useAnimatedStyle(() => ({ borderRadius: kind === "simulator" ? Math.round(width.value * PHONE_ROUND) : 12 }));

    const has = useStore(frames, (f) => f !== undefined);
    // Shown once there's a picture: no empty box first.
    if (!has) return null;
    return (
        <Animated.View pointerEvents="box-none" entering={FadeIn.duration(180)} exiting={FadeOut.duration(160)} style={[{ position: "absolute", left: 0, top: 0 }, placed]}>
            <GestureDetector gesture={gesture}>
                <Animated.View
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel={kind === "browser" ? "The agent's browser" : "The agent's simulator"}
                    accessibilityHint="Opens it. Pinch to resize"
                    style={[{ flex: 1, backgroundColor: p.sheet }, lift(p, 6), rounded]}
                >
                    {/* Clipped inside, so the shadow outside isn't. */}
                    <Animated.View style={[{ flex: 1, overflow: "hidden", borderWidth: hairline, borderColor: p.lineStrong }, rounded]}>
                        <Picture frames={frames} place={FILL} style={FILLS} />
                    </Animated.View>
                </Animated.View>
            </GestureDetector>
            <Tap
                accessibilityRole="button"
                accessibilityLabel="Hide"
                hitSlop={10}
                onPress={onHide}
                style={[{ position: "absolute", left: -7, top: -7, width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: p.ctl, borderWidth: hairline, borderColor: p.ctlStroke }, lift(p, 2)]}
            >
                <X size={13} color={p.fg} strokeWidth={2.4} />
            </Tap>
        </Animated.View>
    );
}

/** The picture fills the view, whatever size it's pinched to. */
const FILL = () => ({ x: 0, y: 0, width: 1, height: 1 });
const FILLS = { width: "100%", height: "100%" } as const;
