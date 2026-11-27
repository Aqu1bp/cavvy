// The session's iOS Simulator, full screen: the device's screen as large as fits, live, a picture at a time while
// this shows (each acknowledged as it comes, as the desktop's pane does). Your finger on it is a finger on the
// device: a tap taps, a drag drags. The keyboard button types on the device's keyboard; Home is at the bottom. The
// button at the top right picks the device, or shuts it down. Only a Mac with Xcode has one.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PixelRatio, Pressable, ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { SimulatorCommand, SimulatorDevice, SimulatorInput, SimulatorState } from "@shared/protocol";
import { AGENT_ACTIVE_MS, cornerRadius, deviceDetail, paneNote, screenFraction, takenNote, type Rect, type Size } from "../../../gui/src/lib/simulator";
import { say, type OpenSession } from "../state/app";
import { Store } from "../state/store";
import { Key, Note, PaneTop } from "../panes/chrome";
import { KeyCatcher, type KeyCatcherHandle } from "../panes/KeyCatcher";
import { frameUri, Picture, sessionReady, usePaneLive, usePaneSession, type Frame } from "../panes/stream";
import { usePaneShown } from "../panes/Pip";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { Check, House, Keyboard, KeyboardOff, Power, Smartphone, Tablet } from "../ui/icons";

const MARGIN = 14;

/** Where the device's screen goes: as large as fits, with a margin, centred. */
function fitScreen(box: Size, screen: Size): Rect {
    if (screen.width <= 0 || screen.height <= 0 || box.width <= 0 || box.height <= 0) return { x: 0, y: 0, width: 0, height: 0 };
    const k = Math.min((box.width - 2 * MARGIN) / screen.width, (box.height - 2 * MARGIN) / screen.height);
    const width = Math.floor(screen.width * k);
    const height = Math.floor(screen.height * k);
    return { x: Math.round((box.width - width) / 2), y: Math.round((box.height - height) / 2), width, height };
}

export default function SimulatorScreen() {
    const { key } = useLocalSearchParams<{ key: string }>();
    const { s } = usePaneSession(key);
    useEffect(() => markShown("simulator"), []);
    if (!s)
        return (
            <Screen>
                <PaneTop title="Simulator" />
                <Note style={{ flex: 1 }} title="This session's machine isn't on this phone." />
            </Screen>
        );
    return <SimulatorOf s={s} />;
}

function SimulatorOf({ s }: { s: OpenSession }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const { phase, loaded, error, live } = usePaneLive(s);
    const [state, setState] = useState<SimulatorState>();
    const frames = useMemo(() => new Store<Frame | undefined>(undefined), []);
    const [hasPicture, setHasPicture] = useState(false);
    const [box, setBox] = useState<Size>({ width: 0, height: 0 });
    const [bar, setBar] = useState(60 + insets.bottom);
    const kb = useKeyboardState((k) => (k.isVisible ? k.height : 0));
    useToastFloor(bar + (kb ? kb - insets.bottom : 0));
    const [menu, setMenu] = useState(false);
    const [busy, setBusy] = useState(false);
    const [typing, setTyping] = useState(false);
    const [agentActive, setAgentActive] = useState(false);
    const keys = useRef<KeyCatcherHandle>(null);

    const device = state?.device;
    const note = paneNote(state);
    const running = state?.status === "ready";
    const [screen, setScreen] = useState<Size | undefined>();
    const shape = screen ?? (state?.screen ? { width: state.screen.width, height: state.screen.height } : undefined);
    const at = shape ? fitScreen(box, shape) : { x: 0, y: 0, width: 0, height: 0 };
    const watching = live && box.width > 0;
    const now = useRef({ watching, at, running });
    now.current = { watching, at, running };

    // Kept at once, not at the next render: a device's first picture can come right after the state that starts it.
    const latest = useRef<SimulatorState | undefined>(undefined);
    const adopt = useCallback((next: SimulatorState) => {
        latest.current = next;
        setState(next);
    }, []);
    const fail = (e: Error) => say(e.message || "Couldn't do that", "error");

    useEffect(
        () =>
            s.machine.on((e) => {
                if (e.type === "simulator.state" && e.sessionId === s.id) adopt(e.state);
                else if (e.type === "simulator.frame" && e.sessionId === s.id) {
                    void s.machine.call("simulator.ack", { id: s.id, frameId: e.frameId }).catch(() => undefined);
                    if (!now.current.watching || typeof e.data !== "string") return;
                    frames.set({ uri: frameUri(e.data), width: e.width, height: e.height, of: latest.current?.device?.udid });
                }
            }),
        [s, adopt, frames],
    );
    useEffect(
        () =>
            frames.subscribe(() => {
                const f = frames.get();
                setHasPicture(f !== undefined);
                // The screen's shape, from the pictures: the size it's drawn at follows.
                if (f) setScreen((was) => (was && was.width === f.width && was.height === f.height ? was : { width: f.width, height: f.height }));
            }),
        [frames],
    );

    // "Agent is using this" shows for a while after each thing the agent does, then goes by itself.
    useEffect(() => {
        const left = state?.agentAt === undefined ? 0 : state.agentAt + AGENT_ACTIVE_MS - Date.now();
        setAgentActive(left > 0);
        if (left <= 0) return;
        const t = setTimeout(() => setAgentActive(false), left);
        return () => clearTimeout(t);
    }, [state?.agentAt]);

    // Watched while it shows, also while the device is off: one started elsewhere shows. Pictures come no larger than drawn.
    const side = Math.ceil((at.width > 0 ? Math.max(at.width, at.height) : box.height) * PixelRatio.get());
    const sent = useRef(0);
    /** The running device the last watch was for: Cavvy attaches to a device when it's watched. */
    const watchedFor = useRef<string | undefined>(undefined);
    const watch = useCallback(() => {
        sent.current = side;
        void sessionReady(s)
            .then(() => s.machine.call("simulator.watch", { id: s.id, ...(side > 0 ? { side } : {}) }))
            .then((st) => {
                watchedFor.current = st.status === "ready" ? st.device?.udid : undefined;
                adopt(st);
            })
            .catch(() => undefined);
    }, [s, side, adopt]);
    const watchLatest = useRef(watch);
    watchLatest.current = watch;
    useEffect(() => {
        if (!watching) {
            if (sent.current && phase === "open") void s.machine.call("simulator.unwatch", { id: s.id }).catch(() => undefined);
            sent.current = 0;
            return;
        }
        if (!sent.current) return watch();
        if (Math.abs(side - sent.current) / sent.current <= 0.15) return;
        const t = setTimeout(watch, 250);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [watching, side]);
    useEffect(() => () => void s.machine.call("simulator.unwatch", { id: s.id }).catch(() => undefined), [s]);
    // After the unwatch above: closing, the floating view's watch comes after it.
    usePaneShown(s.key, "simulator");

    // Another device, or none running: what was drawn belongs to the one before.
    const shown = running ? device?.udid : undefined;
    useEffect(() => {
        const f = frames.get();
        if (!f || f.of !== shown) {
            frames.set(undefined);
            setScreen(undefined);
        }
        // As the desktop's pane: another device (picked here or elsewhere, or one started since) is watched again, or
        // its pictures never come.
        if (shown && sent.current && watchedFor.current !== shown) watchLatest.current();
    }, [shown, frames]);

    // ---------------------------------------------------------------------
    // Your input

    const send = useCallback(
        (input: SimulatorInput) => {
            if (!now.current.watching || !now.current.running) return;
            void s.machine.call("simulator.input", { id: s.id, input }).catch(() => undefined);
        },
        [s],
    );
    // What the finger is doing, in an object: the gesture's callbacks are made into worklets, and each gets its own copy
    // of a plain variable, so what one callback sets the next wouldn't see.
    const touch = useRef<{ finger?: { x: number; y: number }; move?: { x: number; y: number }; frame: number }>({ frame: 0 });
    const gesture = useMemo(() => {
        // A finger on the screen: down where it touched, moving once a frame, up where it left.
        const t = touch.current;
        const flush = () => {
            t.frame = 0;
            if (t.move && t.finger) {
                t.finger = t.move;
                send({ kind: "touch", phase: "move", ...t.move });
            }
            t.move = undefined;
        };
        return Gesture.Pan()
            .runOnJS(true)
            .minDistance(0)
            .onBegin((e) => {
                const point = screenFraction({ x: e.x, y: e.y }, now.current.at);
                if (!point) return;
                t.finger = point;
                send({ kind: "touch", phase: "down", ...point });
            })
            .onUpdate((e) => {
                if (!t.finger) return;
                // A finger dragged off the screen stays at its edge, as on the device.
                t.move = screenFraction({ x: e.x, y: e.y }, now.current.at, true);
                t.frame ||= requestAnimationFrame(flush);
            })
            // Up where it was last: the event's own point can be another touch's (one the device was just given).
            .onFinalize(() => {
                const end = t.move ?? t.finger;
                if (!end) return;
                cancelAnimationFrame(t.frame);
                t.frame = 0;
                t.move = undefined;
                t.finger = undefined;
                send({ kind: "touch", phase: "up", ...end });
            });
    }, [send]);
    const key = (code: string) => {
        send({ kind: "key", code, down: true });
        send({ kind: "key", code, down: false });
    };

    // ---------------------------------------------------------------------
    // The device

    const command = (c: SimulatorCommand, udid?: string) => {
        setBusy(true);
        void s.machine
            .call("simulator.command", { id: s.id, command: c, ...(udid ? { udid } : {}) })
            .then(adopt)
            .catch(fail)
            .finally(() => setBusy(false));
    };
    const pick = (d: SimulatorDevice) => {
        setMenu(false);
        // Choosing a device is choosing to use it: one that's off starts.
        command(d.state === "booted" ? "select" : "boot", d.udid);
    };

    const sub = phase !== "open" ? (s.machine.status.get().problem?.message ?? "Connecting…") : agentActive ? "Agent is using this" : device?.runtime;
    const taken = running ? takenNote(state?.inputCut, state?.inputUncertain) : undefined;
    const DeviceIcon = device?.kind === "ipad" ? Tablet : Smartphone;

    let over: React.ReactNode = null;
    if (phase !== "open" && !hasPicture)
        over = <Note style={{ flex: 1 }} title={s.machine.status.get().problem?.message ?? `${s.machine.name} isn't connected.`} action={{ label: "Try again", onPress: () => s.machine.retry() }} />;
    else if (error) over = <Note style={{ flex: 1 }} title={error} action={{ label: "Try again", onPress: () => void s.load(true) }} />;
    else if (note)
        over = (
            <Note
                style={{ flex: 1 }}
                busy={note.busy || busy}
                title={note.title}
                detail={note.detail}
                action={
                    note.start
                        ? { label: note.show ? "Show" : "Start", busy, onPress: () => command(note.show ? "select" : "boot", note.show ? device?.udid : undefined) }
                        : note.retry
                          ? { label: "Try again", onPress: watch }
                          : undefined
                }
            />
        );
    else if (running && !hasPicture) over = <Note style={{ flex: 1 }} busy title="Connecting…" />;

    return (
        <Screen>
            <PaneTop
                title={device?.name ?? "Simulator"}
                sub={sub}
                warn={phase !== "open"}
                right={
                    <Round accessibilityLabel="Devices" disabled={!state?.devices.length} onPress={() => setMenu((m) => !m)}>
                        <DeviceIcon size={20} color={p.fg} strokeWidth={1.9} />
                    </Round>
                }
            />
            <View style={{ flex: 1, marginBottom: bar + (kb ? kb - insets.bottom : 0) }} onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}>
                <GestureDetector gesture={gesture}>
                    <View style={{ flex: 1 }} accessible accessibilityLabel={`${device?.name ?? "Simulator"} screen`} accessibilityHint="Touch to use it">
                        {running ? <Picture frames={frames} place={() => at} style={{ borderRadius: cornerRadius(device?.kind, at.width), borderWidth: hairline, borderColor: p.lineStrong }} /> : null}
                    </View>
                </GestureDetector>
                {over ? <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, backgroundColor: p.base }}>{over}</View> : null}
                {taken ? (
                    <View pointerEvents="box-none" style={{ position: "absolute", left: 10, right: 10, bottom: 10 }}>
                        <Glass radius={22} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 18, paddingRight: 6, paddingVertical: 6, backgroundColor: p.sheet }}>
                            <T v="sub" tone="fg2" style={{ flex: 1 }} numberOfLines={2}>
                                {taken}
                            </T>
                            <Button label="Take control" busy={busy} onPress={() => command("take_control")} />
                        </Glass>
                    </View>
                ) : null}
            </View>
            {menu && state ? (
                <Pressable accessibilityLabel="Close devices" onPress={() => setMenu(false)} style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}>
                    <View style={{ position: "absolute", right: 12, top: insets.top + 6 + ROUND + 8, width: 300, maxWidth: "92%" }}>
                        <Glass radius={22} style={{ paddingVertical: 6, backgroundColor: p.sheet }}>
                            <ScrollView style={{ maxHeight: 420 }}>
                                {state.devices.map((d) => {
                                    const Icon = d.kind === "ipad" ? Tablet : Smartphone;
                                    return (
                                        <Tap
                                            key={d.udid}
                                            feedback="fill"
                                            accessibilityRole="button"
                                            accessibilityState={{ selected: d.udid === device?.udid }}
                                            onPress={() => pick(d)}
                                            style={{ minHeight: 54, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 12 }}
                                        >
                                            <Icon size={18} color={p.fg2} strokeWidth={1.9} />
                                            <View style={{ flex: 1 }}>
                                                <T v="row" numberOfLines={1} style={{ fontSize: 16 }}>
                                                    {d.name}
                                                </T>
                                                <T v="meta" tone="fg3" numberOfLines={1}>
                                                    {deviceDetail(d)}
                                                </T>
                                            </View>
                                            {d.udid === device?.udid ? <Check size={17} color={p.fg} strokeWidth={2.4} /> : null}
                                        </Tap>
                                    );
                                })}
                            </ScrollView>
                            {running ? (
                                <Tap
                                    feedback="fill"
                                    accessibilityRole="button"
                                    disabled={busy}
                                    onPress={() => {
                                        setMenu(false);
                                        command("shutdown");
                                    }}
                                    style={{ minHeight: 50, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 12, borderTopWidth: hairline, borderTopColor: p.line }}
                                >
                                    <Power size={18} color={p.danger} strokeWidth={1.9} />
                                    <T v="row" style={{ fontSize: 16, color: p.danger }}>
                                        Shut down
                                    </T>
                                </Tap>
                            ) : null}
                        </Glass>
                    </View>
                </Pressable>
            ) : null}
            <KeyboardStickyView offset={{ opened: insets.bottom }} style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
                <View
                    onLayout={(e) => setBar(e.nativeEvent.layout.height)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: insets.bottom + 6, backgroundColor: p.base }}
                >
                    <Key accessibilityLabel="Home" disabled={!running || !!state?.inputCut?.includes("buttons")} onPress={() => send({ kind: "button", name: "home" })} style={{ width: 46 }}>
                        <House size={19} color={p.fg} strokeWidth={1.9} />
                    </Key>
                    <View style={{ flex: 1 }} />
                    <Key accessibilityLabel={typing ? "Hide keyboard" : "Keyboard"} disabled={!running} onPress={() => keys.current?.toggle()} style={{ width: 46 }}>
                        {typing ? <KeyboardOff size={19} color={p.fg} strokeWidth={1.9} /> : <Keyboard size={19} color={p.fg} strokeWidth={1.9} />}
                    </Key>
                </View>
            </KeyboardStickyView>
            <KeyCatcher
                ref={keys}
                label="Type on the simulator"
                onText={(text) => send({ kind: "text", text })}
                onDelete={(n) => {
                    for (let i = 0; i < n; i++) key("Backspace");
                }}
                onEnter={() => key("Enter")}
                onFocusChange={setTyping}
            />
        </Screen>
    );
}
